-- apply: alter
-- v5 (docs/plans/clickhouse.md M5): the Codex views, as the index normalizes Codex (read-path
-- normalize.ts, agg.ts turnTokens). Never edit this file once applied: its checksum is pinned; add a
-- new migration.
--
-- v_requests (replaces 004's, same columns): the Codex branch takes the session id as the index does
-- (conversation.id, else thread_id; 004 read the session_id column, session.id first, so a session
-- named by thread_id alone was missing), reads the event name from the body when the attribute is
-- absent, and rounds the cost half up to 1e-9 USD as the index does (round() rounds ties to even).
-- Claude rows are unchanged. The view's and query_source's comments are shorter (the doc's size cap).
--
-- v_codex_turns: one row per Codex turn (turn.id or turn_id; (none) for records without one), from
-- the records the index folds into a turn (model calls, prompts, tool results, failures, the
-- session_task.turn span). Codex spans and most codex.api_request logs carry no session id: they belong
-- to the session of their trace (the trace's earliest record with one), as the index attributes them.
-- A turn with a session_task.turn span shows the span's token usage (tokens_from = turn_span); the
-- requests behind it carry no turn id and sit in (none), which gives up what the spans claimed beyond
-- their own rows, field by field, never below 0. Cost: codex_prices per 1M tokens, the long-context
-- rates past long_context_threshold input tokens, rounded half up to 1e-9 USD as the index does.
--
-- The prototype's Codex gap ("off by 4 requests", plan section 2): its totals query counted
-- event_name = 'api_request' only, Claude's name; a Codex model call is codex.sse_event with
-- event.kind = response.completed, which v_requests (004) already counts.

-- Shorter table comments: the doc says DESCRIBE a table for its columns, so the column lists went
-- (the schema doc has a size cap).
ALTER TABLE otel.pr_outcomes MODIFY COMMENT 'One row per PR; FINAL';

ALTER TABLE otel.session_links MODIFY COMMENT 'A session''s commits, pushes and PRs';

CREATE OR REPLACE VIEW otel.v_requests
(
    `Timestamp` DateTime64(9) COMMENT 'request time',
    `tool` LowCardinality(String) COMMENT 'claude-code or codex',
    `session_id` String COMMENT 'session id',
    `turn_id` String COMMENT 'Claude prompt.id, Codex turn id',
    `agent_id` String COMMENT 'subagent id; empty: main agent',
    `query_source` LowCardinality(String) COMMENT 'Claude: repl_main_thread, agent:builtin:<type>, ...',
    `model` LowCardinality(String) COMMENT '(unknown) if unreported',
    `input_tokens` UInt64 COMMENT 'uncached input',
    `output_tokens` UInt64 COMMENT 'output',
    `cache_read_tokens` UInt64 COMMENT 'cache reads',
    `cache_write_tokens` UInt64 COMMENT 'cache writes',
    `reasoning_tokens` Nullable(UInt64) COMMENT 'Codex only, part of output',
    `cost_usd` Float64 COMMENT 'Claude reported; Codex API-equivalent',
    `cost_source` LowCardinality(String) COMMENT 'reported, computed or unknown (cost 0)',
    `duration_ms` Float64 COMMENT 'ms',
    `repo` String COMMENT 'tag, else session_location',
    `worktree` String COMMENT 'tag, else session_location'
) AS
SELECT
    l.Timestamp AS Timestamp, l.tool AS tool, l.session_id AS session_id, l.turn_id AS turn_id, l.agent_id AS agent_id,
    l.query_source AS query_source, if(l.model = '', '(unknown)', l.model) AS model,
    l.input_tokens AS input_tokens, l.output_tokens AS output_tokens, l.cache_read_tokens AS cache_read_tokens,
    l.cache_creation_tokens AS cache_write_tokens, CAST(NULL AS Nullable(UInt64)) AS reasoning_tokens,
    if(l.reported, round(l.cost_usd, 9), 0) AS cost_usd,
    if(l.reported, 'reported', 'unknown') AS cost_source,
    l.duration_ms AS duration_ms,
    if(l.repo != '', l.repo, loc.repo) AS repo, if(l.worktree != '', l.worktree, loc.worktree) AS worktree
FROM
(
    SELECT Timestamp, tool, session_id, turn_id, agent_id, query_source, model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, repo, worktree,
        LogAttributes['cost_usd'] != '' AND cost_usd >= 0 AS reported
    FROM otel.otel_logs FINAL
    WHERE tool = 'claude-code' AND event_name = 'api_request' AND session_id != ''
) AS l
LEFT JOIN (SELECT tool, session_id, repo, worktree FROM otel.session_location FINAL) AS loc
    ON loc.tool = l.tool AND loc.session_id = l.session_id
UNION ALL
SELECT
    l.Timestamp AS Timestamp, l.tool AS tool, l.sid AS session_id, l.turn_id AS turn_id, l.agent_id AS agent_id,
    l.query_source AS query_source, l.model AS model,
    l.uncached AS input_tokens, l.output AS output_tokens, l.cached AS cache_read_tokens, l.cache_write AS cache_write_tokens,
    CAST(l.reasoning AS Nullable(UInt64)) AS reasoning_tokens,
    if(p.model = '', 0, floor((l.uncached * r.1 + l.cached * r.2 + l.cache_write * r.3 + l.output * r.4) / 1e6 * 1e9 + 0.5) / 1e9) AS cost_usd,
    if(p.model = '', 'unknown', 'computed') AS cost_source,
    l.duration_ms AS duration_ms,
    if(l.repo != '', l.repo, loc.repo) AS repo, if(l.worktree != '', l.worktree, loc.worktree) AS worktree
FROM
(
    SELECT Timestamp, tool, turn_id, agent_id, query_source, if(model = '', '(unknown)', model) AS model,
        duration_ms, repo, worktree,
        if(LogAttributes['conversation.id'] != '', LogAttributes['conversation.id'], LogAttributes['thread_id']) AS sid,
        toUInt64OrZero(LogAttributes['input_token_count']) AS total_input,
        toUInt64OrZero(LogAttributes['cached_token_count']) AS cached,
        toUInt64(if(total_input > cached, total_input - cached, 0)) AS uncached,
        toUInt64OrZero(LogAttributes['output_token_count']) AS output,
        toUInt64OrZero(LogAttributes['cache_write_token_count']) AS cache_write,
        toUInt64OrZero(LogAttributes['reasoning_token_count']) AS reasoning
    FROM otel.otel_logs FINAL
    WHERE tool = 'codex' AND if(event_name = '', Body, event_name) = 'codex.sse_event' AND event_kind = 'response.completed' AND sid != ''
) AS l
LEFT JOIN otel.codex_prices AS p ON p.model = l.model
LEFT JOIN (SELECT tool, session_id, repo, worktree FROM otel.session_location FINAL) AS loc
    ON loc.tool = l.tool AND loc.session_id = l.sid
ARRAY JOIN [if(l.total_input > p.long_context_threshold AND p.long_input > 0,
               (p.long_input, p.long_cached, p.long_cache_write, p.long_output),
               (p.input, p.cached_input, p.cache_write, p.output))] AS r
COMMENT 'One row per model call';

CREATE OR REPLACE VIEW otel.v_codex_turns
(
    `session_id` String COMMENT 'session id',
    `turn_id` String COMMENT 'Claude prompt.id, Codex turn id',
    `started_at` DateTime64(9) COMMENT 'first record',
    `requests` UInt64 COMMENT 'model calls',
    `input_tokens` UInt64 COMMENT 'uncached input',
    `output_tokens` UInt64 COMMENT 'output',
    `cache_read_tokens` UInt64 COMMENT 'cache reads',
    `cache_write_tokens` UInt64 COMMENT 'cache writes',
    `reasoning_tokens` UInt64 COMMENT 'part of output',
    `cost_usd` Float64 COMMENT 'USD',
    `tokens_from` String COMMENT 'turn_span or records',
    `effort` String COMMENT 'reasoning effort'
) AS
WITH
recs AS
(
    SELECT sid, trace, at, end_at, turn, f_prompt, f_result, f_call, f_error, f_req, f_span, mdl, total_in, t_cr, t_in, t_out, t_cw, t_rs, effort FROM
    (
    SELECT if(LogAttributes['conversation.id'] != '', LogAttributes['conversation.id'], LogAttributes['thread_id']) AS sid,
        TraceId AS trace, toUnixTimestamp64Milli(Timestamp) AS at, at AS end_at,
        coalesce(nullIf(LogAttributes['turn.id'], ''), nullIf(LogAttributes['turn_id'], ''), '(none)') AS turn,
        if(event_name = '', Body, event_name) AS ev,
        toUInt8(ev = 'codex.user_prompt') AS f_prompt,
        toUInt8(ev = 'codex.tool_result') AS f_result,
        toUInt8(f_result AND NOT startsWith(LogAttributes['call_id'], 'exec-')) AS f_call,
        toUInt8((ev = 'codex.sse_event' AND event_kind = 'response.failed') OR (ev = 'codex.api_request' AND lower(success) = 'false')
            OR (f_result AND lower(success) = 'false')
            OR (ev = 'codex.tool_decision' AND lower(decision) IN ('reject', 'rejected', 'deny', 'denied', 'abort'))) AS f_error,
        toUInt8(sid != '' AND ev = 'codex.sse_event' AND event_kind = 'response.completed') AS f_req,
        toUInt8(0) AS f_span,
        toString(if(model = '', '(unknown)', model)) AS mdl,
        toUInt64OrZero(LogAttributes['input_token_count']) AS total_in,
        toUInt64OrZero(LogAttributes['cached_token_count']) AS t_cr,
        toUInt64(if(total_in > t_cr, total_in - t_cr, 0)) AS t_in,
        toUInt64OrZero(LogAttributes['output_token_count']) AS t_out,
        toUInt64OrZero(LogAttributes['cache_write_token_count']) AS t_cw,
        toUInt64OrZero(LogAttributes['reasoning_token_count']) AS t_rs,
        '' AS effort
    FROM otel.otel_logs FINAL
    WHERE tool = 'codex'
    )
    UNION ALL
    SELECT sid, trace, at, end_at, turn, f_prompt, f_result, f_call, f_error, f_req, f_span, mdl, total_in, t_cr, t_in, t_out, t_cw, t_rs, effort FROM
    (
    SELECT if(SpanAttributes['conversation.id'] != '', SpanAttributes['conversation.id'], SpanAttributes['thread_id']) AS sid,
        TraceId AS trace, toUnixTimestamp64Milli(Timestamp) AS at,
        greatest(at, intDiv(toUnixTimestamp64Nano(Timestamp) + toInt64(Duration), 1000000)) AS end_at,
        coalesce(nullIf(SpanAttributes['turn.id'], ''), nullIf(SpanAttributes['turn_id'], ''), '(none)') AS turn,
        SpanName AS ev, toUInt8(0) AS f_prompt, toUInt8(0) AS f_result, toUInt8(0) AS f_call, toUInt8(0) AS f_error, toUInt8(0) AS f_req,
        toUInt8(SpanName = 'session_task.turn') AS f_span,
        toString(if(model = '', '(unknown)', model)) AS mdl,
        toUInt64OrNull(SpanAttributes['codex.turn.token_usage.input_tokens']) AS u_total,
        toUInt64OrNull(SpanAttributes['codex.turn.token_usage.output_tokens']) AS u_out,
        u_total IS NOT NULL OR u_out IS NOT NULL AS usage,
        ifNull(toUInt64OrNull(SpanAttributes['codex.turn.token_usage.cached_input_tokens']), 0) AS u_cached,
        ifNull(toUInt64OrNull(SpanAttributes['codex.turn.token_usage.non_cached_input_tokens']),
            toUInt64(greatest(toInt64(ifNull(u_total, 0)) - toInt64(u_cached), 0))) AS u_in,
        if(usage, ifNull(u_total, u_in + u_cached), 0) AS total_in,
        if(usage, u_cached, 0) AS t_cr,
        if(usage, u_in, 0) AS t_in,
        if(usage, ifNull(u_out, 0), 0) AS t_out,
        if(usage, ifNull(toUInt64OrNull(SpanAttributes['codex.turn.token_usage.cache_write_input_tokens']), 0), 0) AS t_cw,
        if(usage, ifNull(toUInt64OrNull(SpanAttributes['codex.turn.token_usage.reasoning_output_tokens']), 0), 0) AS t_rs,
        SpanAttributes['codex.turn.reasoning_effort'] AS effort
    FROM otel.otel_traces FINAL
    WHERE tool = 'codex'
    )
),
traced AS
(
    SELECT trace, argMin(sid, at) AS tsid FROM recs WHERE sid != '' AND trace != '' GROUP BY trace
),
costed AS
(
    SELECT r.*, if(r.sid != '', r.sid, t.tsid) AS esid,
        toInt64(if(p.model = '', 0, floor(
            if(r.total_in > p.long_context_threshold AND p.long_input > 0,
                (r.t_in * p.long_input + r.t_cr * p.long_cached + r.t_cw * p.long_cache_write + r.t_out * p.long_output),
                (r.t_in * p.input + r.t_cr * p.cached_input + r.t_cw * p.cache_write + r.t_out * p.output)) / 1e6 * 1e9 + 0.5))) AS nanos
    FROM recs AS r
    LEFT JOIN traced AS t ON t.trace = r.trace
    LEFT JOIN otel.codex_prices AS p ON p.model = r.mdl
),
turns AS
(
    SELECT esid AS session_id, turn AS turn_id, min(at) AS first_ms, max(end_at) AS last_ms,
        countIf(f_prompt = 1) AS prompts, countIf(f_call = 1) AS tool_calls, countIf(f_error = 1) AS errors, countIf(f_req = 1) AS requests,
        sumIf(t_in, f_req = 1) AS r_in, sumIf(t_out, f_req = 1) AS r_out, sumIf(t_cr, f_req = 1) AS r_cr, sumIf(t_cw, f_req = 1) AS r_cw,
        sumIf(t_rs, f_req = 1) AS r_rs, sumIf(nanos, f_req = 1) AS r_nanos,
        countIf(f_span = 1) > 0 AS spanned,
        sumIf(t_in, f_span = 1) AS s_in, sumIf(t_out, f_span = 1) AS s_out, sumIf(t_cr, f_span = 1) AS s_cr, sumIf(t_cw, f_span = 1) AS s_cw,
        sumIf(t_rs, f_span = 1) AS s_rs, sumIf(nanos, f_span = 1) AS s_nanos,
        minIf(effort, f_span = 1 AND effort != '') AS effort
    FROM costed
    WHERE esid != '' AND (f_req = 1 OR f_prompt = 1 OR f_result = 1 OR f_error = 1 OR f_span = 1)
    GROUP BY session_id, turn_id
),
claimed AS
(
    SELECT session_id,
        sum(greatest(toInt64(s_in) - toInt64(r_in), 0)) AS c_in, sum(greatest(toInt64(s_out) - toInt64(r_out), 0)) AS c_out,
        sum(greatest(toInt64(s_cr) - toInt64(r_cr), 0)) AS c_cr, sum(greatest(toInt64(s_cw) - toInt64(r_cw), 0)) AS c_cw,
        sum(greatest(toInt64(s_rs) - toInt64(r_rs), 0)) AS c_rs, sum(greatest(s_nanos - r_nanos, 0)) AS c_nanos
    FROM turns
    WHERE turn_id != '(none)' AND spanned
    GROUP BY session_id
)
SELECT
    t.session_id AS session_id, t.turn_id AS turn_id,
    toDateTime64(fromUnixTimestamp64Milli(t.first_ms, 'UTC'), 9, 'UTC') AS started_at, t.requests AS requests,
    toUInt64(multiIf(t.turn_id = '(none)', greatest(toInt64(t.r_in) - c.c_in, 0), t.spanned, t.s_in, t.r_in)) AS input_tokens,
    toUInt64(multiIf(t.turn_id = '(none)', greatest(toInt64(t.r_out) - c.c_out, 0), t.spanned, t.s_out, t.r_out)) AS output_tokens,
    toUInt64(multiIf(t.turn_id = '(none)', greatest(toInt64(t.r_cr) - c.c_cr, 0), t.spanned, t.s_cr, t.r_cr)) AS cache_read_tokens,
    toUInt64(multiIf(t.turn_id = '(none)', greatest(toInt64(t.r_cw) - c.c_cw, 0), t.spanned, t.s_cw, t.r_cw)) AS cache_write_tokens,
    toUInt64(multiIf(t.turn_id = '(none)', greatest(toInt64(t.r_rs) - c.c_rs, 0), t.spanned, t.s_rs, t.r_rs)) AS reasoning_tokens,
    multiIf(t.turn_id = '(none)', greatest(t.r_nanos - c.c_nanos, 0), t.spanned, t.s_nanos, t.r_nanos) / 1e9 AS cost_usd,
    if(t.turn_id != '(none)' AND t.spanned, 'turn_span', 'records') AS tokens_from,
    t.effort AS effort
FROM turns AS t
LEFT JOIN claimed AS c ON c.session_id = t.session_id
COMMENT 'Codex turns; (none): no turn id';
