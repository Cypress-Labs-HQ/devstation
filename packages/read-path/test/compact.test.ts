/**
 * Compact MCP results: `telemetry_search` drops constant and id noise from match attributes, parses
 * JSON-string values and keeps matched commands up to 2 KB (`fields` projects, up to 4 KB; `verbose` is the old
 * shape); `agent_insights` and the telemetry_get summary return only the requested `sections`.
 * All records are synthetic; identity values are made up.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  AgentInsightsOutputSchema,
  ConfigSchema,
  DEFAULT_INSIGHT_SECTIONS,
  INSIGHT_SECTIONS,
  INSIGHT_SECTION_KEYS,
  MCP_TOOLS,
  SEARCH_COMMAND_MAX,
  SEARCH_FIELD_MAX,
  TelemetryGetOutputSchema,
  TelemetrySearchOutputSchema,
  type InsightSection,
  type SearchMatch,
} from "@devstation/contracts";
import { createReadPathModule, type ReadPath } from "../src/module.ts";
import { AGENT_IDENTITY_ATTRS } from "../src/redact.ts";
import { NOISE_ATTRS, SNIPPET_SHORT_MAX } from "../src/search-attrs.ts";
import { FixedClock, bashResult, claudeEvent, claudeRequest, logsObject, makeDeps, memStore, putAll, tracesObject, type AttrValue, type SynthLog } from "./helpers.ts";

type Obj = { key: string; body: Uint8Array };
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-18T10:00:00Z");
const NOW = T0 + 4 * HOUR;
const S = "c0ffee00-0000-4000-8000-000000000001";
const X = "019b3000-0000-7000-8000-00000000000c";
const iso = (t: number): string => new Date(t).toISOString();
const W = { from: iso(T0 - 1000), to: iso(NOW) };

async function readPath(objs: readonly Obj[]): Promise<ReadPath> {
  const clock = new FixedClock(iso(NOW));
  const store = memStore(clock);
  await putAll(store, objs);
  const rp = createReadPathModule(makeDeps(store, clock, ConfigSchema.parse({})), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return rp;
}

/** Noise a real Claude Code record carries (values made up). */
const CLAUDE_NOISE: Record<string, AttrValue> = {
  "anthropic.provider": "firstParty",
  "anthropic.custom_base_url": false,
  "anthropic.plan": "max",
  "terminal.type": "tmux",
  "event.sequence": 42,
  "event.timestamp": iso(T0),
  request_id: "req_0000",
  tool_use_id: "toolu_0000",
};
const IDENTITY: Record<string, AttrValue> = {
  "user.email": "nobody@example.invalid",
  "user.id": "fixture-user",
  "user.account_uuid": "00000000-0000-4000-8000-00000000000a",
  "user.account_id": "acct_fixture",
  "organization.id": "00000000-0000-4000-8000-00000000000b",
};

const only = (out: { matches: SearchMatch[] }): SearchMatch => {
  expect(out.matches).toHaveLength(1);
  const m = out.matches[0];
  if (m === undefined) throw new Error("no match");
  return m;
};

/** The one match of a probe record with `attrs`, searched with `extra`. */
async function searchOne(attrs: Record<string, AttrValue>, extra: { fields?: string[]; verbose?: boolean }): Promise<SearchMatch> {
  const rp = await readPath([logsObject("claude-code", [claudeEvent(S, T0 + 1, "probe_event", attrs)], T0 + 60_000, "logs_a")]);
  return only(await rp.search({ kind: "agent", ...W, attributes: { "event.name": "probe_event" }, ...extra }));
}

describe("telemetry_search compact attributes", () => {
  it("drops noise and the session id copy, parses tool_parameters, leaves source_key out", async () => {
    const rec = bashResult(S, T0 + 1, { command: "pnpm lint", ms: 900 });
    const rp = await readPath([logsObject("claude-code", [{ ...rec, attrs: { ...rec.attrs, ...CLAUDE_NOISE, model: "claude-opus-5-5" } }], T0 + 60_000, "logs_a")]);
    const m = only(TelemetrySearchOutputSchema.parse(await rp.search({ kind: "agent", ...W, query: "pnpm lint" })));
    expect(m.session_id).toBe(S);
    expect(m.source_key).toBeUndefined();
    expect(m.attributes).toEqual({
      tool_name: "Bash",
      success: "true",
      duration_ms: 900,
      tool_parameters: { bash_command: "pnpm", full_command: "pnpm lint", description: "synthetic" },
      model: "claude-opus-5-5",
    });
  });

  it("verbose: the previous shape (every attribute, JSON as text, source_key)", async () => {
    const rec = bashResult(S, T0 + 1, { command: "pnpm lint", ms: 900 });
    const obj = logsObject("claude-code", [{ ...rec, attrs: { ...rec.attrs, ...CLAUDE_NOISE } }], T0 + 60_000, "logs_a");
    const rp = await readPath([obj]);
    const m = only(await rp.search({ kind: "agent", ...W, query: "pnpm lint", verbose: true }));
    expect(m.source_key).toBe(obj.key);
    expect(m.attributes["session.id"]).toBe(S);
    expect(m.attributes["anthropic.plan"]).toBe("max");
    expect(m.attributes["tool_parameters"]).toBe(JSON.stringify({ bash_command: "pnpm", full_command: "pnpm lint", description: "synthetic" }));
  });

  it("a command the query matched is kept whole up to 2 KB; longer ones are cut there; JSON stays valid", async () => {
    const long = `echo NEEDLE && ${"x".repeat(1900)}`;
    const huge = `echo NEEDLE && ${"y".repeat(6000)}`;
    const rp = await readPath([
      logsObject("claude-code", [bashResult(S, T0 + 1, { command: long, ms: 1 }), bashResult(S, T0 + 2, { command: huge, ms: 1 })], T0 + 60_000, "logs_a"),
    ]);
    const out = await rp.search({ kind: "agent", ...W, query: "needle" });
    const cmds = out.matches.map((m) => (m.attributes["tool_parameters"] as { full_command: string }).full_command);
    expect(cmds[0]).toBe(long);
    expect(cmds[1]).toHaveLength(SEARCH_COMMAND_MAX);
    expect(cmds[1]?.endsWith("…")).toBe(true);
    expect(huge.startsWith(cmds[1]?.slice(0, -1) ?? "-")).toBe(true);
  });

  it("an unmatched command is cut at 200 chars inside the parsed object; `fields` asks for it, up to 4 KB", async () => {
    const long = `cat ${"z".repeat(3000)}`;
    const rp = await readPath([logsObject("claude-code", [bashResult(S, T0 + 1, { command: long, ms: 1 })], T0 + 60_000, "logs_a")]);
    const byAttr = only(await rp.search({ kind: "agent", ...W, attributes: { tool_name: "Bash" } }));
    const cut = (byAttr.attributes["tool_parameters"] as { full_command: string }).full_command;
    expect(cut).toHaveLength(200);
    expect(long.startsWith(cut.slice(0, -1))).toBe(true);
    const asked = only(await rp.search({ kind: "agent", ...W, attributes: { tool_name: "Bash" }, fields: ["tool_parameters"] }));
    expect(asked.attributes).toEqual({ tool_parameters: { bash_command: "cat", full_command: long, description: "synthetic" } });
    const longer = `cat ${"q".repeat(5000)}`;
    const rp2 = await readPath([logsObject("claude-code", [bashResult(S, T0 + 1, { command: longer, ms: 1 })], T0 + 60_000, "logs_a")]);
    const cut2 = only(await rp2.search({ kind: "agent", ...W, query: "qqq", fields: ["tool_parameters"] }));
    expect((cut2.attributes["tool_parameters"] as { full_command: string }).full_command).toHaveLength(SEARCH_FIELD_MAX);
  });

  it("the snippet is short context when the returned attributes already show the match, full otherwise", async () => {
    const cmd = `cd /work && ${"a".repeat(400)} && grep MARKER-42 notes.txt && ${"b".repeat(400)}`;
    const prompt = `${"padding ".repeat(60)}then MARKER-42 at the end ${"c".repeat(400)}`;
    const rp = await readPath([logsObject("claude-code", [bashResult(S, T0 + 1, { command: cmd, ms: 1 }), claudeEvent(S, T0 + 2, "user_prompt", { prompt })], T0 + 60_000, "logs_a")]);
    const [bash, pr] = (await rp.search({ kind: "agent", ...W, query: "marker-42" })).matches;
    expect(bash?.snippet.length).toBeLessThanOrEqual(SNIPPET_SHORT_MAX);
    expect(bash?.snippet).toContain("MARKER-42");
    // The prompt's attribute copy is cut before the match: the snippet keeps its full context.
    expect(String(pr?.attributes["prompt"])).not.toContain("MARKER-42");
    expect(pr?.snippet.length).toBeGreaterThan(SNIPPET_SHORT_MAX);
    expect(pr?.snippet).toContain("MARKER-42");
  });

  it("span full_command and Codex arguments.cmd: matched commands kept whole", async () => {
    const cmd = `git push origin feat/long && ${"w".repeat(900)}`;
    const rp = await readPath([
      tracesObject("claude-code", [{ name: "claude_code.tool", start: T0 + 1, end: T0 + 5, traceId: "ab".repeat(16), spanId: "cd".repeat(8), attrs: { "session.id": S, tool_name: "Bash", full_command: cmd } }], T0 + 60_000, "traces_a"),
      logsObject("codex", [{ at: T0 + 2, attrs: { "conversation.id": X, "event.name": "codex.tool_result", tool_name: "exec_command", arguments: JSON.stringify({ cmd }), "app.version": "0.178.0", originator: "codex_exec" } }], T0 + 60_000, "logs_b"),
    ]);
    const out = await rp.search({ kind: "agent", ...W, query: "git push origin feat/long" });
    const span = out.matches.find((m) => m.tool === "claude-code");
    const codex = out.matches.find((m) => m.tool === "codex");
    expect(span?.attributes["full_command"]).toBe(cmd);
    expect(codex?.session_id).toBe(X);
    expect(codex?.attributes).toEqual({ tool_name: "exec_command", arguments: { cmd } });
  });

  it("drops duplicates of kept keys: Bash tool_input equal to the command, prompt_text equal to prompt", async () => {
    const rec = bashResult(S, T0 + 1, { command: "ls -la", ms: 1 });
    const write = claudeEvent(S, T0 + 2, "tool_result", { tool_name: "Write", tool_input: JSON.stringify({ file_path: "/tmp/a.txt", content: "hello" }) });
    const prompt = claudeEvent(S, T0 + 3, "user_prompt", { prompt: "fix the ls output", prompt_text: "fix the ls output" });
    const rp = await readPath([
      logsObject("claude-code", [{ ...rec, attrs: { ...rec.attrs, tool_input: JSON.stringify({ command: "ls -la", description: "synthetic" }) } }, write, prompt], T0 + 60_000, "logs_a"),
    ]);
    const [bash, wr, pr] = (await rp.search({ kind: "agent", ...W, attributes: { "session.id": S } })).matches;
    expect(bash?.attributes["tool_input"]).toBeUndefined();
    expect(wr?.attributes["tool_input"]).toEqual({ file_path: "/tmp/a.txt", content: "hello" });
    expect(pr?.attributes).toEqual({ prompt: "fix the ls output" });
  });

  it("a string that only looks like JSON stays a string", async () => {
    const rp = await readPath([logsObject("claude-code", [claudeEvent(S, T0 + 1, "tool_result", { tool_name: "Bash", error: "{not json" })], T0 + 60_000, "logs_a")]);
    expect(only(await rp.search({ kind: "agent", ...W, query: "not json" })).attributes["error"]).toBe("{not json");
  });

  // Not the two keys the probe record is found by.
  const key = fc.constantFrom("tool_name", "duration_ms", "model", "agent_id", "alpha", "beta.gamma", ...NOISE_ATTRS.filter((k) => k !== "event.name" && k !== "session.id"), ...AGENT_IDENTITY_ATTRS);
  const value = fc.oneof(fc.string({ maxLength: 12 }), fc.integer({ min: 0, max: 1e6 }), fc.boolean());
  const attrsArb = fc.dictionary(key, value, { maxKeys: 12 });

  it("property: a projection returns exactly the requested keys the record has (identity never)", async () => {
    await fc.assert(
      fc.property(attrsArb, fc.uniqueArray(key, { minLength: 1, maxLength: 8 }), fc.boolean(), (attrs, fields, verbose) => {
        return searchOne(attrs, { fields, verbose }).then((m) => {
          const rec = { "session.id": S, "event.name": "probe_event", ...attrs };
          const want = fields.filter((f) => f in rec && !AGENT_IDENTITY_ATTRS.includes(f));
          expect(Object.keys(m.attributes).toSorted()).toEqual(want.toSorted());
        });
      }),
      { numRuns: 40 },
    );
  });

  it("property: the compact default never returns a noise key", async () => {
    await fc.assert(
      fc.property(attrsArb, (attrs) =>
        searchOne(attrs, {}).then((m) => {
          for (const k of NOISE_ATTRS) expect(m.attributes).not.toHaveProperty([k]);
          expect(m.source_key).toBeUndefined();
        }),
      ),
      { numRuns: 40 },
    );
  });

  it("property: identity keys and values never appear, in any mode", async () => {
    const mode = fc.oneof(
      fc.constant({}),
      fc.constant({ verbose: true }),
      fc.uniqueArray(fc.constantFrom(...AGENT_IDENTITY_ATTRS, "tool_name"), { minLength: 1 }).map((fields) => ({ fields })),
    );
    await fc.assert(
      fc.property(attrsArb, mode, (attrs, extra) =>
        searchOne({ ...attrs, ...IDENTITY }, extra).then((m) => {
          const s = JSON.stringify(m);
          for (const k of AGENT_IDENTITY_ATTRS) expect(m.attributes).not.toHaveProperty([k]);
          for (const v of Object.values(IDENTITY)) expect(s).not.toContain(JSON.stringify(v));
        }),
      ),
      { numRuns: 40 },
    );
  });
});

// ---------------------------------------------------------------- insights sections

const insightRecords: SynthLog[] = [
  claudeRequest(S, T0, { promptId: "p1", source: "repl_main_thread", ttft: 900, cacheRead: 500 }),
  claudeRequest(S, T0 + 1000, { promptId: "p1", source: "agent:general-purpose", cost: 0.02 }),
  claudeEvent(S, T0 + 1500, "user_prompt", { "prompt.id": "p1", prompt: "go" }),
  bashResult(S, T0 + 2000, { command: "pnpm test", ms: 60_000, ok: false }),
  bashResult(S, T0 + 3000, { command: "git status", ms: 200 }),
  claudeEvent(S, T0 + 4000, "tool_result", { tool_name: "Skill", success: "true", duration_ms: 10, tool_parameters: JSON.stringify({ skill_name: "ship" }) }),
  claudeEvent(S, T0 + 5000, "subagent_completed", { agent_type: "Explore", total_tokens: 100, tool_uses: 3, duration_ms: 4000 }),
];
const sectionsArb = fc.uniqueArray(fc.constantFrom(...INSIGHT_SECTIONS), { minLength: 1 });
const keysOf = (sections: readonly InsightSection[]): string[] => sections.flatMap((s) => INSIGHT_SECTION_KEYS[s]).toSorted();
const pick = (o: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

describe("insights sections", () => {
  it("the default is the compact parts; every section listed covers each insights key once", async () => {
    const rp = await readPath([logsObject("claude-code", insightRecords, T0 + 60_000, "logs_a")]);
    const out = AgentInsightsOutputSchema.parse(await rp.insights({ ...W }));
    expect(Object.keys(out.overall.insights).toSorted()).toEqual(keysOf(DEFAULT_INSIGHT_SECTIONS));
    const full = await rp.insights({ ...W, sections: [...INSIGHT_SECTIONS] });
    expect(Object.keys(full.overall.insights).toSorted()).toEqual(keysOf(INSIGHT_SECTIONS));
    expect(new Set(keysOf(INSIGHT_SECTIONS)).size).toBe(keysOf(INSIGHT_SECTIONS).length);
    const summary = TelemetryGetOutputSchema.parse(await rp.get({ kind: "agent", id: S }));
    expect(summary.view === "summary" && Object.keys(summary.session?.insights ?? {}).toSorted()).toEqual(keysOf(DEFAULT_INSIGHT_SECTIONS));
  });

  it("sections on a view other than the agent summary is an input error", async () => {
    const rp = await readPath([logsObject("claude-code", insightRecords, T0 + 60_000, "logs_a")]);
    await expect(rp.get({ kind: "agent", id: S, view: "timeline", sections: ["tools"] })).rejects.toThrow(/sections/);
    await expect(rp.insights({ ...W, sections: [] })).rejects.toThrow();
  });

  it("property: sections output is a subset of the full output with equal values (overall, rows, summary)", async () => {
    const rp = await readPath([logsObject("claude-code", insightRecords, T0 + 60_000, "logs_a")]);
    const all = [...INSIGHT_SECTIONS];
    const full = await rp.insights({ ...W, group_by: "session", row_insights: true, sections: all });
    const fullSummary = await rp.get({ kind: "agent", id: S, sections: all });
    if (fullSummary.view !== "summary" || fullSummary.session === null) throw new Error("summary expected");
    const fullSession = fullSummary.session;
    expect(full.overall.insights.tools?.length).toBeGreaterThan(0);
    await fc.assert(
      fc.property(sectionsArb, (sections) =>
        Promise.all([rp.insights({ ...W, group_by: "session", row_insights: true, sections }), rp.get({ kind: "agent", id: S, sections })]).then(([part, summary]) => {
          const keys = keysOf(sections);
          expect(Object.keys(part.overall.insights).toSorted()).toEqual(keys);
          expect(part.overall.insights).toEqual(pick(full.overall.insights, keys));
          expect({ ...part, overall: { ...part.overall, insights: {} }, rows: part.rows.map((r) => ({ ...r, insights: {} })) }).toEqual({
            ...full,
            overall: { ...full.overall, insights: {} },
            rows: full.rows.map((r) => ({ ...r, insights: {} })),
          });
          part.rows.forEach((r, i) => {
            expect(r.insights).toEqual(pick(full.rows[i]?.insights ?? {}, keys));
          });
          if (summary.view !== "summary" || summary.session === null) throw new Error("summary expected");
          expect(summary.session.insights).toEqual(pick(fullSession.insights, keys));
          expect({ ...summary.session, insights: {} }).toEqual({ ...fullSession, insights: {} });
        }),
      ),
      { numRuns: 30 },
    );
  });

  it("the tool descriptions name the new parameters", () => {
    expect(MCP_TOOLS.telemetry_search.description).toMatch(/fields/);
    expect(MCP_TOOLS.telemetry_search.description).toMatch(/verbose/);
    expect(MCP_TOOLS.agent_insights.description).toMatch(/sections/);
    expect(MCP_TOOLS.telemetry_get.description).toMatch(/sections/);
    expect(MCP_TOOLS.agent_outcomes.description).toMatch(/fields/);
  });
});
