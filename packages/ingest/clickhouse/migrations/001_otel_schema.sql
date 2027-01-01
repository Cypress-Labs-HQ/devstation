-- v1: the otel database and the two agent-telemetry tables, tuned on the prototype
-- (docs/plans/clickhouse.md section 2). Never edit this file once applied: its checksum is pinned;
-- add a new migration instead.
--
-- Base columns are exactly the OpenTelemetry ClickHouse exporter's (v0.167.0 logs_table.sql and
-- traces_table.sql), so its INSERT works unchanged with create_schema: false. Changes vs its default:
--  1. MATERIALIZED hot attributes (event_name, session_id, prompt_id, tool_name, agent_id, query_source,
--     tool/repo/worktree, tokens, cost, duration, decision, command, prompt): a Map lookup reads the whole
--     map column per row; a materialized column reads one small column.
--  2. ORDER BY (tool, session_id, Timestamp) in daily partitions: session drill-downs read a few
--     granules, window totals prune by partition.
--  3. Text indexes on lower(Body), lower(prompt) and lower(command).
--  4. TTL 365 days (the agent/ retention default) with ttl_only_drop_parts=1: expiry drops whole days.
--  5. engineer and team (resource attributes devstation.engineer / devstation.team) for team hosting
--     later; empty locally.
-- Identity attributes never reach these tables: the collector's ClickHouse branch redacts them (M3).
-- The record-hash dedupe (ReplacingMergeTree) is M2's, not this file's.
CREATE DATABASE IF NOT EXISTS otel;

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
    `session_id` String MATERIALIZED if(LogAttributes['session.id'] != '', LogAttributes['session.id'], LogAttributes['conversation.id']) CODEC(ZSTD(3)),
    `prompt_id` String MATERIALIZED LogAttributes['prompt.id'] CODEC(ZSTD(3)),
    `agent_id` String MATERIALIZED LogAttributes['agent_id'] CODEC(ZSTD(3)),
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
    INDEX idx_trace_id TraceId TYPE text(tokenizer = 'array'),
    INDEX idx_log_attr_key mapKeys(LogAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_log_attr_value mapValues(LogAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_lower_body lower(Body) TYPE text(tokenizer = 'splitByNonAlpha'),
    INDEX idx_prompt lower(prompt) TYPE text(tokenizer = 'splitByNonAlpha'),
    INDEX idx_command lower(command) TYPE text(tokenizer = 'splitByNonAlpha'),
    INDEX idx_event_name event_name TYPE set(256) GRANULARITY 1,
    INDEX idx_prompt_id prompt_id TYPE bloom_filter(0.01) GRANULARITY 1,
    INDEX idx_agent_id agent_id TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toDate(Timestamp)
ORDER BY (tool, session_id, Timestamp)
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
    `session_id` String MATERIALIZED if(SpanAttributes['session.id'] != '', SpanAttributes['session.id'], SpanAttributes['conversation.id']) CODEC(ZSTD(3)),
    `agent_id` String MATERIALIZED SpanAttributes['agent_id'] CODEC(ZSTD(3)),
    `tool_name` LowCardinality(String) MATERIALIZED SpanAttributes['tool_name'],
    `query_source` LowCardinality(String) MATERIALIZED SpanAttributes['query_source_safe'],
    `model` LowCardinality(String) MATERIALIZED SpanAttributes['model'],
    `engineer` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.engineer'],
    `team` LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.team'],
    INDEX idx_trace_id TraceId TYPE text(tokenizer = 'array'),
    INDEX idx_span_attr_key mapKeys(SpanAttributes) TYPE text(tokenizer = 'array'),
    INDEX idx_duration Duration TYPE minmax GRANULARITY 1,
    INDEX idx_span_name SpanName TYPE set(512) GRANULARITY 1
)
ENGINE = MergeTree
PARTITION BY toDate(Timestamp)
ORDER BY (tool, session_id, Timestamp)
TTL toDateTime(Timestamp) + INTERVAL 365 DAY DELETE
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, text_index_dictionary_block_size = 8192;
