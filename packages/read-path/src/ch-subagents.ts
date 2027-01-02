/**
 * ClickHouse-only answers (docs/plans/clickhouse.md M9, section 5): subagent runs, rejections by rule
 * and fixed context overhead, as agent_insights sections (`subagent_runs`, `rejections`,
 * `context_overhead`), and one session's subagent runs (`telemetry_get` view=subagents). The index
 * keeps no per-run, per-decision or first-request data, so these have no index answer: they are
 * checked against hand-computed fixtures (subagents.int.test.ts), not by parity.
 *
 * Definitions (checked against the live data before relying on them; STATUS.md M9):
 * - A subagent run is one `agent_id` of a Claude session: every log record carrying it (its requests,
 *   tool calls, errors, and the `subagent_completed` record, which carries the subagent's own id).
 *   Its type is the completion's `agent_type`, else the last segment of its `agent:*` query source.
 * - A context is a run, or a session's main thread (requests with no `agent_id` whose query source is
 *   `repl_main_thread` or `sdk`). Its first request is its first `agent:*` request (a run) or main-thread
 *   request; the overhead is that request's cached prefix (cache read + cache write tokens).
 * - A rejection is a `tool_decision` whose decision is reject, rejected, deny, denied or abort (both
 *   agents). A hook rejection's rule is the nearest blocking PreToolUse hook at or before it, at most
 *   10 s before, in the same session and subagent (ASOF JOIN: live, all 42 hook rejections matched one,
 *   0-17 ms before).
 * Log records carry their session id (Claude always; Codex decisions `conversation.id`/`thread_id`), so
 * no orphan step is needed here; the worktree and repo filters use the session's tags and location
 * as agent_insights does (`ch-insights.ts`). Bash command text is classified in TypeScript.
 * Reads use FINAL; parameters are bound by ClickHouse.
 */
import {
  BadRequestError,
  type AgentTool,
  type ContextOverhead,
  type RejectionRow,
  type SubagentRun,
  type SubagentTypeRow,
  type TelemetryGetOutput,
} from "@devstation/contracts";
import { z } from "zod";
import { attribute, attributionTurns } from "./attribution.ts";
import { bashCommandClass } from "./bash-class.ts";
import { fitHead } from "./cap.ts";
import { countSql, jsRound, jsonStr, keysSql, numSql, ownersSql } from "./ch-insights.ts";
import { OUTCOME_LINKS_SQL, linkDocsOf, outcomeTurnsSql, sessionTurnsOf } from "./ch-outcomes.ts";
import type { ChParams, ChReader } from "./ch-read.ts";
import { CLICKHOUSE_DATABASE, sqlString as lit } from "./ch-sql.ts";

const LOGS = `${CLICKHOUSE_DATABASE}.otel_logs`;
const A = (k: string): string => `LogAttributes[${lit(k)}]`;
/** The event name as agent_insights reads it (ch-insights.ts `ev`): Claude's without `claude_code.`. */
const EV = `if(tool = 'claude-code', if(event_name = '', substring(toString(Body), 13), if(startsWith(event_name, 'claude_code.'), substring(event_name, 13), event_name)), if(event_name = '', toString(Body), event_name))`;
const REJECTED = "('reject', 'rejected', 'deny', 'denied', 'abort')";
const MAIN_SOURCES = "('repl_main_thread', 'sdk')";
/** How far before a hook rejection its blocking hook may have completed. */
export const HOOK_GAP_MS = 10_000;
export const NOT_REPORTED = "(not reported)";
export const UNKNOWN_HOOK = "(unknown hook)";
const UNKNOWN = "(unknown)";
/** `context_overhead.by_day`: the newest rows kept. */
export const OVERHEAD_DAYS_MAX = 120;
/** view=subagents: runs per page before the cap. */
export const SUBAGENTS_PAGE = 50;

/** The session filters of agent_insights (the tool filter picks the tables). */
export interface SessionScope {
  worktree?: string | undefined;
  repos?: readonly string[] | undefined;
  session?: string | undefined;
}

/** Nonzero cost as the index rounds a reported cost (nano-dollars): Claude's `cost_usd`, null or negative as 0. */
const nanosOf = (v: string): string => {
  const n = numSql(v);
  return `if(${n} IS NULL OR assumeNotNull(${n}) < 0, 0, ${jsRound(`assumeNotNull(${n}) * 1e9`)})`;
};
const tokens = (k: string): string => `ifNull(${countSql(A(k))}, 0)`;

/**
 * The sessions in scope, `(tool, esid)`, when a worktree or repo filter is given: the least tag of the
 * session's records, else its location (the summary's rule, as ch-insights.ts reads it). Null otherwise.
 */
function scopeSql(tools: readonly AgentTool[], s: SessionScope): string | null {
  if (s.worktree === undefined && s.repos === undefined) return null;
  const filters = [
    ...(s.worktree === undefined ? [] : ["s_wt != '' AND s_wt = {worktree:String}"]),
    ...(s.repos === undefined ? [] : ["s_rp != '' AND has({repos:Array(String)}, s_rp)"]),
    ...(s.session === undefined ? [] : ["esid = {session:String}"]),
  ];
  return `SELECT t.tool AS tool, t.esid AS esid, if(t.tag_wt != '', t.tag_wt, loc.worktree) AS s_wt, if(t.tag_rp != '', t.tag_rp, loc.repo) AS s_rp FROM (
    SELECT k.tool AS tool, if(k.sid != '', k.sid, o.owner) AS esid, minIf(k.wt, k.wt != '') AS tag_wt, minIf(k.rp, k.rp != '') AS tag_rp FROM (
      ${keysSql(tools, true)}
    ) AS k LEFT JOIN (${ownersSql(tools)}) AS o ON o.tool = k.tool AND o.trace = k.trace
    GROUP BY tool, esid HAVING esid != ''
  ) AS t
  LEFT JOIN (SELECT tool, session_id, repo, worktree FROM ${CLICKHOUSE_DATABASE}.session_location FINAL) AS loc ON loc.tool = t.tool AND loc.session_id = t.esid
  WHERE ${filters.join(" AND ")}`;
}

function scopeParams(s: SessionScope): ChParams {
  return {
    ...(s.worktree === undefined ? {} : { worktree: s.worktree }),
    ...(s.repos === undefined ? {} : { repos: [...s.repos] }),
    ...(s.session === undefined ? {} : { session: s.session }),
  };
}

// ---------------------------------------------------------------- contexts: subagent runs and main threads

/**
 * Every context of the Claude sessions in scope (see the module comment), over the session's life:
 * `aid` '' is the main thread (only its main-thread requests are read), else a subagent run.
 * Params: the scope's; `session` narrows by the sort key.
 */
export function contextsSql(s: SessionScope): string {
  const scope = scopeSql(["claude-code"], s);
  const tp = A("tool_parameters");
  const mcp = `${jsonStr(tp, "mcp_server_name")} != '' AND ${jsonStr(tp, "mcp_tool_name")} != ''`;
  const label = `if(ev = 'tool_result', if(${mcp}, concat('mcp__', ${jsonStr(tp, "mcp_server_name")}, '__', ${jsonStr(tp, "mcp_tool_name")}), if(${A("tool_name")} = '', '${UNKNOWN}', ${A("tool_name")})), '')`;
  const ctxReq = "(ev = 'api_request' AND if(aid = '', has(['repl_main_thread', 'sdk'], qs), startsWith(qs, 'agent:')))";
  return `SELECT sid, aid, started, ended, turn, ctype, ctx_reqs, cqs, first_req_at, first_req.1 AS prompt_tokens, first_req.2 AS prefix, nanos, requests,
  tool_calls, tool_failures, api_errors, errs, completions, tools.1 AS tool_names, tools.2 AS tool_counts
FROM (
  SELECT sid, aid, min(at) AS started, max(at) AS ended, argMin(turn, tuple(at, turn)) AS turn,
    argMinIf(atype, tuple(at, atype), ev = 'subagent_completed') AS ctype,
    countIf(${ctxReq}) AS ctx_reqs, argMinIf(qs, tuple(at, qs), ${ctxReq}) AS cqs, minIf(at, ${ctxReq}) AS first_req_at,
    argMinIf(tuple(ptok, pfx), tuple(at, ptok, pfx), ${ctxReq}) AS first_req,
    sumIf(nanos, ev = 'api_request') AS nanos, countIf(ev = 'api_request') AS requests,
    countIf(ev = 'tool_result') AS tool_calls, countIf(ev = 'tool_result' AND lower(success) = 'false') AS tool_failures,
    countIf(ev = 'api_error') AS api_errors, countIf(ev IN ('api_error', 'api_retries_exhausted')) AS errs, countIf(ev = 'subagent_completed') AS completions,
    sumMapIf([label], [toUInt64(1)], ev = 'tool_result') AS tools
  FROM (
    SELECT *, ${label} AS label FROM (
      SELECT session_id AS sid, ${A("agent_id")} AS aid, toUnixTimestamp64Milli(Timestamp) AS at, ${EV} AS ev, ${A("prompt.id")} AS turn, ${A("agent_type")} AS atype,
        ${A("query_source")} AS qs, ${A("success")} AS success, LogAttributes, tool,
        ${tokens("input_tokens")} + ${tokens("cache_read_tokens")} + ${tokens("cache_creation_tokens")} AS ptok,
        ${tokens("cache_read_tokens")} + ${tokens("cache_creation_tokens")} AS pfx,
        if(${EV} = 'api_request', ${nanosOf(A("cost_usd"))}, 0) AS nanos
      FROM ${LOGS} FINAL PREWHERE tool = 'claude-code'${s.session === undefined ? "" : " AND session_id = {session:String}"}
      WHERE session_id != '' AND (${A("agent_id")} != '' OR ${A("query_source")} IN ${MAIN_SOURCES})
    )
  )
  GROUP BY sid, aid
)${scope === null ? "" : `\nWHERE sid IN (SELECT esid FROM (${scope}))`}`;
}

/** One context (a row of `contextsSql`). */
export interface Context {
  session_id: string;
  agent_id: string;
  started: number;
  ended: number;
  turn: string;
  type: string;
  /** Its first request (null without one): time, input + cache tokens, cached prefix. */
  first: { at: number; prompt_tokens: number; prefix: number } | null;
  cost_usd: number;
  requests: number;
  tool_calls: number;
  tool_failures: number;
  api_errors: number;
  errors: number;
  completions: number;
  tools: Map<string, number>;
}

const num = (v: unknown): number => {
  const x = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(x)) throw new Error(`ClickHouse returned a non-number: ${String(v).slice(0, 40)}`);
  return x;
};
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** The run's type: the completion's `agent_type`, else the last segment of its `agent:*` query source. */
function typeOf(completionType: string, querySource: string): string {
  if (completionType !== "") return completionType;
  const seg = querySource.startsWith("agent:") ? (querySource.split(":").at(-1) ?? "") : "";
  return seg === "" ? UNKNOWN : seg;
}

export function contextOf(r: Record<string, unknown>): Context {
  const names = arr(r.tool_names).map(str);
  const counts = arr(r.tool_counts).map(num);
  const reqs = num(r.ctx_reqs);
  return {
    session_id: str(r.sid),
    agent_id: str(r.aid),
    started: num(r.started),
    ended: num(r.ended),
    turn: str(r.turn),
    type: typeOf(str(r.ctype), str(r.cqs)),
    first: reqs === 0 ? null : { at: num(r.first_req_at), prompt_tokens: num(r.prompt_tokens), prefix: num(r.prefix) },
    cost_usd: num(r.nanos) / 1e9,
    requests: num(r.requests),
    tool_calls: num(r.tool_calls),
    tool_failures: num(r.tool_failures),
    api_errors: num(r.api_errors),
    errors: num(r.errs),
    completions: num(r.completions),
    tools: new Map(names.map((n, i) => [n, counts[i] ?? 0])),
  };
}

const outcomeOf = (c: Context): SubagentRun["outcome"] => (c.completions > 0 ? "completed" : c.errors > 0 ? "errored" : "no_completion");

/** Nearest rank: the smallest value with at least q of the values at or below it; null for none. */
export function nearestRank(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const s = values.toSorted((a, b) => a - b);
  return s[Math.max(0, Math.ceil(q * s.length) - 1)] ?? null;
}

/** `subagent_runs`: the runs that started in [from, to], by type (most runs first, then type). */
export function subagentTypeRows(contexts: readonly Context[], from: number, to: number): SubagentTypeRow[] {
  const by = new Map<string, Context[]>();
  for (const c of contexts) {
    if (c.agent_id === "" || c.started < from || c.started > to) continue;
    by.set(c.type, [...(by.get(c.type) ?? []), c]);
  }
  return [...by]
    .map(([type, runs]) => ({
      type,
      runs: runs.length,
      completed: runs.filter((r) => outcomeOf(r) === "completed").length,
      failed: runs.filter((r) => outcomeOf(r) === "errored").length,
      p50_prompt_tokens: nearestRank(runs.flatMap((r) => (r.first === null ? [] : [r.first.prompt_tokens])), 0.5),
      cost_usd: Math.round(runs.reduce((s, r) => s + r.cost_usd * 1e9, 0)) / 1e9,
      requests: runs.reduce((s, r) => s + r.requests, 0),
      p50_duration_ms: nearestRank(runs.map((r) => r.ended - r.started), 0.5),
      tool_calls: runs.reduce((s, r) => s + r.tool_calls, 0),
      tool_failures: runs.reduce((s, r) => s + r.tool_failures, 0),
    }))
    .toSorted((a, b) => b.runs - a.runs || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
}

/** `context_overhead`: the contexts whose first request is in [from, to]. */
export function contextOverhead(contexts: readonly Context[], from: number, to: number): ContextOverhead {
  const inWin = contexts.flatMap((c) => (c.first !== null && c.first.at >= from && c.first.at <= to ? [{ c, first: c.first }] : []));
  const days = new Map<string, number[]>();
  for (const { c, first } of inWin) {
    const k = `${new Date(first.at).toISOString().slice(0, 10)}\u0000${c.agent_id === "" ? "main" : `subagent:${c.type}`}`;
    days.set(k, [...(days.get(k) ?? []), first.prefix]);
  }
  const all = inWin.map((x) => x.first.prefix);
  const byDay = [...days]
    .map(([k, v]) => {
      const [day = "", kind = ""] = k.split("\u0000");
      return { day, kind, contexts: v.length, p50_tokens: nearestRank(v, 0.5) ?? 0, p90_tokens: nearestRank(v, 0.9) ?? 0 };
    })
    .toSorted((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  return { contexts: all.length, p50_tokens: nearestRank(all, 0.5), p90_tokens: nearestRank(all, 0.9), by_day: byDay.slice(-OVERHEAD_DAYS_MAX) };
}

// ---------------------------------------------------------------- rejections

/**
 * The window's rejected decisions, per (source, tool label, hook rule, Bash command text, session):
 * count and last time. Params: from, to, tools, and the scope's.
 */
export function rejectionsSql(tools: readonly AgentTool[], s: SessionScope): string {
  const scope = scopeSql(tools, s);
  const tp = A("tool_parameters");
  const claudeLabel = `if(${jsonStr(tp, "mcp_server_name")} != '' AND ${jsonStr(tp, "mcp_tool_name")} != '', concat('mcp__', ${jsonStr(tp, "mcp_server_name")}, '__', ${jsonStr(tp, "mcp_tool_name")}), ${A("tool_name")})`;
  const codexLabel = `if(${A("mcp_server")} != '' AND ${A("tool_name")} != '', concat('mcp__', ${A("mcp_server")}, '__', ${A("tool_name")}), ${A("tool_name")})`;
  const sid = `multiIf(tool = 'claude-code', session_id, ${A("conversation.id")} != '', ${A("conversation.id")}, ${A("thread_id")})`;
  const cmd = `if(tool = 'claude-code' AND ${A("tool_name")} = 'Bash', if(${jsonStr(tp, "full_command")} != '', ${jsonStr(tp, "full_command")}, ${jsonStr(tp, "bash_command")}), '')`;
  const win = "Timestamp BETWEEN fromUnixTimestamp64Milli({from:Int64}) AND fromUnixTimestamp64Milli({to:Int64})";
  return `WITH d AS (
  SELECT tool, ${sid} AS sid, ${A("agent_id")} AS aid, toUnixTimestamp64Milli(Timestamp) AS at, ${A("source")} AS src,
    if(tool = 'claude-code', ${claudeLabel}, ${codexLabel}) AS tl, ${cmd} AS cmd, ${A("tool_name")} = 'Bash' AND tool = 'claude-code' AS bash
  FROM ${LOGS} FINAL PREWHERE has({tools:Array(String)}, tool)
  WHERE ${win} AND ${EV} IN ('tool_decision', 'codex.tool_decision') AND lower(${A("decision")}) IN ${REJECTED}${s.session === undefined ? "" : ` AND ${sid} = {session:String}`}
),
h AS (
  SELECT tool, session_id AS sid, ${A("agent_id")} AS aid, toUnixTimestamp64Milli(Timestamp) AS at, ${A("hook_name")} AS hook
  FROM ${LOGS} FINAL PREWHERE tool = 'claude-code'
  WHERE Timestamp BETWEEN fromUnixTimestamp64Milli({from:Int64} - ${HOOK_GAP_MS}) AND fromUnixTimestamp64Milli({to:Int64})
    AND ${EV} = 'hook_execution_complete' AND ${A("hook_event")} = 'PreToolUse' AND ifNull(${numSql(A("num_blocking"))}, 0) > 0
)
SELECT d.tool AS tool, d.sid AS sid, d.src AS src, if(d.tl = '', '${UNKNOWN}', d.tl) AS tl, d.bash AS bash, d.cmd AS cmd,
  if(h.hook != '' AND d.at - h.at <= ${HOOK_GAP_MS}, h.hook, '') AS hook, count() AS n, max(d.at) AS last_at
FROM d ASOF LEFT JOIN h ON h.tool = d.tool AND h.sid = d.sid AND h.aid = d.aid AND d.at >= h.at
${scope === null ? "" : `WHERE (d.tool, d.sid) IN (SELECT tool, esid FROM (${scope}))\n`}GROUP BY tool, sid, src, tl, bash, cmd, hook`;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The rejection rows of `rejectionsSql`'s groups (see `RejectionRowSchema`): most rejections first. */
export function rejectionRows(rows: readonly Record<string, unknown>[]): RejectionRow[] {
  const by = new Map<string, { source: string; tool: string; rule: string; rejections: number; sessions: Set<string>; last: number }>();
  const classes = new Map<string, string>();
  for (const r of rows) {
    const source = str(r.src) === "" ? NOT_REPORTED : str(r.src);
    const tool = str(r.tl);
    const cmd = str(r.cmd);
    const bash = num(r.bash) === 1;
    let rule = NOT_REPORTED;
    if (source === "hook") rule = str(r.hook) === "" ? UNKNOWN_HOOK : str(r.hook);
    else if (bash) {
      let c = classes.get(cmd);
      if (c === undefined) classes.set(cmd, (c = bashCommandClass(cmd)));
      rule = c;
    }
    const k = JSON.stringify([source, tool, rule]);
    const g = by.get(k) ?? { source, tool, rule, rejections: 0, sessions: new Set<string>(), last: 0 };
    g.rejections += num(r.n);
    g.sessions.add(`${str(r.tool)}/${str(r.sid)}`);
    g.last = Math.max(g.last, num(r.last_at));
    by.set(k, g);
  }
  return [...by.values()]
    .map((g) => ({ source: g.source, tool: g.tool, rule: g.rule, rejections: g.rejections, sessions: g.sessions.size, last_at: new Date(g.last).toISOString() }))
    .toSorted((a, b) => b.rejections - a.rejections || cmp(a.source, b.source) || cmp(a.tool, b.tool) || cmp(a.rule, b.rule));
}

// ---------------------------------------------------------------- the insights sections

export interface ChOnlySections {
  subagent_runs?: SubagentTypeRow[];
  rejections?: RejectionRow[];
  context_overhead?: ContextOverhead;
}

export interface ChOnlyQuery {
  sections: readonly ("subagent_runs" | "rejections" | "context_overhead")[];
  tools: readonly AgentTool[];
  from: number;
  to: number;
  scope: SessionScope;
}

/** The ClickHouse-only agent_insights sections asked for (one or two queries). */
export async function chOnlySections(reader: ChReader, q: ChOnlyQuery, signal?: AbortSignal): Promise<ChOnlySections> {
  const want = new Set(q.sections);
  const out: ChOnlySections = {};
  const params: ChParams = { from: q.from, to: q.to, ...scopeParams(q.scope) };
  if (want.has("subagent_runs") || want.has("context_overhead")) {
    const contexts = q.tools.includes("claude-code") ? (await reader.query(contextsSql(q.scope), params, signal)).map(contextOf) : [];
    if (want.has("subagent_runs")) out.subagent_runs = subagentTypeRows(contexts, q.from, q.to);
    if (want.has("context_overhead")) out.context_overhead = contextOverhead(contexts, q.from, q.to);
  }
  if (want.has("rejections")) out.rejections = rejectionRows(await reader.query(rejectionsSql(q.tools, q.scope), { ...params, tools: [...q.tools] }, signal));
  return out;
}

// ---------------------------------------------------------------- telemetry_get view=subagents

const SubagentsCursorSchema = z.object({ t: z.number().int(), a: z.string() }).strict();
type SubagentsPos = z.infer<typeof SubagentsCursorSchema>;

export function encodeSubagentsCursor(p: SubagentsPos): string {
  return Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
}

export function decodeSubagentsCursor(cursor: string | undefined): SubagentsPos | null {
  if (cursor === undefined) return null;
  try {
    return SubagentsCursorSchema.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown);
  } catch {
    throw new BadRequestError("invalid cursor for view=subagents: restart without cursor");
  }
}

const after = (r: { started: number; agent_id: string }, p: SubagentsPos): boolean => r.started > p.t || (r.started === p.t && r.agent_id > p.a);

/** The PR number of a target (`pr:<repo>#<n>`), else null. */
const prNumberOf = (target: string | null): number | null => {
  if (target?.startsWith("pr:") !== true) return null;
  const n = Number(target.slice(target.lastIndexOf("#") + 1));
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * One Claude session's subagent runs (view=subagents): in (start, agent id) order, a page of at most
 * `SUBAGENTS_PAGE` after the cursor's run, cut to `cap`. A run's `pr` is agent_outcomes' target of its
 * parent turn (the session's links, the turns as `ch-outcomes.ts` reads them, `attribute`).
 * A session id unknown to Claude's records: NotFoundError from the caller's lookup.
 */
export type SubagentsPage = Extract<TelemetryGetOutput, { view: "subagents" }>;

export async function subagentsPage(reader: ChReader, tool: AgentTool, id: string, cursor: string | undefined, cap: number, signal?: AbortSignal): Promise<SubagentsPage> {
  const pos = decodeSubagentsCursor(cursor);
  const runs =
    tool === "claude-code"
      ? (await reader.query(contextsSql({ session: id }), { session: id }, signal))
          .map(contextOf)
          .filter((c) => c.agent_id !== "")
          .toSorted((a, b) => a.started - b.started || (a.agent_id < b.agent_id ? -1 : a.agent_id > b.agent_id ? 1 : 0))
      : [];
  const rest = pos === null ? runs : runs.filter((r) => after(r, pos));
  const head = rest.slice(0, SUBAGENTS_PAGE);
  // Attribution of the parent turns, only when a page has runs.
  const targetOfTurn = new Map<string, string | null>();
  if (head.length > 0) {
    const linkRows = (await reader.query(OUTCOME_LINKS_SQL, { tools: [tool] }, signal)).filter((r) => r.session_id === id);
    const links = linkDocsOf(linkRows, new Date(0).toISOString()).flatMap((d) => d.links);
    if (links.length > 0) {
      const sessions = sessionTurnsOf(await reader.query(`SELECT * FROM (${outcomeTurnsSql([tool])}) WHERE session_id = {session:String}`, { from: 0, to: 0, session: id }, signal));
      const s = sessions.get(`${tool}/${id}`);
      if (s !== undefined) {
        const a = attribute(
          attributionTurns(s),
          links.map((l) => ({ at: Date.parse(l.at), target: l.pr !== null && l.repo !== null ? `pr:${l.repo.toLowerCase()}#${l.pr}` : `branch:${l.repo ?? "?"}@${l.branch ?? "?"}` })),
        );
        for (const [k, v] of a.turnTarget) targetOfTurn.set(k, v);
      }
    }
  }
  const items: SubagentRun[] = head.map((c) => ({
    agent_id: c.agent_id,
    type: c.type,
    turn_id: c.turn === "" ? null : c.turn,
    started_at: new Date(c.started).toISOString(),
    duration_ms: Math.max(0, c.ended - c.started),
    prompt_tokens: c.first?.prompt_tokens ?? null,
    cost_usd: c.cost_usd,
    requests: c.requests,
    tool_calls: c.tool_calls,
    top_tools: [...c.tools]
      .toSorted(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, 3)
      .map(([t, calls]) => ({ tool: t, calls })),
    failures: c.tool_failures + c.api_errors,
    outcome: outcomeOf(c),
    pr: c.turn === "" ? null : prNumberOf(targetOfTurn.get(c.turn) ?? null),
  }));
  return fitHead(items, cap, (page, consumed): SubagentsPage => {
    const last = head[Math.max(consumed, 1) - 1];
    const more = rest.length > Math.max(consumed, 1);
    return {
      view: "subagents" as const,
      kind: "agent" as const,
      id,
      run_count: runs.length,
      runs: page,
      next_cursor: more && last !== undefined ? encodeSubagentsCursor({ t: last.started, a: last.agent_id }) : null,
    };
  });
}
