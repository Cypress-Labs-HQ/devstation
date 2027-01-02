/**
 * The ClickHouse backend of `agent_outcomes` (docs/plans/clickhouse.md M9): the index's own outcome code
 * (`outcomes-query.ts agentOutcomes`: PR identity, attribution, rows, totals, the window split, paging)
 * over ClickHouse's sources, so only the sources are ported:
 * - links: `session_links` (the checker's session objects, names only; M2's dimension writer);
 * - PR checks: `pr_outcomes` (one row per PR under GitHub's name, the newest check), found for a link
 *   through its `pr_repo_key` (the PR's repo as the object stored under the link's spelling names it);
 * - turns: one SQL pass summing each session's turns over its life (first record, token-row cost and
 *   requests, turn-span cost: the fold's `foldTurn` facts, M8's fact columns), with the session's repo
 *   (the least repo tag of its records, else its location: the summary's rule). TypeScript rebuilds
 *   each session's turns and runs the index's `attributionTurns` on them (Codex turn spans and the
 *   `(none)` unit as `turnTokens` splits them), so a turn's cost is the index's to the nano-dollar.
 * The plan's ASOF JOIN of turns to links is `attribute()` in TypeScript (the index's code, its tie order
 * by target included): the links and turns are small (live: 219 links, about 1,100 turns).
 * Reads use FINAL; parameters are bound by ClickHouse.
 */
import {
  AGENT_TOOLS,
  AgentOutcomesInputSchema,
  OUTCOMES_DEFAULT_WINDOW_DAYS,
  PrOutcomeSchema,
  SessionLinksSchema,
  prOutcomeKey,
  zeroTotals,
  type AgentOutcomesInput,
  type AgentOutcomesOutput,
  type AgentTool,
  type PrOutcome,
  type SessionLinks,
  type TurnStat,
} from "@devstation/contracts";
import { NONE } from "./agg.ts";
import { attributionTurns, type AttrTurn } from "./attribution.ts";
import { LOG_NUMBERS, LOG_OWN, LOG_TEXT, SIDES, SPAN_NUMBERS, SPAN_OWN, SPAN_TEXT, factColumns, factsSelect, keysSql, ownersSql, pickFacts, rawColumns } from "./ch-insights.ts";
import type { ChReader } from "./ch-read.ts";
import { CLICKHOUSE_DATABASE, sqlString as lit } from "./ch-sql.ts";
import { agentOutcomes, type OutcomeSources } from "./outcomes-query.ts";

const DAY = 86_400_000;

/** The records `foldTurn` folds into a turn (agg.ts: token rows, prompts, tool results, turn spans, errors). */
const TURN_RECORD = "(f_row = 1 OR kind IN ('prompt', 'command', 'tool_result', 'turn_span', 'api_error', 'retries_exhausted', 'internal_error') OR rejected = 1)";

/**
 * Every turn of every session of the tools, over the session's life: (tool, session, turn id or '',
 * first record ms, token-row nano-dollars and count, turn spans and their nano-dollars), with the
 * session's repo. Params: from, to (M8's facts compute tool labels for the window; unused here).
 */
export function outcomeTurnsSql(tools: readonly AgentTool[]): string {
  const cols = pickFacts(factColumns(false), ["tool", "sid", "trace", "at", "kind", "turn", "f_row", "nanos", "rejected", "span_nanos"]);
  const inTools = `(${tools.map(lit).join(", ")})`;
  return `WITH owners AS (${ownersSql(tools)}),
tags AS (
  SELECT k.tool AS tool, if(k.sid != '', k.sid, o.owner) AS esid, minIf(k.rp, k.rp != '') AS tag_rp FROM (
    ${keysSql(tools, true)}
  ) AS k LEFT JOIN owners AS o ON o.tool = k.tool AND o.trace = k.trace
  GROUP BY tool, esid HAVING esid != ''
),
logs AS (
  ${factsSelect(cols, "logs", `SELECT ${rawColumns("LogAttributes", LOG_TEXT, LOG_NUMBERS, LOG_OWN)} FROM ${SIDES.logs.table} FINAL PREWHERE tool IN ${inTools}`)}
),
spans AS (
  ${factsSelect(cols, "spans", `SELECT ${rawColumns("SpanAttributes", SPAN_TEXT, SPAN_NUMBERS, SPAN_OWN)} FROM ${SIDES.spans.table} FINAL PREWHERE tool IN ${inTools}`)}
),
turns AS (
  SELECT r.tool AS tool, if(r.sid != '', r.sid, o.owner) AS esid, r.turn AS turn, min(r.at) AS first_at,
    sumIf(r.nanos, r.f_row = 1) AS row_nanos, countIf(r.f_row = 1) AS row_req, countIf(r.kind = 'turn_span') AS spans, sum(r.span_nanos) AS span_nanos
  FROM (SELECT * FROM logs WHERE ${TURN_RECORD} UNION ALL SELECT * FROM spans WHERE ${TURN_RECORD}) AS r
  LEFT JOIN owners AS o ON o.tool = r.tool AND o.trace = r.trace
  GROUP BY tool, esid, turn HAVING esid != ''
)
SELECT t.tool AS tool, t.esid AS session_id, t.turn AS turn, t.first_at AS first_at, t.row_nanos AS row_nanos, t.row_req AS row_req, t.spans AS spans, t.span_nanos AS span_nanos,
  if(g.tag_rp != '', g.tag_rp, loc.repo) AS repo
FROM turns AS t
LEFT JOIN tags AS g ON g.tool = t.tool AND g.esid = t.esid
LEFT JOIN (SELECT tool, session_id, repo FROM ${CLICKHOUSE_DATABASE}.session_location FINAL) AS loc ON loc.tool = t.tool AND loc.session_id = t.esid`;
}

/** The links of the tools, in (tool, session, time) order. Params: tools. */
export const OUTCOME_LINKS_SQL = `SELECT tool, session_id, toUnixTimestamp64Milli(at) AS at, method, agent_id, kinds, repo, branch, sha, pr_number, pr_repo_key,
  if(pr_checked_at IS NULL, NULL, toUnixTimestamp64Milli(assumeNotNull(pr_checked_at))) AS pr_checked_at
FROM ${CLICKHOUSE_DATABASE}.session_links WHERE has({tools:Array(String)}, tool) ORDER BY tool, session_id, at`;

/** Every PR check (one row per PR, the newest). */
export const OUTCOME_PRS_SQL = `SELECT repo_key, pr_number, repo, title, url, state, toUnixTimestamp64Milli(created_at) AS created_at,
  if(merged_at IS NULL, NULL, toUnixTimestamp64Milli(assumeNotNull(merged_at))) AS merged_at,
  if(closed_at IS NULL, NULL, toUnixTimestamp64Milli(assumeNotNull(closed_at))) AS closed_at,
  head_branch, additions, deletions, commits, fix_rounds, ci_runs, ci_failures, ci_pending, ci_conclusions, ci_first_run_passed, final, toUnixTimestamp64Milli(checked_at) AS checked_at
FROM ${CLICKHOUSE_DATABASE}.pr_outcomes FINAL`;

type Row = Record<string, unknown>;

const num = (v: unknown): number => {
  const x = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(x)) throw new Error(`ClickHouse returned a non-number: ${String(v).slice(0, 40)}`);
  return x;
};
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const orNull = (v: unknown): string | null => (str(v) === "" ? null : str(v));
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(num(v)).toISOString());
const toolOf = (v: unknown): AgentTool => {
  const t = AGENT_TOOLS.find((x) => x === v);
  if (t === undefined) throw new Error(`ClickHouse returned an unknown tool: ${str(v).slice(0, 40)}`);
  return t;
};

/** `session_links` rows as the checker's session objects (their links in time order). */
export function linkDocsOf(rows: readonly Row[], nowIso: string): SessionLinks[] {
  const docs = new Map<string, { tool: AgentTool; session_id: string; links: Record<string, unknown>[] }>();
  for (const r of rows) {
    const tool = toolOf(r.tool);
    const sessionId = str(r.session_id);
    const k = `${tool}/${sessionId}`;
    const doc = docs.get(k) ?? { tool, session_id: sessionId, links: [] };
    doc.links.push({
      at: new Date(num(r.at)).toISOString(),
      method: str(r.method),
      agent_id: orNull(r.agent_id),
      kinds: Array.isArray(r.kinds) ? r.kinds.map(str) : [],
      repo: orNull(r.repo),
      branch: orNull(r.branch),
      sha: orNull(r.sha),
      pr: r.pr_number === null || r.pr_number === undefined ? null : num(r.pr_number),
      pr_checked_at: isoOrNull(r.pr_checked_at),
    });
    docs.set(k, doc);
  }
  return [...docs.values()].map((d) => SessionLinksSchema.parse({ schema_version: 1, ...d, updated_at: nowIso }));
}

/** A `pr_outcomes` row as the checker's PR object. */
export function prOutcomeOf(r: Row): PrOutcome {
  const conclusions = typeof r.ci_conclusions === "object" && r.ci_conclusions !== null ? Object.fromEntries(Object.entries(r.ci_conclusions).map(([k, v]) => [k, num(v)])) : {};
  return PrOutcomeSchema.parse({
    schema_version: 1,
    repo: str(r.repo),
    number: num(r.pr_number),
    title: str(r.title),
    url: str(r.url),
    state: str(r.state),
    created_at: new Date(num(r.created_at)).toISOString(),
    merged_at: isoOrNull(r.merged_at),
    closed_at: isoOrNull(r.closed_at),
    head_branch: str(r.head_branch),
    additions: num(r.additions),
    deletions: num(r.deletions),
    commits: num(r.commits),
    fix_rounds: num(r.fix_rounds),
    ci: { runs: num(r.ci_runs), failures: num(r.ci_failures), pending: num(r.ci_pending), conclusions, first_run_passed: typeof r.ci_first_run_passed === "boolean" ? r.ci_first_run_passed : null },
    final: r.final === true,
    checked_at: new Date(num(r.checked_at)).toISOString(),
  });
}

export interface SessionTurns {
  tool: AgentTool;
  session_id: string;
  repo: string | null;
  /** The fold's turn facts that attribution reads (`TurnStat`: first record, totals' cost and requests, span totals). */
  turns: Record<string, TurnStat>;
}

/** The turn rows of `outcomeTurnsSql`, per session, as the `TurnStat`s `attributionTurns` reads. */
export function sessionTurnsOf(rows: readonly Row[]): Map<string, SessionTurns> {
  const out = new Map<string, SessionTurns>();
  for (const r of rows) {
    const tool = toolOf(r.tool);
    const sid = str(r.session_id);
    const k = `${tool}/${sid}`;
    const s = out.get(k) ?? { tool, session_id: sid, repo: orNull(r.repo), turns: {} };
    const at = num(r.first_at);
    const spans = num(r.spans);
    const turn = str(r.turn);
    s.turns[turn === "" ? NONE : turn] = {
      first_at: at,
      last_at: at,
      prompts: 0,
      tool_calls: 0,
      errors: 0,
      totals: { ...zeroTotals(), requests: num(r.row_req), cost_usd: num(r.row_nanos) / 1e9 },
      span_totals: spans > 0 ? { ...zeroTotals(), cost_usd: num(r.span_nanos) / 1e9 } : null,
      effort: null,
    };
    out.set(k, s);
  }
  return out;
}

/** Sources of `agentOutcomes` read off ClickHouse's rows (see the module comment). */
export function chOutcomeSources(now: () => number, links: readonly SessionLinks[], linkRows: readonly Row[], prRows: readonly Row[], sessions: ReadonlyMap<string, SessionTurns>): OutcomeSources {
  // A link's spelling -> the PR's repo key (as `prOutcomeKey` names the object the index reads).
  const keyOfLink = new Map<string, string>();
  for (const r of linkRows) if (r.pr_number !== null && r.pr_number !== undefined && str(r.repo) !== "") keyOfLink.set(prOutcomeKey(str(r.repo), num(r.pr_number)), str(r.pr_repo_key));
  const prs = new Map<string, PrOutcome>(prRows.map((r) => [`${str(r.repo_key)}#${num(r.pr_number)}`, prOutcomeOf(r)]));
  const turns = new Map<string, AttrTurn[]>([...sessions].map(([k, s]) => [k, attributionTurns(s)]));
  return {
    now,
    links: (tools) => Promise.resolve(links.filter((d) => tools.includes(d.tool))),
    pr: (repo, n) => {
      const key = keyOfLink.get(prOutcomeKey(repo, n));
      return Promise.resolve(key === undefined ? null : (prs.get(`${key}#${n}`) ?? null));
    },
    turns: (tool, id) => Promise.resolve(turns.get(`${tool}/${id}`) ?? null),
    // Only sessions with a turn that started in the window count for the split (OutcomeSources).
    sessionsOverlapping: (from, to, tools) =>
      Promise.resolve(
        [...sessions.values()]
          .filter((s) => tools.includes(s.tool) && Object.values(s.turns).some((t) => t.first_at >= from && t.first_at <= to))
          .map((s) => ({ tool: s.tool, session_id: s.session_id, repo: s.repo })),
      ),
  };
}

export interface ChOutcomesDeps {
  reader: ChReader;
  now: () => number;
}

/** `agent_outcomes` on ClickHouse: the same answer as `Queries.outcomes` (see the module comment). */
export async function chOutcomes(d: ChOutcomesDeps, raw: AgentOutcomesInput, capBytes: number, signal?: AbortSignal): Promise<AgentOutcomesOutput> {
  const input = AgentOutcomesInputSchema.parse(raw);
  const now = d.now();
  const to = input.to === undefined ? now : Date.parse(input.to);
  const from = input.from === undefined ? to - OUTCOMES_DEFAULT_WINDOW_DAYS * DAY : Date.parse(input.from);
  const tools: readonly AgentTool[] = input.tool === undefined ? AGENT_TOOLS : [input.tool];
  const linkRows = await d.reader.query(OUTCOME_LINKS_SQL, { tools: [...tools] }, signal);
  const prRows = await d.reader.query(OUTCOME_PRS_SQL, {}, signal);
  const turnRows = await d.reader.query(outcomeTurnsSql(tools), { from, to }, signal);
  const sources = chOutcomeSources(() => now, linkDocsOf(linkRows, new Date(now).toISOString()), linkRows, prRows, sessionTurnsOf(turnRows));
  return agentOutcomes(input, sources, capBytes);
}
