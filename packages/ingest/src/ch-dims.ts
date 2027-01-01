/**
 * ClickHouse dimension tables (docs/plans/clickhouse.md section 2), written by the daemon. None is a
 * source of truth: each is rebuilt from what the daemon already keeps, and every write is idempotent.
 *
 * | Table | Source | Write |
 * |---|---|---|
 * | `session_location` | the agents' own session logs (read-path `SessionLocator`) | insert per located session; ReplacingMergeTree(updated_at) |
 * | `session_links` | `index/outcomes/session/…` objects (the checker's links, names only) | full replace |
 * | `pr_outcomes` | `index/outcomes/pr/…` objects, one row per PR under GitHub's name | full replace |
 * | `repo_alias` | the link spellings and the PR objects they resolve to (renames, case) | full replace |
 * | `codex_prices` | `CODEX_PRICES` in code | full replace |
 *
 * A full replace fills `<table>__refresh`, swaps it in with `EXCHANGE TABLES` (atomic in the Atomic
 * engine) and drops the old rows: readers see the old set or the new one, never a mix.
 */
import crypto from "node:crypto";
import {
  OUTCOME_PRS_PREFIX,
  OUTCOME_SESSIONS_PREFIX,
  PrOutcomeSchema,
  SessionLinksSchema,
  prOutcomeKey,
  type AgentTool,
  type PrOutcome,
  type SessionLinks,
  type StoreClient,
} from "@devstation/contracts";
import { inflateStored } from "@devstation/store";
import { CLICKHOUSE, type ChClient } from "./clickhouse.ts";
import { insertSql } from "./ch-rows.ts";

const db = CLICKHOUSE.database;
export const DIM_TABLES = {
  sessionLocation: `${db}.session_location`,
  sessionLinks: `${db}.session_links`,
  prOutcomes: `${db}.pr_outcomes`,
  repoAlias: `${db}.repo_alias`,
  codexPrices: `${db}.codex_prices`,
} as const;

/** Replaces a table's rows at once: fill a copy, `EXCHANGE TABLES`, drop the old rows. */
export async function replaceTable(client: ChClient, table: string, rows: readonly Record<string, unknown>[]): Promise<void> {
  const next = `${table}__refresh`;
  await client.exec(`DROP TABLE IF EXISTS ${next}`);
  await client.exec(`CREATE TABLE ${next} AS ${table}`);
  if (rows.length > 0) await client.exec(insertSql(next, rows.map((r) => JSON.stringify(r))));
  await client.exec(`EXCHANGE TABLES ${table} AND ${next}`);
  await client.exec(`DROP TABLE ${next}`);
}

// ---------------------------------------------------------------- outcomes

export interface OutcomeDimRows {
  session_links: Record<string, unknown>[];
  pr_outcomes: Record<string, unknown>[];
  repo_alias: Record<string, unknown>[];
}

const newer = (a: PrOutcome, b: PrOutcome): boolean => Date.parse(a.checked_at) > Date.parse(b.checked_at);

/**
 * The three outcome tables from the checker's objects: a pure function of them.
 * `prsByKey`: each PR object by its store key (`prOutcomeKey(spelling, number)`).
 */
export function outcomeDimRows(sessions: readonly SessionLinks[], prsByKey: ReadonlyMap<string, PrOutcome>): OutcomeDimRows {
  /** agent_outcomes' `targetOf`: the PR object stored under the link's spelling names the repo. */
  const prRepoKey = (repo: string | null, n: number | null): string => {
    if (repo === null || n === null) return "";
    return (prsByKey.get(prOutcomeKey(repo, n))?.repo ?? repo).toLowerCase();
  };
  const session_links = sessions.flatMap((d) =>
    d.links.map((l) => ({
      tool: d.tool,
      session_id: d.session_id,
      at: l.at,
      method: l.method,
      agent_id: l.agent_id ?? "",
      kinds: l.kinds,
      repo: l.repo ?? "",
      branch: l.branch ?? "",
      sha: l.sha ?? "",
      pr_number: l.pr,
      pr_repo_key: prRepoKey(l.repo, l.pr),
      pr_checked_at: l.pr_checked_at,
    })),
  );

  // One row per PR under GitHub's own name (the checker stores it under every spelling a link used).
  const byPr = new Map<string, PrOutcome>();
  for (const pr of prsByKey.values()) {
    const k = `${pr.repo.toLowerCase()}#${pr.number}`;
    const prev = byPr.get(k);
    if (prev === undefined || newer(pr, prev)) byPr.set(k, pr);
  }
  const pr_outcomes = [...byPr.values()]
    .toSorted((a, b) => (a.repo.toLowerCase() < b.repo.toLowerCase() ? -1 : a.repo.toLowerCase() > b.repo.toLowerCase() ? 1 : a.number - b.number))
    .map((pr) => ({
      repo_key: pr.repo.toLowerCase(),
      pr_number: pr.number,
      repo: pr.repo,
      title: pr.title,
      url: pr.url,
      state: pr.state,
      created_at: pr.created_at,
      merged_at: pr.merged_at,
      closed_at: pr.closed_at,
      head_branch: pr.head_branch,
      additions: pr.additions,
      deletions: pr.deletions,
      commits: pr.commits,
      fix_rounds: pr.fix_rounds,
      ci_runs: pr.ci.runs,
      ci_failures: pr.ci.failures,
      ci_pending: pr.ci.pending,
      ci_conclusions: pr.ci.conclusions,
      ci_first_run_passed: pr.ci.first_run_passed,
      final: pr.final,
      checked_at: pr.checked_at,
    }));

  // Repo level: each spelling to GitHub's name in the newest PR check that used it (a link's spelling
  // with a stored PR, or the name itself). Links resolve per PR through pr_repo_key, exactly.
  const alias = new Map<string, PrOutcome>();
  const note = (spelling: string, pr: PrOutcome): void => {
    const prev = alias.get(spelling);
    if (prev === undefined || newer(pr, prev)) alias.set(spelling, pr);
  };
  for (const pr of byPr.values()) note(pr.repo.toLowerCase(), pr);
  for (const d of sessions) {
    for (const l of d.links) {
      if (l.repo === null || l.pr === null) continue;
      const pr = prsByKey.get(prOutcomeKey(l.repo, l.pr));
      if (pr !== undefined) note(l.repo.toLowerCase(), pr);
    }
  }
  const repo_alias = [...alias.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([spelling, pr]) => ({ alias: spelling, repo_key: pr.repo.toLowerCase(), repo: pr.repo, checked_at: pr.checked_at }));
  return { session_links, pr_outcomes, repo_alias };
}

function parseObject<T>(bytes: Uint8Array | null, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }): T | null {
  if (bytes === null) return null;
  try {
    const r = schema.safeParse(JSON.parse(inflateStored(bytes).toString("utf8")));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export interface OutcomeDimsResult {
  /** Of the outcome objects' listing (keys, sizes, times): unchanged means nothing to refresh. */
  fingerprint: string;
  refreshed: boolean;
  rows: { session_links: number; pr_outcomes: number; repo_alias: number } | null;
}

/**
 * Refreshes `session_links`, `pr_outcomes` and `repo_alias` from the outcome objects, unless their
 * listing still has `previous` as its fingerprint. Objects that do not parse are left out, as
 * `agent_outcomes` leaves them out.
 */
export async function refreshOutcomeDims(client: ChClient, store: StoreClient, previous: string | null): Promise<OutcomeDimsResult> {
  const sessionObjs = await store.list(OUTCOME_SESSIONS_PREFIX);
  const prObjs = await store.list(OUTCOME_PRS_PREFIX);
  const h = crypto.createHash("sha256");
  for (const o of [...sessionObjs, ...prObjs]) h.update(`${o.key}\0${o.size}\0${o.lastModified.getTime()}\n`);
  const fingerprint = h.digest("hex");
  if (fingerprint === previous) return { fingerprint, refreshed: false, rows: null };

  const sessions: SessionLinks[] = [];
  for (const o of sessionObjs) {
    const d = parseObject(await store.get(o.key), SessionLinksSchema);
    if (d !== null) sessions.push(d);
  }
  const prs = new Map<string, PrOutcome>();
  for (const o of prObjs) {
    const pr = parseObject(await store.get(o.key), PrOutcomeSchema);
    if (pr !== null) prs.set(o.key, pr);
  }
  const rows = outcomeDimRows(sessions, prs);
  await replaceTable(client, DIM_TABLES.sessionLinks, rows.session_links);
  await replaceTable(client, DIM_TABLES.prOutcomes, rows.pr_outcomes);
  await replaceTable(client, DIM_TABLES.repoAlias, rows.repo_alias);
  return { fingerprint, refreshed: true, rows: { session_links: rows.session_links.length, pr_outcomes: rows.pr_outcomes.length, repo_alias: rows.repo_alias.length } };
}

// ---------------------------------------------------------------- session location

export interface LocatedSession {
  repo: string | null;
  worktree: string | null;
  branch: string | null;
  source: string;
}

/**
 * A record's session id as the index reads it (read-path `sessionIdOf`): Claude `session.id`; Codex
 * `conversation.id`, else `thread_id`. Not the `session_id` column, which takes a Codex `session.id`
 * first and misses `thread_id`.
 */
function sessionIdSql(attrs: string): string {
  return `multiIf(tool = 'claude-code', ${attrs}['session.id'], ${attrs}['conversation.id'] != '', ${attrs}['conversation.id'], ${attrs}['thread_id'])`;
}

/** read-path's `SessionLocator.locate`: never throws, null when the session's log is not found. */
export type Locate = (tool: AgentTool, sessionId: string) => Promise<LocatedSession | null>;

export interface LocateResult {
  /** Sessions in the raw tables without a location row (up to the limit). */
  candidates: number;
  located: number;
}

/**
 * Finds a location for sessions in the raw tables (logs and spans, session ids as the index reads
 * them) that have no `session_location` row, newest first:
 * every session when `since` is null (the first pass after a start or a rebuild), else those seen
 * since then. A session whose log is not found gets no row and is asked again on a later pass.
 */
export async function locateSessions(client: ChClient, locate: Locate, opts: { since: Date | null; limit: number; now: Date }): Promise<LocateResult> {
  const since = opts.since === null ? "" : ` AND Timestamp >= parseDateTime64BestEffort('${opts.since.toISOString()}', 9)`;
  const records = (table: string, attrs: string): string =>
    `SELECT tool, ${sessionIdSql(attrs)} AS sid, Timestamp FROM ${db}.${table} WHERE tool IN ('claude-code', 'codex')${since}`;
  const candidates = await client.query(
    `SELECT tool, sid AS session_id, max(Timestamp) AS last FROM (${records("otel_logs", "LogAttributes")} UNION ALL ${records("otel_traces", "SpanAttributes")})` +
      ` WHERE sid != '' AND (tool, sid) NOT IN (SELECT tool, session_id FROM ${DIM_TABLES.sessionLocation}) GROUP BY tool, sid ORDER BY last DESC LIMIT ${Math.max(1, Math.floor(opts.limit))}`,
  );
  const rows: Record<string, unknown>[] = [];
  for (const c of candidates) {
    const tool = String(c.tool) as AgentTool;
    const sessionId = String(c.session_id);
    const loc = await locate(tool, sessionId);
    if (loc === null) continue;
    rows.push({ tool, session_id: sessionId, repo: loc.repo ?? "", worktree: loc.worktree ?? "", branch: loc.branch ?? "", source: loc.source, updated_at: opts.now.toISOString() });
  }
  if (rows.length > 0) await client.exec(insertSql(DIM_TABLES.sessionLocation, rows.map((r) => JSON.stringify(r))));
  return { candidates: candidates.length, located: rows.length };
}

// ---------------------------------------------------------------- Codex prices

export interface CodexPriceInput {
  input: number;
  cached_input: number;
  output: number;
  cache_write: number;
  long: { input: number; cached_input: number; output: number; cache_write: number } | null;
}

/** `codex_prices` rows from read-path's `CODEX_PRICES`: a pure function of the table. */
export function codexPriceRows(prices: Readonly<Record<string, CodexPriceInput>>, longContextThreshold: number): Record<string, unknown>[] {
  return Object.entries(prices)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, p]) => ({
      model,
      input: p.input,
      cached_input: p.cached_input,
      cache_write: p.cache_write,
      output: p.output,
      long_input: p.long?.input ?? 0,
      long_cached: p.long?.cached_input ?? 0,
      long_cache_write: p.long?.cache_write ?? 0,
      long_output: p.long?.output ?? 0,
      long_context_threshold: longContextThreshold,
    }));
}

export const syncCodexPrices = (client: ChClient, rows: readonly Record<string, unknown>[]): Promise<void> => replaceTable(client, DIM_TABLES.codexPrices, rows);
