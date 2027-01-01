/**
 * The SQL of the ClickHouse read backends (M5: `telemetry_list` kind agent, `token_spend`), a port of
 * the index's normalization (`normalize.ts`, `index-core.ts`, `agg.ts`). The TS modules stay the
 * spec: the parity harness (read-path/test/parity) runs both over the same archive.
 *
 * Record rules, as the index folds a record into a session:
 * - A record's session is its own id (Claude `session.id`; Codex `conversation.id`, else `thread_id`:
 *   not the materialized `session_id`, which takes a Codex `session.id` first), else the session of
 *   its trace: the session of the trace's earliest record carrying one (the index: the first in raw key
 *   order; a window function over the one scan). Records with neither are no one's. This matters for
 *   Codex, whose spans and `codex.api_request` logs carry no session id. The index also forgets a trace
 *   after 48 h of archive time without a record (TRACE_TTL_HOURS) and ClickHouse does not: an orphan
 *   that late counts here only (live: none; STATUS.md M5).
 * - The tags (`devstation.worktree`, `devstation.repo`): the record's attribute, else its resource's.
 * - Reading a Map column costs the whole map (about 85 ms for the live logs), so orphans are attributed
 *   with a window function over the one scan rather than a second scan (the list reads each table once;
 *   the spend's token rows read the logs a second time, which measured faster than a window over all).
 * - Times are epoch ms, floored (as the index decodes nanoseconds). A span ends at start + duration.
 * - The event name: Claude's `event.name` with the `claude_code.` prefix, Codex's as sent; the body
 *   when the attribute is missing.
 * - Token rows (model calls) need the record's own session id; their cost is kept in nano-dollars
 *   rounded half up, the index's 1e-9 grid, so sums are exact. Codex cost uses `CODEX_PRICES`
 *   (inlined from code here, as the index computes it; the `codex_prices` table feeds the views).
 *
 * Reads use FINAL (deduplicated). Parameters are bound by ClickHouse, never spliced into the text.
 */
import { CODEX_PRICES, LONG_CONTEXT_THRESHOLD } from "./normalize.ts";

export const CLICKHOUSE_DATABASE = "otel";

/** Decisions counted as rejections (normalize.ts REJECTED_DECISIONS). */
const REJECTED = "('reject', 'rejected', 'deny', 'denied', 'abort')";

const num = (n: number): string => {
  if (!Number.isFinite(n)) throw new Error(`not a finite price: ${n}`);
  return String(n);
};
export const sqlString = (s: string): string => `'${s.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** `CODEX_PRICES` as rows (model, the four rates, the four long-context rates or 0). */
export function codexPricesSql(): string {
  const rows = Object.entries(CODEX_PRICES)
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([m, p]) => `tuple(${[sqlString(m), ...[p.input, p.cached_input, p.cache_write, p.output, p.long?.input ?? 0, p.long?.cached_input ?? 0, p.long?.cache_write ?? 0, p.long?.output ?? 0].map(num)].join(", ")})`);
  return `SELECT p.1 AS model, p.2 AS input, p.3 AS cached, p.4 AS cache_write, p.5 AS output, p.6 AS long_input, p.7 AS long_cached, p.8 AS long_cache_write, p.9 AS long_output
    FROM (SELECT arrayJoin([${rows.join(", ")}]) AS p)`;
}

/**
 * A record's own session id as `sessionIdOf` reads it: Claude `session.id`; Codex `conversation.id`, else
 * `thread_id`. (The materialized `session_id` column also takes `session.id` for Codex, which some Codex
 * spans carry without a conversation id: the index does not count them as the session's.)
 */
export function sidOf(attrs: string): string {
  return `multiIf(tool = 'claude-code', ${attrs}['session.id'], ${attrs}['conversation.id'] != '', ${attrs}['conversation.id'], ${attrs}['thread_id'])`;
}

/**
 * Every log record and span of the tools in `{tools:Array(String)}`, one row each with the facts the
 * list and spend need, and `esid`: the session it belongs to ('' for none).
 */
export function recordsSql(): string {
  return `
logs AS (
  SELECT tool, ${sidOf("LogAttributes")} AS sid, TraceId AS trace, toUnixTimestamp64Milli(Timestamp) AS at, at AS end_at, ServiceName AS svc,
    if(LogAttributes['devstation.worktree'] != '', LogAttributes['devstation.worktree'], ResourceAttributes['devstation.worktree']) AS wt,
    if(LogAttributes['devstation.repo'] != '', LogAttributes['devstation.repo'], ResourceAttributes['devstation.repo']) AS rp,
    if(tool = 'claude-code',
      if(event_name = '', substring(Body, 13), if(startsWith(event_name, 'claude_code.'), substring(event_name, 13), event_name)),
      if(event_name = '', Body, event_name)) AS ev,
    if(tool = 'claude-code', ev = 'tool_result', ev = 'codex.tool_result') AS is_result,
    if(tool = 'claude-code', ev = 'user_prompt' AND LogAttributes['command_name'] = '', ev = 'codex.user_prompt') AS f_prompt,
    is_result AND NOT (tool = 'codex' AND startsWith(LogAttributes['call_id'], 'exec-')) AS f_call,
    if(tool = 'claude-code', ev IN ('api_error', 'api_retries_exhausted', 'internal_error'),
        (ev = 'codex.sse_event' AND event_kind = 'response.failed') OR (ev = 'codex.api_request' AND lower(success) = 'false'))
      OR (is_result AND lower(success) = 'false')
      OR (if(tool = 'claude-code', ev = 'tool_decision', ev = 'codex.tool_decision') AND lower(decision) IN ${REJECTED}) AS f_error,
    sid != '' AND if(tool = 'claude-code', ev = 'api_request', ev = 'codex.sse_event' AND event_kind = 'response.completed') AS f_req,
    if(model = '', '(unknown)', model) AS mdl,
    toUInt64OrZero(LogAttributes['input_token_count']) AS c_total_in,
    toUInt64OrZero(LogAttributes['cached_token_count']) AS c_cached,
    if(tool = 'claude-code', input_tokens, toUInt64(if(c_total_in > c_cached, c_total_in - c_cached, 0))) AS t_in,
    if(tool = 'claude-code', output_tokens, toUInt64OrZero(LogAttributes['output_token_count'])) AS t_out,
    if(tool = 'claude-code', cache_read_tokens, c_cached) AS t_cr,
    if(tool = 'claude-code', cache_creation_tokens, toUInt64OrZero(LogAttributes['cache_write_token_count'])) AS t_cw,
    if(tool = 'claude-code', 0, toUInt64OrZero(LogAttributes['reasoning_token_count'])) AS t_rs,
    if(tool = 'claude-code', 0, toUInt64OrZero(LogAttributes['tool_token_count'])) AS t_tt,
    toFloat64OrNull(LogAttributes['cost_usd']) AS c_reported
  FROM ${CLICKHOUSE_DATABASE}.otel_logs FINAL
  WHERE tool IN {tools:Array(String)}
),
prices AS (${codexPricesSql()}),
priced AS (
  SELECT l.*, l.tool = 'codex' AND p.model != '' AS c_priced,
    if(c_total_in > ${LONG_CONTEXT_THRESHOLD} AND p.long_input > 0,
      (t_in * p.long_input + t_cr * p.long_cached + t_cw * p.long_cache_write + t_out * p.long_output) / 1e6,
      (t_in * p.input + t_cr * p.cached + t_cw * p.cache_write + t_out * p.output) / 1e6) AS c_usd,
    multiIf(NOT f_req, '', tool = 'claude-code', if(c_reported IS NOT NULL AND isFinite(c_reported) AND c_reported >= 0, 'reported', 'unknown'), c_priced, 'computed', 'unknown') AS src,
    toInt64(multiIf(src = 'reported', floor(assumeNotNull(c_reported) * 1e9 + 0.5), src = 'computed', floor(c_usd * 1e9 + 0.5), 0)) AS nanos
  FROM logs AS l LEFT JOIN prices AS p ON p.model = l.mdl
),
spans AS (
  SELECT tool, ${sidOf("SpanAttributes")} AS sid, TraceId AS trace, toUnixTimestamp64Milli(Timestamp) AS at,
    greatest(at, intDiv(toUnixTimestamp64Nano(Timestamp) + toInt64(Duration), 1000000)) AS end_at, ServiceName AS svc,
    if(SpanAttributes['devstation.worktree'] != '', SpanAttributes['devstation.worktree'], ResourceAttributes['devstation.worktree']) AS wt,
    if(SpanAttributes['devstation.repo'] != '', SpanAttributes['devstation.repo'], ResourceAttributes['devstation.repo']) AS rp
  FROM ${CLICKHOUSE_DATABASE}.otel_traces FINAL
  WHERE tool IN {tools:Array(String)}
),
recs AS (
  SELECT tool, sid, trace, at, end_at, svc, wt, rp, f_prompt, f_call, f_error, f_req, mdl, src, t_in, t_out, t_cr, t_cw, t_rs, t_tt, nanos FROM priced
  UNION ALL
  SELECT tool, sid, trace, at, end_at, svc, wt, rp, toUInt8(0), toUInt8(0), toUInt8(0), toUInt8(0), '', '', 0, 0, 0, 0, 0, 0, 0 FROM spans
),
attributed AS (
  SELECT *, multiIf(sid != '', sid, trace = '', '', argMinIf(sid, at, sid != '') OVER (PARTITION BY tool, trace)) AS esid
  FROM recs
)`;
}

const LOCATION = `(SELECT tool, session_id, repo, worktree, branch, source FROM ${CLICKHOUSE_DATABASE}.session_location FINAL)`;

/** Token sums of the rows where `cond` holds, under the column prefix `p`. */
function tokenSums(cond: string, p: string): string {
  return [
    `countIf(f_req AND ${cond}) AS ${p}req`,
    `sumIf(t_in, f_req AND ${cond}) AS ${p}in`,
    `sumIf(t_out, f_req AND ${cond}) AS ${p}out`,
    `sumIf(t_cr, f_req AND ${cond}) AS ${p}cr`,
    `sumIf(t_cw, f_req AND ${cond}) AS ${p}cw`,
    `sumIf(t_rs, f_req AND ${cond}) AS ${p}rs`,
    `sumIf(t_tt, f_req AND ${cond}) AS ${p}tt`,
    `sumIf(nanos, f_req AND ${cond}) AS ${p}nanos`,
  ].join(",\n    ");
}

const IN_WINDOW = "at BETWEEN {from:Int64} AND {to:Int64}";

/**
 * `telemetry_list` kind agent: every session of the tools whose span [first record, last record end]
 * overlaps the window, with lifetime and window counts and totals, its tags and its location.
 * Params: tools, from, to (epoch ms).
 */
export function listSql(): string {
  return `WITH ${recordsSql()},
sessions AS (
  SELECT tool, esid AS session_id, min(at) AS started, max(end_at) AS last,
    minIf(svc, svc != '') AS service, minIf(wt, wt != '') AS tag_worktree, minIf(rp, rp != '') AS tag_repo,
    countIf(f_prompt) AS prompts, countIf(f_call) AS calls, countIf(f_error) AS errors,
    ${tokenSums("true", "l_")},
    arraySort(groupUniqArrayIf(mdl, f_req)) AS models,
    countIf(f_prompt AND ${IN_WINDOW}) AS w_prompts, countIf(f_call AND ${IN_WINDOW}) AS w_calls, countIf(f_error AND ${IN_WINDOW}) AS w_errors,
    ${tokenSums(IN_WINDOW, "w_")}
  FROM attributed WHERE esid != ''
  GROUP BY tool, session_id
  HAVING started <= {to:Int64} AND last >= {from:Int64}
)
SELECT s.* EXCEPT (tool, session_id), s.tool AS tool, s.session_id AS session_id, loc.repo AS loc_repo, loc.worktree AS loc_worktree, loc.branch AS loc_branch, loc.source AS loc_source
FROM sessions AS s LEFT JOIN ${LOCATION} AS loc ON loc.tool = s.tool AND loc.session_id = s.session_id`;
}

/**
 * `token_spend`: token sums per session × model × UTC day × cost source for the rows in the window,
 * plus the rows (in or out of the window) on the days in `{partial:Array(Int64)}` (day numbers since
 * the epoch), which name the session details the index reads; with the session's tags and location.
 * Params: tools, from, to, partial.
 */
export function spendSql(): string {
  return `WITH ${recordsSql()},
tags AS (
  SELECT tool, esid AS session_id, minIf(wt, wt != '') AS tag_worktree, minIf(rp, rp != '') AS tag_repo
  FROM attributed WHERE esid != '' GROUP BY tool, session_id
),
grouped AS (
  SELECT tool, sid AS session_id, mdl AS model, intDiv(at, 86400000) AS day, src,
    ${tokenSums(IN_WINDOW, "s_")}
  FROM priced
  WHERE f_req AND (${IN_WINDOW} OR intDiv(at, 86400000) IN {partial:Array(Int64)})
  GROUP BY tool, session_id, model, day, src
)
SELECT g.* EXCEPT (tool, session_id), g.tool AS tool, g.session_id AS session_id, t.tag_worktree AS tag_worktree, t.tag_repo AS tag_repo, loc.repo AS loc_repo, loc.worktree AS loc_worktree
FROM grouped AS g
LEFT JOIN tags AS t ON t.tool = g.tool AND t.session_id = g.session_id
LEFT JOIN ${LOCATION} AS loc ON loc.tool = g.tool AND loc.session_id = g.session_id`;
}

/** The days in `{days:Array(Int64)}` that hold any token row of any tool (the index has a rollup for each). Params: days. */
export function rollupDaysSql(): string {
  return `SELECT DISTINCT intDiv(toUnixTimestamp64Milli(Timestamp), 86400000) AS day
FROM ${CLICKHOUSE_DATABASE}.otel_logs FINAL
WHERE session_id != '' AND intDiv(toUnixTimestamp64Milli(Timestamp), 86400000) IN {days:Array(Int64)}
  AND (
    (tool = 'claude-code' AND if(event_name = '', substring(Body, 13), if(startsWith(event_name, 'claude_code.'), substring(event_name, 13), event_name)) = 'api_request')
    OR (tool = 'codex' AND if(event_name = '', Body, event_name) = 'codex.sse_event' AND event_kind = 'response.completed'))`;
}
