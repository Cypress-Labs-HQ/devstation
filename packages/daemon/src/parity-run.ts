/**
 * `devstation clickhouse parity`: runs the sweep's cases (parity-sweep.ts) on the index and on ClickHouse
 * and compares the answers with the shadow-mode verdicts (read-path parity.ts: the same tolerances,
 * normalizations and settle rule), plus the M7 late-span tolerance: a span that started in a search
 * window but reached the archive more than an hour after `to` is found by ClickHouse only, so it is
 * dropped from ClickHouse's side (STATUS.md M7).
 *
 * Paging: telemetry_list and turns pages follow the index's cursor on both sides (offsets, shared);
 * timeline, raw and search pages follow each side's own cursors, and the whole answers are compared
 * (timeline and raw first pages too), as the parity harness does.
 *
 * `liveSweep` builds both backends against the live archive and ClickHouse, read-only: the index is
 * `Queries` over the S3 store with no ClickHouse backend (it reads objects only), ClickHouse is
 * `ChQueries` over the writer with `readonly=1` on every request (ch-read.ts), so the server refuses
 * any write. Nothing is written to the store, ClickHouse, config.json or parity.log.
 */
import { AGENT_TOOLS, BadRequestError, type AgentOutcomesInput, type AgentOutcomesOutput, NotFoundError, agentSignalPrefix, hourPartition, parseRawKey, searchWindowDays, type AgentTool, type BackendTool, type DevstationConfig, type Logger, type TelemetryGetInput, type TelemetryGetOutput, type TelemetryListInput, type TelemetryListOutput, type TelemetrySearchInput, type TelemetrySearchOutput, type TokenSpendInput, type TokenSpendOutput } from "@devstation/contracts";
import { CLICKHOUSE, DIM_TABLES, RAW_TABLES, readWriterPassword } from "@devstation/ingest";
import { ChQueries, Queries, SERVE_TIMEOUT_MS, decodeObject, httpChReader, verdict, type Diff } from "@devstation/read-path";
import { S3Store } from "@devstation/store";
import { z } from "zod";
import { planSweep, PIN_LAG_MS, type SweepCase, type SweepFacts, type SweepSession, type SweepTool } from "./parity-sweep.ts";
import { MAX_PATHS, sweepReport, type CaseResult, type SweepReport } from "./parity-report.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Pages read per side and case at most; a case that reaches it is `capped`. */
export const MAX_PAGES = 400;
/**
 * A call that fails (not an input error) is asked again once after this long: a server briefly at its
 * memory cap (code 241, seen live) should not hide the comparison; the failure is still reported.
 */
export const RETRY_MS = 2_000;
/** Archive hours after a search window's last hour read for late spans (no live span lasts near this long). */
export const LATE_SCAN_HOURS = 24;

/** One backend of the swept tools. */
export interface SweepSide {
  list(i: TelemetryListInput): Promise<TelemetryListOutput>;
  get(i: TelemetryGetInput): Promise<TelemetryGetOutput>;
  search(i: TelemetrySearchInput): Promise<TelemetrySearchOutput>;
  spend(i: TokenSpendInput): Promise<TokenSpendOutput>;
  outcomes(i: AgentOutcomesInput): Promise<AgentOutcomesOutput>;
}

export interface SweepDeps {
  index: SweepSide;
  clickhouse: SweepSide;
  /** `spanKey`s of the spans the index cannot see for a search window ending at `to` (see the module comment). */
  lateSpans(to: string, tools: readonly AgentTool[]): Promise<ReadonlySet<string>>;
  /**
   * agent_outcomes' settle rule: the newest record of the sessions behind an answer (linked, or in its
   * window), read only for pages that differ (Queries.outcomesLatest); absent: none.
   */
  outcomesLatest?(i: AgentOutcomesInput): Promise<number | null>;
  now(): number;
  maxPages?: number;
  /** Wait before asking a failed call again (default `RETRY_MS`). */
  retryMs?: number;
  /** After each case. */
  progress?(done: number, total: number, r: CaseResult): void;
}

/** A span match's identity for the late-span tolerance (the harness's `spanId`). */
export const spanKey = (at: string | null, traceId: string | null, name: string | null): string => `${at}/${traceId === null || /^0*$/.test(traceId) ? null : traceId.toLowerCase()}/${name}`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 200);

/** An error that answers the input (unknown session, bad cursor), compared as an answer, as shadow mode does. */
const inputError = (err: unknown): boolean => err instanceof NotFoundError || err instanceof BadRequestError || err instanceof z.ZodError;

class SideFailure extends Error {}

type SideName = "index" | "clickhouse";
interface Part {
  prefix: string;
  verdict: "equal" | "unsettled" | "differed";
  diffs: Diff[];
}

class CaseRun {
  readonly ms = { index: 0, clickhouse: 0 };
  readonly pages = { index: 0, clickhouse: 0 };
  readonly parts: Part[] = [];
  readonly retryErrors: string[] = [];
  retried = 0;
  capped = false;
  private readonly d: SweepDeps;
  constructor(d: SweepDeps) {
    this.d = d;
  }

  /**
   * `f`'s answer on `side`, timed; an input error is the answer `{error}`; any other error is asked
   * again once (counted), and a second failure fails the case.
   */
  async call(side: SideName, f: (s: SweepSide) => Promise<unknown>): Promise<unknown> {
    try {
      return await this.once(side, f);
    } catch (err) {
      if (!(err instanceof SideFailure)) throw err;
      this.retried += 1;
      if (this.retryErrors.length < 3) this.retryErrors.push(err.message);
      await new Promise((r) => setTimeout(r, this.d.retryMs ?? RETRY_MS));
      return this.once(side, f);
    }
  }

  private async once(side: SideName, f: (s: SweepSide) => Promise<unknown>): Promise<unknown> {
    const started = performance.now();
    this.pages[side] += 1;
    try {
      return await f(this.d[side]);
    } catch (err) {
      if (inputError(err)) return { error: text(err) };
      throw new SideFailure(`${side}: ${text(err)}`);
    } finally {
      this.ms[side] += performance.now() - started;
    }
  }

  compare(tool: BackendTool, prefix: string, a: unknown, b: unknown, latestMs: number | null = null): void {
    this.parts.push({ prefix, ...verdict(tool, a, b, this.d.now(), latestMs) });
  }

  /** `compare`, with the settle time read only when the answers differ (agent_outcomes). */
  async compareLazy(tool: BackendTool, prefix: string, a: unknown, b: unknown, latest: (() => Promise<number | null>) | undefined): Promise<void> {
    const v = verdict(tool, a, b, this.d.now(), null);
    if (v.verdict !== "differed" || latest === undefined) this.parts.push({ prefix, ...v });
    else this.compare(tool, prefix, a, b, await latest());
  }

  result(c: SweepCase, error: string | null): CaseResult {
    const worst = this.parts.some((p) => p.verdict === "differed") ? "differed" : this.parts.some((p) => p.verdict === "unsettled") ? "unsettled" : "equal";
    const outcome = error !== null ? "errored" : worst === "equal" && this.capped ? "capped" : worst;
    const single = this.parts.length === 1 && this.parts[0]?.prefix === "";
    const paths = [...new Set(this.parts.flatMap((p) => p.diffs.map((x) => (single ? x.path : `${p.prefix}: ${x.path}`))))].slice(0, MAX_PATHS);
    return { tool: c.tool, label: c.label, input: c.input, outcome, paths, error, ms: { index: Math.round(this.ms.index), clickhouse: Math.round(this.ms.clickhouse) }, pages: { ...this.pages }, retried: this.retried, retry_errors: error === null ? [...this.retryErrors] : this.retryErrors.filter((e) => e !== error) };
  }
}

const nextOf = (o: unknown): string | null => (isObj(o) && typeof o.next_cursor === "string" ? o.next_cursor : null);
const withCursor = <T extends object>(input: T, cursor: string | null): T => (cursor === null ? input : { ...input, cursor });

/** Every page of `side`'s answer on its own cursors, up to `max` (then `capped`). */
async function ownPages(run: CaseRun, side: SideName, f: (s: SweepSide, cursor: string | null) => Promise<unknown>, max: number, first?: unknown): Promise<unknown[]> {
  const out: unknown[] = first === undefined ? [] : [first];
  let cursor = first === undefined ? null : nextOf(first);
  if (first !== undefined && cursor === null) return out;
  while (out.length < max) {
    const page = await run.call(side, (s) => f(s, cursor));
    out.push(page);
    const next = nextOf(page);
    if (next === null) return out;
    if (next === cursor) throw new SideFailure(`${side}: the cursor repeats itself`);
    cursor = next;
  }
  run.capped = true;
  return out;
}

/** Pages compared one by one on the index's cursor (offsets both backends read). */
async function sharedPages(run: CaseRun, tool: BackendTool, f: (s: SweepSide, cursor: string | null) => Promise<unknown>, max: number, latestMs: number | null = null): Promise<void> {
  let cursor: string | null = null;
  for (let p = 0; ; p++) {
    if (p >= max) {
      run.capped = true;
      return;
    }
    const a = await run.call("index", (s) => f(s, cursor));
    const b = await run.call("clickhouse", (s) => f(s, cursor));
    run.compare(tool, `page ${p + 1}`, a, b, latestMs);
    cursor = nextOf(a);
    if (cursor === null) return;
  }
}

/** Timeline or raw pages as one answer: every item once, no cursor (the harness's `joined`). */
function joined(pages: readonly unknown[]): unknown {
  const first = pages[0];
  if (!isObj(first)) return first;
  const field = first.view === "raw" ? "records" : "entries";
  return { ...first, [field]: pages.flatMap((p) => (isObj(p) && Array.isArray(p[field]) ? (p[field] as unknown[]) : [])), next_cursor: null };
}

/** Search pages as one answer: all matches, the first page's window (the harness's `whole`). */
function whole(pages: readonly unknown[]): Obj {
  const first = pages[0];
  if (!isObj(first) || !Array.isArray(first.matches)) return { answer: first };
  return { matches: pages.flatMap((p) => (isObj(p) && Array.isArray(p.matches) ? (p.matches as unknown[]) : [])), window_capped: first.window_capped, from: first.from, to: first.to };
}

const lastSeen = (o: unknown): number | null => (isObj(o) && isObj(o.session) && typeof o.session.last_seen_at === "string" ? Date.parse(o.session.last_seen_at) : null);

async function runCase(c: SweepCase, d: SweepDeps, latest: Map<string, number>): Promise<CaseResult> {
  const run = new CaseRun(d);
  const max = d.maxPages ?? MAX_PAGES;
  try {
    switch (c.tool) {
      case "token_spend": {
        const a = await run.call("index", (s) => s.spend(c.input));
        const b = await run.call("clickhouse", (s) => s.spend(c.input));
        run.compare(c.tool, "", a, b);
        break;
      }
      case "telemetry_list":
        await sharedPages(run, c.tool, (s, cursor) => s.list(withCursor(c.input, cursor)), max);
        break;
      case "agent_outcomes": {
        const settle = d.outcomesLatest === undefined ? undefined : () => d.outcomesLatest?.(c.input) ?? Promise.resolve(null);
        let cursor: string | null = null;
        for (let p = 0; ; p++) {
          if (p >= max) {
            run.capped = true;
            break;
          }
          const a = await run.call("index", (s) => s.outcomes(withCursor(c.input, cursor)));
          const b = await run.call("clickhouse", (s) => s.outcomes(withCursor(c.input, cursor)));
          await run.compareLazy(c.tool, `page ${p + 1}`, a, b, settle);
          cursor = nextOf(a);
          if (cursor === null) break;
        }
        break;
      }
      case "telemetry_get": {
        const id = c.input.id;
        const view = c.input.view ?? "summary";
        if (view === "summary") {
          const a = await run.call("index", (s) => s.get(c.input));
          const b = await run.call("clickhouse", (s) => s.get(c.input));
          const seen = lastSeen(a);
          if (seen !== null) latest.set(id, Math.max(seen, latest.get(id) ?? seen));
          run.compare(c.tool, "", a, b, latest.get(id) ?? null);
        } else if (view === "turns") {
          await sharedPages(run, c.tool, (s, cursor) => s.get(withCursor(c.input, cursor)), max, latest.get(id) ?? null);
        } else {
          const a0 = await run.call("index", (s) => s.get(c.input));
          const b0 = await run.call("clickhouse", (s) => s.get(c.input));
          run.compare(c.tool, "first page", a0, b0, latest.get(id) ?? null);
          if (c.follow && (nextOf(a0) !== null || nextOf(b0) !== null)) {
            const page = (s: SweepSide, cursor: string | null) => s.get(withCursor(c.input, cursor));
            const as = await ownPages(run, "index", page, max, a0);
            const bs = await ownPages(run, "clickhouse", page, max, b0);
            if (!run.capped) run.compare(c.tool, "all pages", joined(as), joined(bs), latest.get(id) ?? null);
          }
        }
        break;
      }
      case "telemetry_search": {
        const page = (s: SweepSide, cursor: string | null) => s.search(withCursor(c.input, cursor));
        const a = whole(await ownPages(run, "index", page, max));
        const b = whole(await ownPages(run, "clickhouse", page, max));
        if (run.capped) break;
        const tools = c.input.tool === undefined ? AGENT_TOOLS : [c.input.tool];
        const late = typeof a.to === "string" ? await d.lateSpans(a.to, tools) : new Set<string>();
        const matches = Array.isArray(b.matches) ? b.matches : [];
        const kept = matches.filter((m: unknown) => !(isObj(m) && m.signal === "traces" && late.has(spanKey(m.at as string | null, m.trace_id as string | null, m.name as string | null))));
        run.compare(c.tool, "", a, Array.isArray(b.matches) ? { ...b, matches: kept } : b);
        break;
      }
    }
    return run.result(c, null);
  } catch (err) {
    if (err instanceof SideFailure) return run.result(c, err.message);
    throw err;
  }
}

/** Runs `cases` one at a time (timings not skewed by each other), in order. */
export async function runSweep(cases: readonly SweepCase[], d: SweepDeps): Promise<CaseResult[]> {
  const out: CaseResult[] = [];
  // telemetry_get: a session's last record (from its summary) settles the views after it.
  const latest = new Map<string, number>();
  for (const c of cases) {
    const r = await runCase(c, d, latest);
    out.push(r);
    d.progress?.(out.length, cases.length, r);
  }
  return out;
}

// ---------------------------------------------------------------- live

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Facts are read with one large page instead of the response cap. */
const FACTS_CAP = 8 * 1024 * 1024;

export interface LiveSweepOptions {
  config: DevstationConfig;
  stateDir: string;
  tools: readonly SweepTool[];
  seed: number;
  /** Progress lines (stderr); never record content. */
  progress?: (line: string) => void;
}

/** The sweep against the live archive and ClickHouse (read-only; see the module comment). */
export async function liveSweep(o: LiveSweepOptions): Promise<SweepReport> {
  const { config } = o;
  const password = readWriterPassword(o.stateDir);
  if (password === null) throw new Error("no ClickHouse passwords in the state dir yet: run devstation up first");
  const reader = httpChReader(() => ({ url: `http://127.0.0.1:${config.ports.clickhouse_http}`, user: CLICKHOUSE.users.writer, password }), { timeoutMs: SERVE_TIMEOUT_MS });
  const store = new S3Store(config.store);
  const clock = { now: () => new Date() };
  const index = new Queries({ store, clock, config, log: quiet });
  const ch = new ChQueries({ reader, clock, config });
  // As shadow mode: both sides search the same (pinned) window under the index's bound.
  const days = searchWindowDays(config, false);
  const cap = config.mcp.response_cap_bytes;

  const started = Date.now();
  const facts = await liveFacts(index, reader, started);
  o.progress?.(`facts: ${facts.sessions.length} sessions in 30 days (${facts.sessions.filter((s) => s.tool === "codex").length} codex), ${facts.toolNames.length} tool names, ${facts.models.length} models`);
  const cases = planSweep(facts, o.seed, o.tools);
  o.progress?.(`${cases.length} cases: ${o.tools.map((t) => `${t} ${cases.filter((c) => c.tool === t).length}`).join(", ")}`);
  const results = await runSweep(cases, {
    index: { list: (i) => index.list(i, cap), get: (i) => index.get(i, cap), search: (i) => index.search(i, cap), spend: (i) => index.spend(i, cap), outcomes: (i) => index.outcomes(i, cap) },
    clickhouse: { list: (i) => ch.list(i, cap), get: (i) => ch.get(i, cap), search: (i) => ch.search(i, cap, undefined, { days }), spend: (i) => ch.spend(i, cap), outcomes: (i) => ch.outcomes(i, cap) },
    lateSpans: (to, tools) => lateSpans(store, to, tools),
    outcomesLatest: (i) => index.outcomesLatest(i),
    now: Date.now,
    progress: (done, total, r) => {
      if (r.outcome !== "equal" || done % 25 === 0 || done === total) o.progress?.(`${done}/${total} ${r.tool} ${r.label}: ${r.outcome}`);
    },
  });
  return sweepReport(results, { started_at: new Date(started).toISOString(), finished_at: new Date().toISOString(), seed: o.seed, tools: o.tools });
}

/** Sessions of the 30 days before the pinned end, tool and model names, services (list pages and SELECTs). */
async function liveFacts(index: Queries, reader: ReturnType<typeof httpChReader>, now: number): Promise<SweepFacts> {
  const to = new Date(now - PIN_LAG_MS).toISOString();
  const from = new Date(now - 30 * DAY - PIN_LAG_MS).toISOString();
  const sessions: SweepSession[] = [];
  let cursor: string | undefined;
  for (let p = 0; p < 100; p++) {
    const page = await index.list({ kind: "agent", from, to, limit: 200, ...(cursor === undefined ? {} : { cursor }) }, FACTS_CAP);
    if (page.kind !== "agent") break;
    for (const s of page.items) {
      sessions.push({ tool: s.tool, id: s.session_id, size: s.prompt_count + s.tool_call_count + s.totals.requests, repo: s.repo, worktree: s.worktree });
    }
    if (page.next_cursor === null) break;
    cursor = page.next_cursor;
  }
  const since = { from: now - 30 * DAY };
  const toolNames = await reader.query(
    `SELECT LogAttributes['tool_name'] AS t, count() AS c FROM ${RAW_TABLES.logs} WHERE Timestamp >= fromUnixTimestamp64Milli({from:Int64}) AND t != '' GROUP BY t ORDER BY c DESC, t`,
    since,
  );
  const models = await reader.query(
    `SELECT LogAttributes['model'] AS m, count() AS c FROM ${RAW_TABLES.logs} WHERE Timestamp >= fromUnixTimestamp64Milli({from:Int64}) AND m != '' GROUP BY m ORDER BY c DESC, m`,
    since,
  );
  const services = await reader.query(`SELECT DISTINCT ServiceName AS s FROM ${RAW_TABLES.logs} WHERE Timestamp >= fromUnixTimestamp64Milli({from:Int64}) ORDER BY s`, since);
  // M9: the repos outcome links name, as spelled and as GitHub names them (names only, no record content).
  const outcomeRepos = await reader.query(
    `SELECT r, count() AS c FROM (SELECT repo AS r FROM ${DIM_TABLES.sessionLinks} WHERE repo != '' UNION ALL SELECT repo AS r FROM ${DIM_TABLES.prOutcomes} FINAL) GROUP BY r ORDER BY c DESC, r`,
    {},
  );
  return {
    now,
    sessions,
    toolNames: toolNames.map((r) => String(r.t)),
    models: models.map((r) => String(r.m)),
    services: services.map((r) => String(r.s)).filter((s) => s !== ""),
    outcomeRepos: outcomeRepos.map((r) => String(r.r)),
  };
}

/**
 * The spans the index cannot see for a window ending at `to` (M7): it reads objects up to the hour after
 * `to`, and a span is sent when it ends, so a span in a later object is found by ClickHouse alone.
 * Reads the trace objects of the `LATE_SCAN_HOURS` after that hour (none while that hour has not passed).
 */
async function lateSpans(store: S3Store, to: string, tools: readonly AgentTool[]): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  const lastMs = Date.parse(to) + HOUR;
  const last = hourPartition(new Date(lastMs));
  const end = hourPartition(new Date(lastMs + LATE_SCAN_HOURS * HOUR));
  if (hourPartition(new Date()) <= last) return out;
  for (const tool of tools) {
    const prefix = agentSignalPrefix(tool, "traces");
    for (const o of await store.list(prefix, { startAfter: `${prefix}${last}/~` })) {
      const k = parseRawKey(o.key);
      if (k === null || k.hour <= last) continue;
      if (k.hour > end) break;
      const bytes = await store.get(o.key);
      if (bytes === null) continue;
      for (const r of decodeObject(bytes).records) if (r.at !== null) out.add(spanKey(new Date(r.at).toISOString(), r.traceId, r.name));
    }
  }
  return out;
}
