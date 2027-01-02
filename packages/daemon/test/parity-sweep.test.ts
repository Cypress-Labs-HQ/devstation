/**
 * `devstation clickhouse parity`: the input plan (deterministic, valid, broad), the report (counts,
 * percentiles, differed cases shown by input and diff paths only) and the runner over fake backends
 * (cursors followed, verdicts, errors, the M7 late-span tolerance, page caps). No live data.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  AgentOutcomesInputSchema,
  BadRequestError,
  NotFoundError,
  OutcomeFieldSchema,
  SpendGroupBySchema,
  TelemetryGetInputSchema,
  TelemetryListInputSchema,
  TelemetrySearchInputSchema,
  TokenSpendInputSchema,
  type AgentOutcomesInput,
  type AgentOutcomesOutput,
  type BackendTool,
  type TelemetryGetInput,
  type TelemetryGetOutput,
  type TelemetryListInput,
  type TelemetryListOutput,
  type TelemetrySearchInput,
  type TelemetrySearchOutput,
  type TokenSpendInput,
  type TokenSpendOutput,
} from "@devstation/contracts";
import { FOLLOW_SESSIONS, PIN_LAG_MS, SWEEP_TOOLS, getSessions, parseTools, planSweep, prng, type SweepCase, type SweepFacts, type SweepSession } from "../src/parity-sweep.ts";
import { formatReport, percentile, summarize, sweepReport, type CaseResult } from "../src/parity-report.ts";
import { runSweep, spanKey, type SweepSide } from "../src/parity-run.ts";

const NOW = Date.parse("2027-01-01T18:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const sessionArb: fc.Arbitrary<SweepSession> = fc.record({
  tool: fc.constantFrom("claude-code" as const, "codex" as const),
  id: fc.uuid(),
  size: fc.nat({ max: 20_000 }),
  repo: fc.option(fc.constantFrom("alpha", "beta", "gamma", "delta"), { nil: null }),
  worktree: fc.option(fc.constantFrom("alpha-1", "beta-fix", "main", "x"), { nil: null }),
});
const factsArb: fc.Arbitrary<SweepFacts> = fc.record({
  now: fc.integer({ min: Date.parse("2026-06-01T00:00:00Z"), max: Date.parse("2028-01-01T00:00:00Z") }),
  sessions: fc.uniqueArray(sessionArb, { maxLength: 80, selector: (s) => `${s.tool}/${s.id}` }),
  toolNames: fc.uniqueArray(fc.stringMatching(/^[A-Za-z_]{1,12}$/), { maxLength: 20 }),
  models: fc.uniqueArray(fc.stringMatching(/^[a-z0-9.-]{1,20}$/), { maxLength: 8 }),
  services: fc.uniqueArray(fc.constantFrom("claude-code", "codex_exec", "codex-app-server"), { maxLength: 3 }),
  outcomeRepos: fc.uniqueArray(fc.constantFrom("acme/alpha", "Acme/Alpha", "old-org/alpha", "acme/beta"), { maxLength: 4 }),
});

/** Facts like the live ones: many Claude sessions, a few Codex, a few repos and worktrees. */
function liveLike(): SweepFacts {
  const sessions: SweepSession[] = [];
  for (let i = 0; i < 120; i++) sessions.push({ tool: "claude-code", id: `c-${i}`, size: (i * 37) % 3_000, repo: ["alpha", "beta", null][i % 3] ?? null, worktree: ["alpha-1", "beta-fix", "main", null][i % 4] ?? null });
  for (let i = 0; i < 6; i++) sessions.push({ tool: "codex", id: `x-${i}`, size: 50 * i, repo: "alpha", worktree: null });
  sessions.push({ tool: "claude-code", id: "c-largest", size: 90_000, repo: "alpha", worktree: "main" });
  return { now: NOW, sessions, toolNames: ["Bash", "Read", "Edit", "Agent", "Monitor", "exec"], models: ["m-1", "m-2"], services: ["claude-code", "codex_exec"], outcomeRepos: ["acme/alpha", "Old-Org/alpha", "acme/beta"] };
}

const SCHEMAS = {
  token_spend: TokenSpendInputSchema,
  telemetry_list: TelemetryListInputSchema,
  telemetry_get: TelemetryGetInputSchema,
  telemetry_search: TelemetrySearchInputSchema,
  agent_outcomes: AgentOutcomesInputSchema,
} as const;
const windowOf = (c: SweepCase): { from: number; to: number } | null => {
  const i = c.input as { from?: string; to?: string };
  return i.from === undefined || i.to === undefined ? null : { from: Date.parse(i.from), to: Date.parse(i.to) };
};

describe("planSweep", () => {
  it("property: the same facts and seed give the same plan; every input validates against its tool's schema and names its window", async () => {
    await fc.assert(
      fc.property(factsArb, fc.integer(), (f, seed) => {
        const plan = planSweep(f, seed);
        expect(planSweep(f, seed)).toEqual(plan);
        for (const c of plan) {
          expect(() => SCHEMAS[c.tool].parse(c.input), `${c.tool} ${JSON.stringify(c.input)}`).not.toThrow();
          const w = windowOf(c);
          if (c.tool === "telemetry_get") expect(w).toBeNull();
          else {
            expect(w, c.label).not.toBeNull();
            if (w !== null) expect(w.from <= w.to && w.to <= f.now, c.label).toBe(true);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it("property: --tools keeps exactly the tools named", async () => {
    await fc.assert(
      fc.property(factsArb, fc.integer(), fc.subarray([...SWEEP_TOOLS], { minLength: 1 }), (f, seed, tools) => {
        const plan = planSweep(f, seed, tools);
        expect(new Set(plan.map((c) => c.tool))).toEqual(new Set(tools.filter((t) => planSweep(f, seed).some((c) => c.tool === t))));
        expect(plan).toEqual(planSweep(f, seed).filter((c) => tools.includes(c.tool)));
      }),
      { numRuns: 50 },
    );
  });

  it("covers the windows: 1 h, 24 h, 7 d and 30 d ending 15 minutes before the run, plus some ending at the run's start", () => {
    const plan = planSweep(liveLike(), 1);
    const spans = new Set(plan.map(windowOf).filter((w) => w !== null).map((w) => `${w.to - w.from}@${NOW - w.to}`));
    for (const len of [HOUR, DAY, 7 * DAY, 30 * DAY]) expect(spans.has(`${len}@${PIN_LAG_MS}`), String(len)).toBe(true);
    expect(spans.has(`${DAY}@0`)).toBe(true);
    expect(spans.has(`${HOUR}@0`)).toBe(true);
    const ending = plan.map(windowOf).filter((w) => w !== null && w.to < NOW);
    expect(ending.every((w) => w !== null && NOW - w.to >= PIN_LAG_MS)).toBe(true);
  });

  it("token_spend: every group_by on every window; tool, repo (each, a list, none) and worktree filters from the data", () => {
    const f = liveLike();
    const spend = planSweep(f, 1).filter((c): c is Extract<SweepCase, { tool: "token_spend" }> => c.tool === "token_spend");
    const month = spend.filter((c) => c.label.startsWith("30d by"));
    expect(new Set(month.map((c) => c.input.group_by))).toEqual(new Set(SpendGroupBySchema.options));
    const repos = spend.map((c) => c.input.repo).filter((r) => r !== undefined);
    expect(repos).toEqual(expect.arrayContaining(["alpha", "beta", ["alpha", "beta"], "no-such-repo-or-worktree"]));
    expect(spend.map((c) => c.input.worktree)).toEqual(expect.arrayContaining(["alpha-1", "beta-fix", "main"]));
    expect(spend.map((c) => c.input.tool)).toEqual(expect.arrayContaining(["claude-code", "codex"]));
  });

  it("telemetry_list: limits from 1 to 200, and tool, repo, worktree, service and status filters", () => {
    const list = planSweep(liveLike(), 1).filter((c): c is Extract<SweepCase, { tool: "telemetry_list" }> => c.tool === "telemetry_list");
    expect(new Set(list.map((c) => c.input.limit))).toEqual(new Set([1, 5, 10, 20, 50, 200]));
    for (const k of ["tool", "repo", "worktree", "service", "status"] as const) expect(list.some((c) => c.input[k] !== undefined), k).toBe(true);
  });

  it("agent_outcomes: every window; tool, repo (each spelling, bare names, a list, none), state, fields and limits; last in the plan", () => {
    const f = liveLike();
    const plan = planSweep(f, 1);
    const out = plan.filter((c): c is Extract<SweepCase, { tool: "agent_outcomes" }> => c.tool === "agent_outcomes");
    expect(plan.slice(-out.length).every((c) => c.tool === "agent_outcomes")).toBe(true);
    // The other tools' plans are those of a plan without agent_outcomes (it draws from the seed last).
    expect(plan.filter((c) => c.tool !== "agent_outcomes")).toEqual(planSweep(f, 1, ["token_spend", "telemetry_list", "telemetry_get", "telemetry_search"]));
    expect(out.filter((c) => Object.keys(c.input).length === 2).length).toBe(10);
    expect(out.map((c) => c.input.repo)).toEqual(expect.arrayContaining(["acme/alpha", "Old-Org/alpha", "alpha", "beta", ["acme/alpha", "Old-Org/alpha"], "no-such-repo-or-worktree"]));
    expect(new Set(out.map((c) => c.input.state).filter((x) => x !== undefined))).toEqual(new Set(["open", "closed", "merged"]));
    expect(new Set(out.map((c) => c.input.tool).filter((x) => x !== undefined))).toEqual(new Set(["claude-code", "codex"]));
    expect(new Set(out.map((c) => c.input.limit).filter((x) => x !== undefined))).toEqual(new Set([1, 5]));
    expect(out.some((c) => c.input.fields?.length === OutcomeFieldSchema.options.length)).toBe(true);
  });

  it("telemetry_get: 30 sessions of both tools, the largest of each, every view, at least 10 followed to the end", () => {
    const get = planSweep(liveLike(), 1).filter((c): c is Extract<SweepCase, { tool: "telemetry_get" }> => c.tool === "telemetry_get");
    const ids = [...new Set(get.map((c) => c.input.id))];
    expect(ids).toHaveLength(30);
    expect(ids.slice(0, 2)).toEqual(["c-largest", "x-5"]);
    expect(ids.filter((id) => id.startsWith("x-")).length).toBeGreaterThanOrEqual(3);
    for (const id of ids) expect(get.filter((c) => c.input.id === id).map((c) => c.input.view)).toEqual(["summary", "summary", "turns", "timeline", "raw"]);
    const followed = new Set(get.filter((c) => c.follow).map((c) => c.input.id));
    expect(followed.size).toBe(FOLLOW_SESSIONS);
    expect(followed.has("c-largest") && followed.has("x-5")).toBe(true);
  });

  it("property: getSessions never picks a session twice, and follows at most FOLLOW_SESSIONS", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(sessionArb, { maxLength: 80, selector: (s) => `${s.tool}/${s.id}` }), fc.integer(), (sessions, seed) => {
        const got = getSessions(sessions, prng(seed));
        expect(new Set(got.map((g) => `${g.session.tool}/${g.session.id}`)).size).toBe(got.length);
        expect(got.length).toBe(Math.min(30, sessions.length));
        expect(got.filter((g) => g.follow).length).toBeLessThanOrEqual(FOLLOW_SESSIONS);
      }),
    );
  });

  it("telemetry_search: about 45 searches over 1 and 7 days: words, tool and model names, attributes, tool filters, no match, verbose, fields", () => {
    const search = planSweep(liveLike(), 1).filter((c): c is Extract<SweepCase, { tool: "telemetry_search" }> => c.tool === "telemetry_search");
    expect(search.length).toBeGreaterThanOrEqual(40);
    for (const c of search) expect([DAY, 7 * DAY]).toContain((windowOf(c)?.to ?? 0) - (windowOf(c)?.from ?? 0));
    expect(search.some((c) => c.input.attributes !== undefined && c.input.query === undefined)).toBe(true);
    expect(search.some((c) => typeof c.input.attributes?.success === "boolean")).toBe(true);
    expect(search.some((c) => c.input.tool === "codex")).toBe(true);
    expect(search.filter((c) => c.label.endsWith("no match"))).toHaveLength(4);
    expect(search.some((c) => c.input.verbose === true) && search.some((c) => c.input.fields !== undefined)).toBe(true);
    // The most used tool name matches too much to follow to the end: the next three, and the rarest.
    expect(search.map((c) => c.input.query)).toEqual(expect.arrayContaining(["Read", "Edit", "Agent", "exec", "m-1"]));
    expect(search.map((c) => c.input.query)).not.toContain("Bash");
    // Models: the most used over a day, the others over 7 days.
    expect(search.filter((c) => c.input.query === "m-1").map((c) => c.label)).toEqual(["24h common model name"]);
    expect(search.filter((c) => c.input.query === "m-2").map((c) => c.label)).toEqual(["7d model name"]);
  });

  it("parseTools", () => {
    expect(parseTools(undefined)).toEqual([...SWEEP_TOOLS]);
    expect(parseTools("telemetry_search,token_spend")).toEqual(["token_spend", "telemetry_search"]);
    expect(() => parseTools("token_spend,nope")).toThrow("unknown tool nope");
    expect(() => parseTools(true)).toThrow("--tools needs a list");
  });
});

// ---------------------------------------------------------------- report

const result = (tool: BackendTool, outcome: CaseResult["outcome"], index: number, clickhouse: number, extra: Partial<CaseResult> = {}): CaseResult => ({
  tool,
  label: "l",
  input: { kind: "agent" },
  outcome,
  paths: [],
  error: null,
  ms: { index, clickhouse },
  pages: { index: 1, clickhouse: 1 },
  retried: 0,
  retry_errors: [],
  ...extra,
});

describe("report", () => {
  it("percentile: nearest rank", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([5], 0.95)).toBe(5);
    expect(percentile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20], 0.95)).toBe(19);
  });

  it("property: a percentile is one of the samples, and p50 ≤ p95 ≤ max", async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 100_000 }), { minLength: 1 }), (xs) => {
        const p50 = percentile(xs, 0.5);
        const p95 = percentile(xs, 0.95);
        expect(xs).toContain(p50);
        expect(xs).toContain(p95);
        expect(p50 ?? 0).toBeLessThanOrEqual(p95 ?? 0);
        expect(p95 ?? 0).toBeLessThanOrEqual(Math.max(...xs));
      }),
    );
  });

  it("summarize: counts per tool and outcome, timings per side", () => {
    const rs = [result("token_spend", "equal", 10, 300, { retried: 2 }), result("token_spend", "unsettled", 20, 400), result("token_spend", "differed", 30, 500), result("telemetry_get", "errored", 1, 2), result("telemetry_get", "capped", 3, 4)];
    const s = summarize(rs, ["token_spend", "telemetry_get"]);
    expect(s[0]).toMatchObject({ tool: "token_spend", cases: 3, equal: 1, unsettled: 1, differed: 1, errored: 0, capped: 0, retried: 2, index: { p50_ms: 20, p95_ms: 30 }, clickhouse: { p50_ms: 400, p95_ms: 500 } });
    expect(s[1]).toMatchObject({ tool: "telemetry_get", cases: 2, errored: 1, capped: 1 });
  });

  it("formatReport: one row per tool; every case not equal with its label, input and diff paths; equal cases left out", () => {
    const rs = [
      result("token_spend", "equal", 10, 300, { label: "fine", input: { group_by: "day" } }),
      result("telemetry_list", "differed", 20, 400, { label: "30d repo", input: { kind: "agent", repo: "alpha" }, paths: ["items[0].totals.requests", "items.length"] }),
      result("telemetry_get", "errored", 1, 2, { label: "codex raw", error: "ChReadError 241" }),
    ];
    const r = sweepReport(rs, { started_at: "2027-01-01T00:00:00.000Z", finished_at: "2027-01-01T00:10:00.000Z", seed: 1, tools: ["token_spend", "telemetry_list", "telemetry_get"] });
    expect(r.cases.map((c) => c.label)).toEqual(["30d repo", "codex raw"]);
    const text = formatReport(r);
    expect(text).toMatch(/token_spend\s+1\s+1\s+0\s+0\s+0\s+0\s+0/);
    expect(text).toContain('differed telemetry_list 30d repo: {"kind":"agent","repo":"alpha"}');
    expect(text).toContain("items[0].totals.requests");
    expect(text).toContain("errored telemetry_get codex raw");
    expect(text).toContain("ChReadError 241");
    expect(text).not.toContain("fine");
  });
});

// ---------------------------------------------------------------- runner

type Obj = Record<string, unknown>;
/** A side answering from functions; every call counted. */
function side(over: Partial<{ [K in keyof SweepSide]: (i: Obj) => Promise<Obj> }>): SweepSide & { calls: number } {
  const s = {
    calls: 0,
    list: (i: TelemetryListInput) => call("list", i) as Promise<TelemetryListOutput>,
    get: (i: TelemetryGetInput) => call("get", i) as Promise<TelemetryGetOutput>,
    search: (i: TelemetrySearchInput) => call("search", i) as Promise<TelemetrySearchOutput>,
    spend: (i: TokenSpendInput) => call("spend", i) as Promise<TokenSpendOutput>,
    outcomes: (i: AgentOutcomesInput) => call("outcomes", i) as Promise<AgentOutcomesOutput>,
  };
  function call(k: keyof SweepSide, i: unknown): Promise<unknown> {
    s.calls += 1;
    const f = over[k];
    if (f === undefined) throw new Error(`no ${k}`);
    return f(i as Obj);
  }
  return s;
}
const noLate = () => Promise.resolve(new Set<string>());
const OLD = "2026-12-20T00:00:00.000Z";
const spendCase: SweepCase = { tool: "token_spend", label: "s", input: { group_by: "tool", from: "2026-12-19T00:00:00.000Z", to: OLD } };
/** Three pages of sessions at offsets 0, 1, 2. */
const listPage = (i: Obj, last: string): Obj => {
  const at = Number(i.cursor ?? "0");
  return { kind: "agent", items: [{ tool: "claude-code", session_id: `s${at}`, last_seen_at: last }], next_cursor: at < 2 ? String(at + 1) : null };
};

const NEW_YEAR = () => Date.parse("2027-01-01T00:00:00Z");
const gone = (): Promise<Obj> => Promise.reject(new NotFoundError("no session abc"));
const refuse = (): Promise<Obj> => Promise.reject(new BadRequestError("bad cursor"));
/** A timeline of `n` pages, one entry each. */
const pagesOf = (n: number) => (i: Obj): Promise<Obj> => {
  const at = typeof i.cursor === "string" ? Number(i.cursor.slice(1)) : 0;
  return Promise.resolve({ view: "timeline", kind: "agent", id: "s", entries: [{ at: new Date(Date.parse(OLD) + at).toISOString(), what: `e${at}` }], next_cursor: at < n - 1 ? `c${at + 1}` : null });
};
/** A search match. */
const match = (at: string, signal: string, name: string): Obj => ({ at, signal, kind: "agent", trace_id: "t1", session_id: null, name, snippet: "", attributes: {}, tool: "claude-code", worktree: null, service: null });

describe("runSweep", () => {
  it("token_spend: equal, differed with paths, unsettled for a window ending now", async () => {
    const a = side({ spend: () => Promise.resolve({ to: OLD, rows: [{ key: "x", cost_usd: 1 }] }) });
    const b = side({ spend: () => Promise.resolve({ to: OLD, rows: [{ key: "x", cost_usd: 1 + 1e-12 }] }) });
    const c = side({ spend: () => Promise.resolve({ to: OLD, rows: [{ key: "y", cost_usd: 1 }] }) });
    expect((await runSweep([spendCase], { index: a, clickhouse: b, lateSpans: noLate, now: NEW_YEAR }))[0]).toMatchObject({ outcome: "equal", paths: [] });
    expect((await runSweep([spendCase], { index: a, clickhouse: c, lateSpans: noLate, now: NEW_YEAR }))[0]).toMatchObject({ outcome: "differed", paths: ["rows[0].key"] });
    expect((await runSweep([spendCase], { index: a, clickhouse: c, lateSpans: noLate, now: () => Date.parse(OLD) }))[0]).toMatchObject({ outcome: "unsettled" });
  });

  it("telemetry_list: every page compared on the shared cursor; a page cap makes it capped", async () => {
    const a = side({ list: (i) => Promise.resolve(listPage(i, OLD)) });
    const b = side({ list: (i) => Promise.resolve(listPage(i, OLD)) });
    const c: SweepCase = { tool: "telemetry_list", label: "l", input: { kind: "agent", from: OLD, to: OLD, limit: 1 } };
    const [r] = await runSweep([c], { index: a, clickhouse: b, lateSpans: noLate, now: Date.now });
    expect(r).toMatchObject({ outcome: "equal", pages: { index: 3, clickhouse: 3 } });
    const [capped] = await runSweep([c], { index: a, clickhouse: b, lateSpans: noLate, now: Date.now, maxPages: 2 });
    expect(capped).toMatchObject({ outcome: "capped", pages: { index: 2, clickhouse: 2 } });
  });

  it("agent_outcomes: every page on the shared cursor; the settle time is read only for a page that differs", async () => {
    const page = (cost: number) => (i: Obj): Promise<Obj> => {
      const at = Number(i.cursor ?? "0");
      return Promise.resolve({ to: OLD, rows: [{ repo: "acme/alpha", number: at + 1, cost_usd: at === 1 ? cost : 1 }], next_cursor: at < 2 ? String(at + 1) : null });
    };
    const c: SweepCase = { tool: "agent_outcomes", label: "o", input: { from: "2026-12-13T00:00:00.000Z", to: OLD, limit: 1 } };
    let asked = 0;
    const latest = (ms: number) => () => {
      asked += 1;
      return Promise.resolve(ms);
    };
    const same = await runSweep([c], { index: side({ outcomes: page(1) }), clickhouse: side({ outcomes: page(1) }), lateSpans: noLate, now: NEW_YEAR, outcomesLatest: latest(0) });
    expect(same[0]).toMatchObject({ outcome: "equal", pages: { index: 3, clickhouse: 3 } });
    expect(asked).toBe(0);
    const old = await runSweep([c], { index: side({ outcomes: page(1) }), clickhouse: side({ outcomes: page(2) }), lateSpans: noLate, now: NEW_YEAR, outcomesLatest: latest(Date.parse(OLD)) });
    expect(old[0]).toMatchObject({ outcome: "differed", paths: ["page 2: rows[0].cost_usd"] });
    expect(asked).toBe(1);
    const recent = await runSweep([c], { index: side({ outcomes: page(1) }), clickhouse: side({ outcomes: page(2) }), lateSpans: noLate, now: NEW_YEAR, outcomesLatest: latest(NEW_YEAR() - 60_000) });
    expect(recent[0]).toMatchObject({ outcome: "unsettled" });
  });

  it("property: differing values never reach the result or the report, only their paths", async () => {
    await fc.assert(
      fc.property(fc.string({ minLength: 1 }).map((s) => `SECRET-${s}`), fc.string({ minLength: 1 }).map((s) => `SECRET-${s}`), async (x, y) => {
        fc.pre(x !== y);
        const a = side({ spend: () => Promise.resolve({ to: OLD, rows: [{ prompt: x }] }) });
        const b = side({ spend: () => Promise.resolve({ to: OLD, rows: [{ prompt: y }] }) });
        const rs = await runSweep([spendCase], { index: a, clickhouse: b, lateSpans: noLate, now: Date.now });
        const text = formatReport(sweepReport(rs, { started_at: OLD, finished_at: OLD, seed: 1, tools: ["token_spend"] }));
        const json = JSON.stringify(rs);
        expect(rs[0]?.paths).toEqual(["rows[0].prompt"]);
        for (const v of [x, y]) {
          expect(json.includes(JSON.stringify(v).slice(1, -1))).toBe(false);
          expect(text.includes(v)).toBe(false);
        }
      }),
      { numRuns: 50 },
    );
  });

  it("errors: a failure on one side is errored (its message kept); the same input error on both sides is equal", async () => {
    const ok = side({ spend: () => Promise.resolve({ to: OLD, rows: [] }) });
    const bad = side({ spend: () => Promise.reject(new Error("Code: 241. memory")) });
    const [r] = await runSweep([spendCase], { index: ok, clickhouse: bad, lateSpans: noLate, now: Date.now, retryMs: 0 });
    expect(r).toMatchObject({ outcome: "errored", retried: 1 });
    expect(r?.error).toContain("clickhouse: Error: Code: 241");
    expect(bad.calls).toBe(2);
    // A failure that passes when asked again: compared, and counted with its error.
    let n = 0;
    const flaky = side({ spend: () => (n++ === 0 ? Promise.reject(new Error("Code: 241. memory")) : Promise.resolve({ to: OLD, rows: [] })) });
    const [f] = await runSweep([spendCase], { index: ok, clickhouse: flaky, lateSpans: noLate, now: Date.now, retryMs: 0 });
    expect(f).toMatchObject({ outcome: "equal", retried: 1, error: null, retry_errors: ["clickhouse: Error: Code: 241. memory"] });
    expect(formatReport(sweepReport([f].filter((x) => x !== undefined), { started_at: OLD, finished_at: OLD, seed: 1, tools: ["token_spend"] }))).toContain("retried token_spend s");
    const get: SweepCase = { tool: "telemetry_get", label: "g", input: { kind: "agent", id: "abc", view: "summary" }, follow: false };
    const [g] = await runSweep([get], { index: side({ get: gone }), clickhouse: side({ get: gone }), lateSpans: noLate, now: Date.now });
    expect(g).toMatchObject({ outcome: "equal" });
    const [h] = await runSweep([get], { index: side({ get: gone }), clickhouse: side({ get: refuse }), lateSpans: noLate, now: Date.now });
    expect(h).toMatchObject({ outcome: "differed" });
  });

  it("telemetry_get: timeline first page only unless followed; followed, each side's own cursors to the end, then the whole streams", async () => {
    const a = side({ get: pagesOf(4) });
    const b = side({ get: pagesOf(4) });
    const input: TelemetryGetInput = { kind: "agent", id: "s", view: "timeline" };
    const [first] = await runSweep([{ tool: "telemetry_get", label: "t", input, follow: false }], { index: a, clickhouse: b, lateSpans: noLate, now: Date.now });
    expect(first).toMatchObject({ outcome: "equal", pages: { index: 1, clickhouse: 1 } });
    const [all] = await runSweep([{ tool: "telemetry_get", label: "t", input, follow: true }], { index: a, clickhouse: b, lateSpans: noLate, now: Date.now });
    expect(all).toMatchObject({ outcome: "equal", pages: { index: 4, clickhouse: 4 } });
    // ClickHouse has one more record at the end: the first pages agree, the streams do not.
    const [more] = await runSweep([{ tool: "telemetry_get", label: "t", input, follow: true }], { index: a, clickhouse: side({ get: pagesOf(5) }), lateSpans: noLate, now: Date.now });
    expect(more).toMatchObject({ outcome: "differed" });
    expect(more?.paths.every((p) => p.startsWith("all pages: "))).toBe(true);
  });

  it("telemetry_search: whole answers over every page; spans the index cannot see (late) are dropped from ClickHouse's side only", async () => {
    const base = { scanned_objects: 0, scan_capped: false, window_capped: false, from: "2026-12-19T00:00:00.000Z", to: OLD, truncated: false };
    const logA = match("2026-12-19T01:00:00.000Z", "logs", "a");
    const logB = match("2026-12-19T02:00:00.000Z", "logs", "b");
    const late = match("2026-12-19T23:30:00.000Z", "traces", "long");
    const index = side({ search: (i) => Promise.resolve(i.cursor === undefined ? { ...base, matches: [logB], next_cursor: "i1" } : { ...base, matches: [logA], next_cursor: null }) });
    const clickhouse = side({ search: () => Promise.resolve({ ...base, matches: [late, logB, logA], next_cursor: null }) });
    const c: SweepCase = { tool: "telemetry_search", label: "q", input: { kind: "agent", query: "x", from: base.from, to: OLD } };
    const lateSpans = (to: string) => Promise.resolve(new Set(to === OLD ? [spanKey("2026-12-19T23:30:00.000Z", "t1", "long")] : []));
    expect((await runSweep([c], { index, clickhouse, lateSpans, now: Date.now }))[0]).toMatchObject({ outcome: "equal", pages: { index: 2, clickhouse: 1 } });
    expect((await runSweep([c], { index, clickhouse, lateSpans: noLate, now: Date.now }))[0]).toMatchObject({ outcome: "differed" });
  });
});
