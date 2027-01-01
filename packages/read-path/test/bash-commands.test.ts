/**
 * agent_insights `bash_commands`: Claude Code Bash calls by command class (bash-class.ts), from the
 * index's per-hour aggregates. Synthetic `tool_result` / `tool_decision` records shaped like the
 * fixtures' (OTEL_LOG_TOOL_DETAILS=1: `tool_parameters` = JSON with `bash_command` and `full_command`).
 * Only class names and numbers leave the read path, never command text.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { AgentInsightsOutputSchema, CHECKPOINT_KEY, ConfigSchema, INDEX_FORMAT_VERSION, type BashCommandRow } from "@devstation/contracts";
import { bashCommandClass } from "../src/bash-class.ts";
import { createReadPathModule } from "../src/module.ts";
import { IndexOutdatedError } from "../src/store-json.ts";
import { FixedClock, bashResult, claudeEvent, claudeRequest, logsObject, makeDeps, memStore, putAll, type SynthLog, ALL_SECTIONS, full } from "./helpers.ts";

type Obj = { key: string; body: Uint8Array };
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-18T22:00:00Z");
const NOW = T0 + 4 * HOUR;
const S = "99999999-0000-4000-8000-000000000001";
const S2 = "99999999-0000-4000-8000-000000000002";
const X = "019b3000-0000-7000-8000-000000000009";
const iso = (t: number): string => new Date(t).toISOString();

async function readPath(objs: readonly Obj[]) {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  await putAll(store, objs);
  const rp = createReadPathModule(makeDeps(store, clock, ConfigSchema.parse({})), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return { rp, store };
}

const COMMANDS = {
  gate: "cd /Users/someone/private-repo && pnpm test",
  sleep: "sleep 30",
  cat: "cat /Users/someone/secret-notes.txt",
  catProgram: "cat package.json",
  watch: "gh run watch 4242 --exit-status",
  curl: "curl -s https://internal.example/health",
  push: "git push -u origin feat/hidden-branch",
} as const;

const records: SynthLog[] = [
  claudeRequest(S, T0),
  bashResult(S, T0 + 1, { command: COMMANDS.gate, ms: 60_000, outBytes: 1000 }),
  bashResult(S, T0 + 2, { command: COMMANDS.gate, ms: 120_500, ok: false, outBytes: 3000 }),
  bashResult(S, T0 + 3, { command: COMMANDS.sleep, ms: 30_000, agentId: "agent-1" }),
  bashResult(S, T0 + 4, { command: COMMANDS.cat, ms: 10, outBytes: 100 }),
  bashResult(S, T0 + 5, { command: COMMANDS.catProgram, ms: 20, programOnly: true }),
  bashResult(S, T0 + 6, { command: null, ms: 5 }),
  bashResult(S, T0 + 7, { command: COMMANDS.watch, ms: 600_400 }),
  bashResult(S, T0 + 8, { command: COMMANDS.curl, ms: 118_400 }),
  bashResult(S, T0 + 9, { command: COMMANDS.push, ms: 0, event: "tool_decision", decision: "reject" }),
  claudeEvent(S, T0 + 10, "tool_result", { tool_name: "Read", success: "true", duration_ms: 5_000_000 }),
];
const codex: SynthLog[] = [{ at: T0 + 20, attrs: { "conversation.id": X, "event.name": "codex.tool_result", tool_name: "exec_command", call_id: "call_1", success: "true", duration_ms: 900 } }];
const objs = [logsObject("claude-code", records, T0 + 60_000, "logs_a"), logsObject("codex", codex, T0 + 60_000, "logs_b")];
const from = iso(T0 - 1000);

describe("agent_insights bash_commands", () => {
  it("one row per command class, longest total time first, with failures, shares, percentiles, limit hits, subagent calls and mean result bytes", async () => {
    const { rp } = await readPath(objs);
    const out = AgentInsightsOutputSchema.parse(await rp.insights({ sections: ALL_SECTIONS, from }));
    const rows = full(out.overall.insights).bash_commands;
    expect(rows.map((r) => [r.class, r.calls, r.total_ms])).toEqual([
      ["ci-watch", 1, 600_400],
      ["full-gate", 2, 180_500],
      ["http", 1, 118_400],
      ["sleep-poll", 1, 30_000],
      ["read-search", 2, 30],
      ["(unrecorded)", 1, 5],
      ["git-commit-push", 0, 0],
    ]);
    const bashMs = 600_400 + 180_500 + 118_400 + 30_000 + 30 + 5;
    const gate = rows.find((r) => r.class === "full-gate");
    expect(gate).toMatchObject({ failures: 1, failure_rate: 0.5, max_ms: 120_500, limit_hits: 1, subagent_calls: 0, mean_result_bytes: 2000, rejections: 0 });
    expect(gate?.share_of_bash_ms).toBe(Math.round((180_500 / bashMs) * 1e4) / 1e4);
    expect(gate?.p50_ms).toBeGreaterThanOrEqual(60_000);
    expect(gate?.p50_ms).toBeLessThanOrEqual(66_000);
    expect(gate?.p90_ms).toBeGreaterThanOrEqual(108_450);
    expect(gate?.p90_ms).toBeLessThanOrEqual(120_500);
    // 600_400 is within 1.5 s of the 600 s limit; 118_400 is 1.6 s short of 120 s.
    expect(rows.find((r) => r.class === "ci-watch")).toMatchObject({ limit_hits: 1, max_ms: 600_400, mean_result_bytes: null });
    expect(rows.find((r) => r.class === "http")).toMatchObject({ limit_hits: 0 });
    expect(rows.find((r) => r.class === "sleep-poll")).toMatchObject({ subagent_calls: 1, failure_rate: 0 });
    expect(rows.find((r) => r.class === "read-search")).toMatchObject({ mean_result_bytes: 100 });
    expect(rows.find((r) => r.class === "git-commit-push")).toMatchObject({ rejections: 1, failure_rate: null, share_of_bash_ms: 0, p50_ms: null, max_ms: 0 });
    // The Bash tool row and the class rows count the same calls and time.
    const bashTool = full(out.overall.insights).tools.find((t) => t.name === "Bash");
    expect(bashTool).toMatchObject({ calls: rows.reduce((n, r) => n + r.calls, 0), total_ms: bashMs });
  });

  it("no command text in the output: only class names and numbers", async () => {
    const { rp } = await readPath(objs);
    const insights = JSON.stringify(await rp.insights({ sections: ALL_SECTIONS, from, group_by: "session", row_insights: true }));
    const summary = JSON.stringify(await rp.get({ kind: "agent", id: S, sections: ALL_SECTIONS }));
    for (const text of [...Object.values(COMMANDS), "private-repo", "secret-notes", "hidden-branch", "internal.example", "pnpm test", "4242"]) {
      expect(insights).not.toContain(text);
      expect(summary).not.toContain(text);
    }
  });

  it("the window and the filters insights applies: tool, session, group rows", async () => {
    const other = logsObject("claude-code", [claudeRequest(S2, T0 + HOUR), bashResult(S2, T0 + HOUR + 1, { command: "pnpm install", ms: 4000 })], T0 + HOUR + 60_000, "logs_c");
    const { rp } = await readPath([...objs, other]);
    expect(full((await rp.insights({ sections: ALL_SECTIONS, from, tool: "codex" })).overall.insights).bash_commands).toEqual([]);
    const onlyS2 = full((await rp.insights({ sections: ALL_SECTIONS, from, session: S2 })).overall.insights).bash_commands;
    expect(onlyS2.map((r) => [r.class, r.calls, r.share_of_bash_ms])).toEqual([["install", 1, 1]]);
    // A window that ends before S2's call leaves it out.
    const early = full((await rp.insights({ sections: ALL_SECTIONS, from, to: iso(T0 + HOUR - 1) })).overall.insights).bash_commands;
    expect(early.some((r) => r.class === "install")).toBe(false);
    const bySession = await rp.insights({ sections: ALL_SECTIONS, from, group_by: "session", row_insights: true });
    expect(bySession.rows.find((r) => r.key === S2)?.insights?.bash_commands?.map((r) => r.class)).toEqual(["install"]);
    expect(bySession.rows.find((r) => r.key === S)?.insights?.bash_commands?.some((r) => r.class === "install")).toBe(false);
  });

  it("property: per class, the rows equal the Bash records in the window; rows add up to the Bash tool row; a rebuild gives the same", async () => {
    const pool = ["pnpm test", "npx vitest run a.test.ts", "sleep 10", "gh run watch", "cat a", "git push", "echo hi", "docker ps", "pnpm install", null] as const;
    const callArb = fc.record({
      command: fc.constantFrom(...pool),
      offset: fc.integer({ min: 0, max: 3 * HOUR - 1 }),
      ms: fc.oneof(fc.integer({ min: 0, max: 700_000 }), fc.constantFrom(118_500, 120_000, 121_500, 121_501, 180_000, 300_000, 598_499, 600_000)),
      ok: fc.boolean(),
      sub: fc.boolean(),
      out: fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: undefined }),
    });
    const windowArb = fc.tuple(fc.integer({ min: 0, max: 3 * HOUR }), fc.integer({ min: 0, max: 3 * HOUR })).map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as const);
    await fc.assert(
      fc.property(fc.array(callArb, { minLength: 1, maxLength: 30 }), windowArb, async (calls, [lo, hi]) => {
        const recs = calls.map((c, i) =>
          bashResult(S, T0 + c.offset, { command: c.command, ms: c.ms, ok: c.ok, ...(c.sub ? { agentId: `a${i}` } : {}), ...(c.out === undefined ? {} : { outBytes: c.out }) }),
        );
        const half = Math.ceil(recs.length / 2);
        const { rp } = await readPath([
          logsObject("claude-code", [claudeRequest(S, T0), ...recs.slice(0, half)], T0 + 60_000, "logs_a"),
          logsObject("claude-code", recs.slice(half), T0 + 2 * HOUR, "logs_b"),
        ]);
        const w = { from: iso(T0 + lo), to: iso(T0 + hi) };
        const got = full((await rp.insights({ ...w, sections: ALL_SECTIONS })).overall.insights);
        const inWindow = calls.filter((c) => c.offset >= lo && c.offset <= hi);
        const expected = new Map<string, Partial<BashCommandRow>>();
        for (const c of inWindow) {
          const cls = c.command === null ? "(unrecorded)" : bashCommandClass(c.command);
          const p = expected.get(cls) ?? { calls: 0, failures: 0, total_ms: 0, max_ms: 0, limit_hits: 0, subagent_calls: 0 };
          expected.set(cls, {
            calls: (p.calls ?? 0) + 1,
            failures: (p.failures ?? 0) + (c.ok ? 0 : 1),
            total_ms: (p.total_ms ?? 0) + c.ms,
            max_ms: Math.max(p.max_ms ?? 0, c.ms),
            limit_hits: (p.limit_hits ?? 0) + ([120_000, 180_000, 300_000, 600_000].some((l) => Math.abs(c.ms - l) <= 1500) ? 1 : 0),
            subagent_calls: (p.subagent_calls ?? 0) + (c.sub ? 1 : 0),
          });
        }
        const rows = got.bash_commands;
        expect(new Map(rows.map((r) => [r.class, { calls: r.calls, failures: r.failures, total_ms: r.total_ms, max_ms: r.max_ms, limit_hits: r.limit_hits, subagent_calls: r.subagent_calls }]))).toEqual(expected);
        for (let i = 1; i < rows.length; i += 1) expect(rows[i - 1]?.total_ms ?? 0).toBeGreaterThanOrEqual(rows[i]?.total_ms ?? 0);
        const bash = got.tools.find((t) => t.name === "Bash");
        expect(rows.reduce((n, r) => n + r.calls, 0)).toBe(bash?.calls ?? 0);
        expect(rows.reduce((n, r) => n + r.total_ms, 0)).toBe(bash?.total_ms ?? 0);
        await rp.rebuildIndex();
        expect(full((await rp.insights({ ...w, sections: ALL_SECTIONS })).overall.insights).bash_commands).toEqual(rows);
      }),
      { numRuns: 30 },
    );
  });

  it(`an index written by format 3 (before bash classes) is outdated until rebuilt; the format is now ${INDEX_FORMAT_VERSION}`, async () => {
    expect(INDEX_FORMAT_VERSION).toBe(4);
    const { rp, store } = await readPath(objs);
    const summaryKey = (await store.list("index/agent/"))[0]?.key ?? "";
    await store.put(CHECKPOINT_KEY, JSON.stringify({ schema_version: 3, updated_at: iso(T0), prefixes: {} }));
    await store.put(summaryKey, JSON.stringify({ schema_version: 3 }));
    expect((await rp.indexOnce()).objects_read).toBe(0);
    await expect(rp.insights({ sections: ALL_SECTIONS, from })).rejects.toBeInstanceOf(IndexOutdatedError);
    await rp.rebuildIndex();
    expect(full((await rp.insights({ sections: ALL_SECTIONS, from })).overall.insights).bash_commands.map((r) => r.class)).toContain("full-gate");
  });
});
