-- apply: rebuild
-- v2 (docs/plans/clickhouse.md M2): record-hash dedupe, the Codex columns of section 2, and the
-- dimension tables. Never edit this file once applied: its checksum is pinned; add a new migration.
--
-- "apply: rebuild": otel_logs and otel_traces change engine and ORDER BY, which ALTER cannot do. For
-- each CREATE TABLE below whose table exists, the runner (ch-migrate.ts) creates it as
-- <name>__rebuild, copies the inserted columns across (MATERIALIZED columns are recomputed), swaps the
-- two with EXCHANGE TABLES and drops the old one. The live table holds every row at every step, so a
-- run that stops anywhere re-runs cleanly. A table that does not exist is created as written.
--
-- Dedupe: ReplacingMergeTree keyed on rec_hash, cityHash64 over every column the exporter inserts
-- (ch-rows.ts LOG_COLUMNS / SPAN_COLUMNS; a unit test keeps the two lists equal). The exporter writes
-- map keys in byte order whatever their order on the wire, so the hash is a function of the record.
-- An exporter retry or a replay over live data inserts identical rows, and merges keep one. The daemon's rebuild runs
-- OPTIMIZE ... PARTITION ... FINAL on what it touched; queries that must be exact before a merge use FINAL.
CREATE TABLE IF NOT EXISTS otel.otel_logs
(
    `Timestamp` DateTime64(9) CODEC(Delta(8), ZSTD(3)),
    `TraceId` String CODEC(ZSTD(3)),
    `SpanId` String CODEC(ZSTD(3)),
    `TraceFlags` UInt8,
    `SeverityText` LowCardinality(String) CODEC(ZSTD(3)),
    `SeverityNumber` UInt8,
    `ServiceName` LowCardinality(String) CODEC(ZSTD(3)),
    `Body` String CODEC(ZSTD(3)),
    `ResourceSchemaUrl` LowCardinality(String) CODEC(ZSTD(3)),
    `ResourceAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(3)),
    `ScopeSchemaUrl` LowCardinality(String) CODEC(ZSTD(3)),
    `ScopeName` String CODEC(ZSTD(3)),
    `ScopeVersion` LowCardinality(String) CODEC(ZSTD(3)),
    `ScopeAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(3)),
    `LogAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(3)),
    `EventName` String CODEC(ZSTD(3)),
    -- hot attributes
    `tool` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.tool'],
    `repo` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.repo'],
    `worktree` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.worktree'],
    `event_name` LowCardinality(String) MATERIALIZED LogAttributes['event.name'],
    -- Codex: conversation.id, else thread_id (normalize.ts sessionIdFallback)
    `session_id` String MATERIALIZED multiIf(LogAttributes['session.id'] != '', LogAttributes['session.id'],
        LogAttributes['conversation.id'] != '', LogAttributes['conversation.id'], LogAttributes['thread_id']) CODEC(ZSTD(3)),
    `prompt_id` String MATERIALIZED LogAttributes['prompt.id'] CODEC(ZSTD(3)),
    -- Codex sse_event kind (response.completed carries the tokens)
    `event_kind` LowCardinality(String) MATERIALIZED LogAttributes['event.kind'],
    -- Claude prompt.id, else Codex turn.id / turn_id
    `turn_id` String MATERIALIZED if(LogAttributes['prompt.id'] != '', LogAttributes['prompt.id'],
        coalesce(nullIf(LogAttributes['turn.id'], ''), LogAttributes['turn_id'])) CODEC(ZSTD(3)),
    `agent_id` String MATERIALIZED LogAttributes['agent_id'] CODEC(ZSTD(3)),
    `parent_agent_id` String MATERIALIZED LogAttributes['parent_agent_id'] CODEC(ZSTD(3)),
    `tool_use_id` String MATERIALIZED LogAttributes['tool_use_id'] CODEC(ZSTD(3)),
    `query_source` LowCardinality(String) MATERIALIZED LogAttributes['query_source'],
    `tool_name` LowCardinality(String) MATERIALIZED LogAttributes['tool_name'],
    `model` LowCardinality(String) MATERIALIZED LogAttributes['model'],
    `decision` LowCardinality(String) MATERIALIZED LogAttributes['decision'],
    `decision_source` LowCardinality(String) MATERIALIZED LogAttributes['source'],
    `success` LowCardinality(String) MATERIALIZED LogAttributes['success'],
    `duration_ms` Float64 MATERIALIZED toFloat64OrZero(LogAttributes['duration_ms']),
    `cost_usd` Float64 MATERIALIZED toFloat64OrZero(LogAttributes['cost_usd']),
    `input_tokens` UInt64 MATERIALIZED toUInt64OrZero(LogAttributes['input_tokens']),
    `output_tokens` UInt64 MATERIALIZED toUInt64OrZero(LogAttributes['output_tokens']),
    `cache_read_tokens` UInt64 MATERIALIZED toUInt64OrZero(LogAttributes['cache_read_tokens']),
    `cache_creation_tokens` UInt64 MATERIALIZED toUInt64OrZero(LogAttributes['cache_creation_tokens']),
    `command` String MATERIALIZED if(LogAttributes['tool_name'] = 'Bash',
        coalesce(nullIf(JSONExtractString(LogAttributes['tool_parameters'], 'full_command'), ''),
                 JSONExtractString(LogAttributes['tool_parameters'], 'bash_command')), '') CODEC(ZSTD(3)),
    `prompt` String MATERIALIZED LogAttributes['prompt'] CODEC(ZSTD(3)),
    `engineer` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.engineer'],
    `team` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.team'],
    `rec_hash` UInt64 MATERIALIZED cityHash64(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, LogAttributes, EventName),
    INDEX idx_trace_id TraceId TYPE text(tokenizer = 'array'),
    INDEX idx_log_attr_key mapKeys(LogAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_log_attr_value mapValues(LogAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_lower_body lower(Body) TYPE text(tokenizer = 'splitByNonAlpha'),
    INDEX idx_prompt lower(prompt) TYPE text(tokenizer = 'splitByNonAlpha'),
    INDEX idx_command lower(command) TYPE text(tokenizer = 'splitByNonAlpha'),
    INDEX idx_event_name event_name TYPE set(256) GRANULARITY 1,
    INDEX idx_prompt_id prompt_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_agent_id agent_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_tool_use_id tool_use_id TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = ReplacingMergeTree
PARTITION BY toDate(Timestamp)
ORDER BY (tool, session_id, Timestamp, rec_hash)
TTL toDateTime(Timestamp) + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, text_index_dictionary_block_size = 8192;

CREATE TABLE IF NOT EXISTS otel.otel_traces
(
    `Timestamp` DateTime64(9) CODEC(Delta(8), ZSTD(3)),
    `TraceId` String CODEC(ZSTD(3)),
    `SpanId` String CODEC(ZSTD(3)),
    `ParentSpanId` String CODEC(ZSTD(3)),
    `TraceState` String CODEC(ZSTD(3)),
    `SpanName` LowCardinality(String) CODEC(ZSTD(3)),
    `SpanKind` LowCardinality(String) CODEC(ZSTD(3)),
    `ServiceName` LowCardinality(String) CODEC(ZSTD(3)),
    `ResourceAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(3)),
    `ScopeName` String CODEC(ZSTD(3)),
    `ScopeVersion` String CODEC(ZSTD(3)),
    `ScopeAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(3)),
    `SpanAttributes` Map(LowCardinality(String), String) CODEC(ZSTD(3)),
    `Duration` UInt64 CODEC(T64, ZSTD(3)),
    `StatusCode` LowCardinality(String) CODEC(ZSTD(3)),
    `StatusMessage` String CODEC(ZSTD(3)),
    `Events` Nested(Timestamp DateTime64(9), Name LowCardinality(String), Attributes Map(LowCardinality(String), String)) CODEC(ZSTD(3)),
    `Links` Nested(TraceId String, SpanId String, TraceState String, Attributes Map(LowCardinality(String), String)) CODEC(ZSTD(3)),
    `tool` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.tool'],
    `session_id` String MATERIALIZED multiIf(SpanAttributes['session.id'] != '', SpanAttributes['session.id'],
        SpanAttributes['conversation.id'] != '', SpanAttributes['conversation.id'], SpanAttributes['thread_id']) CODEC(ZSTD(3)),
    `agent_id` String MATERIALIZED SpanAttributes['agent_id'] CODEC(ZSTD(3)),
    `tool_name` LowCardinality(String) MATERIALIZED SpanAttributes['tool_name'],
    `query_source` LowCardinality(String) MATERIALIZED SpanAttributes['query_source_safe'],
    `model` LowCardinality(String) MATERIALIZED SpanAttributes['model'],
    -- Codex session_task.turn spans: the turn's token usage (normalize.ts CODEX.turnUsage)
    `turn_input_tokens` UInt64 MATERIALIZED toUInt64OrZero(SpanAttributes['codex.turn.token_usage.input_tokens']),
    `turn_cached_input_tokens` UInt64 MATERIALIZED toUInt64OrZero(SpanAttributes['codex.turn.token_usage.cached_input_tokens']),
    `turn_non_cached_input_tokens` UInt64 MATERIALIZED toUInt64OrZero(SpanAttributes['codex.turn.token_usage.non_cached_input_tokens']),
    `turn_cache_write_tokens` UInt64 MATERIALIZED toUInt64OrZero(SpanAttributes['codex.turn.token_usage.cache_write_input_tokens']),
    `turn_output_tokens` UInt64 MATERIALIZED toUInt64OrZero(SpanAttributes['codex.turn.token_usage.output_tokens']),
    `turn_reasoning_tokens` UInt64 MATERIALIZED toUInt64OrZero(SpanAttributes['codex.turn.token_usage.reasoning_output_tokens']),
    `engineer` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.engineer'],
    `team` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.team'],
    `rec_hash` UInt64 MATERIALIZED cityHash64(Timestamp, TraceId, SpanId, ParentSpanId, TraceState, SpanName, SpanKind, ServiceName, ResourceAttributes, ScopeName, ScopeVersion, SpanAttributes, Duration, StatusCode, StatusMessage, Events.Timestamp, Events.Name, Events.Attributes, Links.TraceId, Links.SpanId, Links.TraceState, Links.Attributes, ScopeAttributes),
    INDEX idx_trace_id TraceId TYPE text(tokenizer = 'array'),
    INDEX idx_span_attr_key mapKeys(SpanAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_duration Duration TYPE minmax GRANULARITY 1,
    INDEX idx_span_name SpanName TYPE set(512) GRANULARITY 1
)
ENGINE = ReplacingMergeTree
PARTITION BY toDate(Timestamp)
ORDER BY (tool, session_id, Timestamp, rec_hash)
TTL toDateTime(Timestamp) + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, text_index_dictionary_block_size = 8192;

-- Dimension tables (section 2). The daemon writes them; each is re-derivable from a source it keeps,
-- so none needs a backup. '' means unknown. engineer is empty locally (section 7).

-- Where a session ran, from the agent's own log (read-path locate.ts). Shell-hook tags are in the
-- rows (repo, worktree) and take precedence, as in the index. Newest updated_at wins.
CREATE TABLE IF NOT EXISTS otel.session_location
(
    `engineer` LowCardinality(String) DEFAULT '',
    `tool` LowCardinality(String),
    `session_id` String,
    `repo` String,
    `worktree` String,
    `branch` String,
    `source` LowCardinality(String),
    `updated_at` DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (tool, session_id);

-- A session's commit, push and PR links, names only (index/outcomes/session/...). Replaced whole
-- on each refresh. pr_repo_key: the PR's repo as agent_outcomes resolves the link (GitHub's name from
-- the PR object stored under the link's spelling, else the spelling), lowercased; joins pr_outcomes
-- on (repo_key, pr_number). '' when the link has no PR.
CREATE TABLE IF NOT EXISTS otel.session_links
(
    `engineer` LowCardinality(String) DEFAULT '',
    `tool` LowCardinality(String),
    `session_id` String,
    `at` DateTime64(3, 'UTC'),
    `method` LowCardinality(String),
    `agent_id` String,
    `kinds` Array(LowCardinality(String)),
    `repo` String,
    `branch` String,
    `sha` String,
    `pr_number` Nullable(UInt32),
    `pr_repo_key` String,
    `pr_checked_at` Nullable(DateTime64(3, 'UTC'))
)
ENGINE = MergeTree
ORDER BY (tool, session_id, at);

-- One row per PR, keyed by GitHub's own repo name lowercased (repo_key), as agent_outcomes keys it
-- (index/outcomes/pr/...). Newest checked_at wins.
CREATE TABLE IF NOT EXISTS otel.pr_outcomes
(
    `engineer` LowCardinality(String) DEFAULT '',
    `repo_key` String,
    `pr_number` UInt32,
    `repo` String,
    `title` String,
    `url` String,
    `state` LowCardinality(String),
    `created_at` DateTime64(3, 'UTC'),
    `merged_at` Nullable(DateTime64(3, 'UTC')),
    `closed_at` Nullable(DateTime64(3, 'UTC')),
    `head_branch` String,
    `additions` UInt32,
    `deletions` UInt32,
    `commits` UInt32,
    `fix_rounds` UInt32,
    `ci_runs` UInt32,
    `ci_failures` UInt32,
    `ci_pending` UInt32,
    `ci_conclusions` Map(LowCardinality(String), UInt32),
    `ci_first_run_passed` Nullable(Bool),
    `final` Bool,
    `checked_at` DateTime64(3, 'UTC')
)
ENGINE = ReplacingMergeTree(checked_at)
ORDER BY (repo_key, pr_number);

-- Every repo spelling a link used, and every GitHub name, lowercased, to the repo GitHub reports
-- (renames, case), from the newest PR check: for repo filters, which match any spelling.
CREATE TABLE IF NOT EXISTS otel.repo_alias
(
    `engineer` LowCardinality(String) DEFAULT '',
    `alias` String,
    `repo_key` String,
    `repo` String,
    `checked_at` DateTime64(3, 'UTC')
)
ENGINE = MergeTree
ORDER BY alias;

-- Codex API-equivalent prices, USD per million tokens, from CODEX_PRICES (read-path normalize.ts).
-- The daemon replaces the rows from code at start, so a price change needs no migration. long_*
-- apply above long_context_threshold input tokens; 0 when the model has no long-context price.
CREATE TABLE IF NOT EXISTS otel.codex_prices
(
    `model` String,
    `input` Float64,
    `cached_input` Float64,
    `cache_write` Float64,
    `output` Float64,
    `long_input` Float64,
    `long_cached` Float64,
    `long_cache_write` Float64,
    `long_output` Float64,
    `long_context_threshold` UInt64
)
ENGINE = MergeTree
ORDER BY model;
