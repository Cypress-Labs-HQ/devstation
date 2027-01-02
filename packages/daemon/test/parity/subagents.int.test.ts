/**
 * M9's ClickHouse-only answers (ch-subagents.ts) on a hand-written fixture, against hand-computed
 * expectations (no index to compare with): agent_insights `subagent_runs`, `rejections`,
 * `context_overhead` (whole window, narrower windows, repo and session filters), telemetry_get
 * view=subagents (runs, their PR, paging), and the turns' `subagent_cost_usd` / `subagent_runs`.
 * Routing: these answers come from ClickHouse whatever the flags, and are refused, with what to do,
 * when ClickHouse is off. Property: view=subagents paging returns each run once, every page under the cap.
 */
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { BadRequestError, ConfigSchema, MIN_RESPONSE_CAP_BYTES, hourPartition, type PrOutcome, type SessionLinks, type TelemetryGetOutput } from "@devstation/contracts";
import { Queries, ReadBackends } from "@devstation/read-path";
import { DAY, MIN, NOW, T0, type Archive, type ArchiveObject } from "./archive.ts";
import { ParityHarness, type Loaded, type OutcomeObjects } from "./harness.ts";

const RUNS = Number(process.env.PARITY_RUNS ?? "25");

let h: ParityHarness;
beforeAll(async () => {
  h = await ParityHarness.start();
}, 300_000);
afterAll(async () => {
  await h.stop();
}, 120_000);

type Attr = string | number;
interface Rec {
  at: number;
  body: string;
  attrs: Record<string, Attr>;
}
interface FixtureSession {
  tool: "claude-code" | "codex";
  id: string;
  repo: string;
  worktree: string;
  recs: Rec[];
}

const kv = (a: Record<string, Attr>): { key: string; value: Record<string, unknown> }[] =>
  Object.entries(a).map(([key, v]) => ({ key, value: typeof v === "number" ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : { stringValue: v } }));

/** OTLP log objects, one per session and hour (the index's partitioning). */
function archiveOf(sessions: readonly FixtureSession[]): Archive {
  const objects: ArchiveObject[] = [];
  const locations: Archive["locations"] = {};
  let n = 0;
  for (const s of sessions) {
    locations[`${s.tool}/${s.id}`] = { repo: s.repo, worktree: s.worktree, branch: "main" };
    const byHour = new Map<string, Rec[]>();
    for (const r of s.recs) {
      const k = hourPartition(new Date(r.at));
      byHour.set(k, [...(byHour.get(k) ?? []), r]);
    }
    for (const [hour, recs] of byHour) {
      const resource = { attributes: kv({ "service.name": s.tool === "codex" ? "codex_exec" : "claude-code", "devstation.tool": s.tool, "devstation.kind": "agent", "devstation.repo": s.repo, "devstation.worktree": s.worktree }) };
      const logRecords = recs
        .toSorted((a, b) => a.at - b.at)
        .map((r, j) => ({ timeUnixNano: `${BigInt(r.at) * 1_000_000n}`, traceId: (n + 1).toString(16).padStart(32, "0"), body: { stringValue: r.body }, attributes: kv({ ...r.attrs, "event.sequence": j }) }));
      const json = { resourceLogs: [{ resource, scopeLogs: [{ scope: { name: "synthetic" }, logRecords }] }] };
      objects.push({ key: `agent/${s.tool}/logs/${hour}/logs_${(n++).toString(16).padStart(4, "0")}.json.gz`, body: zlib.gzipSync(JSON.stringify(json)) });
    }
  }
  return { objects: objects.toSorted((a, b) => a.key.localeCompare(b.key)), locations, sessions: sessions.length };
}

const claude = (sid: string) => (at: number, name: string, attrs: Record<string, Attr>): Rec => ({ at, body: `claude_code.${name}`, attrs: { "session.id": sid, "event.name": name, ...attrs } });
const req = (qs: string, input: number, cr: number, cw: number, cost: number): Record<string, Attr> => ({
  model: "claude-opus-5-5",
  query_source: qs,
  input_tokens: input,
  output_tokens: 10,
  cache_read_tokens: cr,
  cache_creation_tokens: cw,
  cost_usd: cost,
});

const S1 = "c0ffee00-0000-4000-8000-00000000a001";
const S2 = "c0ffee00-0000-4000-8000-00000000a002";
const S3 = "019b0000-0000-7000-8000-00000000a003";
const B = T0 + 2 * DAY;
const B2 = B + 2 * DAY;
const P1 = "p-0001";
const P2 = "p-0002";

function fixture(): FixtureSession[] {
  const c1 = claude(S1);
  const c2 = claude(S2);
  return [
    {
      tool: "claude-code",
      id: S1,
      repo: "alpha",
      worktree: "wt-1",
      recs: [
        c1(B, "user_prompt", { "prompt.id": P1, prompt_length: 5 }),
        c1(B + 1000, "api_request", { "prompt.id": P1, ...req("repl_main_thread", 100, 1000, 500, 0.01) }),
        // Subagent a1 (Explore): a side query before its first agent:* request, two tools (one failed), its completion.
        c1(B + 1500, "api_request", { "prompt.id": P1, agent_id: "a1", ...req("agent_summary", 10, 0, 0, 0.005) }),
        c1(B + 2000, "api_request", { "prompt.id": P1, agent_id: "a1", ...req("agent:builtin:Explore", 50, 2000, 300, 0.02) }),
        c1(B + 3000, "tool_result", { "prompt.id": P1, agent_id: "a1", tool_name: "Read", success: "true", duration_ms: 5 }),
        c1(B + 4000, "tool_result", { "prompt.id": P1, agent_id: "a1", tool_name: "Bash", success: "false", duration_ms: 5 }),
        c1(B + 6000, "subagent_completed", { "prompt.id": P1, agent_id: "a1", agent_type: "Explore", duration_ms: 4000, total_tokens: 2400, total_tool_uses: 2 }),
        // Subagent a2 (custom): no completion, an API error.
        c1(B + 7000, "api_request", { "prompt.id": P1, agent_id: "a2", ...req("agent:custom", 20, 100, 0, 0.001) }),
        c1(B + 8000, "api_error", { "prompt.id": P1, agent_id: "a2", error: "overloaded" }),
        // Rejections: a hook 5 ms before (matched), config (Bash: class; Edit: no rule), a subagent's hook
        // rejection with no hook of its own, a hook 15 s before (too far).
        c1(B + 9000, "hook_execution_complete", { hook_event: "PreToolUse", hook_name: "PreToolUse:Bash", num_blocking: 1, num_success: 0 }),
        c1(B + 9005, "tool_decision", { decision: "reject", source: "hook", tool_name: "Bash", tool_parameters: JSON.stringify({ full_command: "git push --force" }) }),
        c1(B + 10_000, "tool_decision", { decision: "reject", source: "config", tool_name: "Bash", tool_parameters: JSON.stringify({ full_command: "sleep 60" }) }),
        c1(B + 11_000, "tool_decision", { decision: "reject", source: "config", tool_name: "Edit" }),
        c1(B + 12_000, "tool_decision", { decision: "accept", source: "config", tool_name: "Edit" }),
        c1(B + 13_000, "tool_decision", { "prompt.id": P1, agent_id: "a2", decision: "reject", source: "hook", tool_name: "Write" }),
        c1(B + 30_000, "hook_execution_complete", { hook_event: "PreToolUse", hook_name: "PreToolUse:Edit", num_blocking: 1 }),
        c1(B + 31_000, "hook_execution_complete", { hook_event: "PreToolUse", hook_name: "PreToolUse:Read", num_blocking: 0 }),
        c1(B + 45_000, "tool_decision", { decision: "reject", source: "hook", tool_name: "Edit" }),
        // Subagent a3 (general-purpose), a day later in turn P2.
        c1(B + DAY - 1000, "user_prompt", { "prompt.id": P2, prompt_length: 5 }),
        c1(B + DAY, "api_request", { "prompt.id": P2, agent_id: "a3", ...req("agent:general-purpose", 0, 4000, 0, 0.003) }),
        c1(B + DAY + 1000, "tool_result", { "prompt.id": P2, agent_id: "a3", tool_name: "Read", success: "true" }),
        c1(B + DAY + 2000, "tool_result", { "prompt.id": P2, agent_id: "a3", tool_name: "Read", success: "true" }),
        c1(B + DAY + 3000, "tool_result", { "prompt.id": P2, agent_id: "a3", tool_name: "Grep", success: "true" }),
      ],
    },
    {
      tool: "claude-code",
      id: S2,
      repo: "beta",
      worktree: "wt-2",
      recs: [
        c2(B2, "api_request", { "prompt.id": "p-0003", ...req("repl_main_thread", 10, 0, 800, 0.002) }),
        // The same agent id as S1's first run: another session, another run.
        c2(B2 + 1000, "api_request", { "prompt.id": "p-0003", agent_id: "a1", ...req("agent:builtin:Explore", 5, 600, 0, 0.004) }),
        c2(B2 + 2000, "subagent_completed", { "prompt.id": "p-0003", agent_id: "a1", agent_type: "Explore" }),
        c2(B2 + 3000, "tool_decision", { decision: "reject", source: "config", tool_name: "Edit" }),
      ],
    },
    {
      tool: "codex",
      id: S3,
      repo: "gamma",
      worktree: "wt-3",
      recs: [
        { at: B2 + 4000, body: "codex.user_prompt", attrs: { "event.name": "codex.user_prompt", "conversation.id": S3, prompt_length: 3 } },
        { at: B2 + 5000, body: "codex.tool_decision", attrs: { "event.name": "codex.tool_decision", "conversation.id": S3, tool_name: "shell", decision: "denied", source: "user" } },
      ],
    },
  ];
}

const iso = (ms: number): string => new Date(ms).toISOString();
const PR: PrOutcome = {
  schema_version: 1,
  repo: "acme/alpha",
  number: 7,
  title: "PR 7",
  url: "https://github.com/acme/alpha/pull/7",
  state: "merged",
  created_at: iso(B + 20_000),
  merged_at: iso(B + 40_000),
  closed_at: iso(B + 40_000),
  head_branch: "feat/x",
  additions: 1,
  deletions: 0,
  commits: 1,
  fix_rounds: 0,
  ci: { runs: 0, failures: 0, pending: 0, conclusions: {}, first_run_passed: null },
  final: true,
  checked_at: iso(NOW - DAY),
};
const LINKS: SessionLinks = {
  schema_version: 1,
  tool: "claude-code",
  session_id: S1,
  links: [{ at: iso(B + 20_000), method: "hook", agent_id: null, kinds: ["commit", "push", "pr_create"], repo: "acme/alpha", branch: "feat/x", sha: null, pr: 7, pr_checked_at: iso(NOW - DAY) }],
  updated_at: iso(NOW - DAY),
};
const OUTCOMES: OutcomeObjects = { sessions: [LINKS], prs: [{ spelling: "acme/alpha", pr: PR }] };

/** Queries over the loaded stores with ClickHouse enabled or not, every flag on the index. */
function routed(l: Loaded, enabled: boolean): Queries {
  const config = ConfigSchema.parse({ clickhouse: { enabled } });
  const router = new ReadBackends({ config, log: l.log, available: true, parityLog: null });
  return new Queries({ store: l.store, clock: l.clock, config, log: l.log, backends: { router, clickhouse: l.clickhouse } });
}

const ALL = { from: iso(T0), to: iso(NOW) };

describe("ClickHouse-only answers on a fixture, against hand-computed values", () => {
  let l: Loaded;
  let q: Queries;
  beforeAll(async () => {
    l = await h.load(archiveOf(fixture()), NOW, undefined, OUTCOMES);
    q = routed(l, true);
  }, 120_000);

  it("subagent_runs: per type, the runs that started in the window", async () => {
    const a = await q.insights({ group_by: "tool", ...ALL, sections: ["subagent_runs"] });
    expect(a.overall.insights.subagent_runs).toEqual([
      // S1 a1: prompt 50+2000+300, 4,500 ms, 2 requests (0.02 + 0.005), tools Read and Bash (failed); S2 a1: prompt 605, 1,000 ms.
      { type: "Explore", runs: 2, completed: 2, failed: 0, p50_prompt_tokens: 605, cost_usd: 0.029, requests: 3, p50_duration_ms: 1000, tool_calls: 2, tool_failures: 1 },
      // S1 a2: no completion, an API error; 7,000 to 13,000 ms (its hook rejection).
      { type: "custom", runs: 1, completed: 0, failed: 1, p50_prompt_tokens: 120, cost_usd: 0.001, requests: 1, p50_duration_ms: 6000, tool_calls: 0, tool_failures: 0 },
      { type: "general-purpose", runs: 1, completed: 0, failed: 0, p50_prompt_tokens: 4000, cost_usd: 0.003, requests: 1, p50_duration_ms: 3000, tool_calls: 3, tool_failures: 0 },
    ]);
    // Only the index's default sections are absent: this call asked for one section only.
    expect(Object.keys(a.overall.insights)).toEqual(["subagent_runs"]);
    // A window holding only a3's start; a run is counted whole.
    const w = await q.insights({ group_by: "tool", from: iso(B + DAY - 1), to: iso(B + DAY), sections: ["subagent_runs"] });
    expect(w.overall.insights.subagent_runs?.map((r) => [r.type, r.runs, r.p50_duration_ms, r.tool_calls])).toEqual([["general-purpose", 1, 3000, 3]]);
    // Filters: repo beta is S2; session S1; tool codex has none.
    const beta = await q.insights({ group_by: "tool", ...ALL, repo: "beta", sections: ["subagent_runs"] });
    expect(beta.overall.insights.subagent_runs?.map((r) => [r.type, r.runs, r.cost_usd])).toEqual([["Explore", 1, 0.004]]);
    const s1 = await q.insights({ group_by: "tool", ...ALL, session: S1, sections: ["subagent_runs"] });
    expect(s1.overall.insights.subagent_runs?.map((r) => [r.type, r.runs])).toEqual([["Explore", 1], ["custom", 1], ["general-purpose", 1]]);
    const codex = await q.insights({ group_by: "tool", ...ALL, tool: "codex", sections: ["subagent_runs"] });
    expect(codex.overall.insights.subagent_runs).toEqual([]);
  });

  it("rejections: by source, tool and rule (hook name, Bash class, or not reported)", async () => {
    const a = await q.insights({ group_by: "tool", ...ALL, sections: ["rejections"] });
    expect(a.overall.insights.rejections).toEqual([
      { source: "config", tool: "Edit", rule: "(not reported)", rejections: 2, sessions: 2, last_at: iso(B2 + 3000) },
      { source: "config", tool: "Bash", rule: "sleep-poll", rejections: 1, sessions: 1, last_at: iso(B + 10_000) },
      { source: "hook", tool: "Bash", rule: "PreToolUse:Bash", rejections: 1, sessions: 1, last_at: iso(B + 9005) },
      // 15 s after the last blocking hook: too far.
      { source: "hook", tool: "Edit", rule: "(unknown hook)", rejections: 1, sessions: 1, last_at: iso(B + 45_000) },
      // A subagent's: the main thread's hook is not its own.
      { source: "hook", tool: "Write", rule: "(unknown hook)", rejections: 1, sessions: 1, last_at: iso(B + 13_000) },
      { source: "user", tool: "shell", rule: "(not reported)", rejections: 1, sessions: 1, last_at: iso(B2 + 5000) },
    ]);
    const codex = await q.insights({ group_by: "tool", ...ALL, tool: "codex", sections: ["rejections"] });
    expect(codex.overall.insights.rejections?.map((r) => [r.source, r.tool])).toEqual([["user", "shell"]]);
    const beta = await q.insights({ group_by: "tool", ...ALL, repo: "beta", sections: ["rejections"] });
    expect(beta.overall.insights.rejections).toEqual([{ source: "config", tool: "Edit", rule: "(not reported)", rejections: 1, sessions: 1, last_at: iso(B2 + 3000) }]);
    // The hook 5 ms before a rejection at the window's start is still found.
    const edge = await q.insights({ group_by: "tool", from: iso(B + 9005), to: iso(B + 9005), sections: ["rejections"] });
    expect(edge.overall.insights.rejections?.map((r) => r.rule)).toEqual(["PreToolUse:Bash"]);
  });

  it("context_overhead: each context's first cached prefix, by day and kind", async () => {
    const a = await q.insights({ group_by: "tool", ...ALL, sections: ["context_overhead"] });
    // Prefixes: S1 main 1,500; a1 2,300 (its first agent:* request, not the side query); a2 100; a3 4,000; S2 main 800; S2 a1 600.
    expect(a.overall.insights.context_overhead).toEqual({
      contexts: 6,
      p50_tokens: 800,
      p90_tokens: 4000,
      by_day: [
        { day: "2026-11-04", kind: "main", contexts: 1, p50_tokens: 1500, p90_tokens: 1500 },
        { day: "2026-11-04", kind: "subagent:Explore", contexts: 1, p50_tokens: 2300, p90_tokens: 2300 },
        { day: "2026-11-04", kind: "subagent:custom", contexts: 1, p50_tokens: 100, p90_tokens: 100 },
        { day: "2026-11-05", kind: "subagent:general-purpose", contexts: 1, p50_tokens: 4000, p90_tokens: 4000 },
        { day: "2026-11-06", kind: "main", contexts: 1, p50_tokens: 800, p90_tokens: 800 },
        { day: "2026-11-06", kind: "subagent:Explore", contexts: 1, p50_tokens: 600, p90_tokens: 600 },
      ],
    });
    const wt = await q.insights({ group_by: "tool", ...ALL, worktree: "wt-2", sections: ["context_overhead"] });
    expect(wt.overall.insights.context_overhead).toMatchObject({ contexts: 2, p50_tokens: 600, p90_tokens: 800 });
  });

  it("with the index's sections: those come from ClickHouse too, the same as the index's", async () => {
    const both = await q.insights({ group_by: "session", ...ALL, sections: ["subagents", "rejections"] });
    const index = await l.index.insights({ group_by: "session", ...ALL, sections: ["subagents"] });
    expect(both.overall.insights.subagents).toEqual(index.overall.insights.subagents);
    expect(both.rows.map((r) => [r.key, r.totals.cost_usd, r.tool_rejections])).toEqual(index.rows.map((r) => [r.key, r.totals.cost_usd, r.tool_rejections]));
    expect(both.overall.insights.rejections?.length).toBe(6);
  });

  it("telemetry_get view=subagents: the session's runs in start order, with the PR of their parent turn", async () => {
    const out = await q.get({ kind: "agent", id: S1, view: "subagents" });
    expect(out).toEqual({
      view: "subagents",
      kind: "agent",
      id: S1,
      run_count: 3,
      runs: [
        {
          agent_id: "a1",
          type: "Explore",
          turn_id: P1,
          started_at: iso(B + 1500),
          duration_ms: 4500,
          prompt_tokens: 2350,
          cost_usd: 0.025,
          requests: 2,
          tool_calls: 2,
          top_tools: [{ tool: "Bash", calls: 1 }, { tool: "Read", calls: 1 }],
          failures: 1,
          outcome: "completed",
          pr: 7,
        },
        { agent_id: "a2", type: "custom", turn_id: P1, started_at: iso(B + 7000), duration_ms: 6000, prompt_tokens: 120, cost_usd: 0.001, requests: 1, tool_calls: 0, top_tools: [], failures: 1, outcome: "errored", pr: 7 },
        {
          agent_id: "a3",
          type: "general-purpose",
          turn_id: P2,
          started_at: iso(B + DAY),
          duration_ms: 3000,
          prompt_tokens: 4000,
          cost_usd: 0.003,
          requests: 1,
          tool_calls: 3,
          top_tools: [{ tool: "Read", calls: 2 }, { tool: "Grep", calls: 1 }],
          failures: 0,
          outcome: "no_completion",
          // P2 started after the session's only link.
          pr: null,
        },
      ],
      next_cursor: null,
    });
    const codex = await q.get({ kind: "agent", id: S3, view: "subagents" });
    expect(codex).toMatchObject({ view: "subagents", run_count: 0, runs: [], next_cursor: null });
    await expect(q.get({ kind: "agent", id: "c0ffee00-0000-4000-8000-0000000fffff", view: "subagents" })).rejects.toThrow(/no agent session/);
    await expect(q.get({ kind: "agent", id: S1, view: "subagents", cursor: "bm9wZQ" })).rejects.toThrow(BadRequestError);
  });

  it("turns carry subagent_cost_usd and subagent_runs on ClickHouse (and not from the index)", async () => {
    const out = await l.clickhouse.get({ kind: "agent", id: S1, view: "turns" });
    if (out.view !== "turns") throw new Error("expected turns");
    const byId = new Map(out.turns.map((t) => [t.turn_id, [t.subagent_cost_usd, t.subagent_runs]]));
    expect(byId.get(P1)).toEqual([0.026, 2]);
    expect(byId.get(P2)).toEqual([0.003, 1]);
    const summary = await l.clickhouse.get({ kind: "agent", id: S1 });
    if (summary.view !== "summary" || summary.session === null) throw new Error("expected a summary");
    expect(summary.session.turns.top.find((t) => t.turn_id === P1)).toMatchObject({ subagent_cost_usd: 0.026, subagent_runs: 2 });
    const index = await l.index.get({ kind: "agent", id: S1, view: "turns" });
    if (index.view !== "turns") throw new Error("expected turns");
    expect(index.turns.some((t) => "subagent_runs" in t)).toBe(false);
    // Shadow compares them equal (the fields are left out).
    expect(l.diff("telemetry_get", index, out)).toEqual([]);
    expect(l.diff("telemetry_get", await l.index.get({ kind: "agent", id: S1 }), summary)).toEqual([]);
  });

  it("with ClickHouse off: refused, saying what to do", async () => {
    const off = routed(l, false);
    await expect(off.insights({ group_by: "tool", ...ALL, sections: ["rejections", "cost"] })).rejects.toThrow(/answered by ClickHouse only \(clickhouse\.enabled is false in config\.json\).*ask without them/);
    await expect(off.get({ kind: "agent", id: S1, view: "subagents" })).rejects.toThrow(/view=subagents is answered by ClickHouse only/);
    await expect(l.index.insights({ group_by: "tool", ...ALL, sections: ["context_overhead"] })).rejects.toThrow(BadRequestError);
    await expect(l.index.get({ kind: "agent", id: S1, view: "subagents" })).rejects.toThrow(BadRequestError);
    // The index's sections alone still come from the index.
    const plain = await off.insights({ group_by: "tool", ...ALL, sections: ["cost"] });
    expect(plain.overall.insights.cost_split).toBeDefined();
  });

  it("under the minimum cap the new lists give way, and the answer fits", async () => {
    const a = await q.insights({ group_by: "session", ...ALL, sections: ["subagent_runs", "rejections", "context_overhead"], row_insights: true }, MIN_RESPONSE_CAP_BYTES);
    expect(Buffer.byteLength(JSON.stringify(a))).toBeLessThanOrEqual(MIN_RESPONSE_CAP_BYTES);
  });
});

// ---------------------------------------------------------------- paging property

const runArb = fc.record({
  offMs: fc.oneof(fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 3 * DAY })),
  records: fc.integer({ min: 1, max: 3 }),
  tools: fc.integer({ min: 0, max: 4 }),
  completed: fc.boolean(),
});
/** Up to 70 runs: past one page of SUBAGENTS_PAGE (50) at the largest cap. */
const runsArb = fc.integer({ min: 0, max: 70 }).chain((n) => fc.array(runArb, { minLength: n, maxLength: n }));

describe("view=subagents paging", () => {
  it("property: every run once, in (start, agent id) order, every page under the cap", async () => {
    let paged = 0;
    await fc.assert(
      fc.property(runsArb, fc.constantFrom(MIN_RESPONSE_CAP_BYTES, 2_000, 4_000, 64 * 1024), async (runs, cap) => {
        const c = claude(S1);
        const recs: Rec[] = [c(B - MIN, "user_prompt", { "prompt.id": P1 })];
        runs.forEach((r, i) => {
          const aid = `agent-${(i * 7919) % 1000}-${i}`;
          const t = B + r.offMs;
          for (let k = 0; k < r.records; k++) recs.push(c(t + k * 10, "api_request", { "prompt.id": P1, agent_id: aid, ...req("agent:builtin:Explore", 1, 2, 3, 0.001) }));
          for (let k = 0; k < r.tools; k++) recs.push(c(t + 5 + k, "tool_result", { "prompt.id": P1, agent_id: aid, tool_name: `Tool${k}-${"x".repeat(40)}`, success: "true" }));
          if (r.completed) recs.push(c(t + 100, "subagent_completed", { "prompt.id": P1, agent_id: aid, agent_type: "Explore" }));
        });
        const l = await h.load(archiveOf([{ tool: "claude-code", id: S1, repo: "alpha", worktree: "wt-1", recs }]), NOW);
        const seen: string[] = [];
        const starts: [number, string][] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 200; page++) {
          const out: TelemetryGetOutput = await l.clickhouse.get({ kind: "agent", id: S1, view: "subagents", ...(cursor === undefined ? {} : { cursor }) }, cap);
          expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(cap);
          if (out.view !== "subagents") throw new Error("expected subagents");
          expect(out.run_count).toBe(runs.length);
          for (const r of out.runs) {
            seen.push(r.agent_id);
            starts.push([Date.parse(r.started_at), r.agent_id]);
          }
          if (out.next_cursor === null) break;
          paged += 1;
          cursor = out.next_cursor;
        }
        // Each run once (a run too big for the cap alone is skipped, not repeated: none here).
        expect(seen.toSorted()).toEqual(runs.map((_, i) => `agent-${(i * 7919) % 1000}-${i}`).toSorted());
        expect(starts).toEqual(starts.toSorted((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
      }),
      { numRuns: RUNS },
    );
    expect(paged).toBeGreaterThan(0);
  }, 1_200_000);
});
