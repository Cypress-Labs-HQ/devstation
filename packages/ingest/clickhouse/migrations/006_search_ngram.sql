-- apply: alter
-- v6 (docs/plans/clickhouse.md M7): a skip index for telemetry_search's text match. Never edit this
-- file once applied: its checksum is pinned; add a new migration. A later rebuild-mode migration that
-- recreates these tables must carry the index in its CREATE TABLE.
--
-- telemetry_search matches the query, case folded, in the body or span name and in every attribute
-- value, and exact attributes, the worktree and the service on the record's value, else the resource's
-- (read-path ch-search.ts). Each of those texts is in this expression: the body or span name, the
-- attribute values and the resource values, joined by NUL and lowercased. The search filters on it
-- with LIKE '%text%' (lowercased) for the query and each exact value, so the index skips granules
-- whose 4-grams lack one of the text's (texts of 4 or more characters; shorter ones read every
-- granule). Measured (STATUS.md M7), 90 days at 6.4x the live volume: a query matching nothing went
-- from 1.3 s to 0.36 s, a rare exact attribute alone from 2.2 s to under 0.4 s. Size: live granules of
-- 8,192 records hold ~150k (logs) and ~270k (spans) distinct 4-grams, so 128 KiB filters with 2 hashes
-- answer "maybe" for a 4-gram not there about 6 % and 16 % of the time.
--
-- MATERIALIZE INDEX builds it for the existing parts in the background (a mutation); until then a
-- search reads those parts in full, with the same answer.

ALTER TABLE otel.otel_logs
    ADD INDEX IF NOT EXISTS idx_search_text lowerUTF8(concat(Body, '\0', arrayStringConcat(mapValues(LogAttributes), '\0'), '\0', arrayStringConcat(mapValues(ResourceAttributes), '\0')))
    TYPE ngrambf_v1(4, 131072, 2, 0) GRANULARITY 1;

ALTER TABLE otel.otel_logs MATERIALIZE INDEX idx_search_text;

ALTER TABLE otel.otel_traces
    ADD INDEX IF NOT EXISTS idx_search_text lowerUTF8(concat(SpanName, '\0', arrayStringConcat(mapValues(SpanAttributes), '\0'), '\0', arrayStringConcat(mapValues(ResourceAttributes), '\0')))
    TYPE ngrambf_v1(4, 131072, 2, 0) GRANULARITY 1;

ALTER TABLE otel.otel_traces MATERIALIZE INDEX idx_search_text;
