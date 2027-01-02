# Devstation: moving the query layer onto ClickHouse

Planning document, 2027-01-01. Inputs: DESIGN.md (unchanged), STATUS.md, `packages/read-path/src`, `packages/contracts/src/mcp.ts`, and a local prototype (a tuned schema, SQL functions, dimension tables, seven query patterns, a low-memory server config, load and lockdown results) that is not in the repo.

**State.** M1 to M9 are built (STATUS.md "ClickHouse M1" to "ClickHouse M9"). M1: ClickHouse in the stack behind `clickhouse.enabled` (off by default), the users, the migration runner with the v1 schema, and the `doctor` check. M1 differs from the text below in two places, both recorded in STATUS.md:
- **Users.** M1 has two: `devstation` (the writer: DDL and inserts on `otel`, for the daemon now and the collector from M3) and `agent_ro`. They are defined in the server's users config (rendered into the Compose file with SHA-256 passwords only), not created by SQL RBAC in a migration; the default user is removed. The split into `devstation_admin`, `otel_writer` and `devstation_ro` waits for the milestone that needs it.
- **Files.** Migrations live in `packages/ingest/clickhouse/migrations/` and the runner in `packages/ingest/src/ch-migrate.ts`, next to the stack code, instead of a new `packages/chstore`. M1 had no `-- apply:` header (only additive migrations); M2 added it.

**M2 as built** (STATUS.md "ClickHouse M2"): migration 002 (`-- apply: rebuild`, run by the same runner as copy + `EXCHANGE TABLES`) gives the raw tables the record-hash `ReplacingMergeTree`, the Codex columns and the dimension tables; `devstation clickhouse rebuild [--dry-run] [--from] [--to]` replaces `ch rebuild` and `ch replay`. Differences from the text below:
- **No replay collector.** The rebuild maps archive objects to the exporter's rows in TypeScript (`ch-rows.ts`), tested equal to the real exporter's rows. The exporter sorts attribute maps by key with Go's unstable sort; the mapping ports it.
- **`rec_hash`** covers every column the exporter inserts, not six.
- **Rebuild migrations** apply automatically (the copy is crash-safe and the tables are derived), not behind `--yes`.
- **Dimensions.** `session_links` is read from `index/outcomes/session/` objects (names only) and carries `pr_repo_key`; `pr_outcomes` keys on `repo_key` (lowercased GitHub name); `codex_prices` is written by the daemon from `CODEX_PRICES`, not by a migration.
- **Later.** `trace_session` moves to M5 (with the views), column `COMMENT`s to M4 (with the schema doc), `fix_ts` to M3.

**M3 as built** (STATUS.md "ClickHouse M3"): the collector fans out to `logs/clickhouse` and `traces/clickhouse` (route, agent-only filter, redact, the log time fix) with the `clickhouse` exporter as `otel_writer`, its own disk queue (1 GiB by bytes, `block_on_overflow: false`, retry up to 1 h); metrics stay archive-only. Differences from the text below:
- **Migration 003** drops `EventName` and the span `ScopeAttributes` and recreates the raw tables, then the daemon replays the whole archive (`-- replay: all`): the exporter inserts those columns only if its one `DESC TABLE` at start succeeded, so with them live and replayed rows would not always hash equal. `up` restarts the collector after any applied migration for the same reason.
- **Gap replay** runs on every `devstation up` from ClickHouse's newest row minus 1 h (not from failed hours in the collector metrics); rebuild-mode migrations replay their copy window the same way, through a marker file that survives a crash.
- **`clickhouse_ingest`** reads the exporter's sent/failed/queue metrics and the last catch-up instead of sending a test record; `clickhouse` and `clickhouse_schema` stay one check (M1).
- **Storage** is one line on the storage panel from `system.tables` (the writer cannot read `system.parts`); the Settings retention preview, `warnings.clickhouse_gb`, the purge's dimension refresh and the nightly `OPTIMIZE` of today's partition are not built.
- **Collector password** is plaintext in the Compose file's collector env (INSERT-only user; the file is 0600 when ClickHouse is on).

**M5 as built** (STATUS.md "ClickHouse M5"): `read_path.backend.telemetry_list` and `read_path.backend.token_spend` (`index` default | `clickhouse` | `shadow`, live), shadow diffs in `parity.log` and the `doctor` check `read_backends`, the ClickHouse backends of both tools, migration 005 and the parity harness (`packages/daemon/test/parity/`). Differences from the text below:
- **Reader.** The backends read as the writer with `readonly=1` and `max_execution_time` per request, not as `devstation_ro` (not split out yet); agent_ro's quota stays the agents'.
- **No `trace_session`.** Orphans (Codex spans, most `codex.api_request` logs) are attributed per query with a window over the trace: the session of the trace's earliest record naming one. The index also forgets a trace after 48 h of archive time; ClickHouse does not (live: no orphan that late).
- **Views.** 005 recreates `v_requests` (Codex session id as the index reads it, cost on the 1e-9 grid) and adds `v_codex_turns` (Codex only, tokens split as `turnTokens`), not a two-tool `v_turns`. The schema doc stays under its 3,400-byte cap by shorter comments and examples.
- **Session location.** `locateSessions` now finds sessions in logs and spans with the index's session id (the harness found sessions without a location row).
- **Speed.** At today's size these two tools are slower on ClickHouse (p50 ≈ 0.3–0.4 s, attribute maps decoded per query) than on the warm index (≈ 10–70 ms); the plan's gains are in search and timelines (M6, M7).
- **Off-by-4.** The prototype's totals counted `event_name = 'api_request'` (Claude's name) and found no Codex requests; Codex model calls are `codex.sse_event` / `response.completed`. ClickHouse now gives the index's 4 requests, $0.1513996, 3 sessions.

**M6 as built** (STATUS.md "ClickHouse M6"): `read_path.backend.telemetry_get` (one flag for all four views) and the ClickHouse backend of `telemetry_get` kind agent. Differences from the text below:
- **Summary and turns** are not `v_sessions`/`v_turns` SQL: ClickHouse returns the session's records, with only the attributes the fold reads (`FOLD_ATTRIBUTE_KEYS`), and the index's own fold, turn and prompt code runs on them (`rowToDecodedRecord`). Exact by construction; the SQL insights port is M8's.
- **Cursors** are per backend. Timeline and raw cursors are `(Timestamp, rec_hash, table)` on ClickHouse and `(time, object, index)` on the index; a cursor is always answered by the backend that issued it (so a flag flip mid-paging continues correctly), and one from a backend that cannot answer now is a 400 that says to start again without a cursor. Turns cursors are offsets, shared. Shadow does not compare cursored timeline and raw calls (counted as `skipped_cursor`).
- **Raw records** are rebuilt in OTLP JSON from the row, with every attribute value as text (the exporter's `AsString`), no `observedTimeUnixNano`, `eventName` or flags, and a key sent twice once: "record content exact" holds for what the exporter stores, not the archive's typed values.
- **Object keys.** The hour locator of a span is the hour it ended (when it was exported), not its start hour: turn spans run for hours.
- **Session ids.** ClickHouse matches the id as given and lowercased; two archive ids that differ only by case or by characters the index sanitizes are one session on the index and two on ClickHouse (none live).

**M7 as built** (STATUS.md "ClickHouse M7"): `read_path.backend.telemetry_search` (`index` default | `clickhouse` | `shadow`, live; kind agent only, kind app stays on the S3 scan) and the ClickHouse backend of `telemetry_search` (`read-path/src/ch-search.ts`), same contract and reply shaping as the index.
- **Match rule shared.** Both backends run one match and shaping code (`search-match.ts`); ClickHouse rows are adapted to the decoded record. ClickHouse keeps attribute values as text (the exporter's `AsString`; live keys carry numbers and strings for the same key), so both backends now match and show numbers and booleans as text, candidates and attributes in sorted key order; the index's replies change that much.
- **SQL.** The query lowercased with `LIKE` on one expression (text, attribute values, resource values joined by NUL, lowercased) instead of `positionCaseInsensitive` on each value, because migration 006 indexes that expression; the JS rule has the last word. Newest first in chunks of 1, 2, 4, … days, each `LIMIT` the matches still missing; no `FINAL` (a duplicate is adjacent in the order and skipped).
- **Migration 006** (`-- apply: alter`): `ngrambf_v1(4, 131072, 2, 0)` on that expression for both raw tables, with `MATERIALIZE INDEX`. Measured on 90 days at 6.4× the live volume: a query matching nothing 1.3 s → 0.37–0.52 s, a rare exact attribute alone 2.2 s → 0.39–0.55 s (the higher after the rebase on M6, on a busier machine). The text indexes of M1 and a tokenbf were measured and not used (tokens cannot answer substrings).
- **Cursor** `{c: {f, t, w, n, h, s}}`: the last row's (Timestamp ns, rec_hash, signal), the window pinned. A cursor is served by the backend that issued it whatever the flag says now (M6's `runOn`, counted in `skipped_cursor`); when ClickHouse cannot answer its cursor, a 400 says to search again without it. Shadow mode compares only whole answers: a first page with more to follow is skipped (`skipped_paged`).
- **Window.** `mcp.max_search_window_days` is now nullable (null, the default: 7 days, or `retention.agent_days` for agent searches when the backend is `clickhouse`); a number still wins. Shadow and index keep 7 days; trace lookups keep 7. The tool description is static wording true for both backends.
- **Tolerance.** A span that started in the window but reached the archive more than an hour after `to` (the SDK sends a span when it ends; the index reads objects to the hour after `to`) is found by ClickHouse only; the harness drops exactly those from ClickHouse's side. Live, 6 of 82k spans last over an hour.
- **Found by the harness and live:** the server sends 64-bit integers as JSON numbers, so a rec_hash read back rounded (the search now selects the position as text); the reader sent string parameters unescaped (a backslash, tab or newline failed or changed the value; fixed in `ch-read.ts`), and its mid-stream exception message kept a `\r`. (Live, a record quoting `__exception__` read as a server error, as M6 found and fixed.)


**M8 as built** (STATUS.md "ClickHouse M8"): the ClickHouse backend of `agent_insights` (`read-path/src/ch-insights.ts`) behind nine live flags `read_path.backend.agent_insights.<part>` (`index` default | `clickhouse` | `shadow`).
- **Flags.** `core` (rows, overall counts, turns and their cost percentiles, paging: what no section owns) plus one per section. ClickHouse serves a call only when `core` and every section it asks for are on `clickhouse`; otherwise the index serves and the parts on `shadow` or `clickhouse` are compared one by one (`ReadBackends.runParts`; each part its own `doctor` line and counters).
- **One query per call, not per section.** One pass over each raw table turns every record into cells (group key, cell, names, bucket, sums), summed in SQL; a section's cells are in the SQL only when it is asked for. TypeScript puts the sums back into the index's `SessionAgg` and runs the index's own `toInsights`, `histQuantile` and paging (`insights-answer.ts`, shared). No view and no migration.
- **Exact by port.** Attribute text read as JavaScript reads numbers (`numSql`, `jsRound`), `tool_parameters` keys as `JSON.parse` reads them (`jsonStr`: strings only; ClickHouse's `JSONExtractString` reads a number's digits), histogram buckets corrected against exact integer bounds (ClickHouse's `log` differs from V8's in the last digits), cost in integer nano-dollars.
- **Facts in nested levels.** A fact that reads other facts is computed one `SELECT` above them: as aliases of one `SELECT` the analyzer resolved a copy of each alias at every use (0.9–1.5 s of analysis per query, whatever the data); the Codex price lookup is written once over named inputs.
- **Orphans and tags** by narrow `GROUP BY`s joined back, not window functions: window functions over the wide rows ran the live server (768 MiB) out of memory.
- **Bash classes in TypeScript**, once per distinct command text: the SQL port's RE2 automata are memory ClickHouse does not track, and pushed the live server over its limit.
- **`telemetry_get` summary** keeps M6's fold (it yields the insights with the counts and turns it needs anyway); the insights SQL is not reused there.

**M9 as built** (STATUS.md "ClickHouse M9"): `agent_outcomes` on ClickHouse behind `read_path.backend.agent_outcomes` (`index` default | `clickhouse` | `shadow`, live), the item-4 answers as ClickHouse-only parts, and a routing line at the end of each tool description.
- **Outcomes: the index's code over ClickHouse's sources.** `agentOutcomes` (PR identity, attribution, rows, totals, the window split, paging) now reads `OutcomeSources`; the index's are the store objects, ClickHouse's (`ch-outcomes.ts`) are `session_links`, `pr_outcomes` and one pass summing each session's turns (M8's fact columns: first record, token-row nano-dollars, turn-span cost), from which TypeScript rebuilds the turns and runs the index's `attributionTurns` and `attribute`. So the plan's ASOF JOIN of turns to links is the index's `attribute()` (its tie order by target included), and the PR is found through the link's `pr_repo_key` (the PR the checker stored under that spelling), not `repo_alias`. Exact to the nano-dollar by construction; tolerance 1e-6 relative on cost and one 0.01 step on `hours_open` (it counts to now, which moves between the two calls).
- **Item 4 is ClickHouse-only.** The index keeps no per-run, per-decision or first-request data, so `subagent_runs`, `rejections`, `context_overhead` (agent_insights, overall only) and `telemetry_get view=subagents` are answered by ClickHouse whatever the flags (`ReadBackends.runClickHouse`: timed and counted under the call's parts, no shadow, no fallback). With ClickHouse off or failing they are a 400 that names the sections and what to do, not an empty section (which would read as "none"). The index's sections asked in the same call come from ClickHouse too (parity-proven by M8). No flags of their own.
- **SQL sketches checked against the data first.** `subagent_completed` carries the subagent's own `agent_id` (224 of 224 completions live), so no nearest-end join. Other side queries (`agent_summary`, `web_fetch_apply`, `compact`) carry `agent_id` too, so a run's prompt tokens are its first `agent:*` request's, not its first request's; the main thread is `repl_main_thread` or `sdk`. A hook rejection's rule is the nearest blocking `PreToolUse` hook of the same session and subagent at most 10 s before (live: 42 of 42 matched, 0-17 ms); the sketch's join had neither bound. A Bash rule's command is the decision's own `tool_parameters`. Codex decisions are counted too.
- **No views, no migration.** Three small queries (contexts: runs and main threads over the sessions' lives; rejections; and for view=subagents the outcome turns of one session); quantiles (nearest rank) and Bash classes in TypeScript.
- **Turn subagent fields** (`subagent_cost_usd`, `subagent_runs` on `TurnRow` and `TurnListItem`) are ClickHouse-backend only, computed from the records M6's fold already reads; absent when the index serves, and left out when shadow compares `telemetry_get`.
- **Descriptions.** Each of the seven ends with a routing line (`X → tool`); a test holds their total at or below 3,001 bytes, today's total before M9 with `telemetry_sql` already in it (the plan's "today plus the telemetry_sql budget" counted before `telemetry_sql` existed). After M9: 2,829.

**Goal.** Agent telemetry is queried from ClickHouse, not from index objects or raw scans. The S3 archive stays the source of truth, and the six MCP tools keep their output contracts. Measured on the prototype: a 7-day search went from 39 s to 10–125 ms, and the timeline of a session of about 65,000 rows from 67 s to 39–45 ms.

**Scope.** Only `kind=agent`. App telemetry (`app/`, 14-day life, deleted by the reaper) stays on the S3 scan path. DESIGN says production serves only `app/`, index-free, so that path stays portable (decision D2).

---

## 1. Target architecture

```
agents ──OTLP──► collector :4318 ─┬─ pipeline */archive: route ─────────► awss3 ──► RustFS (source of truth)
                                  │                                       queue: file_storage/queue (existing)
                                  └─ pipeline */ch: route, redact, ───────► clickhouse ──► ClickHouse (derived)
                                     fix_ts (logs, traces only)            queue: file_storage/ch_queue (own dir)
daemon ── DDL, dims, replay, retention ──► ClickHouse (user devstation_admin)
MCP/API ── fixed tools (devstation_ro) · telemetry_sql (agent_ro) ──► ClickHouse
```

- **Fan-out.** Each signal's OTLP receiver feeds two pipelines. Redaction (identity keys, the same list as `redact.ts`) runs only on the ClickHouse branch, so the archive stays raw as DESIGN requires. The metrics pipeline keeps its archive exporter only (decision D3).
- **ClickHouse exporter settings.** `create_schema: false`: the daemon owns the DDL, and the exporter then sends only INSERTs ([exporter README v0.167.0](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.167.0/exporter/clickhouseexporter/README.md)). It gets its own `sending_queue.storage`, `block_on_overflow: false` and `async_insert: false`. The prototype used `block_on_overflow: true`, which would let a stuck ClickHouse back-pressure the receiver and starve the archive. The exporter is beta for logs and traces.
- **Collector user** `otel_writer`: INSERT on the two raw tables only, so "only the collector writes, only the daemon deletes" holds.
- **No `depends_on` from the collector to ClickHouse.** The prototype gated the collector on ClickHouse health. In production a broken ClickHouse must never stop the archive.

**Failure modes**

| Case | Behaviour | Repair |
|---|---|---|
| ClickHouse down | Archive unaffected. The ClickHouse queue buffers on disk, bounded (about 1 GB); past that, batches drop and `otelcol_exporter_send_failed_*{exporter="clickhouse"}` rises. Reads fail with "ClickHouse unavailable" (or fall back to the index while it still exists, M4–M10). | Queue drains on restart. For drops, the daemon records the failed hours from collector metrics and runs a **gap replay** of those archive hours. |
| Archive (RustFS) down | ClickHouse keeps ingesting and reads work. The awss3 queue buffers, as today. | None needed in ClickHouse. |
| Colima down | Nothing listens, and agent data is lost on both paths. ClickHouse does not change this. | The stack supervisor (start-only). Recovering from local transcripts is deferred (D8). |
| Duplicates | Exporter retries are at-least-once, and replays overlap live data. | Tables are `ReplacingMergeTree` on a record hash (§2). The daemon runs `OPTIMIZE … PARTITION … FINAL` after a replay and nightly on today's partition. |

**Replay and rebuild** (`devstation ch rebuild`, `devstation ch replay --from --to`):
- The daemon runs a one-shot replay collector: `docker compose run --rm`, an OTLP receiver on an ephemeral loopback port, the ClickHouse branch only and no awss3. It then streams archive objects to it in key order. The prototype loaded 42,290 objects at 19 MB/s in 165 s.
- A replay never touches the archive.
- A full rebuild is blue/green:
  1. Create `otel_b` at the target schema.
  2. Add a second live exporter that writes to `otel_b`, and note time T0.
  3. Replay the objects whose uuidv7 key time is at or before T0 + 5 min. The overlap collapses through the record hash.
  4. Optimize, then check parity between `otel` and `otel_b` (counts per day × event).
  5. `EXCHANGE TABLES` for each table, which is atomic in the Atomic database engine.
  6. Drop the extra exporter and the old tables.

**Ports and resources**
- Canonical ports today: 4317, 4318, 4700, 5432, 9000 (S3), 9001 (console), 9324 (SQS), 41000–41999 (worktrees); the collector's 8888 is ephemeral.
- **Proposed: ClickHouse HTTP on `127.0.0.1:8123`.** It is ClickHouse's default and is referenced nowhere in the repo. The new setting is `ports.clickhouse_http`, applied on restart. Native 9000 stays inside the Compose network only, because it would clash with RustFS on the host. The collector dials `tcp://clickhouse:9000`, and the daemon uses `@clickhouse/client` over HTTP.
- `mem_limit: 1g` (the prototype ran at 2g and peaked at 276 MiB during the full load), `cpus: 2`, `max_server_memory_usage` 768 MiB. The prototype's low-memory config otherwise stays: small caches, background pools of 4, system logs removed, `query_log` with a 1-day TTL. Idle use was 275 MiB.

**Where the daemon fits.** It applies migrations at start, writes the dimension tables, runs replays, gap repair, nightly `OPTIMIZE` and retention, serves the tools through one `ChClient` (endpoint and credentials from config, like `store`) and reports health. The indexer runs in parallel until M10.

---

## 2. Schema

The base is `01_tuned_schema.sql`: exporter base columns unchanged so its INSERT works, materialized hot columns, `PARTITION BY toDate(Timestamp)`, `ORDER BY (tool, session_id, Timestamp)`, text indexes on `lower(Body)`, `lower(prompt)` and `lower(command)`, and `TTL … ttl_only_drop_parts=1`. The final schema changes it as follows:

```sql
-- otel_logs: changes vs the prototype
ENGINE = ReplacingMergeTree
ORDER BY (tool, session_id, Timestamp, rec_hash)
-- added columns
rec_hash    UInt64 MATERIALIZED cityHash64(Timestamp, TraceId, SpanId, Body, LogAttributes, ResourceAttributes),
session_id  String MATERIALIZED multiIf(LogAttributes['session.id'] != '', LogAttributes['session.id'],
                                        LogAttributes['conversation.id'] != '', LogAttributes['conversation.id'],
                                        LogAttributes['thread_id']),          -- Codex fallback (normalize.ts)
event_kind  LowCardinality(String) MATERIALIZED LogAttributes['event.kind'],   -- Codex response.completed
turn_id     String MATERIALIZED if(LogAttributes['prompt.id'] != '', LogAttributes['prompt.id'],
                                   coalesce(nullIf(LogAttributes['turn.id'], ''), LogAttributes['turn_id'])),
parent_agent_id String MATERIALIZED LogAttributes['parent_agent_id'],
tool_use_id String MATERIALIZED LogAttributes['tool_use_id'],
engineer    LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.engineer'],  -- empty locally (§7)
team        LowCardinality(String) MATERIALIZED ResourceAttributes['devstation.team'],
-- every column gets COMMENT '…' (the source of telemetry_sql's docs, §4)
```

`otel_traces` gets the same `rec_hash`, engine, `thread_id` fallback, `engineer`, `team` and the Codex turn-usage columns from `codex.turn.token_usage.*`.

**Trace attribution.** The indexer attributes a span without a session id to the first session seen on its trace. In ClickHouse this is `trace_session`, a refreshable materialized view (every 1 min, APPEND, last 2 days) that fills `ReplacingMergeTree ORDER BY TraceId` with `argMin(session_id, Timestamp)`. The views resolve a span's session as `if(session_id != '', session_id, ts.session_id)`.

**Dimension tables.** The daemon writes them. None is a source of truth: each is re-derivable from files the daemon already keeps.

| Table | Engine / key | Writer, when | Source (survives a rebuild) |
|---|---|---|---|
| `session_location` | ReplacingMergeTree(updated_at), (tool, session_id) | A location job every 30 s: sessions seen in the last hour without a row → `SessionLocator` → insert | Local transcripts (`locate.ts`), plus shell-hook tags when present |
| `session_links` | MergeTree, (tool, session_id, at) | Outcome checker, whenever link files change. Full refresh: insert into `_new`, then `EXCHANGE` | `links/claude.jsonl`, `links/backfill.jsonl` |
| `pr_outcomes` | ReplacingMergeTree(checked_at), (repo_id, pr_number) | Outcome checker, after each gh refresh | `index/outcomes/pr/…` objects (kept in S3) |
| `repo_alias` | MergeTree, alias | Outcome checker (it already resolves renames). Full refresh | gh repo lookups cached in the outcome objects |
| `codex_prices` | MergeTree, model | Migration, generated from `CODEX_PRICES` (as the SQL `bash_class` function is generated from `bash-class.ts`) | `normalize.ts` |

Every dimension table also gets an `engineer` column, empty locally.

**Codex views.** The normalization DESIGN requires is done in one place, now a view. The TS module stays as the spec, and its fixture tests run against both.

```sql
CREATE OR REPLACE VIEW otel.v_requests AS            -- DESIGN "Token normalization", one row per model call
SELECT Timestamp, tool, session_id, turn_id, agent_id, query_source, model, repo, worktree,
       input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens AS cache_write_tokens,
       NULL AS reasoning_tokens, cost_usd, 'reported' AS cost_source
FROM otel.otel_logs WHERE tool = 'claude-code' AND event_name = 'api_request'
UNION ALL
SELECT l.Timestamp, l.tool, l.session_id, l.turn_id, '', '', l.model, l.repo, l.worktree,
       greatest(0, tin - cached) AS input_tokens, toUInt64OrZero(LogAttributes['output_token_count']),
       cached, toUInt64OrZero(LogAttributes['cache_write_token_count']),
       toUInt64OrZero(LogAttributes['reasoning_token_count']),
       if(p.model = '', 0, round((greatest(0, tin - cached) * r.1 + cached * r.2
            + toUInt64OrZero(LogAttributes['cache_write_token_count']) * r.3
            + toUInt64OrZero(LogAttributes['output_token_count']) * r.4) / 1e6, 6)) AS cost_usd,
       if(p.model = '', 'unknown', 'computed')
FROM (SELECT *, toUInt64OrZero(LogAttributes['input_token_count']) AS tin,
             toUInt64OrZero(LogAttributes['cached_token_count']) AS cached
      FROM otel.otel_logs WHERE tool = 'codex' AND event_name = 'codex.sse_event' AND event_kind = 'response.completed') AS l
LEFT JOIN otel.codex_prices AS p ON p.model = l.model
ARRAY JOIN [if(tin > 272000 AND p.long_input > 0,
               (p.long_input, p.long_cached, p.long_cache_write, p.long_output),
               (p.input, p.cached_input, p.cache_write, p.output))] AS r;
```

- `v_turns`: Claude rows grouped by `prompt_id`; Codex turns from `session_task.turn` spans, with `tokens_from='turn_span'` and the `(none)` row as in `TurnRowSchema`.
- `v_tool_calls`: `tool_result` rows with the MCP-qualified tool label, `bash_class(command)` and the skill.
- `v_sessions`: lifetime aggregate per session, joined to `session_location`.
- Closing the prototype's Codex gap (off by 4 requests) is M5's acceptance test.

**Metrics: don't load them into ClickHouse** (D3).
- No tool reads metrics today: the indexer indexes logs and traces only.
- Metrics are 88% of the archive, and their cost totals disagree with the logs' (by about 20% on the prototype's data). The logs are the source of truth.
- Dropping them cuts a rebuild from 165 s to 39 s.
- The archive still keeps them raw, as DESIGN says. If one is needed later, add a filtered pipeline for named metrics (`filter` processor) and one `otel_metrics_sum` table. That is additive.

**Schema versioning.**
- Migrations are numbered SQL files (`packages/chstore/sql/NNN_name.sql`), each with a header `-- apply: alter | rebuild`. `otel.schema_migrations(version, name, checksum, applied_at)` records what has run.
- At start, the daemon applies pending migrations as `devstation_admin`.
- **Alter** covers most changes: `ADD COLUMN … MATERIALIZED` followed by `MATERIALIZE COLUMN`, `ADD INDEX` with `MATERIALIZE INDEX`, and new dimension tables. These are mutations, and they take seconds at 71 MB.
- **Rebuild** is for ORDER BY, partition key, engine or base-type changes. It runs the blue/green procedure in §1 and needs a flag the owner confirms (`devstation ch rebuild --yes`).
- Views, functions and row policies are not versioned. They are `CREATE OR REPLACE`d from code at every start.
- The guard is a test: a fresh database at version N must equal a database migrated 1→N (normalized `SHOW CREATE` for every table and view). Each migration's checksum is pinned.

---

## 3. MCP and API migration

**Flag.** A new setting, `read_path.backend` (Settings, applied live), maps each tool or view to `index | clickhouse | shadow`. The default is `index`.
- `shadow` serves the index answer, runs the ClickHouse query too, and appends any difference to `~/.devstation/parity.log`, capped at 10 MB. It costs milliseconds.
- The UI's API endpoints (`/api/telemetry/*`) call the same `Queries` methods, so the Sessions, Spend and Coding Sessions screens follow the flags with no change of their own.

**Reuse.**
- Aggregates run in SQL.
- Per-record views (timeline, raw, search) fetch rows and convert them with a `rowToDecodedRecord` adapter, so `classify`, `appTimelineEntry`, `snippetOf` and the compaction logic are reused as they are.
- Latency percentiles: SQL returns bucket counts on the same 10% grid (`floor(log(v)/log(1.1))`), and the TS `histQuantile` computes the percentiles. The results then match exactly.

**Parity harness.**
- The prototype's comparison scripts are the seed. They become `read-path/test/parity/*.int.test.ts`: the recorded fixtures are loaded into both a MemoryStore index and a throwaway ClickHouse (through the replay collector).
- fast-check generates inputs (windows, filters, group_by, sections, cursors), and each case asserts deep-equal output per tool, after normalizing the tolerated fields.
- A live check runs the same comparisons against the live data in shadow mode before each cutover.

| Tool / view | ClickHouse source | Tolerance |
|---|---|---|
| `token_spend` | `v_requests` GROUP BY, joined to `session_location` for repo and worktree | Exact. Cost within 1e-6 relative |
| `telemetry_list` (agent) | `v_sessions` lifetime + window aggregates | Exact. Same session set and order |
| `telemetry_get` summary | `v_sessions`, `v_turns`, section queries | Exact. `raw_keys`: see below |
| `telemetry_get` timeline | `otel_logs` ∪ `otel_traces` for the session, ORDER BY (Timestamp, rec_hash); cursor = (Timestamp, rec_hash) | Same entries. Order of same-nanosecond ties may differ |
| `telemetry_get` raw | Same rows, converted to `RawRecord` | Record content exact (identity already stripped). `key` is an hour locator |
| `telemetry_get` turns | `v_turns` + `anyIf(prompt, event_name='user_prompt')` (prototype b2) | Exact. Codex prompt found ±5 s, as `PROMPT_SLACK_MS` |
| `telemetry_search` | `positionCaseInsensitive` on Body and `mapValues`, exact attribute matches, newest first; cursor (Timestamp, rec_hash) | Same match set over 7 days. Then the **7-day cap is lifted** (§5) |
| `agent_insights` | One query per section (cost, cache, latency, quality, tools, skills, bash_commands, subagents) | Exact, with the ported histogram. Cut over one section at a time |
| `agent_outcomes` | `v_turns` ASOF JOIN `session_links` (prototype e1) + `pr_outcomes` via `repo_alias` | Exact to the cent (matched in the prototype) |
| `telemetry_*` kind=app | Unchanged (S3 scan) | n/a |

- **Object keys.** `raw_keys`, `source_key` and raw `key` cannot be exact: the exporter never sees the S3 key. They become the hour prefix `agent/<tool>/<signal>/YYYY/MM/DD/HH/`, from the row's event hour (the collector's write hour can be ±1 h). The contract still holds because the fields stay strings (D4).
- **The precomputed index.** The index stays on while any tool is on `index` or `shadow`, plus 14 days with every tool on `clickhouse` and a clean parity log. Then M10 retires it:
  - stops the indexer;
  - deletes `index/agent/`, `index/session/`, `index/spend/` and the trace map (report-first, with an audit entry);
  - removes the code.
  - It keeps `index/outcomes/` (gh results, not derived from raw) and `index/storage/` (the trend).
  - `devstation index rebuild` becomes an alias of `ch rebuild`.

---

## 4. The `telemetry_sql` tool

**Input.** `{ sql?: string, params?: Record<string, string|number>, max_rows?: int ≤ 5000 (default 200) }`.
- `params` bind as ClickHouse `{name:Type}` placeholders.
- Calling it with no `sql` returns the schema doc.

**Output.**

```ts
{ columns: {name: string, type: string}[], rows: unknown[][],   // JSONCompact rows, not objects
  row_count: number, truncated: boolean, truncated_by: "rows" | "bytes" | null,
  elapsed_ms: number, read_rows: number }
```

**Execution.**
- The query runs over HTTP as `agent_ro` with `default_format=JSONCompactEachRowWithNamesAndTypes`.
- **Byte cap in the tool:** the daemon reads the stream and counts bytes. At `mcp.response_cap_bytes / 2.2` (the same inner cap as `cappedResult`) it aborts the request, which cancels the query server-side, and returns `truncated_by: "bytes"`. This closes the prototype's gap, where `max_result_bytes` let a single-block result through.
- Row cap: the client stops at `max_rows`; the server-side `max_result_rows=5000` backs it up.

**`agent_ro` limits.** These come from the prototype profile, which passed 25 lockdown checks:
- `readonly=1`, `max_execution_time=10`, `max_memory_usage=256 MiB`, `max_threads=2`, `max_rows_to_read=5e8`, `max_query_size=64 KiB`;
- a quota of 2,000 queries an hour, plus `max_concurrent_queries_for_user=4`;
- no introspection, and no table functions (url, file, s3, remote denied);
- SELECT only on database `otel`, plus `SHOW COLUMNS` there;
- no `system.*`.

The user and its password are created by migration through SQL RBAC. The password is random, written at install to `~/.devstation/clickhouse.json` (0600), and never enters `config.json`.

**Docs for agents, sized to save context.**
- The tool description stays under 80 words. It names the views, the "prefer the views" rule and "call with no sql for the schema".
- The schema doc (about 1.5 KB) is generated at daemon start from `system.columns` COMMENTs on the views and dimension tables, so it can't drift. It lists each view with its grain, its key columns and one line of meaning, plus three example queries (spend by day, a session's slowest Bash calls, rejections by rule).
- Base tables are listed last, with the hint "Map columns: use `LogAttributes['key']`".
- A test caps the doc's size. That cap is a ratchet.

**Safety.**
- Identity never reaches ClickHouse: the collector redacts it, and a test asserts that no `user.*` or `organization.id` key exists in any row.
- Prompt and command text is exposed exactly as `telemetry_search` exposes it today.
- Results are marked as data. The description says row text is untrusted content.
- Calls are logged as SQL hash, duration and bytes only.
- Toggle: `mcp.sql_enabled` (default true).
- The 25 lockdown checks become an int test that runs in CI and in `doctor`.

---

## 5. The item-4 views

**Subagent runs.**
- In `agent_insights`: section `subagent_runs`, aggregated by type: `{type, runs, completed, failed, p50_prompt_tokens, cost_usd, requests, p50_duration_ms, tool_calls, tool_failures}`.
- Per run: `telemetry_get view=subagents`, paged. Each row: `{agent_id, type, turn_id, started_at, duration_ms, prompt_tokens, cost_usd, requests, tool_calls, top_tools, failures, outcome: completed | errored | no_completion, pr: number | null}`.

```sql
CREATE OR REPLACE VIEW otel.v_subagent_runs AS
SELECT session_id, agent_id, any(turn_id) AS turn_id,
       coalesce(nullIf(anyIf(LogAttributes['agent_type'], event_name = 'subagent_completed'), ''),
                splitByChar(':', anyIf(query_source, query_source LIKE 'agent:%'))[-1]) AS type,
       min(Timestamp) AS started_at, dateDiff('millisecond', min(Timestamp), max(Timestamp)) AS duration_ms,
       argMinIf(input_tokens + cache_read_tokens + cache_creation_tokens, Timestamp, event_name = 'api_request') AS prompt_tokens,
       sum(cost_usd) AS cost_usd, countIf(event_name = 'api_request') AS requests,
       countIf(event_name = 'tool_result') AS tool_calls,
       countIf(event_name = 'tool_result' AND success = 'false') + countIf(event_name = 'api_error') AS failures,
       multiIf(countIf(event_name = 'subagent_completed') > 0, 'completed',
               countIf(event_name IN ('api_error', 'api_retries_exhausted')) > 0, 'errored', 'no_completion') AS outcome
FROM otel.otel_logs WHERE tool = 'claude-code' AND agent_id != ''
GROUP BY session_id, agent_id;
```

Before building, check whether `subagent_completed` carries `agent_id` or only the parent's id. If only the parent's, join on `(session_id, agent_type, nearest end)`. The outcome's `pr` comes from the §3 attribution on `turn_id`.

**Rejections.** `agent_insights` section `rejections`: rows `{source, tool, rule, rejections, sessions, last_at}`.
- `rule` is the hook name when `source='hook'`, the Bash command class for Bash, and otherwise `(not reported)`. Claude does not report the config deny rule.

```sql
SELECT d.decision_source AS source, d.tool_name AS tool,
       multiIf(d.decision_source = 'hook', h.hook_name, d.tool_name = 'Bash', bash_class(c.command), '(not reported)') AS rule,
       count() AS rejections, uniqExact(d.session_id) AS sessions, max(d.Timestamp) AS last_at
FROM (SELECT * FROM otel.otel_logs WHERE event_name = 'tool_decision'
        AND lower(decision) IN ('reject','rejected','deny','denied','abort') AND Timestamp BETWEEN {from} AND {to}) AS d
ASOF LEFT JOIN (SELECT session_id, Timestamp, LogAttributes['hook_name'] AS hook_name FROM otel.otel_logs
        WHERE event_name = 'hook_execution_complete' AND toUInt32OrZero(LogAttributes['num_blocking']) > 0) AS h
  ON d.session_id = h.session_id AND d.Timestamp >= h.Timestamp
LEFT JOIN (SELECT tool_use_id, any(command) AS command FROM otel.otel_logs
        WHERE tool_use_id != '' AND command != '' GROUP BY tool_use_id) AS c ON c.tool_use_id = d.tool_use_id
GROUP BY source, tool, rule ORDER BY rejections DESC;
```

The prototype found both config and hook rejections in its 14 days of data. The ASOF join assumes a blocking hook completes just before its decision. The parity test checks it on recorded hook denials.

**Fixed context overhead.**
- `agent_insights` section `context_overhead`: `{by_day: [{day, kind: main | subagent:<type>, contexts, p50_tokens, p90_tokens}]}`, plus the top-level `p50_tokens` of the window.
- A context is a session's main thread, or one subagent run. Its overhead is the cached prefix of its first request: `cache_read + cache_write`, which leaves out the uncached prompt tail.
- It is a trend measure. The p50 over many contexts damps prompt noise, so a config trim shows as a step in `by_day`.

```sql
SELECT toDate(first_at) AS day, if(agent_id = '', 'main', concat('subagent:', type)) AS kind,
       count() AS contexts, quantileExact(0.5)(prefix) AS p50_tokens, quantileExact(0.9)(prefix) AS p90_tokens
FROM (SELECT session_id, agent_id, min(Timestamp) AS first_at,
             argMin(cache_read_tokens + cache_creation_tokens, Timestamp) AS prefix,
             splitByChar(':', any(query_source))[-1] AS type
      FROM otel.otel_logs WHERE tool = 'claude-code' AND event_name = 'api_request'
        AND (query_source = 'repl_main_thread' OR query_source LIKE 'agent:%')
      GROUP BY session_id, agent_id)
WHERE first_at BETWEEN {from} AND {to}
GROUP BY day, kind ORDER BY day, kind;
```

**Per-turn subagent cost.** `TurnListItem` and `TurnRow` get two additive fields: `subagent_cost_usd` and `subagent_runs`. In `v_turns` these are `sumIf(cost_usd, agent_id != '')` and `uniqExactIf(agent_id, agent_id != '')`; subagent records carry the parent's `prompt.id`. Added fields don't break existing readers. The schema check (`pnpm schemas --check`) is regenerated.

**Search window lifted.** On the ClickHouse backend, `mcp.max_search_window_days` defaults to the agent retention (365). kind=app keeps 7 days. The tool description drops "at most 7 days".

**Descriptions say which query to use.** Each tool description ends with one routing line. For example, on `telemetry_list`: "totals → token_spend; quality and latency → agent_insights; PR results → agent_outcomes; anything else → telemetry_sql". A test keeps the total bytes of the descriptions at or below today's plus the `telemetry_sql` budget.

---

## 6. Ops

**Retention and purge.**
- `retention.agent_days` drives the table TTL. When the setting changes, the daemon runs `ALTER TABLE … MODIFY TTL toDateTime(Timestamp) + INTERVAL N DAY` (the prototype's g5). With `ttl_only_drop_parts=1` and daily partitions, expiry drops whole days.
- A daily job also drops partitions older than the cutoff (`DROP PARTITION WHERE toDate(Timestamp) < cutoff`, the prototype's g3), so deletion does not depend on merge timing.
- The Settings retention preview adds ClickHouse rows and bytes from `system.parts`.
- The one-off purge (`/api/telemetry/purge`, `devstation telemetry purge`) deletes in both stores in one audited operation. ClickHouse drops by partition for all tools. With `--tool`, it runs `DELETE FROM … WHERE tool = ? AND Timestamp < cutoff`, a lightweight delete.
- Tolerance: S3 purges by the key's write hour and ClickHouse by event day. Both keep the boundary day whole.
- The purge also refreshes the dimension tables, so a fully purged session disappears from `session_location`.

**Storage.** The prototype used 71 MB for 14.2 days including metrics, which is 5.0 MB a day, so at most about 1.8 GB for 365 days at today's rate. Without metrics it is smaller. The raw archive is 219 MB a day uncompressed; its compression is being fixed separately. A new warning, `warnings.clickhouse_gb`, defaults to 5.

**Backups: none.**
- ClickHouse is rebuildable from the archive plus the dimension sources (link files, `index/outcomes/`, local transcripts).
- Rule: nothing may exist only in ClickHouse. Any new table must name its source in the table above.
- A full rebuild takes 39 s for 14 days without metrics, about 17 min for a year at today's rate. Gap replays cover hours, not the whole archive.

**Health and the supervisor.**
- `doctor` gains these checks:
  - `clickhouse`: `/ping` and `SELECT 1` as `devstation_ro`;
  - `clickhouse_schema`: the applied version equals the code's;
  - `clickhouse_ingest`: a test OTLP record reaches ClickHouse within 20 s;
  - `clickhouse_lockdown`: a short subset of the 25 checks.
- The overview's pipeline panel gains: ClickHouse up, ClickHouse exporter queue depth and failed sends (the collector's 8888 metrics, already scraped), ingest lag (newest ClickHouse Timestamp vs the newest archive object), and the last gap replay.
- The stack supervisor treats ClickHouse like the other services: start-only. If colima is up and the container is down, it runs `docker compose up -d clickhouse`. It never restarts a running container and never touches colima if it is running.
- Compose sets `restart: unless-stopped`.

**Upgrades and pinning.**
- Add `IMAGES.clickhouse: "clickhouse/clickhouse-server:26.8.<patch>"`. It is a contract change, like the other pins.
- An upgrade bumps the pin, runs the migration equality test, the lockdown suite and the parity suite against fixtures, then restarts.
- Rollback: the old pin. If the on-disk format refuses to downgrade, rebuild (seconds to minutes).
- Collector bumps: read the exporter changelog for INSERT column changes. With `create_schema: false`, new optional columns are ours to add with `ADD COLUMN IF NOT EXISTS`.

**`install` and `setup` changes.**
- `devstation install`: unchanged, except it generates `~/.devstation/clickhouse.json` if missing.
- `devstation up`: renders the ClickHouse service, its volume `clickhouse-data` (a named volume, as the other services use) and the collector fan-out.
- The daemon's start applies migrations.
- `agents setup`: **no change**. The agents still send to 4318. MCP registration is unchanged, and `telemetry_sql` appears on its own.

---

## 7. Team hosting later

- **Identity.** Keep stripping emails and account ids. Each engineer's collector stamps pseudonymous resource attributes instead: `devstation.engineer` (chosen in config, e.g. a GitHub login) and `devstation.team`. Their columns exist from M1 and are empty locally.
- **Row policies.**
  - Engineers: `CREATE ROW POLICY own ON otel.otel_logs FOR SELECT USING engineer = currentUser() TO engineer_role`.
  - Leads: `USING team IN (…) TO lead_role`.
  - The ClickHouse docs advise relying on row policies only for users read-only across the server, and note that row counts in `system.parts` still leak ([access rights](https://clickhouse.com/docs/operations/access-rights)). `agent_ro` already meets both conditions.
- **Cloud or self-hosted.**
  - ClickHouse Cloud Basic is billed per compute-unit-hour and scales to zero when idle; storage is billed per TB-month. SAML SSO is Enterprise only, and private networking starts at the Scale tier ([pricing](https://clickhouse.com/pricing)).
  - At about 5 MB a day per engineer, storage is trivial.
  - Recommendation: Cloud Basic for a team pilot, because of no ops. Self-hosted only if data may not leave a VPC.
- **Design now.**
  - Use one `ChClient` with endpoint and credentials in config.
  - Use only standard SQL: no host paths, no `file()`. Check that text indexes and refreshable views are available on Cloud before the pilot.
  - Put `engineer` in the dimension tables too.
  - Keep the team path additive: a second OTLP exporter from each laptop's collector to a team collector.
- **Defer.**
  - MCP auth and a remote MCP;
  - SSO;
  - sharing prompt and command text (a team-side `share_content` toggle that drops `prompt`, `tool_parameters` and `Body` of tool output before export);
  - cost allocation;
  - a team archive (S3 with a lifecycle rule, the same layout under `team/<engineer>/`).

---

## 8. Phased rollout

Sizes: S is at most one agent session, M is 2–3, L is 4 or more. Each milestone lands on `main` behind its flag, with its tests green, and is undone by turning the flag off.

| # | Milestone | Size | Depends on | Automated acceptance | Rollback |
|---|---|---|---|---|---|
| M1 | **ClickHouse dark.** The STATUS.md deviation entry; the ClickHouse service behind `clickhouse.enabled` (default false); pinned image; users (RBAC); migration runner with the v1 schema; `doctor` `clickhouse` check. The collector and readers are untouched | S | — | Int test: stack up with the flag on, migrations apply and re-apply as a no-op, fresh = migrated, the 25 lockdown checks pass. With the flag off, the Compose and collector render is byte-identical to today's (snapshot test) | Flag off; `docker volume rm` |
| M2 | **Replay and dimensions.** One-shot replay collector, `ch rebuild`, `ch replay`, the record-hash dedupe, the dimension writers, `codex_prices` generation | M | M1 | Fixture replay: per-event counts equal the fixtures. Replay twice + `OPTIMIZE` gives the same counts. Dimensions equal their sources. The archive is untouched (no put during replay) | Drop database `otel`, rerun |
| M3 | **Live dual-write**, with retention, TTL and purge in both stores | S | M2 | Records land in the archive and ClickHouse within 20 s. ClickHouse stopped: the archive receives everything, and ClickHouse catches up on restart. RustFS stopped: ClickHouse receives everything. M1's key-layout tests unchanged. After a purge, no ClickHouse rows are older than the cutoff | Flag off, re-render the collector |
| M4 | **`telemetry_sql`** + the schema doc + base views (`v_requests`, `v_tool_calls`, `v_sessions`) | M | M3 | The byte cap holds for a one-block result larger than the cap. Row cap. Lockdown via the tool. Doc under its size cap | `mcp.sql_enabled=false` |
| M5 | **Backend flag, shadow mode, parity harness; `token_spend` and `telemetry_list` cut over; Codex views** | M | M4 | fast-check parity for both tools. Codex requests equal the index (closes the off-by-4) | Flag back to `index` |
| M6 | **`telemetry_get`**: summary, turns, timeline, raw | M | M5 | Parity per view. Cursor paging returns each record exactly once (property). Pages under the cap | Flag |
| M7 | **`telemetry_search`** on ClickHouse; window lifted | S | M5 | Same match set as the index over 7-day windows. A 90-day search under 1 s on fixtures ×N | Flag |
| M8 | **`agent_insights`**, one section at a time; ported histogram | L | M6 | Exact parity per section, including percentiles | Flag per section |
| M9 | **`agent_outcomes`** + item-4 views (`subagent_runs`, `rejections`, `context_overhead`, turn subagent cost) + routing lines in descriptions | M | M8 | Outcomes to the cent. The new sections' outputs on fixture cases computed by hand. Description-size ratchet | Flag; new sections are optional |
| M10 | **Retire the index** after 14 clean days with all flags on ClickHouse | S | M9 | The indexer is off, index deletion is report-first then audited, `index/outcomes/` and `index/storage/` are kept, the full suite is green | Re-enable the indexer and `index rebuild` (kept until M10 + 1 release) |

Order rationale:
- M1–M3 change no answer.
- M4 gives agents value before any contract moves.
- Tools then move from the simplest to the largest, each behind shadow first.

---

## 9. Risks and open decisions for the owner

| # | Decision or risk | Recommended default |
|---|---|---|
| D1 | **Deviation from DESIGN.md.** DESIGN's non-goals exclude a metrics database and full-text indexing, and it says "every reader goes through the S3 API" and "search is a bounded scan". | Record it as Deviation 20 in STATUS.md, with a row under Owner decisions: "ClickHouse as a derived query store for agent telemetry; the S3 archive remains the source of truth; DESIGN.md unchanged." Do this in M1 |
| D2 | App telemetry in ClickHouse too? | **No.** App data stays on the S3 scan, which keeps the DESIGN production path portable. Revisit when app search becomes slow |
| D3 | Metrics in ClickHouse? | **No.** Archive only (reasons in §2) |
| D4 | Object keys in outputs become hour locators, not exact keys | **Accept.** The fields stay strings. Documented in the tool descriptions |
| D5 | ClickHouse memory in the colima VM | A 1 GiB cap (peak measured at 276 MiB). Check `colima list` for the VM size before M3 |
| D6 | When to retire the index | After 14 clean shadow and parity days with every tool on ClickHouse (M10) |
| D7 | `telemetry_sql` exposes prompt and command text to any MCP client | On by default, the same exposure as `telemetry_search` today. Toggle `mcp.sql_enabled` |
| D8 | Colima outages still lose data, because ClickHouse cannot help with nothing listening | Rely on the supervisor now. Defer recovery from local transcripts |
| R1 | The exporter is beta for logs and traces, and a collector bump can change its INSERT | Pin the version; `create_schema: false`; an int test on the INSERT columns for each bump |
| R2 | Duplicates visible between a retry and the next merge (no FINAL at query time) | Nightly and post-replay `OPTIMIZE`. Parity runs after optimize. Accepted at this scale |
| R3 | The rejection-rule and subagent-completion joins rest on attribute assumptions | Verify on captured records in M9 before shipping the sections |
