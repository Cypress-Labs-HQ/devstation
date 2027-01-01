-- apply: alter
-- v4 (docs/plans/clickhouse.md M4): the base views telemetry_sql documents, and comments on every
-- table. Never edit this file once applied: its checksum is pinned; add a new migration.
--
-- The comments are the source of telemetry_sql's schema doc (read-path sql.ts, generated from
-- system.tables and system.columns): keep them short, the doc has a size cap.
--
-- Dedupe: the views read otel_logs and session_location with FINAL, so an exporter retry or a replay
-- that has not been merged yet is counted once. Identity attributes never reach ClickHouse (the
-- collector and the rebuild drop them), and the views expose no attribute map.
--
-- bash_class is read-path bash-class.ts bashClassSql('c.command'), pasted; a unit test keeps the two
-- equal and an int test checks it against bashCommandClass on generated commands. ClickHouse SQL
-- functions are global (CREATE FUNCTION needs a grant on *.*, which the writer does not have), so the
-- expression is inlined.

ALTER TABLE otel.otel_logs MODIFY COMMENT 'Raw log records; FINAL dedupes; attributes: LogAttributes[''key'']';

ALTER TABLE otel.otel_traces MODIFY COMMENT 'Raw spans; FINAL dedupes; attributes: SpanAttributes[''key'']';

ALTER TABLE otel.session_location MODIFY COMMENT 'Where a session ran (repo, worktree, branch); FINAL';

ALTER TABLE otel.session_links MODIFY COMMENT 'A session''s commits, pushes and PRs (at, kinds, sha, pr_number, pr_repo_key)';

ALTER TABLE otel.pr_outcomes MODIFY COMMENT 'One row per PR (repo_key, pr_number): state, merged_at, ci_runs, ci_failures; FINAL';

ALTER TABLE otel.repo_alias MODIFY COMMENT 'Repo spelling (alias, lowercased) to GitHub repo_key';

ALTER TABLE otel.codex_prices MODIFY COMMENT 'Codex API prices, USD per 1M tokens';

CREATE OR REPLACE VIEW otel.v_requests
(
    `Timestamp` DateTime64(9) COMMENT 'request time',
    `tool` LowCardinality(String) COMMENT 'claude-code or codex',
    `session_id` String COMMENT 'session id',
    `turn_id` String COMMENT 'Claude prompt.id, Codex turn id',
    `agent_id` String COMMENT 'subagent id; empty: main agent',
    `query_source` LowCardinality(String) COMMENT 'Claude: repl_main_thread, agent:builtin:<type>, compact, ...',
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
    l.Timestamp AS Timestamp, l.tool AS tool, l.session_id AS session_id, l.turn_id AS turn_id, l.agent_id AS agent_id,
    l.query_source AS query_source, l.model AS model,
    l.uncached AS input_tokens, l.output AS output_tokens, l.cached AS cache_read_tokens, l.cache_write AS cache_write_tokens,
    CAST(l.reasoning AS Nullable(UInt64)) AS reasoning_tokens,
    if(p.model = '', 0, round((l.uncached * r.1 + l.cached * r.2 + l.cache_write * r.3 + l.output * r.4) / 1e6, 9)) AS cost_usd,
    if(p.model = '', 'unknown', 'computed') AS cost_source,
    l.duration_ms AS duration_ms,
    if(l.repo != '', l.repo, loc.repo) AS repo, if(l.worktree != '', l.worktree, loc.worktree) AS worktree
FROM
(
    SELECT Timestamp, tool, session_id, turn_id, agent_id, query_source, if(model = '', '(unknown)', model) AS model,
        duration_ms, repo, worktree,
        toUInt64OrZero(LogAttributes['input_token_count']) AS total_input,
        toUInt64OrZero(LogAttributes['cached_token_count']) AS cached,
        toUInt64(if(total_input > cached, total_input - cached, 0)) AS uncached,
        toUInt64OrZero(LogAttributes['output_token_count']) AS output,
        toUInt64OrZero(LogAttributes['cache_write_token_count']) AS cache_write,
        toUInt64OrZero(LogAttributes['reasoning_token_count']) AS reasoning
    FROM otel.otel_logs FINAL
    WHERE tool = 'codex' AND event_name = 'codex.sse_event' AND event_kind = 'response.completed' AND session_id != ''
) AS l
LEFT JOIN otel.codex_prices AS p ON p.model = l.model
LEFT JOIN (SELECT tool, session_id, repo, worktree FROM otel.session_location FINAL) AS loc
    ON loc.tool = l.tool AND loc.session_id = l.session_id
ARRAY JOIN [if(l.total_input > p.long_context_threshold AND p.long_input > 0,
               (p.long_input, p.long_cached, p.long_cache_write, p.long_output),
               (p.input, p.cached_input, p.cache_write, p.output))] AS r
COMMENT 'One row per model call (Claude api_request, Codex response.completed)';

CREATE OR REPLACE VIEW otel.v_tool_calls
(
    `Timestamp` DateTime64(9) COMMENT 'call end',
    `tool` LowCardinality(String) COMMENT 'claude-code or codex',
    `session_id` String COMMENT 'session id',
    `turn_id` String COMMENT 'Claude prompt.id, Codex turn id',
    `agent_id` String COMMENT 'subagent id; empty: main agent',
    `tool_use_id` String COMMENT 'Claude tool_use_id, Codex call_id',
    `tool_name` String COMMENT 'MCP tools as mcp__<server>__<tool>',
    `success` Nullable(Bool) COMMENT 'NULL when not reported',
    `duration_ms` Float64 COMMENT 'ms',
    `error` String COMMENT 'of a failed call',
    `bash_class` LowCardinality(String) COMMENT 'Claude Bash: ci-watch, sleep-poll, full-gate, ...',
    `command` String COMMENT 'Claude Bash command line',
    `skill` String COMMENT 'Claude Skill name',
    `input_bytes` UInt64 COMMENT 'tool input size',
    `result_bytes` UInt64 COMMENT 'tool result size',
    `nested` Bool COMMENT 'Codex call by code-mode exec',
    `repo` String COMMENT 'tag, else session_location',
    `worktree` String COMMENT 'tag, else session_location'
) AS
SELECT
    c.Timestamp AS Timestamp, c.tool AS tool, c.session_id AS session_id, c.turn_id AS turn_id, c.agent_id AS agent_id,
    if(c.tool_use_id != '', c.tool_use_id, c.LogAttributes['call_id']) AS tool_use_id,
    multiIf(
        c.tool = 'codex' AND c.LogAttributes['mcp_server'] != '' AND c.tool_name != '',
            concat('mcp__', c.LogAttributes['mcp_server'], '__', c.tool_name),
        c.tool = 'claude-code' AND JSONExtractString(c.LogAttributes['tool_parameters'], 'mcp_server_name') != ''
            AND JSONExtractString(c.LogAttributes['tool_parameters'], 'mcp_tool_name') != '',
            concat('mcp__', JSONExtractString(c.LogAttributes['tool_parameters'], 'mcp_server_name'), '__',
                JSONExtractString(c.LogAttributes['tool_parameters'], 'mcp_tool_name')),
        c.tool_name) AS tool_name,
    multiIf(lower(c.success) = 'true', true, lower(c.success) = 'false', false, NULL) AS success,
    c.duration_ms AS duration_ms,
    coalesce(nullIf(c.LogAttributes['error'], ''), c.LogAttributes['error.message']) AS error,
    if(c.tool = 'claude-code' AND c.tool_name = 'Bash', if(match(c.command, '^[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]*$'), '(unrecorded)', multiIf(match((replaceRegexpOne(c.command, '^[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]*(?:(?:cd|export|source|nvm[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+use)(?:[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}][^&;|]*)?(?:&&|;)[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]*)*', '') AS bash_cmd_stripped), '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:gh[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+run[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:watch|list|view)|gh[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+pr[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+checks)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'ci-watch', arrayExists(x -> toFloat64(x[1]) * multiIf(x[2] = 'm', 60, x[2] = 'h', 3600, x[2] = 'd', 86400, 1) >= 5, extractAllGroups(replaceRegexpAll(bash_cmd_stripped, '([\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])', '\\1\\1'), '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])sleep[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(\\d+(?:\\.\\d+)?)([smhd]?)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])')) OR match(bash_cmd_stripped, '(?:^|[;&|({\\n\'"]|\\bdo[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]|\\bthen[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]|\\belse[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}])[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]*(?:until|while)[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]'), 'sleep-poll', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:playwright)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])') OR match(bash_cmd_stripped, 'test:e2e(?:$|[^\\w:-])'), 'e2e', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:(?:pnpm|npm)[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:run[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+)?(?:check|lint|typecheck|test))(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'full-gate', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:vitest)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'test-targeted', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:npm[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:ci|install|i)|pnpm[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:install|i))(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'install', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:(?:pnpm|npm)[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:run[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+)?build|vite[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+build|tsc)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'build', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:eslint|prettier|oxlint)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'lint-format', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:git(?:[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+-[Cc][\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+[^\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+)*[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:commit|push))(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'git-commit-push', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:git(?:[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+-[Cc][\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+[^\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+)*[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:fetch|pull|rebase|merge|worktree))(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'git-sync', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:docker(?:-compose)?|colima)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'docker', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:curl|wget)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'http', match(bash_cmd_stripped, '(?:^|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])(?:python3?|node[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]+(?:-e|--eval)|tsx)(?:$|[\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF};&|(){}\'"\\x60])'), 'script', extract(bash_cmd_stripped, '^[^\\t\\n\\v\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]*') IN ('cat', 'sed', 'grep', 'rg', 'ls', 'find', 'head', 'tail', 'wc'), 'read-search', 'other')), '') AS bash_class,
    c.command AS command,
    if(c.tool = 'claude-code' AND c.tool_name = 'Skill',
        coalesce(nullIf(JSONExtractString(c.LogAttributes['tool_parameters'], 'skill_name'), ''), '(unknown)'), '') AS skill,
    toUInt64OrZero(c.LogAttributes['tool_input_size_bytes']) AS input_bytes,
    toUInt64OrZero(c.LogAttributes['tool_result_size_bytes']) AS result_bytes,
    toBool(c.tool = 'codex' AND startsWith(c.LogAttributes['call_id'], 'exec-')) AS nested,
    if(c.repo != '', c.repo, loc.repo) AS repo, if(c.worktree != '', c.worktree, loc.worktree) AS worktree
FROM otel.otel_logs AS c FINAL
LEFT JOIN (SELECT tool, session_id, repo, worktree FROM otel.session_location FINAL) AS loc
    ON loc.tool = c.tool AND loc.session_id = c.session_id
WHERE c.event_name IN ('tool_result', 'codex.tool_result') AND c.session_id != ''
COMMENT 'One row per finished tool call';

CREATE OR REPLACE VIEW otel.v_sessions
(
    `tool` LowCardinality(String) COMMENT 'claude-code or codex',
    `session_id` String COMMENT 'session id',
    `started_at` DateTime64(9) COMMENT 'first log record',
    `last_at` DateTime64(9) COMMENT 'last log record',
    `records` UInt64 COMMENT 'log records',
    `prompts` UInt64 COMMENT 'user prompts',
    `requests` UInt64 COMMENT 'model calls',
    `input_tokens` UInt64 COMMENT 'uncached input',
    `output_tokens` UInt64 COMMENT 'output',
    `cache_read_tokens` UInt64 COMMENT 'cache reads',
    `cache_write_tokens` UInt64 COMMENT 'cache writes',
    `cost_usd` Float64 COMMENT 'USD',
    `models` Array(String) COMMENT 'models used',
    `tool_calls` UInt64 COMMENT 'nested Codex calls excluded',
    `tool_failures` UInt64 COMMENT 'calls with success = false',
    `api_errors` UInt64 COMMENT 'failed model calls',
    `repo` String COMMENT 'tag, else session_location',
    `worktree` String COMMENT 'tag, else session_location',
    `branch` String COMMENT 'from session_location',
    `location_source` String COMMENT 'tag or session_location.source'
) AS
SELECT
    s.tool AS tool, s.session_id AS session_id, s.started_at AS started_at, s.last_at AS last_at, s.records AS records,
    s.prompts AS prompts, r.requests AS requests, r.input_tokens AS input_tokens, r.output_tokens AS output_tokens,
    r.cache_read_tokens AS cache_read_tokens, r.cache_write_tokens AS cache_write_tokens, r.cost_usd AS cost_usd,
    r.models AS models, t.tool_calls AS tool_calls, t.tool_failures AS tool_failures, s.api_errors AS api_errors,
    if(s.tag_repo != '', s.tag_repo, loc.repo) AS repo, if(s.tag_worktree != '', s.tag_worktree, loc.worktree) AS worktree,
    loc.branch AS branch, if(s.tag_repo != '' OR s.tag_worktree != '', 'tag', loc.source) AS location_source
FROM
(
    SELECT tool, session_id, min(Timestamp) AS started_at, max(Timestamp) AS last_at, count() AS records,
        countIf(event_name IN ('user_prompt', 'codex.user_prompt')) AS prompts,
        countIf(event_name = 'api_error' OR (event_name = 'codex.sse_event' AND event_kind = 'response.failed')
            OR (event_name = 'codex.api_request' AND lower(success) = 'false')) AS api_errors,
        anyIf(repo, repo != '') AS tag_repo, anyIf(worktree, worktree != '') AS tag_worktree
    FROM otel.otel_logs FINAL
    WHERE session_id != ''
    GROUP BY tool, session_id
) AS s
LEFT JOIN
(
    SELECT tool, session_id, count() AS requests, sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
        sum(cache_read_tokens) AS cache_read_tokens, sum(cache_write_tokens) AS cache_write_tokens,
        round(sum(cost_usd), 9) AS cost_usd, arraySort(groupUniqArray(model)) AS models
    FROM otel.v_requests
    GROUP BY tool, session_id
) AS r ON r.tool = s.tool AND r.session_id = s.session_id
LEFT JOIN
(
    SELECT tool, session_id, countIf(NOT nested) AS tool_calls, countIf(success = false) AS tool_failures
    FROM otel.v_tool_calls
    GROUP BY tool, session_id
) AS t ON t.tool = s.tool AND t.session_id = s.session_id
LEFT JOIN (SELECT tool, session_id, repo, worktree, branch, source FROM otel.session_location FINAL) AS loc
    ON loc.tool = s.tool AND loc.session_id = s.session_id
COMMENT 'One row per session, lifetime totals';

