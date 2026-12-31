/**
 * Prompt text through the MCP tools: `telemetry_search` matches words in a prompt, and
 * `telemetry_get` view=turns lists each turn with a prompt preview next to its cost. Synthetic
 * records following the recorded attribute names (Claude `user_prompt` `prompt` / `prompt.id` /
 * `delivery.mode`; Codex `codex.user_prompt` `prompt`, turns from the `session_task.turn` span).
 * All prompt text here is made up.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ConfigSchema, TURN_PROMPT_MAX, TelemetryGetOutputSchema, TelemetrySearchOutputSchema, type TurnListItem } from "@devstation/contracts";
import { fixtureObjects } from "@devstation/contracts/fixtures";
import { createReadPathModule, type ReadPath } from "../src/module.ts";
import { roundCost } from "../src/totals.ts";
import { claudeEvent, claudeRequest, FixedClock, logsObject, makeDeps, memStore, putAll, synthObject, tracesObject, type SynthLog, type SynthSpan } from "./helpers.ts";

const T0 = Date.parse("2026-12-18T10:00:00Z");
const NOW = new Date(T0 + 6 * 3_600_000).toISOString();
const CLAUDE = "c1a0de00-0000-4000-8000-000000000001";
const CODEX = "019b3000-0000-7000-8000-000000000001";
const FAKE_EMAIL = "nobody@example.invalid";
type Obj = { key: string; body: Uint8Array };
const hex = (n: number, len: number): string => n.toString(16).padStart(len, "0");

async function readPath(objs: readonly Obj[], capBytes?: number): Promise<ReadPath> {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  await putAll(store, objs);
  const config = ConfigSchema.parse(capBytes === undefined ? {} : { mcp: { response_cap_bytes: capBytes } });
  const rp = createReadPathModule(makeDeps(store, clock, config), { indexer: { settleMs: 0 } });
  for (let i = 0; i < 4; i++) await rp.indexOnce();
  return rp;
}

/** Every turn of a session, following cursors; each page checked against the contract and the cap. */
async function allTurns(rp: ReadPath, id: string, cap = ConfigSchema.parse({}).mcp.response_cap_bytes): Promise<{ turns: TurnListItem[]; pages: number; turnCount: number; unattributed: number }> {
  const turns: TurnListItem[] = [];
  let cursor: string | undefined;
  for (let pages = 1; pages < 1_000; pages++) {
    const page = TelemetryGetOutputSchema.parse(await rp.get({ kind: "agent", id, view: "turns", ...(cursor === undefined ? {} : { cursor }) }));
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(cap);
    if (page.view !== "turns") throw new Error("expected turns");
    turns.push(...page.turns);
    if (page.next_cursor === null) return { turns, pages, turnCount: page.turn_count, unattributed: page.unattributed_cost_usd };
    cursor = page.next_cursor;
  }
  throw new Error("cursor did not end");
}

const claudePrompt = (at: number, promptId: string, prompt: string, extra: Record<string, string> = {}): SynthLog =>
  claudeEvent(CLAUDE, at, "user_prompt", { "prompt.id": promptId, prompt, prompt_length: String(prompt.length), "user.email": FAKE_EMAIL, ...extra });

describe("telemetry_search over prompt text", () => {
  const long = `${"padding words to push the term past the attribute cap ".repeat(5)}then zebra-quokka refactor of the widget`;

  it("finds Claude Code and Codex prompts by a word anywhere in the text, case-insensitively", async () => {
    const rp = await readPath([
      synthObject([{ tool: "claude-code", session: CLAUDE, model: "claude-haiku-5-5", at: T0, input: 1, output: 1, cached: 0, worktree: null, prompt: long }], T0, "a"),
      synthObject([{ tool: "codex", session: CODEX, model: "gpt-6.3-astra", at: T0 + 1000, input: 1, output: 1, cached: 0, worktree: null, prompt: "please zebra-quokka the parser" }], T0 + 1000, "b"),
    ]);
    const out = TelemetrySearchOutputSchema.parse(await rp.search({ kind: "agent", query: "ZEBRA-Quokka", from: new Date(T0 - 60_000).toISOString(), to: NOW }));
    expect(out.matches.map((m) => [m.tool, m.name, m.session_id]).toSorted()).toEqual([
      ["claude-code", "claude_code.user_prompt", CLAUDE],
      ["codex", "codex.user_prompt", CODEX],
    ]);
    for (const m of out.matches) expect(m.snippet.toLowerCase()).toContain("zebra-quokka");
    // The word is past the 200-character attribute cap: matched on the full text, shown cut in attributes.
    const claude = out.matches.find((m) => m.tool === "claude-code");
    expect(long.indexOf("zebra-quokka")).toBeGreaterThan(200);
    const shown = String(claude?.attributes.prompt);
    expect(shown.length).toBeLessThanOrEqual(200);
    expect(shown.endsWith("…") && long.startsWith(shown.slice(0, -1))).toBe(true);
  });

  it("finds a prompt by an exact attribute match on event.name with a word in the text", async () => {
    const rp = await readPath([logsObject("claude-code", [claudePrompt(T0, "p1", "rename the gizmo module"), claudeRequest(CLAUDE, T0 + 10, { promptId: "p1" })], T0, "a")]);
    const out = await rp.search({ kind: "agent", query: "gizmo", attributes: { "event.name": "user_prompt" }, from: new Date(T0 - 1000).toISOString(), to: NOW });
    expect(out.matches).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain(FAKE_EMAIL);
  });
});

describe("telemetry_get view=turns", () => {
  it("Claude Code: one row per prompt.id in start order, with the prompt preview next to cost, requests, tool calls and duration (first to last record)", async () => {
    const longPrompt = `Review the pull request for the fake billing module. ${"Check every branch carefully. ".repeat(20)}`;
    const rp = await readPath([
      logsObject(
        "claude-code",
        [
          claudePrompt(T0, "p1", "Fix the flaky login test in the demo app"),
          claudeRequest(CLAUDE, T0 + 1_000, { promptId: "p1", cost: 0.01 }),
          claudeEvent(CLAUDE, T0 + 2_000, "tool_result", { "prompt.id": "p1", tool_name: "Bash", success: "true", duration_ms: 500 }),
          claudeRequest(CLAUDE, T0 + 4_000, { promptId: "p1", cost: 0.02 }),
          claudeRequest(CLAUDE, T0 + 5_000, { cost: 0.005, source: "prompt_suggestion" }),
        ],
        T0,
        "a",
      ),
      logsObject("claude-code", [claudePrompt(T0 + 60_000, "p2", longPrompt), claudeRequest(CLAUDE, T0 + 61_000, { promptId: "p2", cost: 0.1 })], T0 + 60_000, "b"),
      logsObject("claude-code", [claudePrompt(T0 + 120_000, "p3", "<REDACTED>"), claudeRequest(CLAUDE, T0 + 121_000, { promptId: "p3", cost: 0.003 })], T0 + 120_000, "c"),
    ]);
    const { turns, turnCount, unattributed } = await allTurns(rp, CLAUDE);
    expect(turnCount).toBe(3);
    expect(turns).toEqual([
      { turn_id: "p1", started_at: new Date(T0).toISOString(), duration_ms: 4_000, prompt: "Fix the flaky login test in the demo app", cost_usd: 0.03, requests: 2, tool_calls: 1, errors: 0, tokens_from: "records" },
      {
        turn_id: "p2",
        started_at: new Date(T0 + 60_000).toISOString(),
        duration_ms: 1_000,
        prompt: `${longPrompt.slice(0, TURN_PROMPT_MAX - 1)}…`,
        cost_usd: 0.1,
        requests: 1,
        tool_calls: 0,
        errors: 0,
        tokens_from: "records",
      },
      { turn_id: "p3", started_at: new Date(T0 + 120_000).toISOString(), duration_ms: 1_000, prompt: "<REDACTED>", cost_usd: 0.003, requests: 1, tool_calls: 0, errors: 0, tokens_from: "records" },
    ]);
    expect(unattributed).toBe(0.005);
  });

  it("recorded fixtures: each agent's one prompt is the preview of the turn it started", async () => {
    const rp = await readPath(fixtureObjects({ at: new Date("2026-12-18T04:00:00Z") }));
    const claude = await allTurns(rp, "e6a551c0-feac-4778-9ffa-e98f64eec6c2");
    expect(claude.turns.map((t) => [t.turn_id, t.prompt, t.requests])).toEqual([
      ["920fa749-3dc8-4b4d-9338-292fb2c45c71", "Run the shell command 'echo devstation-fixture' with the Bash tool, then reply with exactly: DONE", 2],
    ]);
    const codex = await allTurns(rp, "01a2875c-bfa6-7751-859e-61812950c835");
    expect(codex.turns.map((t) => t.prompt)).toContain("Run the shell command 'echo devstation-fixture', then reply with exactly: DONE");
  });

  it("Claude Code: a mid-turn message (delivery.mode) never replaces the prompt that started the turn", async () => {
    const rp = await readPath([
      logsObject(
        "claude-code",
        [
          claudePrompt(T0, "p1", "also update the readme", { "delivery.mode": "mid_turn" }),
          claudePrompt(T0, "p1", "Add a dark mode toggle to the sample page"),
          claudeRequest(CLAUDE, T0 + 1_000, { promptId: "p1" }),
        ],
        T0,
        "a",
      ),
    ]);
    expect((await allTurns(rp, CLAUDE)).turns.map((t) => t.prompt)).toEqual(["Add a dark mode toggle to the sample page"]);
  });

  it("Codex: the turn comes from the turn span, the prompt from the codex.user_prompt logged as it starts", async () => {
    const spans = (turn: number, start: number, end: number): SynthSpan[] => [
      { name: "session_task.turn", start, end, traceId: hex(turn + 1, 32), spanId: hex(turn * 2 + 1, 16), attrs: { "turn.id": `turn-${turn}`, model: "gpt-6.3-astra", "thread.id": CODEX, "codex.turn.token_usage.input_tokens": 1000, "codex.turn.token_usage.output_tokens": 100 } },
      { name: "run_turn", start: start + 1, end: end - 1, traceId: hex(turn + 1, 32), spanId: hex(turn * 2 + 2, 16), attrs: { "conversation.id": CODEX, "turn.id": `turn-${turn}` } },
    ];
    const prompt = (at: number, text: string): SynthLog => ({ at, attrs: { "conversation.id": CODEX, "event.name": "codex.user_prompt", prompt: text, prompt_length: text.length } });
    const t1 = T0 + 600_000;
    const rp = await readPath([
      logsObject("codex", [prompt(T0 - 3, "Write a haiku about the test fixture"), prompt(T0 + 20_000, "and make it rhyme")], T0 + 30_000, "logs_a"),
      tracesObject("codex", spans(0, T0, T0 + 60_000), T0 + 61_000, "traces_a"),
      logsObject("codex", [prompt(t1 + 2, "Summarize the fake changelog")], t1 + 30_000, "logs_b"),
      tracesObject("codex", spans(1, t1, t1 + 60_000), t1 + 61_000, "traces_b"),
    ]);
    const { turns } = await allTurns(rp, CODEX);
    expect(turns.map((t) => [t.turn_id, t.prompt, t.tokens_from])).toEqual([
      ["turn-0", "Write a haiku about the test fixture", "turn_span"],
      ["turn-1", "Summarize the fake changelog", "turn_span"],
    ]);
    expect(turns.every((t) => t.cost_usd > 0)).toBe(true);
  });

  it("reads only the raw objects around each turn's start, not the whole session", async () => {
    const objs: Obj[] = [];
    for (let i = 0; i < 20; i++) {
      const start = T0 + i * 600_000;
      objs.push(logsObject("claude-code", [claudePrompt(start, `p${i}`, `fake task number ${i}`)], start, `p_${i}`));
      for (let j = 1; j <= 5; j++) objs.push(logsObject("claude-code", [claudeRequest(CLAUDE, start + j * 60_000, { promptId: `p${i}` })], start + j * 60_000, `r_${i}_${j}`));
    }
    const rp = await readPath(objs);
    const before = { ...rp.queries.recordCacheStats };
    const { turns } = await allTurns(rp, CLAUDE);
    expect(turns.map((t) => t.prompt)).toEqual(Array.from({ length: 20 }, (_, i) => `fake task number ${i}`));
    expect(rp.queries.recordCacheStats.loads - before.loads).toBeLessThanOrEqual(20);
  });

  it("is an agent view: kind app with view turns is an input error", async () => {
    const rp = await readPath([]);
    await expect(rp.get({ kind: "app", id: "0".repeat(32), view: "turns" })).rejects.toThrow(/turns/);
  });

  it("property: paging returns every turn once in start order, previews are bounded prefixes, costs add up, pages fit the cap", async () => {
    const turnArb = fc.record({
      prompt: fc.string({ unit: "grapheme", maxLength: 800 }),
      costs: fc.array(fc.integer({ min: 0, max: 50_000 }), { maxLength: 3 }),
    });
    await fc.assert(
      fc.property(fc.array(turnArb, { minLength: 1, maxLength: 40 }), fc.constantFrom(8_192, 16_384, 51_200), async (specs, cap) => {
        const objs = specs.map((s, i) => {
          const at = T0 + i * 30_000;
          return logsObject(
            "claude-code",
            [claudePrompt(at, `p${String(i).padStart(3, "0")}`, s.prompt), ...s.costs.map((c, j) => claudeRequest(CLAUDE, at + 100 + j, { promptId: `p${String(i).padStart(3, "0")}`, cost: c / 1e6 }))],
            at,
            `o_${String(i).padStart(3, "0")}`,
          );
        });
        const rp = await readPath(objs, cap);
        const { turns, turnCount } = await allTurns(rp, CLAUDE, cap);
        expect(turnCount).toBe(specs.length);
        expect(turns.map((t) => t.turn_id)).toEqual(specs.map((_, i) => `p${String(i).padStart(3, "0")}`));
        turns.forEach((t, i) => {
          const spec = specs[i];
          if (spec === undefined) throw new Error("no spec");
          const text = t.prompt ?? "";
          // An empty prompt attribute is no text.
          if (spec.prompt === "") expect(t.prompt).toBeNull();
          else if (spec.prompt.length <= TURN_PROMPT_MAX) expect(text).toBe(spec.prompt);
          else expect(text.length === TURN_PROMPT_MAX && text.endsWith("…") && spec.prompt.startsWith(text.slice(0, -1))).toBe(true);
          expect(t.requests).toBe(spec.costs.length);
          expect(t.cost_usd).toBeCloseTo(roundCost(spec.costs.reduce((a, c) => a + c, 0) / 1e6), 9);
        });
      }),
      { numRuns: 25 },
    );
  });
});
