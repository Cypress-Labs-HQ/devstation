-- apply: alter
-- replay: all
-- v3 (docs/plans/clickhouse.md M3, live dual-write). Never edit this file once applied: its checksum is
-- pinned; add a new migration.
--
-- 1. No exporter "feature" columns. At start the clickhouse exporter (collector-contrib 0.167.0) runs
--    DESC TABLE once and inserts EventName (logs) and ScopeAttributes (traces) only if it saw them. If
--    ClickHouse does not answer at that moment (a reboot starts both containers together; the first
--    devstation up starts the collector before ClickHouse), it leaves them out for the collector's whole
--    life, and its rows would hash differently from the rebuild's (rec_hash covers every inserted
--    column), so live and replayed rows would not dedupe. Without the two columns the INSERT is the same
--    whatever the check saw. What they held: EventName, a source location on Codex logs only
--    ("event otel/src/..."); ScopeAttributes on spans, empty in every live span. The archive keeps both.
-- 2. The log time fix: the rebuild's mapping (ch-rows.ts) and the collector now give a log without
--    timeUnixNano its event.timestamp, so rows written before carry another Timestamp.
--
-- Both change rows, not only the table, so the raw tables are recreated empty and "replay: all" has the
-- daemon replay the whole archive afterwards (ch-sync.ts; 21 s for the live archive in M2). The copy a
-- rebuild migration makes would keep the old rows. ClickHouse is derived: nothing here exists only in
-- it. A run stopped anywhere re-runs cleanly; the replay marker is written before this runs.
DROP TABLE IF EXISTS otel.otel_logs SYNC;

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
    `rec_hash` UInt64 MATERIALIZED cityHash64(Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, LogAttributes),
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

DROP TABLE IF EXISTS otel.otel_traces SYNC;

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
    `rec_hash` UInt64 MATERIALIZED cityHash64(Timestamp, TraceId, SpanId, ParentSpanId, TraceState, SpanName, SpanKind, ServiceName, ResourceAttributes, ScopeName, ScopeVersion, SpanAttributes, Duration, StatusCode, StatusMessage, Events.Timestamp, Events.Name, Events.Attributes, Links.TraceId, Links.SpanId, Links.TraceState, Links.Attributes),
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
