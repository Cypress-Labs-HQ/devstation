# Devstation build status

Spec: `DESIGN.md` (unchanged). Scope of this build: Phases 0–2 for this repo only. Out of scope: the Scaffold track,
the M7 checks, the eval station.

## Phase state

| Phase | State |
| --- | --- |
| 0. Contracts, fixtures, fixture app, daemon skeleton, track directories | **Done.** M0 checks pass as automated tests |
| 1. Tracks: Ingest, Worktrees, Read path, UI | **Done.** Merged into branch `integration` (track tips 44c87d9, c03724c, 6631454, 72289f4) |
| 2. Integration, `devstation e2e`, database isolation and failure tests | **Done; merged to `main` (fast-forward to `ba8270f`) after lead review.** Replay e2e, all six isolation tests and all three failure tests pass as automated daemon-level tests. **Live `devstation e2e` passed all 7 steps** on 2026-12-18 (lead run, see "Live e2e") |
| Electron shell | **Merged** (`track/electron` into `integration` at `57fdacb`); M6 desktop checks automated against real Electron 45.8.1 |
| Devstation.app + Dock tile | **Installed** on this Mac from `track/dock-app`; see "Devstation.app in the Dock" |

## Public repo (2026-12-18)

- Published at https://github.com/roark-dev/devstation (public, MIT; owner request). Only `main` is pushed.
- Before publishing, `main`'s history was rewritten (`git filter-branch`, one file): the fixture scrub script
  `packages/contracts/scripts/build-fixtures.ts` had held the personal values it replaces. It now takes the hostname
  and home from the OS, replaces any email, and reads private names from the gitignored
  `.capture/scrub-names.json`. Regenerating the fixtures with it gives byte-identical output. All 40 commits were
  scanned afterwards: no personal email, hostname, home path, private server names or secrets; commit identities are
  the GitHub noreply address.
- The old history is kept locally only, as `backup/main-before-public`. **The `integration` and `track/*` branches
  still carry it: never merge or push them.** Bring later work onto `main` by cherry-pick or rebase.

## Live on this Mac (2026-12-18)

- Owner chose "stop it and go live": `docker stop preview-photo-queue-1 skill-connector-postgres-1` (undo:
  `docker start` each). All canonical ports were free before binding (lsof).
- LaunchAgent `dev.devstation.devstationd` written to `~/Library/LaunchAgents/` (via `installLaunchAgent`) and loaded
  with `launchctl bootstrap gui/501 …`; runs nvm Node 24.4.1 on `packages/daemon/src/main.ts` in this checkout.
  Undo: `launchctl bootout gui/$(id -u)/dev.devstation.devstationd && rm ~/Library/LaunchAgents/dev.devstation.devstationd.plist`.
- Daemon answers on 127.0.0.1:4700 and serves the built UI; it brought up `devstation` Compose (collector, RustFS,
  Postgres, ElasticMQ, all healthy).
- `devstation doctor`: docker, collector, store, postgres, queue, retention, OTLP round trip, gh, data location pass.
  Failing only on the owner's steps: `claude_code_settings`, `codex_settings` (`devstation agents setup`),
  `shell_hook` (`eval "$(devstation shell-init zsh)"` in `~/.zshrc`). `devstation` is not on PATH yet.
- Not verified: M2 "daemon running after logout and login" (manual).

## Fixes 2026-12-21 (branch `fix/timeline-doctor-storage`)

Not yet live: the running daemon still runs `main` until the lead merges and restarts it.

1. **Session timeline.** The reported symptom (timeline entries with `attributes: {}` and an empty `snippet`) did not
   reproduce: timeline entries have no such fields (`telemetry_search` matches do); the prompt is in the entry's
   `text`. Checked on the live daemon: a Claude Code and a Codex session started after prompt logging was turned on
   (records from 18:24Z on) show their prompt text in the timeline; earlier records carry `<REDACTED>` in both `prompt`
   and `prompt_text`. Actually missing for DESIGN's "turns, tool calls, durations and tokens": tool spans
   (`claude_code.tool`, `.tool.execution`, `.tool.blocked_on_user`, Codex `exec_command` …) had `tool_name: null`.
   Fix (`normalize.ts` `classify`): spans take `tool_name` from the record; the Claude Code prompt falls back to
   `prompt_text` when `prompt` is absent or `<REDACTED>`. Entry text stays capped at 2 KB, pages at the 50 KB cap.
   Tests: `read-path/test/timeline.test.ts` (fixtures for both tools, synthetic `prompt_text` records, fast-check:
   any prompt is a bounded prefix and every page fits the cap); `ui/test/screens.test.ts` (session page shows the
   escaped prompt, tool tag, duration); `daemon/test/ui-live.int.test.ts` now checks the fixture prompt and the `Bash`
   tag on the session page from a real daemon in Chrome (passed). Not done: no explicit turn grouping (Claude Code
   `prompt.id`, Codex `turn.id`); it would need a contract field.
2. **`doctor` queue check passed against another project's container.** Cause: the check only sent `ListQueues` to
   `queue.endpoint`; `preview-photo-queue-1` (another project) answers on 9324 while `devstation-elasticmq-1` has been
   exited since 2026-12-19. The overview had no queue check at all (only the collector's sending-queue depth).
   Fix: every published stack port (collector 4317/4318, RustFS endpoint + console, Postgres, ElasticMQ) must be
   published by this Compose project's own service, per `docker ps` (`parsePublishedPorts`). Another container: the
   check fails naming it (`… is held by container preview-photo-queue-1 (Compose project preview, service
   photo-queue), not devstation's elasticmq`), fix `stop it (docker stop …), then devstation up; or set
   queue.endpoint in config.json to another port`. A non-Docker process: fails with an `lsof` hint. Docker
   unreachable: ownership is not judged (the probes and the `docker` check decide). `up` names the holder in its
   port conflict. Contract: `ServiceCheck.name` gains `queue`; `health()` includes it when the queue is local, so the
   pipeline panel, the `check_failed:queue` warning/notification and the UI banner ("Queue (ElasticMQ)") show it.
   Tests: `ingest/test/ports.test.ts` (parser + property), `ingest/test/module.test.ts` "port ownership" (fakes:
   foreign ElasticMQ, foreign Jaeger on 4318, non-Docker 5432, Docker unreachable, `up` conflict),
   `daemon/test/overview.test.ts`, `ui/test/screens.test.ts`, and `ingest/test/stack.int.test.ts` (throwaway stack,
   its ElasticMQ stopped, a dummy listener on its port: doctor fails, passed). Live: once restarted, `doctor` and the
   overview will report the queue as down until `preview-photo-queue-1` is stopped and `devstation up` is run (owner
   decision; nothing was stopped).
3. **Stale storage, `job … failed` with `error: ""`.** Cause (from `~/.devstation/devstationd.log`): the daemon
   restarted at 2026-12-19T15:08Z while Docker (colima) was not running ("stack did not come up … Cannot connect to
   the Docker daemon"); RustFS was unreachable, so indexer and storage-accounting failed every tick (also the daily
   `storage-accounting-full` and `retention-sweep`). The empty error: the AWS SDK rethrows Node's `AggregateError`
   (message `""`, `code: ECONNREFUSED`) when `localhost` resolves to ::1 and 127.0.0.1 and both refuse; reproduced
   against a closed port. After the 18:19Z restart Docker came back at about 18:21Z, the stack's containers restarted
   on their own (`restart: unless-stopped`), and the jobs have succeeded since: no failure logged after
   18:21:04Z, `/api/storage` `taken_at` 18:24:35Z, indexer lag 16 s. Root cause is environmental, not our code.
   Fix: `contracts` `errorMessage`/`errorFields` (never empty: inner errors, code, AWS HTTP status, non-Error
   rejections, cause chain); the scheduler logs `{error, error_name, error_cause}`, e.g. `ECONNREFUSED: connect
   ECONNREFUSED ::1:9000; connect ECONNREFUSED 127.0.0.1:9000` / `AggregateError`; daemon start and stack-up logs and
   the ingest health details use the same text. The storage panel warns `storage_stale` when the snapshot is older
   than 2 × `jobs.storage_accounting_minutes` (10 min by default); the UI shows storage warnings already.
   Tests: `contracts/test/errors.test.ts` (+ property), `daemon/test/daemon.test.ts` scheduler, `read-path/test/
   overview.test.ts` (+ property). Not changed: the daemon tries `stack up` once at start and never retries; here the
   restart policy covered it, except `devstation-elasticmq-1`, which cannot start while 9324 is taken (bug 2).

Gates on this branch: `pnpm lint` 0, `pnpm typecheck` 0, `pnpm test` 0 (39 files, 354 tests), schemas `--check` 0.
Int: `ingest/test/stack.int.test.ts` 8/8 (first run: "restarting the store during a send" failed once with an
AWS SDK XML parse error from a `list` while RustFS was restarting; `waitFor` does not catch it; pre-existing, passed
on re-run), `daemon/test/ui-live.int.test.ts` 1/1, `daemon/test/cli.int.test.ts` + `failure.int.test.ts` 10/10.
Also fixed a flaky unit assertion (`down` without `-v` matched a random temp dir containing `-v`).

## MCP fixes and insights (2026-12-21, branch `feat/mcp-insights`)

Not live: the running daemon still runs `main`. **Going live needs an index rebuild**: the index format moves from 1 to 2
(`INDEX_FORMAT_VERSION`). After the new daemon starts it sees the v1 checkpoint, logs once "the index is in an older
format; run `devstation index rebuild`", and indexes nothing; MCP/API reads of v1 objects fail with that message
(409). Run `devstation index rebuild` (POST `/api/index/rebuild`) once: it reads every raw object, rewrites the
summaries, rollups and checkpoint, writes the new details and trace map, and deletes stale `index/agent/` and
`index/session/` objects. It never touches raw `agent/` or `app/` objects and is safe to repeat; nothing was run live.

Index v2 (contracts `index-objects.ts`; examples `session-summary.json`, `session-detail.json`, `checkpoint.json`;
schemas `session-detail.schema.json`, `trace-map.schema.json`):
- `index/session/<tool>/<id>.json` **session detail**: one entry per raw object holding the session's records
  `{k, t, n, min, max}` (key, trace id or null, record count, event-time range), per-hour mergeable aggregates (tokens
  by model and by model×worktree, cost source, query sources, prompts/commands, tool calls, errors by kind, retries,
  max_tokens stops, compactions, subagents, cache writes 5m/1h, cache outcomes and miss causes, ttft/api/turn_ttft
  histograms, summed api/tool/blocked-on-user/interaction/receive-wait time, per-tool calls/failures/rejections/time),
  and per-turn stats (Claude `prompt.id`, Codex `turn.id`). Idempotence is per entry (key, trace).
- `index/agent/<day>/<tool>/<id>.json` **summary**: a projection of the detail (counts, errors by kind, totals,
  by_model, `entry_count`, `raw_key_count`); `raw_keys` is gone from it.
- `index/_traces.json` **trace map**: `<tool>/<trace_id>` → session (first session seen in raw-key order wins) or, while
  unknown, the raw keys holding the trace's records. Records without a session id join the session of their trace,
  whichever arrives first; entries expire 48 h (of key time) after their hour, deterministically in rebuild and
  incremental passes. Written only on passes that read objects. Size: about 150 B per trace (82 entries for the
  fixtures); expect tens to low hundreds of KB on this Mac.

Bugs (tests in `read-path/test/insights.test.ts` unless noted):
1. **token_spend ignored `to`, widened `from` to midnight.** Fixed: whole UTC days inside the window come from the
   rollups; the partial days at either end come from the details of the sessions in those days' rollups, hour
   buckets wholly inside taken as indexed and the cut hours re-folded from raw. `from`/`to` are echoed exactly,
   inclusive. Tests: a window before the first request is empty; property: totals equal the raw rows for any window
   and every `group_by`.
2. **47 KB summary, 95 % raw_keys.** Fixed: `telemetry_get` summary returns `SessionView`: counts, totals, by_model,
   `insights`, `turns` (count + costliest 10), first 20 raw keys + `raw_keys_total` + `raw_keys_truncated`; full keys
   via the raw view. Degrades (keys, turns, then lists) to fit the cap. 600-object session < 8 KB (test).
3. **Codex spans with the session's trace id but no session id were not attached.** Fixed by the trace map (above).
   Tests: orphans before and after the attributed span, other traces stay out; one object per pass = rebuild;
   property: any batching = rebuild (details, summaries, rollups, trace map).
4. **Paging re-read every object per page.** Fixed: position cursor (event time, raw key, record index) over the
   detail's entries; a page loads only entries whose time range can hold it (gathered 16 → 64 → 300 records while the
   page has room), plus a 64-object LRU of decoded objects. Exactly-once: property over caps 3–30 KB, timeline and raw.
   App trace views keep offset cursors.
5. **error_count missed kinds.** Fixed: `errors` = api_error, api_retries_exhausted, internal_error, tool_failure,
   tool_rejected (`tool_decision` reject/rejected/deny/denied/abort); `error_count` is their sum (summary, list, view).
6. **telemetry_search had no cursor.** Added `cursor` (pins the window; position = key + record index) and
   `next_cursor`, `scan_capped` (stopped at 2,000 objects; the cursor continues the scan), `window_capped`, `from`,
   `to`. Tests: property paging = one big page; scan cap continuation.
7. **Silently ignored inputs.** `from` > `to` is rejected (`` `from` is after `to` ``) on list, search, spend,
   insights; `tool` on kind `app` is rejected; `service` on kind `agent` now filters by `service.name`.
8. **telemetry_list window vs lifetime.** Items keep lifetime fields and gain `window: {from, to, prompt_count,
   tool_call_count, error_count, totals}`. Property: window totals equal raw rows in the window, ≤ lifetime, and sum
   to token_spend.
9. **list kind=app returned 0.** Not a bug: the `app/e2e-astra/bookbuilder-*` objects (checked live, read-only) are
   Mastra spans plus "Error in agent stream" logs with no canonical lines (`devstation.unit.*`); app listing is
   canonical-lines only by DESIGN. Not changed.
10. **prompt_count included `/compact`; nested Codex tool calls double counted.** Fixed: `user_prompt` with
    `command_name` counts as `command_count`. Codex `tool_result` with `call_id` starting `exec-` (code-mode nested
    call, seen in Codex 0.178 and 0.179) is not counted in `tool_call_count`/turn tool calls; per-tool stats keep it.
    A heuristic: if Codex changes the id scheme, nested calls count twice again.

Insights (session view `insights`, and the new tool `agent_insights`):
- A cost split main (`repl_main_thread`, no source, Codex) / subagent (`agent:*`) / side (others), top 8 sources,
  subagents by type. B turns: per-turn tokens/cost/duration/tool calls/errors, costliest 10 in the view, p50/p90/max
  turn cost in `agent_insights`. Codex token rows carry no turn id, so Codex cost sits in turn `(none)`. C cache: hit
  rate (read / (input + read + write)), read/write, 5m vs 1h writes, outcomes, miss causes. D latency: ttft, api and
  Codex turn_ttft p50/p90/p99/mean/max (1.1-ratio histograms, exact n/sum/max), summed time in model / tools / blocked
  on user / interaction / Codex receive-wait (parallel work overlaps), slowest 8 tools. E quality: errors by kind,
  tool failure rate, top 10 tools by failures/rejections, retries exhausted (attempts, ms), max_tokens stops,
  compactions (auto/manual, pre/post tokens, duration).
- `agent_insights` (MCP tool and POST `/api/telemetry/insights`): `group_by` session | tool | day | worktree (default
  tool), window (default last 7 days), filters tool/worktree/session, `limit`/`cursor`; `overall` + rows (tokens,
  cost main/subagent/side, cache hit rate, ttft p50/p90, failure rate, rejections, compactions). Property: overall
  and rows equal token_spend for the window under every grouping.
- UI session page: an Insights panel (cost split, cache hit rate, ttft p50/p90, time in model/tools/waiting, tool
  failure rate, errors by kind, compactions, costliest turns). Test: `ui/test/screens.test.ts`.

Before/after (synthetic, in memory, same script on `main` and this branch; numbers printed by the script):
- Claude session of 1,500 objects (4,800 records): summary 51,178 → 7,103 bytes; timeline 32 pages read 48,000 raw
  objects (1.7 s) → 1,500 (0.13 s); raw 57 pages 85,500 → 1,500 objects (3.1 s → 0.16 s). Pages stay ≤ 51,200 bytes.
- Codex conversation with 2,000 orphan spans: raw view 2 → 2,002 records.
- Replay of the scratch dump of real records (2,307 objects, in memory, read-only copy): Codex session `01a299da…`
  timeline 42 → 2,496 records (the ~2,450 orphans of its traces).
Live MCP cost of paging on RustFS (333 calls, 22.8 min) was not re-measured: the live daemon runs `main`.

Defaults and deviations:
- 5 MCP tools (DESIGN lists 4): `agent_insights` added rather than overloading token_spend.
- `mcp.response_cap_bytes` minimum is now 8,192 (was any positive): a compact summary with insights must fit twice
  (structured + text) in one MCP result. A config below 8 KB now fails validation.
- Windows are inclusive at both ends; event time is the record time, or the start of its key's hour when absent.
- A single raw record larger than a page's cap is shrunk, and skipped if it still does not fit (existing behaviour).
- If raw `agent/` objects expire (retention) before the index, the cut hours of a window and the timeline lose them.

Gates on this branch: `pnpm lint` 0 (one pre-existing oxlint warning in `daemon/test/settings-ui.int.test.ts`),
`pnpm typecheck` 0, `pnpm test` 0 (42 files, 423 tests; `main` had 41 files, 402 tests), `pnpm schemas --check` 0.
Int: `read-path/test/m4-real-bucket.int.test.ts` 4/4 (throwaway RustFS; stdio now lists 5 tools, calls
`agent_insights` and a summary under the cap), `ui/test/ui.int.test.ts` + `daemon/test/settings-ui.int.test.ts`
16/16, `daemon/test/ui-live.int.test.ts` 1/1 (isolated e2e station).

## Settings (2026-12-21, branch `feat/settings`)

Not yet live: the running daemon still runs `main` until the lead merges, rebuilds the web UI
(`pnpm --filter @devstation/ui build`) and restarts it. The Electron shell code did not change, so
`Devstation.app` needs no reinstall (it loads the daemon's page, which carries the new screen).

**Done**

1. **Popups off by default.** Both popups came from one source: the daemon's `notification` events on
   `/api/events`, shown as in-app toasts by `ui/src/web/main.ts` and as macOS banners by the Electron
   shell (`ui/src/shell/core.ts`). New config `notifications.enabled` (default **false**); the daemon's
   `deps.notify` (used by ingest, the reaper and the overview watch) emits the event only when it is on,
   and logs `notification not sent …` otherwise. Warnings are computed as before, so the overview banner
   and the pipeline/storage/worktree panels still show them.
2. **System → Settings.** Nav label, UI path `/settings` (`UI_PATHS.settings`; `UI_PATHS.system` removed,
   `LEGACY_UI_PATHS` maps `/system` → `/settings`). The daemon answers `GET /system` with a 301 to
   `/settings` (query kept); the UI parses `/system` as Settings and rewrites the address bar;
   `devstation://system` opens `/settings`. Warning links that pointed at `/system` point at `/settings`.
   "Pinned versions" is removed from the screen (`/api/system` still returns `images`). Kept: version,
   state directory, reaper log, audit trail, and the full config read-only in a collapsed block
   (credentials redacted).
3. **Settings forms** (`contracts/src/settings.ts` lists the editable fields): Retention (`agent_days`,
   `index_days`, `app_days`, `tombstone_days`), Warnings (five), MCP (`response_cap_bytes`,
   `max_search_window_days`), Notifications, Ports and endpoints (`ports.daemon`, `otlp_http`,
   `otlp_grpc`, `postgres`, `store_console`, `store.endpoint` (empty = AWS S3), `queue.endpoint`). Each
   field shows its default, a "changed" mark when the saved value differs, a per-field "Reset to default"
   (fills the default in the form; Save applies it), "applies at once" / "needs a restart", and the
   running value when a saved restart setting is pending. Images are not config (pinned in code,
   `IMAGES`), so they are not editable. Credentials are neither shown nor editable: `/api/config` and
   now `/api/system` redact `secret`/`password`/`access_key` values.
4. **API** (contracts `api.ts`): `GET /api/config` (saved, running, defaults, overrides, pending restart
   settings, whether supervised), `POST /api/config/preview`, `PATCH /api/config`
   (`{set: {<path>: value}, confirm_retention_decrease}`), `POST /api/daemon/restart`. `RouteDef` gains
   `PATCH` and `guarded`; `ApiError.code` gains `forbidden`. A patch is validated with `ConfigSchema` (zod 4)
   plus port rules (no two settings on one port, none inside the worktree range) and, for a changed port,
   `isPortFree` (ingest `docker.ts`); refusals are 400 with `details.fields` (one message per path), shown
   next to the fields. Persistence: `config.json` holds only values that differ from the defaults (a
   value set back to its default drops out), written temp file + rename, the previous file copied first
   to `config.json.bak`. Every PATCH and restart is in `audit.log` (`detail.changes` from → to, backup
   path, whether a retention decrease was confirmed; refused requests with `detail.refused`).
   Note: the first save rewrites a full config.json (as `devstation e2e` stations write) to overrides
   only; the effective config is the same and the old file is in the backup.
5. **Live vs restart.**
   | Group | How it applies |
   | --- | --- |
   | Retention | Live. Written into the running config; ingest `applyRetention()` re-renders the lifecycle rules from it and puts them on the bucket (result in the response: applied / read back / error); the sweeper renders rules per run, so it uses the new days. `tombstone_days` is stored only: nothing prunes reaped registry entries yet (pre-existing gap). |
   | Warnings | Live: the overview and storage panel read `config.warnings` per call. |
   | MCP | Live: queries read `config.mcp` per call; the HTTP MCP handler now reads the cap per request (`stdio` MCP processes read config at their own start). |
   | Notifications | Live (the notify gate reads it per call). |
   | Ports and endpoints | Saved, not applied: the response says `restart_required` and the screen shows a "Restart needed" panel. On start the daemon re-renders and brings up the stack with the new ports. Worktree env files and agent settings that name an old port are not rewritten. |
   Mechanism: every module holds the same `deps.config` object; live settings are written into it in
   place, so modules must read it at call time (the two places that captured values, ingest's rules and
   the MCP cap, now do).
6. **Restart.** The daemon exits only when it is devstationd under its LaunchAgent: parent is launchd
   (ppid 1) and `XPC_SERVICE_NAME` equals `dev.devstation.devstationd` (checked read-only on the live
   daemon: both hold). The plist has `KeepAlive true` (and `ThrottleInterval 10`), so launchd starts it
   again. Then `POST /api/daemon/restart` answers first and exits 0 after 200 ms via the normal
   SIGTERM path; the page polls `/api/health` for a new pid and reloads. Otherwise the daemon keeps
   running and returns what to do (stop it and start it the same way); the screen shows that text
   instead of the button.
7. **Shortening retention.** If `agent_days`, `index_days` or `app_days` gets shorter, Save first calls the
   preview: a listing of each shortened prefix, the objects the new rule expires (the sweeper's test: the
   key's day is past the rule), as objects/bytes per rule and per area (the key path before its date,
   e.g. `agent/claude-code/logs`). The screen shows it with "Delete and save" / "Cancel". `PATCH`
   without `confirm_retention_decrease: true` is 409 and writes nothing. Deletion itself is still the
   store's lifecycle scanner or the next daily sweep, not immediate.
8. **Write guard.** Per-daemon token: 32 random bytes generated at start, never written to disk. The
   daemon injects it into the UI page as `<meta name="devstation-token">` (only when the `Host` header
   is its own 127.0.0.1/localhost:port, so a DNS-rebinding page gets none; `cache-control: no-store`).
   The UI sends it as `x-devstation-token` on writes. Guarded routes (preview, PATCH, restart) need an
   `Origin` equal to the daemon's own origin, its own `Host`, and the token (constant-time compare);
   else 403 `forbidden`. Also, any mutating route now refuses a request whose `Origin` is another origin
   (a web page posting blind with `text/plain` previously reached e.g. `POST /api/reap`); the CLI sends
   no `Origin` and is unaffected. Cross-origin reads were and are blocked by the browser (no CORS).

**Defaults and deviations**

- `notifications.enabled` defaults to **false** (owner request). **Deviation from DESIGN.md** ("A warning
  on any panel also raises a desktop notification"; the shell's "native notifications fed by the event
  stream"): notifications are opt-in in Settings.
- **Deviation:** DESIGN's "System" screen ("Config, pinned versions, reaper log and audit trail") is now
  **Settings**, and **pinned versions are no longer shown**.
- Retention decreases need confirmation only for the three bucket rules; `tombstone_days` deletes no
  telemetry.
- Backup: one `config.json.bak` (the previous file), not a history; `audit.log` holds every change.
- The preview judges age by the key's date (as the sweeper does); RustFS/S3 lifecycle judge object age,
  so for objects written late (collector queue replay) the store may delete them later than shown.

**Verified (automated)**

- `contracts/test/settings.test.ts` (fast-check: overrides ∘ defaults = effective config and no override
  equals its default; any valid partial patch applies exactly; any invalid value is refused on its
  field), `ingest/test/retention.test.ts` (preview per rule/area; property: preview = what the sweeper
  then deletes), `ingest/test/module.test.ts` (applyRetention re-puts rules, sweeper uses the new days;
  store refusal reported), `ingest/test/launchagent.test.ts` (launchd detection),
  `read-path/test/m4.test.ts` (MCP cap changed live).
- `daemon/test/settings.test.ts`: persistence across a daemon restart on a temp state dir (overrides only,
  backup, no temp files, audit entry); invalid values → 400 field errors and an untouched file;
  fast-check persist → load round-trip and "an invalid value never changes the file"; preview +
  409 without confirmation + save with it; live lifecycle re-apply and sweep; warnings/MCP/notifications
  live; ports saved for restart and a taken port refused; restart supervised vs not; guard (foreign
  Origin, no Origin, no/wrong token, foreign Host, any cross-origin write; localhost accepted);
  `/system` 301; notifications off → no events while the overview keeps its warnings, on → events.
- `ui/test/routes.test.ts`, `screens.test.ts`, `mock.test.ts` (Settings render, typed patch from the
  form, preview/confirm and field-error flows on the mock).
- `daemon/test/settings-ui.int.test.ts` (new): real daemon + built UI in headless Chrome: `/system` lands
  on Settings, save/mark/reset, field errors, preview → cancel → confirm with lifecycle re-applied, port
  change shows the restart panel, and a page on another local origin cannot restart or change settings.
- Updated: `failure.int.test.ts` and `notify.int.test.ts` turn notifications on (they test them);
  `ui-live.int.test.ts` and `ui/test/ui.int.test.ts` load `/settings` instead of `/system`.

Gates on this branch (exit codes captured directly):

| Gate | Exit | Result |
| --- | --- | --- |
| `pnpm lint` (oxlint && eslint) | 0 | clean |
| `pnpm typecheck` | 0 | |
| `pnpm test` | 0 | 41 files, 402 tests (was 39 / 354); run twice |
| `pnpm schemas --check` | 0 | `config.schema.json`, `api.json` regenerated |
| int `daemon/test/settings-ui.int.test.ts` (new) | 0 | 6/6 |
| int `ui/test/ui.int.test.ts` | 0 | 10/10 |
| int `daemon/test/notify.int.test.ts` | 0 | 1/1 |
| int `daemon/test/failure.int.test.ts` | 0 | 3/3 |
| int `daemon/test/ui-live.int.test.ts` | 0 | 1/1 |

One property test of mine (`contracts/test/settings.test.ts`) failed once on a generator bug (a random
port equal to an unpatched default port); the generator now avoids default ports, and the file passed
five reruns plus two full runs.

**Not verified / pending**

- The restart under the real LaunchAgent was not exercised (would restart the live daemon); the exit path
  is unit-tested with a fake supervisor and the launchd detection was checked read-only on the live
  process.
- The macOS banner itself (as before): the switch stops the events the shell turns into banners; the
  shell was not run.
- A daemon port change: the page cannot follow to the new port by itself (it says so); the Dock app reads
  `ports.daemon` from config.json at launch, so relaunch it after such a change.

## Session location (2026-12-21, branch `feat/session-location`)

Not live: the running daemon still runs `main`. **Going live needs an index rebuild**: `INDEX_FORMAT_VERSION` 2 → 3
and spend rollups `schema_version` 1 → 2. The new daemon logs once "the index is in an older format; run `devstation
index rebuild`" and indexes nothing until then; reads of old objects answer 409 with that message. `devstation index
rebuild` (POST `/api/index/rebuild`) is safe to repeat (property-tested); nothing was run live.

**How it works**
- `read-path/src/locate.ts` `logLocator`: finds the session's own log and reads the folder it **started** in.
  Claude Code: `<home>/.claude/projects/*/<session id>.jsonl` (top level only; subagent transcripts under
  `<session id>/subagents/` carry the parent's id and are not read), first entry with `cwd`, its `gitBranch`.
  Codex: `<home>/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` and `archived_sessions/`, the `session_meta`
  record's `payload.cwd` and `payload.git.branch`. Lookup by file name (Codex: the uuid at the end; the root
  thread's id equals the OTel `conversation.id`). Formats were checked read-only on this Mac's files.
- From the folder: `repo` = folder name of the main checkout (`git rev-parse --git-common-dir`; `x/.git` → `x`,
  bare `x.git` → `x`), so all worktrees of a repo group together. `worktree` = the Devstation worktree id when a
  registry entry (`registry.json`, reaped entries included) contains the folder, else the folder name of the
  worktree's top level (`--show-toplevel`), else the folder's own name when git cannot tell (not a checkout, or
  deleted). A deleted Devstation worktree still resolves by its registry path (id, and repo from `repo_root`).
  `branch` = the log's branch (`HEAD`/empty = none), else the folder's current branch. Git runs once per folder
  (cached), without the daemon's `GIT_*` variables, 10 s timeout.
- **Precedence** (`index-core.ts` `effectiveLocation`): worktree and repo each come from the session's OTel tag
  (`devstation.worktree`/`devstation.repo`) when present, else from the log; branch only from the log.
  `location_source` = `otel` when any tag is present, else `claude-code-log` / `codex-log`, else null.
- **Index**: the detail keeps the tags (`otel_worktree`, `otel_repo`, renamed from `worktree`/`repo`) and the log
  result (`location`: repo/worktree/branch/source, names only, no paths: the index can live in a remote bucket).
  Summaries carry the effective `worktree`, `repo`, `branch`, `location_source`. Spend rollup rows carry the
  session's effective `worktree` and new `repo` and are keyed (tool, model, session); a pass relabels a
  session's rows on every loaded day when its location changes. `by_model_worktree` is gone from the hour
  aggregates.
- **When it looks**: on a pass that applies new records to a session that has no `location` yet, and on rebuild.
  No new records → no lookup (test counts them). A miss relists the log folders at most once a minute
  (`relistMs`), so a log that appears later is found with the session's next records. Once found, a location is
  never looked up again; rebuild keeps a stored location (its log may be gone, e.g. Claude Code's ~30-day
  cleanup) and only looks up sessions without one. A session whose log never appears stays null (until it gets
  new records, or a rebuild).
- **Wiring**: `createReadPathModule(deps, { locator })` (default none: OTel only); the daemon's `realModules`
  passes `homeLocator(os.homedir(), stateDir)` unless `moduleOptions.readPath.locator` is given (tests pass a
  temp home or null). Read failures and git failures give null, never an error.

**Tools and UI**
- `telemetry_list`: `repo` filter (agent only; an error for kind app); `worktree` now filters the session's
  effective worktree; items gain `branch`, `location_source`. `telemetry_get` summary gains the same two.
- `token_spend`: `group_by` `repo`, `repo` filter; `worktree` grouping/filter is now per session (effective
  location) rather than per record tag. `agent_insights`: `group_by` `repo`, `repo` filter.
- UI: sessions table columns Repo / Worktree / Branch, a repo filter (`/sessions?repo=<name>`, chips from the
  window's repos); the session page shows Repo, Worktree, Branch and "Location from".

**Verified (automated)**: `read-path/test/locate.test.ts` (temp home, throwaway git repo with two worktrees,
synthetic Claude/Codex logs: main checkout, worktree, Devstation id, subfolder, non-git folder, deleted folder,
deleted Devstation worktree, archived Codex session, upper-case id, late log after `relistMs`, missing roots,
unreadable log). `read-path/test/location.test.ts` (fast-check: the OTel tag always wins and the log fills gaps;
incremental = rebuild for any batching and pass size; repo and worktree groupings add up to token_spend totals,
agent_insights agrees per key, a filter keeps exactly its row; examples: lookups only on new records, a late log
moves the rollups, a rebuild keeps a location whose log is gone and is idempotent, an OTel-tagged session still
gets branch/repo from its log). UI: `routes.test.ts` (round-trip with `repo`), `screens.test.ts` (columns,
filter, session page). Contract examples and JSON schemas updated.

**Dry run on this Mac** (read-only, script outside the repo, session ids from the live daemon's list route,
counts only): 15 sessions in the live index (0 OTel-tagged); Claude Code 10 of 14 resolved (9 with repo and
branch), Codex 1 of 1; 3 distinct repos, 4 distinct worktrees; 167 ms. The 4 unresolved Claude sessions have no
top-level transcript under `~/.claude/projects` (not investigated further).

**Defaults / deviations**
- Worktree id for non-Devstation folders: the folder name of the worktree's top level; two worktrees of one repo
  with the same folder name in different parents would merge (accepted).
- `telemetry_search`'s `worktree` filter is unchanged (per record OTel tag); it does not use the session location.
- A session that changes folder keeps the folder it started in; a session resumed in another folder keeps its first.
- Sessions without a log stay null; there is no repo fallback from Codex's `git.repository_url`.

## Codex turns, Coding Sessions dashboard, agent storage and purge (2026-12-21, branch `feat/session-location`)

Same branch and same rebuild as "Session location" (the index format is 3 for both; one rebuild covers them).

**1. Codex per-turn stats from the turn span.** Codex 0.179's token events (`codex.sse_event`) carry only
`conversation.id`; the `session_task.turn` span carries `turn.id`, `model`, `codex.turn.token_usage.{input_tokens,
cached_input_tokens, non_cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens,
total_tokens}`, `codex.turn.reasoning_effort` and start/end, but no `conversation.id` (checked read-only on the
scratch dump: one such span; its tokens equal the sum of that turn's two `sse_event` rows exactly, `input_tokens`
includes cached). It joins its session through the trace map (a `run_turn`/`codex.sampling` span on the same trace
names the session). The turn stat gains `span_totals` (the span's usage, normalized like a Codex row: input
excludes cached, cost from `CODEX_PRICES` as for rows, `requests` 0) and `effort`. Session totals, rollups and
token_spend still come only from the token rows. Shown per turn (`turnTokens`): a turn with a span shows its
span usage (`tokens_from: "turn_span"`, `requests` = rows carrying the turn id, 0 for Codex today); `(none)` gives
up what the spans claimed beyond their own rows (per field, never below 0), so the turn rows add up to the
session totals. `TurnRow` gains `tokens_from` and `effort`; agent_insights' per-turn cost percentiles use the same
numbers. Older Codex without the span: unchanged (`(none)`). UI: the session page's turns table gains Effort and
Tokens in/out. Tests `read-path/test/codex-turns.test.ts`: example (tokens, effort, duration, `(none)` empty,
totals = token_spend), no-span fallback, fast-check (any turns with/without spans, any pass size: turn rows sum
to the session totals, cost within 1e-6, session totals = token_spend, insights turn count).
Not done (owner's choice): no time-bucketing of other events into turns, no prompt linking by trace id.

**2. "Sessions" → "Coding Sessions"** (nav label and screen heading; the route `/sessions` is unchanged). Tests:
`ui/test/routes.test.ts` (nav labels), `ui/test/screens.test.ts` (heading).

**3–6 and layout: Coding Sessions is a stats dashboard.** One `agent_insights` call (POST /api/telemetry/insights,
`group_by: "tool"`, the screen's `WINDOWS.sessionsDays` window and repo filter, new opt-in `row_insights: true`
puts each row's full `Insights` on it) feeds every panel, so the screen shows the MCP's numbers. Panels, top to
bottom: cache hit rate; tokens by main agent / subagents / side calls; tools; skills. The sessions table moved to
the bottom inside a `<details>` "Show sessions (N)", collapsed by default; a background refresh keeps it open
once opened (`data-keep-open`). Session pages and links are unchanged.
- **3. Cache hit rate**: overall and per agent (Claude Code, Codex when it has data), with read and write tokens
  under each. Definition as insights: cache_read ÷ (input + cache_read + cache_write) tokens.
- **4. Main / subagent / side**: input, output, cache read, cache write and cost per category from `cost_split`,
  per agent. Subagent rows by type come from new `subagents.tokens_by_type` (the `agent:*` query sources grouped
  by their last segment, at most 10, costliest first). Codex has no query sources, so all of its tokens are main.
- **5. Tools**: new `Insights.tools` (at most 25, by total time): calls, failures, failure rate (the UI shows
  success = 1 − failure rate), rejections, total/p50/p90 time, mean `tool_input_size_bytes` and
  `tool_result_size_bytes` over the calls that carry them. Codex tools are included (Codex sends no sizes:
  "–"). MCP tools: Claude `tool_parameters` (JSON, only with OTEL_LOG_TOOL_DETAILS=1) `mcp_server_name` +
  `mcp_tool_name` → `mcp__<server>__<tool>`; Codex's non-empty `mcp_server` → `mcp__<server>__<tool_name>`;
  otherwise the reported name (`mcp_tool` for older Claude records). Checked against the monitoring docs at
  code.claude.com and the stored records read-only. **Unverified:** no stored record has an MCP tool with
  `tool_parameters` yet (the 4 `mcp_tool` results in the scratch dump predate the flag; a live search since
  18:23Z found none), so MCP naming is tested on synthetic records only.
- **6. Skills**: new `SessionAgg.skills` / `Insights.skills`, same stats, keyed by the Skill tool's
  `tool_parameters.skill_name` (`(unknown)` when the call has no details). The Skill call also counts as a
  `Skill` tool row. Empty state "No skill use recorded yet.". **Unverified against a real Skill call**: the store
  holds none; built and tested from synthetic records following the documented shape. Codex: its telemetry has
  skill-loading spans (`skills.*`, `load_skill_prompts`) but no record says which skill a turn used, so Codex
  skills are not shown.
- Contracts: `ToolStat` gains `sized_in`, `input_bytes`, `sized_out`, `result_bytes`; `SessionAgg.skills`;
  `ToolRow`; `Insights.tools`, `Insights.skills`, `subagents.tokens_by_type`; `AgentInsightsInput.row_insights`;
  `InsightsRow.insights?`. Stored details change shape, still format 3 (unreleased; the same rebuild).
- Cap: the new lists are emptied by `leanInsights` like the other lists, on the overall block first and then on
  each row, when a page would not fit. Property test: telemetry_get and agent_insights with `row_insights` stay
  under the smallest cap.
- Tests: `read-path/test/tools-skills.test.ts` (tools by total time with failure rate, p50/p90 and sizes; MCP
  naming for Claude and Codex; skills incl. `(unknown)` and a rejected skill; subagent tokens by type; fast-check:
  tool rows count every result once, skill rows every Skill call, responses under the cap);
  `read-path/test/insights.test.ts` (tokens_by_type); `ui/test/screens.test.ts` (dashboard: hit rates equal
  agent_insights, panel order, collapsed sessions table, exact rendering of a given hit rate, subagent type and
  skill row); `ui/test/ui.int.test.ts` (Chrome: dashboard first, rows hidden until the toggle is clicked);
  `daemon/test/ui-live.int.test.ts` (dashboard selector, session row attached).
- The in-process e2e station (`daemon/src/station.ts`) now gives the read path `homeLocator(<temp home>, <temp
  state>)`, so `devstation e2e` and the live UI test never read the real agent logs.

**7. Agent telemetry storage and a one-off purge (Coding Sessions).**
- *Storage stat*: from the existing storage accounting (`StorageAccountant`, GET /api/storage); no second
  accounting path. The daily snapshot's `agent.by_tool` entries gain optional `by_signal` and `oldest_hour`
  (optional, so older snapshots still parse; schema_version stays 1). `StoragePanel.agent` gains per tool
  `by_signal` (logs/traces/metrics: bytes, objects), `oldest_day` and `growth_bytes_per_day`, plus overall
  `oldest_day` and `growth_bytes_per_day`. Oldest = earliest hour partition in the key, i.e. when the collector
  wrote it, not the record's event time. Growth = net bytes change per day between the first and the latest
  daily snapshot in the 30-day trend (null with fewer than two snapshot days; retention and purges make it
  smaller or negative). Snapshots written before this change carry no signal split: that shows as no signal
  rows until the next accounting run (the 5-minute job writes the day's snapshot).
- *Purge*: "Delete agent telemetry older than [X] days" (all agents or one tool). Preview first
  (`POST /api/telemetry/purge/preview`: per area `agent/<tool>/<signal>` objects and bytes, total, `keep_from`),
  then an explicit "Delete N objects (size)" confirm (`POST /api/telemetry/purge`). Deletion is by key date
  with the retention sweeper's test (`expiredKeys`, `packages/ingest/src/retention.ts`): an object goes when its
  key's day ended at least X days ago, so the boundary day is kept whole. `agentPurgePlan` / `purgeAgent` live
  next to the sweeper and share its area helper with the Settings retention preview; the UI reuses the same
  area table. Config is not touched.
- *Guard and audit*: both routes are `guarded` like the Settings writes (same-origin `Origin` + `Host` and the
  page token, 403 otherwise, including no Origin). X < 1 or not an integer is a 400 (schema `int().min(1)`;
  the page's input also has min=1). The audit log records `agentPurge` with `older_than_days`, `tool`,
  `keep_from`, `objects`, `bytes`, then `sessions_written`/`rollups_written`; counts are recorded before the
  rebuild so a failed rebuild still logs what was deleted. Purges are serialized.
- *Index consistency: full rebuild.* After deleting, the daemon runs the existing index rebuild (exclusive
  with indexer passes), which recomputes every session detail, summary, rollup and the trace map from the raw
  objects left and deletes stale index objects, then runs a full storage accounting so the figures drop at
  once. A session whose objects were all purged disappears (summary, detail, rollups). A partly purged session
  (it spans the cutoff) is kept and recomputed from its surviving records only: its totals, turns, start time
  and token_spend shrink to what is left; its repo/worktree location carries over. Caveat: a rebuild also
  drops index entries for sessions whose raw objects were already removed by retention; with the defaults
  (agent 365 days = index 365 days) there are none, but with `agent_days` < `index_days` a purge also drops
  that older index-only history.
- *CLI*: `devstation telemetry purge --older-than <days> [--tool claude-code|codex] [--dry-run | --yes]`. Dry
  run unless `--yes` (and `--dry-run` wins). It runs locally against the store from config, because the guarded
  route only accepts the web UI; it refuses `--yes` when the daemon is down (exit 4, nothing deleted), deletes,
  appends a `cli` `agentPurge` audit entry with counts and bytes, then calls `POST /api/index/rebuild`. Not
  done from the CLI: the storage figures catch up at the next full accounting (daily, or a daemon restart),
  because the daemon's incremental job keeps its cached sizes for old hours.
- Tests (MemoryStore / throwaway stores only): `ingest/test/purge.test.ts` (example with per-area preview,
  index/app/undated objects kept, per tool; X < 1 refused; fast-check: after purge(X) no in-scope agent
  object older than X days remains, every newer and every out-of-scope object survives, preview = deleted);
  `daemon/test/purge.test.ts` (guard: other origin, no Origin, no or wrong token, foreign Host → 403 and nothing
  deleted; X < 1 → 400; preview then purge deletes exactly the previewed objects, a partly purged session's
  token_spend halves, storage equals raw bytes, audit entry with counts and bytes; a fully purged session leaves
  the index; per tool); `daemon/test/daemon.test.ts` (CLI dry run by default, `--yes`, `--dry-run` wins, bad
  input exit 2, daemon down exit 4, audit line, rebuild call); `read-path/test/overview.test.ts` (per-signal
  sums, oldest day, growth 500 B/day); `ui/test/mock.test.ts`, `ui/test/screens.test.ts` (storage figures
  equal the panel, preview/confirm rendering, empty preview has no delete button, input validation, notice);
  `ui/test/ui.int.test.ts` (Chrome: figures equal direct sums, min=1 blocks submit, preview deletes nothing,
  confirm deletes exactly the previewed count, figures follow). The UI mock now holds 45-day-old Codex objects.

## Coding Sessions filters and top-line storage (2026-12-21, branch `feat/sessions-filters`)

Owner asked: repo selector as a dropdown multiselect; a Claude Code / Codex dropdown at the top instead of
per-agent segments in every panel; one top-line storage number instead of the per-tool table, unfiltered.

- **Agent dropdown** (`?tool=claude-code|codex`, absent = all agents) under the heading. It filters the whole
  screen: the dashboard renders agent_insights' `overall.insights` for the selection (one cache hit rate; main /
  subagents by type / side; tools; skills), no per-tool segments. The screen's call no longer uses `group_by` /
  `row_insights` (the MCP option stays). With Codex selected the skills panel says Codex telemetry does not
  identify skill use. Across both agents a tool name both report (e.g. an MCP tool) is one row with calls,
  failures, rejections and time added; sizes stay means over the calls that report them (Claude's).
- **Repo multiselect**: `<details class="dropdown">` with one checkbox per repo plus "All" (clears); summary
  "Repos: All" / the name / "N repos". URL `?repo=a&repo=b` (sorted, deduplicated). Options are every repo seen in
  the window whatever the filters, plus any selected repo not seen (so it can be unticked). Changes navigate in
  place (no loading placeholder), so the dropdown stays open while ticking; a click elsewhere closes it. Repo
  links in the session table and on the session page still open the one-repo filter.
- **Contract**: `repo` on `telemetry_list`, `token_spend` and `agent_insights` is now `RepoFilterSchema` =
  `string | string[]` (array non-empty), matching any listed repo; a plain string behaves exactly as before.
  `repoMatches()` in contracts is the one matcher (read path and UI mock). Schemas regenerated; examples added.
  HTTP routes reuse the schemas, so they accept lists too. Index format unchanged (no rebuild).
- **Storage**: one figure, `StoragePanel.agent.bytes`, with "As of …"; it ignores the filters. The purge form,
  preview (areas table) and confirm are unchanged. `/api/storage` unchanged.
- Subtitle names the selection ("Agent activity in the last 7 days · Codex · 2 repos."). The collapsed sessions
  table stays at the bottom and follows both filters. Refreshes keep the filters (they live in the URL), open
  disclosures and the purge state.
- UI mock: the Codex session is in a second repo (`scaffold`) and has Codex-shaped insights (`exec_command`, no
  subagents or skills); the mock's insights honour `tool` and repo lists.
- Tests: contracts (string / list / empty list per tool; fast-check `repoMatches`); `read-path/test/location.test.ts`
  (fast-check: a repo set gives the union of each repo's list items, insights sessions and totals, spend totals
  add up, a one-item list equals the string); `read-path/test/tools-skills.test.ts` (example: Claude's and Codex's
  `mcp__docs__search` merge into one overall row; fast-check: `tool` filter's overall = that tool's row insights,
  all-agents tool rows = per-name sums); `ui/test/routes.test.ts` (round trip with repo sets and tool);
  `ui/test/screens.test.ts` (selectors, subtitle, one set of figures per selection, storage figure unfiltered);
  `ui/test/ui.int.test.ts` (Chrome: dropdown and checkboxes change URL and screen in place, All clears, Back
  restores, repo link; purge refresh keeps the filters and the open sessions table).

## Lead review of Phase 2 (2026-12-18)

Gates run by the lead on `integration` after merging `track/electron` (head `ba8270f`):
- `pnpm install --frozen-lockfile` 0; `pnpm lint` 0; `pnpm typecheck` 0; `pnpm schemas --check` 0.
- `pnpm test`: 35 files, **324 passed**.
- `pnpm test:int`: 17 files passed, 1 skipped (gated live M3); **76 tests passed, 5 skipped**; one file
  (`failure.int.test.ts`) failed in `beforeAll`: its stack did not come up within 180 s while the whole suite ran
  in parallel on a busy colima (~10 other projects' containers running). Re-run alone: **3/3 passed**. Recorded as a
  load timeout, not a product failure; watch for recurrence.
- **Bug found and fixed** (`ace4f90`, `ba8270f`): the UI mock's `rebaseTimes` shifted ISO dates by
  `round(shift / 1 day)` while times moved by the exact shift, so after 16:20 UTC every day the spend rollup's date
  landed on tomorrow and `/spend` showed nothing (`ui.int.test.ts` failed deterministically). Dates now move by the
  calendar-day change of `EXAMPLE_NOW`; fast-check property test added.

## Repo layout

| Path | What |
| --- | --- |
| `packages/contracts` | Zod schemas + helpers, generated JSON Schemas in `schemas/`, examples in `examples/`, recorded fixtures in `fixtures/` |
| `packages/store` | `S3Store` (AWS SDK, endpoint from config) and `MemoryStore` |
| `packages/fixture-app` | Zero-dependency service meeting the repo contract |
| `packages/ingest` | Compose stack (collector, RustFS, Postgres, ElasticMQ), collector routing, retention, `agents setup`, shell hook, LaunchAgent plist, doctor |
| `packages/worktrees` | Registry, ports, env file, template/clone databases, SQS namespaces, reaper, orphan sweep |
| `packages/read-path` | Indexer, token normalization, MCP server (HTTP + stdio), storage accounting, activity |
| `packages/ui` | Web UI (static SPA, `UI_DIST_DIR`), mock daemon for UI tests, Electron shell core |
| `packages/daemon` | `devstationd` (`src/main.ts`) wiring the three modules; overview/worktree composition (`src/overview.ts`); CLI (`src/cli.ts`, entry `src/cli-main.ts`); `devstation e2e` (`src/e2e.ts`); isolated test station (`src/station.ts`) |

Gates: `pnpm lint` (oxlint + eslint strict type-checked), `pnpm typecheck` (tsc), `pnpm test` (unit), `pnpm test:int`
(integration: Docker/colima, Postgres, git, installed Chrome), `node packages/contracts/scripts/gen-schemas.ts --check`.
Runtime: Node 24.4 runs `.ts` directly. The web UI is the only build: `pnpm --filter @devstation/ui build` writes
`packages/ui/dist/` (gitignored); devstationd serves it at `/` (a placeholder page if it is missing).

## How the daemon is wired

- `startDaemon` builds `createIngestModule`, `createWorktreesModule`, `createReadPathModule` from one `ModuleDeps`
  (config, state dir, `S3Store`, clock, log, notify/emit → the SSE `EventBus`). `devstationd` runs the stack
  supervisor's first check at start (see "Stack supervisor", 2027-01-01), then starts the jobs.
- Jobs: indexer, health (caches checks, emits `health` + `overview.updated` on change), storage accounting (incremental
  + daily full), worktree reconcile, template check, reaper (records last run/ok for the overview), retention sweep, and
  `overview-watch` (every health interval: composes the overview, tracks export-failure / queue / `_unassigned` growth,
  feeds telemetry times to `worktrees.touch` for idle detection, raises a notification per new warning).
- `overview` and `worktreeGet` are composed in `src/overview.ts` (pure, unit + property tested). An input that cannot
  be read (e.g. store down) becomes an `unavailable:<input>` pipeline warning instead of a 500. `storage` gets
  `database_bytes` from live worktree status. Worktree mutations emit `worktree.updated`.
- `/mcp` is the read path's handler; `/api/events` is SSE; the UI is served from `@devstation/ui`'s `UI_DIST_DIR`.
- CLI: every command goes through the daemon API except three that are local by nature: `shell-init` (runs at every
  shell start), `agents setup` (edits the user's own files under `$HOME`), `e2e` (starts its own isolated station).
  Added `worktree keep <id> [--hours N | --clear]`.

## Verified (automated, passing)

| Check | Test |
| --- | --- |
| M0 both checks | `packages/contracts/test/contracts.test.ts`, `packages/fixture-app/test/boot.test.ts` |
| M1 all six | `packages/ingest/test/stack.int.test.ts` (up+doctor, routing within 20 s, agent prefix, `_unassigned`, lifecycle read-back + sweeper, store restart); `lifecycle.int.test.ts`; daemon level: `packages/daemon/test/cli.int.test.ts` "up, then … doctor passes", `failure.int.test.ts` store restart |
| M2 except logout/login | `packages/worktrees/test/m2.int.test.ts`; daemon level: `isolation.int.test.ts`, `cli.int.test.ts` (adopt, db reset, keep), `e2e.int.test.ts` step 1–2 |
| M3 | Captured live in Phase 0/1 (fixtures); `packages/ingest/test/agents.int.test.ts` is gated by `DEVSTATION_LIVE_AGENTS=1` and was not re-run in Phase 2 |
| M4 all seven | `packages/read-path/test/m4.test.ts`, `indexer.test.ts`, `m4-real-bucket.int.test.ts` |
| M5 all seven | `packages/worktrees/test/m5.int.test.ts`, `dry-run.test.ts`; daemon level: `isolation.int.test.ts` (interrupted reap with a killed devstationd, orphan sweep, stale build, clone cleanup) |
| M6 four of six | `packages/daemon/test/ui-live.int.test.ts` (Chrome against a real daemon: every screen loads from live data; storage figures equal per-prefix sums; stack lists ports and last log time; stopped collector shows within 60 s); `notify.int.test.ts` + `packages/ui/test/ui.int.test.ts` (flag → notification with the worktree link → shell opens the page, recording host) |
| `devstation e2e --replay`, all seven steps | `packages/daemon/test/e2e.int.test.ts` (runs `bin/devstation e2e --replay` as a child process) |
| Six database isolation tests | `packages/daemon/test/isolation.int.test.ts` (child-process devstationd, CLI + API only) |
| Three failure tests | `packages/daemon/test/failure.int.test.ts` |
| Overview composition, notifications dedupe, CLI local commands, replay rebasing | `packages/daemon/test/overview.test.ts`, `daemon.test.ts`, `e2e.test.ts` (fast-check) |

## Live e2e

**Passed, all 7 steps** (lead run from `main` at `ba8270f`, 2026-12-18 08:39 PST, 22 s; station torn down after;
codex 14170 in / 5 out, claude-code 2 in / 4 out uncached). History of the two Phase 2 attempts that preceded it:
1. Run 1 never started: `cli.ts` ran `main` under top-level await and `e2e.ts → station.ts → cli.ts` deadlocked on it
   (no agent ran, no tokens). Fixed: the entry moved to `src/cli-main.ts`; `e2e.int.test.ts` now runs the real bin.
2. Run 2 passed steps 1–3 (both tools ran in the first worktree in 5.9 s) and failed step 4: "codex session has no
   token totals". Cause: the step checked totals as soon as both sessions were listed, but the tools export in batches
   and the token-bearing records arrive later. Reproduced without tokens (replay with token exports 8 s late: both
   sessions first listed with 0/0). Fixed: step 4 waits for both sessions' totals; the replay now always delivers
   token exports late, so `e2e.int.test.ts` covers this ordering.
Both fixes are confirmed by the passing lead run above.

## Manual / not automatable here

- M2 "daemon running after a logout and login" (LaunchAgent; launchctl is never run by tests).
- M6 "closing the desktop app does not interrupt collection" and the native notification banner: the Electron
  shell is not downloaded/run; its core is tested with a recording host.
- M3 live checks (token-spending, gated).

## Defaults chosen (DESIGN.md "Defaults to confirm" all taken as listed)

- All listed defaults: 365-day agent/index retention, 14-day app cap, 15-min quiet window, report-only reaper,
  1-hour orphan grace, 10-s batch, 30-s indexer, 20 GB bucket warning, 10 GB disk warning, ports 41000–41999 in blocks
  of 10, daemon 4700, 50 KB MCP cap, index under `index/`, name Devstation.
- Canonical ports kept as defaults at the owner's request: 4317, 4318, 4700, 5432, 9000 (+9001 RustFS console).
- Pinned images: collector `otel/opentelemetry-collector-contrib:0.167.0`, RustFS `rustfs/rustfs:1.0.7` (latest
  stable), Postgres `postgres:18.7` (major 18 confirmed by owner).
- Worktree id path hash: first 4 hex of FNV-1a-32 of the absolute path (DESIGN does not name a hash; FNV keeps the
  contract package browser-safe).
- Repo names: `^[a-z][a-z0-9]*(-[a-z0-9]+)*$`, max 24 chars; service names same shape, max 31; a manifest has 1–10 services.
- Manifest `commands.setup` is optional; `migrate` and `seed` are required.
- Env file: one header comment line, then the variables in DESIGN order; no quoting or expansion. Optional
  `DEVSTATION_QUEUE_NAMESPACE` only when a broker queue is chosen.
- Registry file: `{schema_version: 1, repos: [...], worktrees: [...]}`. Entries add optional fields with defaults
  (`flags`, `keep_until`, `missing_since`, `queue_namespace`, `reap` progress, `reaped_at`); `port_base` is null once freed.
- Reap steps recorded in order: `worktree_removed`, `branch_deleted`, `database_dropped`, `queue_deleted`,
  `app_prefix_deleted`, `ports_freed`. Audit: `reaper.log` (reaper) and `audit.log` (every mutating API call), JSON lines.
- Normalized tokens: `input_tokens` excludes cache (Claude meaning; Codex = input − cached); Codex
  `cache_write_token_count` maps to `cache_write_tokens`; `tool_tokens` is informational, never summed into totals.
  Codex cost from a price table; unknown model → `cost_source: "unknown"`, cost 0.
- Spend rollups are keyed by event day (UTC); raw keys by collector write hour, as DESIGN says.
- Daemon API: telemetry queries are `POST /api/telemetry/{list,get,search,spend}` with the MCP tool input as the body,
  so the UI, CLI and MCP share one schema. Errors use one `ApiError` shape; 501 for unimplemented.
- `DEVSTATION_HOME` overrides `~/.devstation`; every test uses a temp dir.
- Canonical line identification: attribute `event.name = "canonical"`.

## Deviations and spec issues found

1. **Ports in use.** 4317/4318 are held by the `agent-tracing-jaeger-1` container (your Claude Code telemetry goes there
   today, via `~/.claude/settings.json`), 5432 by `skill-connector-postgres-1`. Track tests use free ephemeral ports.
   Going live on the canonical ports needs those freed first: owner decision.
2. **Colima mounts.** Docker (colima) shares only `/tmp/colima` (rw) and `~/Documents/projects` (ro). DESIGN's
   `~/.devstation/data/rustfs` host volume can't be written. Plan: Docker named volumes for RustFS, Postgres and the
   collector queue, and inline Compose configs. Alternative: add a writable colima mount (changes your colima config).
3. **Codex token fields differ from DESIGN's table:** `cache_write_token_count` is reported; `tool_token_count` equals
   input + output (a total); `input_token_count` includes cached tokens.
4. **Claude Code event naming:** `event.name` attribute is unprefixed (`api_request`); the log body is
   `claude_code.api_request`. Codex's `event.name` is prefixed (`codex.sse_event`).
5. **Fixture app OTLP encoding:** it sends OTLP/HTTP JSON (zero dependencies), while its env file says
   `http/protobuf`. The collector accepts both; the scaffold will use protobuf.
6. **Indexer window gap (spec):** "lists the current and previous hour" misses data if the daemon is down for more than
   an hour. The read path should list from the checkpoint's hour to now.
7. **Unowned check:** M2 "daemon running after logout and login" belongs to no track's Builds column; the LaunchAgent
   is assigned to Ingest, and the check is manual.
8. **Captured traces inherit `TRACEPARENT`.** `claude -p` and `codex exec` started from inside a Claude Code session
   join that session's trace, so fixture root spans have parents that are not in the fixture.
9. **`ports.store` / `ports.queue` removed** (contract change). The store and queue ports come only from
   `store.endpoint` / `queue.endpoint`; a local endpoint makes the stack publish on that endpoint's port. `ports` is
   strict, so a stale `ports.store` is a config error, not silently ignored.
10. **`collector.agent_service_patterns` is `[{pattern, tool}]`** (contract change): a pattern can only map to a known
    tool (`claude-code`, `codex`), so every agent key parses. First match wins. Default `^claude-code`, `^codex`.
11. **ElasticMQ in the stack** (`IMAGES.elasticmq` 1.6.15): `127.0.0.1:<queue port>`, named volume
    `elasticmq-data` with queue/message persistence, `user: "0:0"` (the image's user cannot write a fresh named
    volume), wget `ListQueues` health check; `doctor` has a `queue` check.
12. **Orphan sweep** ignores app prefixes that are not worktree-id shaped (`_doctor`, `_unassigned`, `_invalid`).
13. **Examples fixed:** `spend-rollup.json` Codex cost 0.131472 (computed, from code); `overview.json` flagged
    worktree ports 41020/41021 (clashed with another example worktree).
14. **Disk free** in the overview is the host filesystem holding the state dir (`statfs`), not the colima VM disk
    where the named volumes live.
15. **Notifications:** the daemon notifies each new overview warning once (key: code + link), except those a module
    already notifies (collector/store down: ingest; new flag and new orphans: reaper).
16. **`devstation e2e` runs in its own isolated station** (temp state + HOME, free ports, own Compose project,
    1-s collector batch, 2-s jobs, 5-s indexer settle), never against the user's running station, so it cannot touch
    real data or the canonical ports.
17. **Spec gap (closed 2026-12-22 by `devstation install`):** DESIGN's CLI list has no command to install the LaunchAgent. `@devstation/ingest`
    `installLaunchAgent` writes the plist; loading it (`launchctl bootstrap`) is an owner step.
18. **Notifications off by default** (`notifications.enabled`, Settings; owner request): DESIGN says every
    warning raises a desktop notification. Warnings stay on the overview. See "Settings".
19. **System screen renamed Settings, pinned versions not shown** (owner request); `/system` redirects.
20. **ClickHouse added as the agent-telemetry query store** (docs/plans/clickhouse.md; M1 of its rollout, see
    "ClickHouse M1"). DESIGN's non-goals exclude a metrics database and full-text indexing, and DESIGN says every
    reader goes through the S3 API and search is a bounded scan. ClickHouse is derived: **the S3 archive stays the
    source of truth**, nothing may exist only in ClickHouse, and it is rebuildable from the archive. Only `kind=agent`
    goes there; app telemetry stays on the S3 scan path. Off by default (`clickhouse.enabled`). DESIGN.md unchanged.


## Owner decisions

| Question | Status |
| --- | --- |
| Postgres major version | **18** (owner OK 2026-12-17); pinned `postgres:18.7` |
| Free 4317/4318 (Jaeger) and 5432 before going live on canonical ports | Owner aware; tests use free ports; settle before going live in Phase 2 |
| Colima: named volumes vs a writable mount for `~/.devstation/data` | **Named volumes** (owner OK 2026-12-17). Data lives in the colima VM; `colima delete` wipes it; `doctor` should say where it lives |
| Queue backend for the scaffold | **SQS, ElasticMQ locally**, as bookbuilder does (owner: bookbuilder is the reference; its ADR 0007). Isolation: one shared ElasticMQ in the stack (`IMAGES.elasticmq`, port 9324); a manifest with `queue: "sqs"` gets namespace = worktree id; queues are `<id>_<name>`; env file adds `DEVSTATION_QUEUE_NAMESPACE` + `DEVSTATION_QUEUE_ENDPOINT`; the reaper deletes queues by prefix `<id>_`; orphan queues are reported only. Port 9324 is held today by bookbuilder's own `photo-queue` container. Adopting it in bookbuilder (read the env vars, create namespaced queues at startup) is scaffold work, out of scope here |
| Raw API bodies | Off (DESIGN default) |
| Platform | macOS (this machine) |
| Front-end port slot | Scaffold question; out of scope here |
| Commits in the primary checkout | Allowed by owner. `.git/claude-allow-primary` opts this repo out of the global `block-primary-checkout-git` hook (opt-out added to the hook, with a test) |
| `agents setup`, `shell-init`, LaunchAgent on the real HOME | LaunchAgent: **owner OK** (2026-12-18) to install at go-live. `agents setup` and the `~/.zshrc` line: **the owner runs them**; Claude does not edit `~/.claude/settings.json`, `~/.codex/config.toml` or rc files |
| Freeing canonical ports | **Owner OK** (2026-12-18) to free 4317/4318/5432/9324. 4317/4318 freed themselves (Jaeger exited). 5432: stop `skill-connector-postgres-1` at go-live (undo: `docker start skill-connector-postgres-1`). 9324 is now held by `preview-photo-queue-1` (bookbuilder `preview` worktree, started 2026-12-18 07:58 PST), not the container the OK covered: asked the owner |
| Electron install and `devstation://` registration | **Owner OK** (2026-12-18). Undo recipe in the Electron section |
| ClickHouse query store (docs/plans/clickhouse.md §9, D1–D8) | **Plan defaults accepted** (2027-01-01): D1 ClickHouse as a derived query store for agent telemetry, the S3 archive remains the source of truth, DESIGN.md unchanged (Deviation 20); D2 app telemetry stays on S3; D3 no metrics in ClickHouse; D4 object keys in outputs become hour locators; D5 1 GiB memory cap; D6 retire the index after 14 clean shadow days; D7 `telemetry_sql` on by default behind `mcp.sql_enabled`; D8 colima outages handled by the supervisor, transcript recovery deferred. M1 is built off by default (branch `feat/clickhouse-m1`); turning it on is the owner's step |
| Before going live | Free 4317/4318 (Jaeger), 5432 (skill-connector-postgres), 9324 (bookbuilder photo-queue) or point config at other ports/endpoints; `pnpm --filter @devstation/ui build`; `devstation agents setup` + `eval "$(devstation shell-init zsh)"` in `~/.zshrc`; write the plist with `installLaunchAgent({ home })` and `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist`; Electron download only if you want the desktop shell; one live `devstation e2e` |

## Electron (desktop shell, M6)

Decisions:
- **Electron 45.8.1** (`packages/ui` devDependency, already in the lockfile). Published 2026-12-17 04:34 UTC, so it
  passes pnpm's `minimumReleaseAge`; 45.8.2 (2026-12-18) was too new. No `minimumReleaseAgeExclude`, no `allowBuilds`.
- **Binary via the package's own `install-electron` bin**, not a postinstall: Electron 45 ships no install script
  (nothing for pnpm to approve); `require("electron")` also downloads it lazily if missing. One-time:
  `pnpm --filter @devstation/ui exec install-electron` (zip cached in `~/Library/Caches/electron`, checked against the
  package's `checksums.json`; unpacked into `node_modules`, ~260 MB). Each fresh `node_modules` needs it again.

Verified by `packages/ui/test/electron.int.test.ts` (real Electron, Playwright `_electron`, mock daemon on port 0):
- The window loads the overview from the daemon (no page errors).
- `devstation://` links: macOS `open-url` and a second launch (single-instance lock) open the matching page.
- A flagged worktree's notification, clicked after the window was closed, opens a window on that worktree's page.
- Closing the window keeps the app running; the dock `activate` reopens the overview.
- Quitting: every Electron process (main and helpers) exits, the shell's event streams close, the daemon keeps
  serving `/api/health` and streaming `/api/events`.
- The app is the default `devstation://` handler afterwards (`app.isDefaultProtocolClient`).

Not verified: the macOS notification banner itself (tests record the shell's real `Notification` objects and fire
their `click`; an unsigned Electron's banner and permission prompt were not checked); a real click from Finder or a
browser on a `devstation://` link; the dock icon (the stock Electron icon and name show under `pnpm … shell`; the
installed `Devstation.app` has its own, see "Devstation.app in the Dock").

Protocol registration: every shell launch, tests included, calls `setAsDefaultProtocolClient("devstation")` (owner
approved). On macOS that maps `devstation://` to bundle id `com.github.electron`, i.e. the unpackaged `Electron.app`
in this checkout's `node_modules`. While the shell runs, links reach it; when it is not running, macOS opens bare
Electron (its default app), not the shell. To undo:

```sh
printf '%s\n' 'const { app } = require("electron");' \
  'app.whenReady().then(() => { console.log(app.removeAsDefaultProtocolClient("devstation")); app.quit(); });' > /tmp/unregister.cjs
pnpm --filter @devstation/ui exec electron --user-data-dir=/tmp/unregister-ud /tmp/unregister.cjs   # prints true
```

Electron then sets the scheme's handler to "None" (checked: `NSWorkspace URLForApplicationToOpenURL` returns nil).

A run without `--user-data-dir` keeps Chromium state in `~/Library/Application Support/Electron` (the app is unnamed);
the tests pass a private temp dir. Note `pnpm … shell -- --flag` forwards the `--`, after which Chromium ignores
switches.

## Devstation.app in the Dock (2026-12-18, branch `track/dock-app`)

Installed at `~/Applications/Devstation.app`, with a Dock tile, and it is the `devstation://` handler. It connects to
the live daemon (`DEVSTATION_URL`, else `~/.devstation/config.json`, else 127.0.0.1:4700) and never starts or stops it.

**Rebuild and reinstall after code changes** (quit Devstation first; the script refuses while it runs):

```sh
pnpm --filter @devstation/ui run install-app
```

It bundles the shell, builds the icon, assembles the app in a temp dir, replaces `~/Applications/Devstation.app`
(only if that path holds a `dev.devstation.app` bundle), registers it with Launch Services (`lsregister -f`) and
launches it once, which re-registers `devstation://` to it. The Dock tile points at the path, so it survives.
`pnpm --filter @devstation/ui run package [-- --out DIR]` only builds the app (default `packages/ui/shell/dist/`).
Needs the Electron binary in this checkout (`pnpm --filter @devstation/ui exec install-electron`).

Decisions and versions:
- **Hand-assembled bundle, no new dependency** (`packages/ui/src/app-bundle.ts`, script `scripts/package-app.ts`):
  `ditto` the installed, checksum-verified Electron.app, rename the executable to `Devstation`, put `main.mjs` and a
  `package.json` (`productName: Devstation`) in `Contents/Resources/app/`, drop `default_app.asar` and its
  `ElectronAsarIntegrity` entry, rewrite Info.plist via `plutil`, re-sign ad hoc (`codesign --force --deep -s -`, as
  the stock Electron is ad-hoc signed) and `codesign --verify --deep --strict`. Chosen over `@electron/packager`
  because it needs no new dependency tree or release-age pin, downloads nothing, and the bundled Electron is by
  construction the lockfile's. Helper apps keep their stock `Electron Helper*` names (Electron finds them by its
  product name; verified: renderer and GPU helpers start and the page loads).
- **Electron 45.8.1** (unchanged, lockfile). App version 0.1.0 (from `packages/ui/package.json`).
- Info.plist: `CFBundleName`/`CFBundleDisplayName`/`CFBundleExecutable` `Devstation`, `CFBundleIdentifier`
  `dev.devstation.app`, `CFBundleIconFile` `Devstation.icns`, `CFBundleURLTypes` declaring `devstation`.
- Icon: original SVG `packages/ui/assets/icon.svg` → Quick Look (`qlmanage -t -s 1024`) → `sips` → `iconutil`.
  The `.icns` is generated at build time, not committed. App data lives in `~/Library/Application Support/Devstation`.

Verified:
- Unit `packages/ui/test/app-bundle.test.ts` (Info.plist rewrite incl. a fast-check property that all other keys are
  kept, scheme equals the shell's `DEEP_LINK_SCHEME`, manifest, iconset names/sizes).
- Int `packages/ui/test/app-bundle.int.test.ts` (`pnpm test:int packages/ui/test/app-bundle.int.test.ts`): assembles
  into a temp dir, checks plist/files/signature and Electron framework version = the `electron` package's, launches it
  via Playwright `_electron` against the mock daemon (`getName()` Devstation, `isPackaged`, overview loads), then
  `lsregister -u` and deletes the temp bundle. Passed.
- Installed app: `open -a ~/Applications/Devstation.app` → process
  `~/Applications/Devstation.app/Contents/MacOS/Devstation`, System Events name `Devstation`, one window,
  TCP connections to 127.0.0.1:4700. Playwright against the installed executable (private `--user-data-dir`, no
  `DEVSTATION_URL`): Electron 45.8.1, URL `http://127.0.0.1:4700/`, title `Overview · Devstation`, live storage and
  pipeline health shown, no page errors.
- Launch Services: `NSWorkspace URLForApplicationToOpenURL(devstation://overview)` →
  `~/Applications/Devstation.app`, the only candidate.
- Dock: `defaults read com.apple.dock persistent-apps` contains `file://$HOME/Applications/Devstation.app/`
  (35 → 36 tiles, added once). Dock prefs were backed up first with `defaults export com.apple.dock`.

Not verified: a real click on the Dock tile (needs a human; `open -a` stands in for it); a screenshot via
`screencapture` (no Screen Recording permission here; Playwright's page screenshot was used instead); the
notification banner under the new bundle id; how the tile looks at Dock size (the icns was only checked as a
1024 px render).

Caveat: the dev shell (`pnpm --filter @devstation/ui shell`) and `electron.int.test.ts` run bare Electron, which calls
`setAsDefaultProtocolClient` and re-points `devstation://` at `com.github.Electron`. Launch Devstation from the Dock
once afterwards to take it back.

Undo:

```sh
osascript -e 'quit app "Devstation"'
# Dock tile (removes only this tile, keeps every other change)
defaults export com.apple.dock - | python3 -c '
import os, plistlib, sys
d = plistlib.loads(sys.stdin.buffer.read())
url = "file://" + os.path.expanduser("~/Applications/Devstation.app/")
d["persistent-apps"] = [t for t in d["persistent-apps"] if t.get("tile-data", {}).get("file-data", {}).get("_CFURLString") != url]
sys.stdout.buffer.write(plistlib.dumps(d))' > /tmp/dock.plist && defaults import com.apple.dock /tmp/dock.plist && killall Dock
# App and its protocol handler: unregister, then delete. No other app declares devstation://, so links then open nothing.
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u ~/Applications/Devstation.app
rm -rf ~/Applications/Devstation.app ~/Library/Application\ Support/Devstation
```

The Dock tile removal was dry-run (finds exactly that one tile); the app/handler undo was not executed.

## How to resume

Read this file, then `packages/*/README.md`. Branch `integration` holds Phase 2; the lead reviews and merges it.
Contracts change only via the lead: regenerate schemas (`pnpm schemas`) and examples, update tests. Captures live in
gitignored `.capture/`; rebuild fixtures with `node packages/contracts/scripts/build-fixtures.ts .capture`.
Daemon-level int tests start an isolated station each (`src/station.ts`): ~10–30 s with cached images.

## Coding Sessions window selector and cache panel (2026-12-21)
- Window selector at the top (Last 24 hours / 7 / 30 / 90 days / year), `?days=N`; default last 30 days (was a fixed 7). It sets the window for the dashboard and the session list; Unknown `days` values fall back to the default.
- Cache hit rate panel shows the rate only (no agent label, no read/write token line); the agent dropdown already says which agent.
- Verified: unit, route property test (days round-trips), Chrome int test (select, URL, Back restores the window). Unchanged: index format, MCP contracts.
- The "Agent activity in the last N days" subtitle is removed; the selectors say the window, agent and repos.

## `devstation install` and Coding Sessions auto-refresh (2026-12-22)

**Why.** After a reboot the daemon's LaunchAgent started, but the Docker VM (colima) did not, so the collector
was down and Claude/Codex telemetry was dropped until someone ran `colima start`. Nothing installed the login
items either: the LaunchAgent was an owner step (spec gap 17).

- `devstation install [--dry-run]` (runs locally, no daemon needed):
  1. Docker at login: `brew services info colima --json`; when colima is installed but not registered, runs
     `brew services start colima`. Already registered: nothing. No brew / no colima formula: skipped, with a note
     to make whatever Docker is in use start at login.
  2. devstationd at login: writes `~/Library/LaunchAgents/dev.devstation.devstationd.plist` and reloads it
     (`launchctl bootout` + `bootstrap`). When the plist on disk already matches and `launchctl print` finds the
     agent loaded, it does nothing (a reload restarts devstationd).
  `--dry-run` only reads (`brew services info`, no file written, no launchctl). Code: `packages/ingest/src/login.ts`
  (`colimaLoginState`, `colimaLoginAction`, `ensureColimaAtLogin`), `installLaunchAgent({ dryRun })` and
  `launchAgentPath` in `launchagent.ts`, the `install` case in `packages/daemon/src/cli.ts`.
- On this Mac the owner ran `brew services start colima` themselves (2026-12-22, 20:05Z); `brew services info`
  reports `registered: true`, file `~/Library/LaunchAgents/sh.brew.colima.plist` (`colima start -f`, RunAtLoad).
  Because colima was already running when it was registered, launchd's `colima start -f` exits at once ("already
  running") and is restarted every 10 s until the next login, when it owns the VM. Harmless; log lines only.
- Coding Sessions reloads itself every 60 s (`SESSIONS_REFRESH_MS`) while the page is visible, and at once when
  the page becomes visible again with data a minute old. The overview's 15 s poll now also pauses while hidden.
  Policy: `refreshDue(screen, visible, sinceLoadMs)` in `packages/ui/src/screens.ts`. A background reload keeps
  the page on failure, open disclosures (repo dropdown, sessions list) and the purge form. Measured cost of a
  warm reload on the live daemon (30-day window: list + insights + storage): 0.15 to 0.19 s.
- Tests: `ingest/test/login.test.ts` (brew states, fast-check: only `unregistered` runs a command, and only
  `brew services start colima`), `launchagent.test.ts` (unchanged plist left alone; dry run writes nothing),
  `daemon/test/daemon.test.ts` (CLI install: dry run, install, rerun is a no-op, failed bootstrap exits 1;
  all against a temp HOME and a recording runner, never real brew or launchctl), `ui/test/screens.test.ts`
  (fast-check over screens × visibility × age).
- Not covered: a doctor check for "Docker starts at login" (`brew services` under a temp HOME reads the temp
  LaunchAgents dir, so the int test's "doctor passes" would need a stub; left out).

## Resumed sessions missing from short windows (2026-12-30)

- Symptom: Claude Code telemetry looked absent for the last day although the raw store and index were current. `telemetry_list` / `agent_insights` (and the UI) found session summaries only under start days up to 7 days before the window (`SESSION_LOOKBACK_DAYS`). `claude --resume <id>` keeps the session id and start time, so long-running resumed sessions (started 12-18, 12-21, 12-22, active on 12-30) fell out of any window starting after their start day + 7.
- Fix: `summariesOverlapping` lists every summary under `index/agent/` and filters by overlap. Each summary is re-read only when its listing `lastModified:size` changes (in-memory cache, pruned to the listing); the lookback constant is gone.
- Verified: `packages/read-path/test/long-sessions.test.ts` (property over start 0–120 days before a 1-day window; window-before-start; cache sees the next index pass). Gates: lint, typecheck, 484/484 unit, 19/19 int, schemas.

## Coding Sessions storage: written in the window (2026-12-30)

- The storage panel keeps the total (all agent telemetry stored) and adds "N written in the last <window>", following the window selector; the repo and agent filters still do not apply.
- Source: storage snapshots now carry `agent.by_hour` (bytes per hour partition, all tools), and `GET /api/storage` returns it as `agent.by_hour` (`{hour, bytes}`, oldest first). The UI sums the hour partitions that overlap the window (`agentBytesSince`), so the figure is exact to the hour and counts what is still stored (after retention and purges). Snapshots written before the field have no hours; the window line is hidden until the next accounting run (5 minutes).
- Verified: property tests in `read-path/test/overview.test.ts` (hours sum to the total; hours from any cut equal the raw bytes, after full then incremental accounting) and `ui/test/storage-view.test.ts`; screen and Chrome int tests updated for the second figure. Gates: lint, typecheck, 488/488 unit, 19/19 int, schemas.

## Agent identity redacted from MCP and API results (2026-12-31)

- Claude Code stamps user.email, user.id, user.account_uuid, user.account_id and organization.id on every record; Codex stamps user.email and user.account_id. `telemetry_search` and `telemetry_get` returned them, so they left the machine with MCP results.
- `packages/read-path/src/redact.ts` drops those keys from agent records (attributes, resource and the raw OTLP record) in `Queries.load`, before any query, match or output. Search can no longer match on them. App records keep `user.id` (the app's own canonical-log field). The raw store and the index are unchanged.
- Verified: `packages/read-path/test/redact.test.ts` (property over identity subsets; get raw/timeline/summary for a Claude and a Codex session and search results contain none of the keys or the fixture values; searching for the email by text or attribute finds nothing). Gates: lint, typecheck, 491/491 unit, 19/19 int, schemas.

## agent_insights: Bash time by command class (2026-12-31, branch `feat/bash-command-breakdown`)

Not live: the running daemon still runs `main`. **Going live needs an index rebuild**: `INDEX_FORMAT_VERSION` 3 → 4
(spend rollups unchanged). As with 2 → 3, the new daemon logs once "the index is in an older format; run `devstation
index rebuild`" and indexes nothing until then; reads of old objects answer 409 with that message. There is no
automatic rebuild on start; run `devstation index rebuild` (POST `/api/index/rebuild`) once. Nothing was run live.

- `agent_insights` (and every `Insights`: overall, row insights, telemetry_get summary) gains `bash_commands`: one row
  per Claude Bash command class, longest total time first: `class, calls, failures, rejections, failure_rate,
  total_ms, share_of_bash_ms, p50_ms, p90_ms, max_ms, limit_hits, subagent_calls, mean_result_bytes`. Same window and
  filters (tool, repo, worktree, session) as the rest of insights; emptied with the other lists under tight caps.
- Classifier `packages/read-path/src/bash-class.ts` `bashCommandClass` (pure): strips leading `cd`/`export`/`source`/
  `nvm use` steps (`&&` or `;`), then the first matching class in priority order: ci-watch, sleep-poll (`sleep` ≥ 5 s,
  until/while loops), e2e, full-gate, test-targeted (vitest), install, build, lint-format, git-commit-push, git-sync,
  docker, http, script, read-search (first program cat/sed/grep/rg/ls/find/head/tail/wc), other; `(unrecorded)`
  when the record has no `tool_parameters.full_command` / `bash_command` (OTEL_LOG_TOOL_DETAILS off).
- Index: `SessionAgg.bash` per hour bucket, by class: the tool stat (calls, failures, rejections from
  `tool_decision`, duration histogram = total/p50/p90/max, sizes) plus `limit_hits` (duration within 1.5 s of 120,
  180, 300 or 600 s) and `subagent_calls` (records with `agent_id`). Only class names are stored, never command text.
- Verified: `read-path/test/bash-class.test.ts` (examples per class; fast-check: result always a listed class, setup
  prefixes never change it, deterministic), `read-path/test/bash-commands.test.ts` (example table; no command text in
  insights or summary output; tool/session/window/group filters; fast-check over random calls and windows: rows equal
  the records in the window, add up to the Bash tool row, and a rebuild gives the same; a format-3 index is outdated
  until rebuilt). Gates: lint, typecheck, 518/518 unit, 19/19 int, schemas.
- Not verified: classification quality on real commands (no live data was read).

## Prompt text: capture and the turns view (2026-12-31, branch `feat/prompt-text`)

Not live: the running daemon still runs `main`. **No index rebuild is needed**: `INDEX_FORMAT_VERSION` stays 4 (no
stored index object changed). Nothing was run against the real HOME or the live daemon.

- **Capture.** `devstation agents setup` already wrote both prompt switches (since the first setup commit); they are
  now behind a config toggle `agents.log_user_prompts` (default `true`, in `~/.devstation/config.json`). On: Claude
  Code `env.OTEL_LOG_USER_PROMPTS = "1"` in `~/.claude/settings.json`, Codex `[otel] log_user_prompt = true` in
  `~/.codex/config.toml`. Off: setup removes `OTEL_LOG_USER_PROMPTS` (reported under `removed`) and writes
  `log_user_prompt = false`; `doctor` checks follow the toggle. Still idempotent, other keys kept, backups and
  `--dry-run` unchanged. Not in the Settings tab: its toggles apply live or after a daemon restart, and this one only
  applies when setup runs again, which the screen cannot say.
- **Docs read 2026-12-31:**
  - https://code.claude.com/docs/en/monitoring-usage: `OTEL_LOG_USER_PROMPTS` "Enable logging of user prompt
    content (default: disabled)", `1` to enable. Event `claude_code.user_prompt`; `prompt` "Prompt content. Redacted
    by default. Set `OTEL_LOG_USER_PROMPTS=1` to include it"; `prompt_text` the same value (v2.1.287+); `prompt.id`
    links every event of a turn; a `user_prompt` with `delivery.mode` = `mid_turn` carries the running turn's
    `prompt.id`, so "join only user_prompt events that have no delivery.mode attribute".
  - https://learn.chatgpt.com/docs/config-file/config-reference (developers.openai.com/codex/config-reference
    redirects there; the GitHub docs/config.md only links to it): `otel.log_user_prompt` boolean, "Opt in to exporting
    raw user prompts with OpenTelemetry logs". https://learn.chatgpt.com/docs/config-file/config-advanced:
    `log_user_prompt = false # redact user prompts unless explicitly enabled`; `codex.user_prompt` logs the length,
    content redacted unless enabled. The attribute name is not on those pages; the source
    (openai/codex `codex-rs/otel/src/events/session_telemetry.rs`, `user_prompt`) logs `codex.user_prompt` with
    `prompt_length` and `prompt` (`[REDACTED]` unless `log_user_prompts`). Both match the recorded fixtures.
- **Owner action:** re-run `devstation agents setup` (the keys are likely there already; `--dry-run` shows), then
  restart Claude Code and Codex sessions: both read these settings at start.
- **Search.** `telemetry_search` already matched every string attribute, so prompt words find `user_prompt` records
  (whole text matched; the `attributes` copy is cut to 200 characters with `…`). Now tested and in the description.
- **Timeline.** `user_prompt` entries already carried the prompt in `text`, cut to 2 KB (`TEXT_MAX`, the timeline's
  per-entry cap) and ending in `…` when cut (existing property test).
- **Turns view.** `telemetry_get` `view: "turns"` (agent only; kind app is an input error): `{ view, kind: "agent", id,
  turn_count, unattributed_cost_usd, turns: [{ turn_id, started_at, duration_ms, prompt, cost_usd, requests,
  tool_calls, errors, tokens_from }], next_cursor }`, turns in start order, 50 per page before the response cap, offset
  cursor. Counts and cost come from the index (`SessionDetail.turns`, as the summary's top turns); the prompt is read
  from the raw log objects within 5 s of each turn's start (`read-path/src/turns.ts`), so a page loads about one object
  per turn. Claude: the `user_prompt` with the turn's `prompt.id`, a mid-turn message only when nothing else; Codex
  (no turn id on the prompt): the first turn by start that had not ended when the prompt was logged. Preview at most
  300 characters (`TURN_PROMPT_MAX`), `…` when cut; null when no prompt record is near the start. No separate subagent
  cost per turn: the index does not split turn cost by query source, and adding it needs a format bump; `cost_usd`
  includes every record carrying the turn id. In the Codex 0.178 fixture the prompt is logged 1.5 s after its turn
  starts; its row has `requests: 0` and `tool_calls: 0` (Codex's token and tool events carry no turn id; cost comes
  from the turn span, as in the summary).
- Agent identity redaction (`redact.ts`) unchanged; prompt text is not identity and is returned.
- Verified: `ingest/test/agents.test.ts` (toggle default and off, doctor, dry run; fast-check over prior state ×
  setting: setup writes the setting and a rerun changes nothing), `read-path/test/prompts.test.ts` (search by a word
  past the attribute cap, case-insensitive, Claude and Codex; turns view examples for Claude, mid-turn, Codex turn
  spans; the recorded Claude and Codex fixtures; object loads ≤ turns; fast-check over sessions × caps: every turn once in order, previews are bounded
  prefixes, costs add up, pages under the cap). A temp-HOME CLI run (`HOME` and `DEVSTATION_HOME` in a scratch dir):
  dry run wrote nothing, setup wrote the keys above, a rerun was unchanged, toggle off removed / flipped them.
- Not verified: prompt text in live data (no live data was read), and Codex 0.179+ prompt-to-turn matching on real
  records (synthetic records only).

## Outcomes: sessions linked to the commits and PRs they made (2026-12-31, branch `feat/outcomes`)

- **What changed.**
  - *Link hook* (`contracts/src/link-hook.mjs`, one dependency-free ES module, type-checked through JSDoc): a Claude
    Code `PostToolUse` hook on `Bash`. It acts only on commands that run `git commit`, `git push` or `gh pr create`,
    also through `git -C <dir>`, `cd <dir> &&`, `VAR=path; cd $VAR`, `bash -c '…'` and `env`/`timeout` wrappers.
    Heredocs, quotes, `$(…)` and comments are tokenized, so `grep "git push" notes.md` and `git status` do not match.
    For each directory it reads `git rev-parse --show-toplevel HEAD --abbrev-ref HEAD` and `git remote get-url`,
    takes the PR URL from the last `github.com/…/pull/N` in the `gh pr create` output, and appends one JSON line to
    `<state dir>/links/claude.jsonl` (`LinkEventSchema`: time, session, agent_id/agent_type, dir, repo root,
    `owner/name`, branch, HEAD SHA, PR number/url, `method: "hook"`). It uses no network, always exits 0, and logs
    errors to `links/hook-errors.log` (capped at 1 MB). `git commit --dry-run`, `git push --delete` and
    `git push -n` are skipped.
  - *Setup* (`devstation agents setup`): copies the hook to `<state dir>/hooks/link-hook.mjs`. It registers
    `{"matcher":"Bash","hooks":[{"type":"command","command":"\"<node>\" \"<state>/hooks/link-hook.mjs\"","timeout":10}]}`
    under `hooks.PostToolUse`, keeping every other hook (a handler of its own is replaced, not duplicated). Both
    changes are shown as file changes with backups and `--dry-run`. New toggle `agents.link_outcomes` (default true);
    turning it off removes only its own handler. Doctor (`claude_code_settings`) reports: not registered,
    registered while off, node binary gone, copy missing, copy differs from this build.
  - *Codex has no hook.* Codex has no documented per-tool hook to register, so it is covered only by the backfill.
  - *Backfill* (`POST /api/outcomes/backfill`, `devstation outcomes backfill [--dry-run]`): reads every stored
    agent log object.
    - Claude: `claude_code.tool_result` Bash records use `tool_input.command` (not truncated).
    - Codex: `codex.tool_result` `exec_command`/`shell` records use `arguments.cmd`/`command`, the `workdir` and the
      output, so Codex PR URLs are found too.
    - Only successful calls that pass the same parser are used. The folder of each call comes from the transcript
      on disk: the `cwd` of the JSONL line holding that `toolu_…` id (subagent transcripts included), else the
      session's first `cwd`. For Codex it is `session_meta.cwd`. `cd`/`git -C`/variables then resolve relative to
      that folder.
    - A folder that is gone resolves through the worktree registry: repo from the entry's `repo_root` remote,
      branch from the entry.
    - Events (`method: "backfill"`, no SHA) replace `links/backfill.jsonl`, so a rerun is idempotent. Coverage comes
      back as counts: scanned, matched, resolved, with PR URL, linked to a PR after the check, plus gaps:
      `no_directory`, `directory_gone`, `not_a_checkout`, `no_github_remote`, `no_branch`.
  - *Outcome checker* (daemon job `outcomes`, every `jobs.outcomes_minutes` = 15, also at start): reads the link
    files and drops a backfill event that duplicates a hook event (same tool/session/repo/branch within 2 min).
    - It writes `index/outcomes/session/<tool>/<session>.json` (`SessionLinksSchema`) when links change.
    - It finds PRs for links without one: `gh pr list --repo R --head B --state all --limit 30 --json
      number,url,state,createdAt,closedAt,mergedAt,headRefName`, once per repo/branch per pass. This runs for new
      links, and again hourly for links younger than 14 days. It picks the earliest PR not closed before the link.
    - Per PR it runs `gh pr view N --repo R --json
      number,title,url,state,createdAt,mergedAt,closedAt,additions,deletions,headRefName,commits` and `gh run list
      --repo R --branch <head> --limit 100 --json databaseId,status,conclusion,createdAt,headSha,event,workflowName`.
      - CI counts runs on the PR's commits, or runs created from 5 min before it opened until it closed.
      - `failures` counts `failure`/`timed_out`/`startup_failure`.
      - `first_run_passed` means every run on the earliest such SHA is success/skipped/neutral; it is null while a
        run is pending.
      - `fix_rounds` counts commits dated after the PR opened.
    - Results go to `index/outcomes/pr/<owner>/<repo>/<n>.json` (`PrOutcomeSchema`; commit authors and emails are
      never stored). A merged or closed PR with no pending run is marked final after that refresh and is not asked
      for again unless a newer link points at it.
    - If gh is missing or unauthenticated, it logs once and stops asking for that pass. Other gh errors are counted
      (`gh_errors`) and logged once each. Nothing is sent anywhere but gh's own GitHub calls. The gh runner is
      injected, and tests use a fake.
  - *`agent_outcomes`* (MCP tool, sixth, read-only; `POST /api/telemetry/outcomes`).
    - Input: `from`/`to` (default last 7 days), `tool`, `repo` (`owner/name` or `name`, case-insensitive, one or a
      list), `state`, `limit` (≤ 200, default 50) and `cursor`.
    - Rows: PRs linked from a session whose link, opening, merge or close falls in the window, newest PR first. Each
      row has repo, number, title, url, state (`open|closed|merged|unknown` — `unknown` until the checker reached
      GitHub), created/merged/closed_at, hours_open, sessions, cost_usd (the PR's whole life), requests, turns,
      ci_runs, ci_failures, first_run_passed, fix_rounds, additions, deletions and checked_at.
    - `totals`: prs, merged, closed_unmerged, open, unknown, cost_usd, cost_per_merged_pr_usd, ci_first_pass_rate,
      ci_runs and ci_failures.
    - `window`: cost of turns that started in the window, split into `pr_cost_usd`, `no_pr_cost_usd` (a branch link
      with no PR) and `unshipped_cost_usd`, plus sessions and linked_sessions.
    - Pages stay under the response cap. `redact.ts` is unchanged; outcome objects hold no identity.
- **Attribution rule** (`read-path/src/attribution.ts`, pure). A turn (Claude `prompt.id`; Codex turn span, as the
  turns view) goes to the target of the first link event at or after the turn's start; the target is the PR, else
  `repo@branch`. Turns after a session's last link are unshipped. Subagent cost rides with its turn (it carries the
  parent `prompt.id`).
  - fast-check properties: attributed + unshipped = total; no links ⇒ all unshipped; link order does not matter;
    moving a link later never reduces its PR's cost *while it stays before the next link event*.
  - Moving a link past the next link can move cost away. A counterexample test shows this, so the unbounded
    property is false.
  - Limits: no main/subagent split per PR (index v4 turn stats do not split cost by query source; that needs a
    format bump). Parallel subagents shipping different PRs in one parent turn: the whole turn goes to the first
    link.
- **Docs read 2026-12-31**, https://code.claude.com/docs/en/hooks:
  - Common input fields: `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`. Inside a
    subagent there are also `agent_id` ("Unique identifier for the subagent") and `agent_type`.
  - PostToolUse adds `tool_name`, `tool_input`, `tool_response`, `tool_use_id` (optional `duration_ms`). The Bash
    response has `stdout`, `stderr`, `interrupted` and `isImage`.
  - PostToolUse "Runs immediately after a tool completes successfully" (failures go to `PostToolUseFailure`). Exit
    codes do not block it, because the tool already ran.
  - Config shape: `hooks.PostToolUse[{matcher, hooks:[{type:"command", command, timeout, async}]}]`. The default
    timeout is 600 s. `async` hooks are killed at `-p` teardown, so this one is synchronous with a 10 s timeout.
- **Index format:** no bump (stays 4). Outcome objects live under their own prefix `index/outcomes/` with their own
  `schema_version` 1. They derive from the local link files plus gh, not from raw telemetry. `rebuildIndex` deletes
  only the agent/spend/session prefixes, so they survive a rebuild and **no rebuild is needed**. New JSON Schemas:
  `link-event`, `session-links`, `pr-outcome`.
- **Measured** (20 spawns each, `node` 24.4.1, this laptop, scratch repo):

  | Case | Median |
  | --- | --- |
  | no-match `git status` | 24.8 ms |
  | no-match `ls -la` | 24.7 ms |
  | match `git commit` | 56.8 ms |
  | match `gh pr create` | 57.9 ms |
  | baseline `node -e 0` | 20.4 ms |

  The no-match path is about 4 ms over bare Node start. The test suite asserts a median under 250 ms, which leaves
  headroom for CI.
- **Owner actions:**
  1. Re-run `devstation agents setup` (check it first with `--dry-run`).
  2. Restart the daemon, which starts the `outcomes` job.
  3. Run `devstation outcomes backfill` once (with `--dry-run` first for the coverage counts). It needs a logged-in
     `gh`.
  4. Restart Claude Code sessions, which read hooks at start.
- **Verified:**
  - `contracts/test/link-hook.test.ts`: parser cases (the required ones plus wrappers, `bash -c`, `--delete`,
    refspecs) and a property. Against a real temp git repo and worktree it checks the CLI over a real chunked stdin
    pipe from an installed copy, that bad JSON is logged and exits 0, that an unwritable links dir exits 0, and the
    latency.
  - `read-path/test/attribution.test.ts`: the properties above.
  - `read-path/test/outcome-checker.test.ts`, with a fake gh: merged final, open refresh, pending CI not final, gh
    missing logged once, one PR failing, dedupe, the pickPr property, CI counting.
  - `read-path/test/outcome-backfill.test.ts`: real git; a gone worktree through the registry; a Codex PR URL; the
    module's dry run writes nothing, and a real run links and checks.
  - `read-path/test/outcomes.test.ts`: rows, totals and window split; filters; unknown state; paging under the cap;
    fast-check that the window split adds up.
  - Also: `ingest/test/agents.test.ts` (setup and doctor, existing hooks kept, off removes, property), the daemon CLI
    tests, and `agent_outcomes` in the MCP tool listing and calls.
  - A temp-HOME CLI run (`HOME`/`DEVSTATION_HOME` in a scratch dir) with an existing `PreToolUse` and `PostToolUse`
    Edit hook: setup kept both and added the Bash group, the copy is byte-identical, a rerun was unchanged, and
    `link_outcomes: false` removed only its handler.
  - gh output shapes were read from a real `gh pr view` / `gh run list` (read-only); fixtures are synthetic.
- **Not verified:**
  - The hook inside a live Claude Code session: setup was not run against the real HOME.
  - The backfill and checker on live data or the live store, and against real GitHub (fake gh only).
  - Codex hooks: the Codex 0.178 fixture shows `codex.hooks.*` spans, so a Codex hook engine may exist, but it is
    not documented where setup could register it.

## Outcomes fixes: one row per PR, `outcomes --help` (2026-12-31, branch `fix/outcomes-dedupe`)

- **Duplicate `agent_outcomes` rows: the cause.** The cause was a renamed repo, not several sessions or hook
  and backfill events. A link's `repo` is the checkout's remote (`roark-dev/bookbuilder`, which GitHub
  still redirects), but the checker takes a `gh pr create` link's repo from the printed URL
  (`Cypress-Labs-HQ/bookbuilder`). `outcomes-query.ts` keyed PRs by the link's repo, so one PR got two
  attribution targets and two rows: `pr:roark-dev/bookbuilder#111` and `pr:cypress-labs-hq/bookbuilder#111`.
  Each row had only its own links' turns and sessions, and both rows came from the same PR object. The
  checker stores that object under each spelling (`index/outcomes/pr/roark-dev/…` and
  `…/cypress-labs-hq/…`), each with GitHub's own `repo`. Costs were split between the rows, not counted
  twice, so `totals.cost_usd` was right. `prs`, `merged`, `open`, CI counts and `cost_per_merged_pr_usd`
  counted those PRs twice.
- **Fix** (read side only, no rerun or rebuild): the query loads each link's PR object first. It names
  the PR by the object's `repo` (GitHub's canonical name), falling back to the link's repo before the
  checker reached GitHub. It uses that name for both the attribution target and the row key, so a turn
  still has exactly one target. The `repo` filter matches the canonical name or any spelling the links
  used.
  - Left as is: the checker still keeps one PR object per spelling and asks `gh` once per spelling. The
    query needs the old-spelling object to resolve the alias.
  - Left as is: a PR whose old-spelling object is missing (gh failed for that spelling only) shows as a
    separate `unknown` row until the next pass.
- **Tests** (`read-path/test/outcomes.test.ts`):
  - Two sessions, and two link events from one session, under two spellings of one PR: one row with the
    sessions and costs summed.
  - The repo filter by either owner.
  - fast-check over 3 sessions × up to 6 links (push/PR URL/no PR, 3 spellings, 2 PRs): row keys are
    unique; each row's cost and sessions equal an independent oracle (first link at or after each turn);
    the rows' cost sum is the distinct attributed turn cost; `prs` is the row count.
  - Paging: every PR appears on exactly one page, and the totals are the same on every page.
- **Live check** (read-only, the fixed `Queries` over the real store through a store wrapper that throws
  on any write, since 2026-01-01):
  - The running daemon returned 31 rows (28 distinct PRs), with duplicates bookbuilder #105, #111 and
    ts-service-template #41.
  - The fixed code returned 28 rows with 28 distinct keys. #111 = 15.4988801 (14.741439 + 0.7574411,
    6 turns); #105 = 21.8728005 (17.5832701 + 4.2895304); total cost unchanged at 647.75488835; merged 24
    (= the daemon's distinct merged PRs); ci_runs 60 against the daemon's 67.
  - The daemon still runs the old code until it is restarted.
- **`devstation outcomes backfill --help` ran the backfill.** `parseArgs` turns `--help` into a flag,
  and no command checked for unknown flags, so `--help` was ignored and the real backfill was posted.
  `-h` is a word and fell through to the general usage (exit 2). No CLI command handles `--help`,
  so there was no existing pattern to follow.
  - Now, for `outcomes …`, `--help`/`-h` prints `OUTCOMES_USAGE` and exits 0 without calling the daemon.
  - These are usage errors (exit 2) that send nothing: an unknown flag (`--bogus`, `-n`), a value on a
    boolean flag (`--dry-run=false`), an unknown or missing subcommand, or an extra word.
  - Daemon CLI tests with injected IO check that `--help` makes no daemon call (so no scan, no gh, no link
    file), runs no command, needs no store and writes nothing to the state dir or HOME.
  - **Still open:** other commands ignore unknown flags the same way. `devstation reap --help` runs a
    real reap, and `worktree rm <id> --help` removes the worktree. They were left unchanged here.

## CLI: `--help` never runs a command (2027-01-01)

- No command handled `--help`/`-h`: they were parsed as unknown flags and ignored, so `reap --help` reaped, `worktree rm <id> --help` removed and `outcomes backfill --help` ran a real backfill.
- `runCli` now checks for `--help`/`-h` before anything else (before config load, daemon calls or exec) and prints the usage (the outcomes usage for `outcomes …`), exit 0.
- Verified: `daemon.test.ts` runs every command with `--help` and `-h` and asserts usage on stdout, no daemon call, no exec, nothing written to the state dir or HOME. It failed before the fix (`reap --help` called the daemon).

## Compact MCP results: search `fields`/`verbose`, insights `sections`, outcomes `fields` (2026-12-31, branch `feat/mcp-compact`)

Not live: the running daemon still runs `main`. No index rebuild (no stored object changed).

- **`telemetry_search`** (`read-path/src/search-attrs.ts`). Default match attributes are compact: agent records
  drop `NOISE_ATTRS` (provider, plan, terminal, event name/time/sequence, request/tool-use/message ids,
  `session.id`/`conversation.id`, gen_ai ids and constants, Codex `code.*`/`thread.*`/busy/idle, app version) and
  duplicates of a kept key with the same value (`prompt_text`, `tool_name_safe`, `canonical_model`, …; Bash
  `tool_input` equal to `tool_parameters.full_command`); JSON-string values are parsed; strings are cut at 200,
  except a command (`full_command`, `command`, `cmd`) in the attribute the query matched, kept up to 2 KB.
  `source_key` is now only in `verbose`. The snippet is 160 chars when the returned attributes already show the
  match (else 500, as before). `fields: string[]` returns only those attributes (strings up to 4 KB);
  `verbose: true` is the previous output exactly (checked live: same bytes). App records keep all keys.
  `model` is kept (it is what api_request matches are about).
- **`agent_insights` and `telemetry_get` summary: `sections`** (`cost` = cost_split + top_sources, `subagents`,
  `cache`, `latency`, `quality`, `tools`, `skills`, `bash_commands`). **Default changed** to cost, cache,
  latency, quality; the tables come on request. Row insights follow the same sections. `sections` on another
  view is an input error. The UI dashboard asks for cost, cache, subagents, tools, skills; the session page needs
  only the defaults. `SessionView.insights` and the insights outputs are `PartialInsightsSchema`.
- **`agent_outcomes`: `fields`** (row keys; `repo`, `number` always). **Default drops** `created_at`,
  `closed_at`, `checked_at` (`state` + `hours_open` carry them); totals unchanged.
- Live bytes (read-only: the worktree's `Queries` + `cappedResult` over the real store through a store wrapper
  that throws on writes; before = `main` the same way, equal to the daemon's MCP answers; window 2026-12-31T02Z to
  2027-01-01T02Z, limit 10): search by attribute tool_name=Bash 10,585 → 5,425; event.name=tool_result 14,868 →
  10,384; text "git push" 15,874 → 19,006 and "worktree" 17,177 → 19,683 (matched commands now whole up to 2 KB,
  was cut at 200); agent_insights by tool 13,345 → 5,339, by session 13,878 → 5,872; summary of a large session
  22,434 → 11,935; outcomes (14 PRs) 7,951 → 6,351; list, spend, turns, timeline unchanged. Opt-ins:
  `fields` [tool_parameters, duration_ms, success] 3,720; `sections: ["tools"]` 4,429. Tool descriptions + input
  schemas: 11,681 → 12,760 bytes (new enums).
- Breaking: default `agent_insights`/summary insights lack subagents/tools/skills/bash_commands; search
  attributes are compact and parsed, `source_key` absent; outcome rows lack the three timestamps.
- Verified: `read-path/test/compact.test.ts` (examples: noise, parsing, 2 KB matched / 200 unmatched / 4 KB
  fields caps, span and Codex commands, duplicates, snippet; fast-check: projection = requested keys, compact never
  has noise, identity never in any mode, sections = subset of all sections with equal values for overall, rows and
  summary), `outcomes.test.ts` (default fields; projection property). Gates: lint, typecheck, 615/615 unit, 19/19
  int, schemas. Not run: `read-path/test/m4-real-bucket.int.test.ts` (throwaway RustFS).

## Raw archive compression (2027-01-01, branch `fix/archive-compression`)

- **Root cause: gzip at level 0.** Every raw object is valid gzip (magic `1f 8b 08`, RustFS returns
  `Content-Encoding: gzip`, `ContentLength` = listed size = bytes returned, so RustFS stores and returns it as sent),
  but every deflate block is BTYPE 00 (stored, uncompressed): read-only sample of 400 live objects under
  `agent/claude-code/` and `agent/codex/`, inflated/stored 0.999 and 0.989; re-gzipping the same bytes is 12.9×
  and 3.3× smaller. The rendered config already had `compression: gzip`. In collector-contrib v0.167.0 the
  awss3exporter factory defaults `compression_settings.level` to `0` (`factory.go`) and
  `pkg/xcompression/compress_writer.go` passes it unchanged to `gzip.NewWriterLevel`, where 0 is
  `gzip.NoCompression`. The README at that tag says gzip defaults to `-1`; the code does not.
  Source: https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.167.0/exporter/awss3exporter/README.md#compression
  (and `factory.go`, `s3_writer.go`, `pkg/xcompression/compress_writer.go` at the same tag).
- **Fix.** The collector config sets `s3uploader.compression_settings.level: 6` (zlib's default) next to
  `compression: gzip`. The key suffix (`.json.gz`) and `Content-Encoding: gzip` are unchanged. Readers detect gzip by
  magic bytes through one helper, `inflateStored` in `@devstation/store`: the read-path decoder (indexer, search,
  get incl. the raw view, activity, outcomes backfill, index JSON) already did. Ingest's `readObjectText` (doctor
  round trip, int-test helpers) went by the `.gz` suffix and now goes by magic bytes too. Storage accounting and
  purge count listed sizes, i.e. stored bytes; no change was needed, and tests now lock that in.
- **Tests:** `store/test/stored-bytes.test.ts` (fast-check: plain or gzip at levels 0/1/6/9 round-trips;
  concatenated members; magic detection), `read-path/test/compression.test.ts` (fast-check: decode(gzip(x)) =
  decode(x) for generated OTLP logs/traces/metrics at levels 0/1/6/9; a store whose fixtures are mixed
  plain/level-0/level-6 gives the same index snapshot, list, search, get summary/timeline/raw, spend, activity
  and backfill report as an all-gzip store, and storage reports stored bytes), `ingest/test/render.test.ts`
  (rendered config sets `compression: gzip` + level 6, local and remote store),
  `ingest/test/stored-encoding.test.ts` (`readObjectText` over every encoding under `.json`/`.json.gz`; purge
  counts stored bytes), `ingest/test/compression.int.test.ts` (throwaway stack: replays the Claude and Codex log
  fixtures; every object is gzip with a non-stored first block, `Content-Encoding: gzip`, size = bytes). Measured
  there: 2 objects, 67,437 B JSON stored as 5,255 B, **ratio 12.83**. The same test with the level removed fails
  on "first block is stored", which reproduces the live finding.
- **Deploying** (not done; live stack untouched). devstationd runs `packages/daemon/src/main.ts` from the main
  checkout, so: (1) bring this branch onto `main` there; (2) `launchctl kickstart -k
  gui/$(id -u)/dev.devstation.devstationd`. At start the daemon runs `up()`, which re-renders
  `~/.devstation/compose/collector.yaml` and the compose file (config inlined) and, because the collector yaml
  changed, runs `docker compose up -d --force-recreate collector`. If the daemon is already running the new code,
  `devstation up` does the same. The file-backed sending queue survives the recreate. (3) Check: `grep -A2
  'compression: gzip' ~/.devstation/compose/collector.yaml` shows `compression_settings:` / `level: 6`; an object
  written after the restart under `agent/<tool>/logs/<this hour>/` starts `1f 8b`, its first deflate block is not
  BTYPE 00, and it is several times smaller than its inflated JSON.
- **Recompressing the existing archive (proposal, not implemented, off by default).** Live storage panel (read-only GET): `agent/` 3,155,009,088 B in
  42,691 objects, 3,132,528,130 B of it Claude. At the sampled re-gzip ratios (Claude 12.9×, Codex 3.3×) that is
  about 250 MB once recompressed. Steps: `devstation archive recompress --dry-run` lists `agent/` and
  `app/` keys older than 2 hours. For each object whose first deflate block is stored (or that is plain JSON), it
  reports stored bytes → gzip-6 bytes, with totals per tool/signal, and writes nothing. `--apply` would GET,
  check the JSON parses, re-gzip at 6, PUT the **same key** with `Content-Encoding: gzip` and content type
  `application/octet-stream`, re-GET, verify the inflated bytes are identical and only then move on. Progress is
  resumable by key, so one object at a time is never lost. Effects to accept: the index is keyed by object key,
  so the checkpoint doesn't re-read rewritten keys (content is identical anyway); retention and purge go by
  key date and are unaffected. `lastModified` changes: run it with the daemon stopped, or skip `app/` objects of
  live worktrees so activity/idle detection is not fooled, then `accountStorage({ full: true })` (the
  incremental job re-lists only the last two hours). A cheaper alternative is to do nothing and let 365-day
  retention age the old objects out.

## Stack supervisor (2027-01-01, branch `feat/stack-supervisor`)

**Why.** On 12-28 an unclean shutdown left a stale `~/.colima/_lima/colima/ha.sock`. colima's login item
(`brew services`, `colima start -f`, `KeepAlive {SuccessfulExit: true}`) failed with `errors inspecting instance:
failed to get Info from …/ha.sock … connection refused` and exited 1, so launchd did not retry. devstationd tried
`stack up` once at start and never again, and notifications were off, so the stack stayed down for 60 h.

**What it does** (`packages/daemon/src/supervisor.ts`, wired in `daemon.ts`):
- **Wanted state.** `<state dir>/stack-wanted.json` holds `up` or `down`; missing or unreadable means up.
  `devstation install` and `devstation up` set it to up; `devstation down` sets it to down (the CLI writes it before
  calling the daemon, and `POST /api/stack/up|down` writes it too). The supervisor works only towards it.
- **Check every 30 s** while wanted is up. The first check runs at daemon start and replaces the one-shot
  `stack up`; the jobs start when it is done. Each check runs `docker info` and `docker compose -p <project> ps --all`.

  | Observed | Action |
  | --- | --- |
  | Docker up, all Devstation services running | nothing |
  | Docker up, a service stopped or missing | `docker compose -p <project> -f <state>/compose/compose.yaml up -d --no-recreate --wait` (start-only). With no compose file yet (first install) the full `ingest.up` runs, as `devstation up` does |
  | Docker unreachable < 60 s | wait (boot, wake). A gap of over 90 s between checks (the Mac slept) restarts the 60 s |
  | ≥ 60 s, colima crashed | remove `ha.sock` (only if no live holder) and, when `ha.pid`'s pid was reused by a non-lima process, `ha.pid`; `colima start`, wait up to 180 s for Docker, then the compose start |
  | ≥ 60 s, colima cleanly stopped | nothing started; one notification: "colima is stopped; Devstation is down. Run `devstation up` to start it." |
  | ≥ 60 s, a live holder, or the signal is unclear | nothing removed or started; notify once Docker has been unreachable 5 min (a live hostagent is usually colima still booting) |
  | ≥ 60 s, colima reports running | colima left alone; notify |
  | Docker not colima's (no colima, `docker context show` ≠ `colima`, or `DOCKER_HOST` set) | no colima command; notify |
  | repeated failures | next action after 30 s, 1 min, 2 min, then every 5 min, until a check sees everything running. An action that "succeeds" but leaves services down counts as a failure. Restart-failed is notified on the first failure, then at most hourly |

- `devstation up` starts colima first when it is not running (a cleanly stopped colima too: the user asked), refusing
  when a live process holds `ha.sock`. It then runs the full `ingest.up`.

**Crashed vs cleanly stopped: the signal.** The signal is lima's hostagent files in `~/.colima/_lima/colima/` (the
instance dir follows `$COLIMA_HOME`):
- `ha.pid` names a live lima process, or lsof shows any holder of `ha.sock`: **held**.
- Neither `ha.pid` nor `ha.sock` exists: **cleanly stopped**.
- `ha.sock` (a socket) or `ha.pid` is left and its pid is dead: **crashed**.
- `ha.pid` names a live process that `ps` shows is **not** lima, and lsof shows no holder of `ha.sock`: **crashed,
  reused pid** (owner-approved 2027-01-01). Both files are stale and removed.
- Identity check: `ps -o comm=,args= -p <pid>`. Any `limactl` in the output counts as lima: the hostagent of this
  or any other instance, or a `limactl start`/`stop` in progress. That is broader than "`limactl hostagent …
  colima`", so it is held more often, never less. On this Mac the hostagent's line is
  `/opt/homebrew/bi /opt/homebrew/bin/limactl hostagent --pidfile …/ha.pid --socket …/ha.sock … colima` (comm is
  cut at 16 characters, so args carries the match).
- Anything unclear is treated as held, so notify and never start: unparsable `ha.pid`, `ha.sock` not a socket, lsof
  errors, `ps` failing or printing nothing for a live pid.

Evidence, read-only, against colima 0.10.3 / lima 2.1.4 (Homebrew) and their source at those tags:
- `cmd/limactl/hostagent.go`: the hostagent writes `ha.pid` with `defer os.RemoveAll(pidfile)`, listens on
  `ha.sock` with `net.Listen("unix")` and `defer srv.Close()`. Go unlinks a socket it created when the listener
  closes. A clean exit removes both files.
- `pkg/instance/stop.go`: `limactl stop` (what `colima stop` calls) sends SIGINT and waits. `StopForcibly`
  (`colima stop -f`) removes every `*.pid`, `*.sock` and `*.tmp` in the instance dir. So both clean stops leave
  neither file. A crash (power loss, SIGKILL) runs no defers, so both are left.
- `pkg/store/instance.go` `ReadPIDFile`: any inspection (`colima status`, `limactl list`) deletes an `ha.pid`
  whose process is gone (signal 0 → ESRCH). So after a crash `ha.pid` may vanish, and the leftover `ha.sock` is
  the durable signal. EPERM counts as alive.
- `pkg/store/instance.go` `Inspect`: "failed to get Info from ha.sock" is only reached when `ReadPIDFile` returned
  a **live** pid. So on 12-28 `ha.pid` named a pid that was alive at 22:01:03, most likely reused after the reboot.
  `colima.log` shows the fatal at 12-27 22:01:03 (local) and no retry until the manual start on 12-30.
- `pkg/instance/start.go`: `limactl start` refuses while `ha.pid` exists ("instance seems running (hint: remove
  ha.pid…)"). The new hostagent itself `RemoveAll`s a stale `ha.sock`. The hostagent runs with `Setpgid`, so it
  is not in devstationd's process group: a daemon restart does not take the VM with it. Checked live: hostagent
  ppid 1, own pgid.
- Rejected signals:
  - launchd's last exit status of the colima job. On this Mac the job is `sh.brew.colima`, not
    `homebrew.mxcl.colima`. `colima start -f` only returns on SIGINT/SIGTERM (`awaitForInterruption`), so a
    user's `colima stop` never changes it: `last exit code = (never exited)` while running.
  - `colima status`: its exit code is 1 for both stopped and broken. It is used only for running vs not.
- Live state when this was written: `colima status` running, `ha.pid` = the `limactl hostagent` pid, and
  `lsof -t ha.sock` lists that pid.

**Safety rules, each enforced in code and tested:**
1. Colima is never stopped, restarted or killed. The only colima commands are `colima status` and `colima start`.
   `colima start` runs only when `colima status` says not running, asked again right before the start.
2. Only `ha.sock` and `ha.pid` are ever deleted, and only:
   - after Docker has been unreachable 60 s (`devstation up` refuses a reused-pid deletion inside that window too);
   - when lsof succeeds with no holder of `ha.sock`;
   - when `ha.pid` is absent, dead, or names a live process that `ps` verifies is not lima. `ha.pid` itself is
     deleted only in that last (reused pid) case; lima drops a dead one itself.

   The whole classification is re-run right before the unlinks. The reused process is never signalled.
   `realHost.unlink` refuses any name but `ha.sock`/`ha.pid`, and everything else under `~/.colima` is never touched.
3. Containers: only `compose up -d --no-recreate` on the Devstation project (or the first-install `ingest.up`). No
   stop, restart, rm, down or recreate.
4. Every action, decision transition, removal and critical notification is logged (`supervisor: …` in
   `devstationd.log`). Bad states show as a `stack_supervisor` pipeline warning on the overview and in
   `devstation status`.
5. These go out even with notifications off: restart-failed, colima-stopped, Docker-down and held, plus the health
   check's "Collector is down" / "Telemetry store is down". That routing is `routeNotification`, and the titles are
   pinned by a test against the real ingest module. Others (including "stack is back up") honor the setting. With
   the wanted state down, the health check's down notices are dropped.
6. One check or action at a time: a promise-chain lock, and a tick is skipped while anything is queued.
   `devstation down` writes the wanted state synchronously. Every step re-reads it, so an in-flight recovery stops at
   its next step; `down` then waits for the lock before `ingest.down`.

**Environment.** The supervisor runs `docker`, `colima` and `lsof` through the same `execFileRunner` and
`process.env` as the rest of the daemon. Under the LaunchAgent that is the plist's PATH (node's dir,
`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`) and `HOME`. Docker is reached
through the CLI's current context, `colima` (`~/.docker/config.json`, endpoint `~/.colima/default/docker.sock`),
with no `DOCKER_HOST`. Only colima's default profile is handled.

**Behavior changes.**
- DESIGN.md "Daemon" says the daemon brings the stack up at start (re-render, bucket, lifecycle). It now does that
  only when the stack is not running. A daemon restart with the stack running changes nothing, so a saved
  port/endpoint setting applies on `devstation up`, which re-renders and lets compose recreate the changed services.
  The Settings note says so.
- `POST /api/stack/down` now goes through the supervisor.
- The in-process test station runs the supervisor with colima handling off (`colimaDir: null`).
- No config keys were added.

**Tests** (`packages/daemon/test/supervisor.test.ts`, a fake World for Docker, compose, colima, files, pids, lsof,
clock and notifications; nothing real is run, and files are written only in temp dirs):
- One test per table row. Also: boot (Docker at 20 s, no colima action), a crash with a dead pid, a live lima
  hostagent in `ha.pid`, a reused pid (both files removed, colima started; under 60 s: nothing; with an lsof
  holder: held), `ps` failing or printing nothing (held), the 12-28 scenario end to end (login, stale sock, pid
  reused by a system daemon: stack back, no critical notice, the process untouched), `up` with a reused pid, an
  lsof holder, lsof failing, clean stop (one notification over 6 h), colima running with Docker dead, no colima, a
  non-colima Docker context, wake from sleep, and wanted down (zero commands).
- Backoff gaps of exactly 30 s / 1 min / 2 min / 5 min, with notifications at most hourly. "Success" that does not
  hold still backs off, and `up` resets it.
- `down` during an in-flight `colima start`, and overlapping ticks.
- Notification routing: off, on, and wanted down.
- Daemon wiring: the first check at start, `/api/stack/up|down`, critical notices on the SSE stream and the overview
  warning with notifications off. CLI install/up/down write the wanted state.
- fast-check (150 runs each over up to 40 random steps: waits, crashes, clean stops, container stops, wanted flips,
  failing starts, concurrent ticks):
  - no forbidden verb or flag, and colima only ever `status` or `start`;
  - `colima start` never while running or cleanly stopped;
  - deletions only of `ha.sock`/`ha.pid`, only when no lsof holder and `ha.pid`'s pid is dead or a verified
    non-lima process (the random crashes mix dead, live-lima, live-other pids, `ps` failures and lsof holders);
  - no command while wanted is down;
  - action spacing ≥ the backoff until a healthy check (exact rule under "Backoff spacing rule" below);
  - at most one command in flight;
  - a non-vacuity check that the generator reaches restarts, `ha.sock` and `ha.pid` removals and compose starts.

**Verified vs not.**
- Verified: the unit and property tests above, and the read-only colima/lima inspection and source reading above.
  The int gate `ui-live.int.test.ts` passed: its e2e station's stack came up through the supervisor's first check
  (the no-compose-file path, real Docker, its own project).
- Not verified live:
  - a real colima crash and recovery;
  - `colima start` from under launchd;
  - the lsof output format while colima is stopped;
  - a real wake from sleep.
- **Reused pid (the 12-28 case).** The 12-28 evidence points to a *live, reused* pid in `ha.pid`. With the
  owner-approved rule, the supervisor now removes both stale files and recovers. This is tested against the fake
  only. `ps` output for a reused root-owned pid was not exercised live; a `ps` failure falls back to held.
- The daemon runs the old code until it is restarted; nothing was deployed.

**Backoff spacing rule and the flaky property (2027-01-01, branch `fix/supervisor-backoff`).** The property
"action spacing respects the backoff" failed rarely (seed -1593326010 at 4000 runs, counterexample
`[containerStops rustfs, tick2, tick2, containerStops rustfs, tick2, wait 10000]`, "expected 0 to be ≥ 30000").
- **A test-model artifact, not a supervisor bug.** Trace, all at t = 0: check 1 sees rustfs down and starts the
  stack (action 1, backoff armed to 30 s); check 2 (the first `tick2`; its twin is skipped) sees everything running,
  notifies "back up" and resets the backoff; rustfs stops; check 3 sees it down and starts at once (action 2). That
  is the design: a healthy check resets. The model recorded healthy checks by timestamp and counted one only if it
  was strictly later than the previous action, so check 2 (same instant) was missed and action 2 was judged a
  retry; and even with a healthy check between, it demanded 30 s, which only the timer supplies.
- **The live daemon could not do this.** Checks come only from `start()` (once) and the timer, each scheduled
  30 s after the previous tick finishes, and a tick is skipped while anything holds the lock. `devstation up` goes
  through the same lock and runs no check. So live, that sequence is action at T, healthy check at T+30 s, action
  at T+60 s.
- **The rule, as the property now checks it:** two consecutive actions (a colima start and the compose start it runs
  are one) with no healthy check between them are at least 30 s apart after the 1st action of a streak, 1 min after
  the 2nd, 2 min after the 3rd, 5 min after each later one. A healthy check (every supervised service running) ends
  the streak: the next action may come at the next check that sees a failure, with no backoff. "Between" is by
  order (how many actions had been taken when each healthy check ran), not by timestamp. Check-to-check spacing
  is the timer's, not the backoff's. `devstation up` also resets (unchanged; `simulate` does not call it).
- The supervisor code is unchanged. Regression: the counterexample is a permanent example test (its actions, the
  "back up" notice, the re-armed 30 s backoff, and the spacing rule); the property passed at 4000 runs with seeds
  -1593326010, 1, 424242 and -987654321. The committed runs stay at 150.
- Known limit of the rule, not changed: a service that is still up at the check after its start and dies before
  the one after that is restarted about every minute with no backoff and no restart-failed notice, because each
  start is followed by a healthy check. (One that dies before the next check counts as a failure and backs off.)

## ClickHouse M1: in the stack, off by default (2027-01-01, branch `feat/clickhouse-m1`)

Plan: `docs/plans/clickhouse.md` (milestone M1, "ClickHouse dark"). Nothing reads or writes telemetry to ClickHouse
yet: the collector and the read path are untouched (M2 onwards).

**Config.** `clickhouse.enabled` (default `false`, config.json only, not in Settings) and `ports.clickhouse_http`
(default **8123**, ClickHouse's own default; in Settings under Ports, restart-applied, checked for clashes like the
other ports). Before choosing it: `lsof -nP -iTCP:8123 -sTCP:LISTEN` found no listener, no container publishes it,
and nothing in the repo or the live config used it.

**Compose** (`packages/ingest/src/compose.ts`, only when enabled):
- `IMAGES.clickhouse` = `clickhouse/clickhouse-server:26.8.82.12`, the newest patch of the current LTS line (26.8;
  Docker Hub had no 27.x on 2027-01-01).
- `127.0.0.1:<ports.clickhouse_http>:8123` only. The native port 9000 is never published (it would clash with RustFS
  on the host); M3's collector dials it inside the Compose network.
- `mem_limit: 1g`, `cpus: 2`, `restart: unless-stopped`, named volume `clickhouse-data`, health check
  `wget -qO- http://127.0.0.1:8123/ping`. No service `depends_on` it, so a broken ClickHouse never stops the archive.
- Server and users config go in as inline Compose `configs` (colima shares no state-dir path with the VM), at
  `config.d/devstation.xml` and `users.d/devstation.xml`. Server: the prototype's low-memory config with
  `max_server_memory_usage` 768 MiB, mark cache 128 MiB, background pool 4 with the three `merge_tree` pool
  thresholds at 4 (the server refuses to start otherwise), system logs removed except `query_log` (1-day TTL), and
  `select_from_system_db_requires_grant` / `select_from_information_schema_requires_grant` on.
- With the flag off, the rendered Compose file is byte-identical to before (fixture
  `packages/ingest/test/fixtures/compose-default.yaml`, collector config masked). The collector config is not changed.

**Users and passwords.**
- `devstation`, the writer: `GRANT ALL ON otel.*`, nothing else (it cannot create another database). The daemon
  uses it for migrations and `doctor`; the collector will use it from M3.
- `agent_ro`: the prototype's profile (`readonly=1`, 10 s, 256 MiB, 2 threads, 5e8 rows read, 5,000 result rows,
  64 KiB query, `max_concurrent_queries_for_user=4`, no DDL, no introspection), a quota of 2,000 queries an hour,
  `GRANT SELECT, SHOW COLUMNS ON otel.*`.
- The default user is removed (`CLICKHOUSE_SKIP_USER_SETUP=1`, `<default remove="1"/>`).
- Passwords: random (24 bytes, base64url), generated at the first `up` with ClickHouse on, into
  `<state dir>/clickhouse.json` (0600), never config.json. The Compose file carries only their SHA-256. A corrupt
  file is an error, never silently replaced.
- Deviations from the plan's text: two users instead of four, defined in the users config instead of SQL RBAC in a
  migration (the split waits for the milestone that needs it); runner and SQL live in `packages/ingest` instead of a
  new `packages/chstore`.

**Best-effort: a broken ClickHouse never stops the archive** (review fix). `ingest.up` with ClickHouse on:
1. archive infrastructure (`--wait`, as before), bucket, lifecycle;
2. the archive services by name (`up -d --wait rustfs postgres elasticmq collector`), so ClickHouse's health wait is
   not part of it (off: the same unnamed `up -d --wait` as before);
3. the archive health wait;
4. then `up -d --wait clickhouse` and the migrations, in a catch: a failure (unhealthy container, held
   `ports.clickhouse_http`, a migration error) is logged as a warning and kept for `doctor`
   (`...; last devstation up: <error>`), never thrown. The next `devstation up` retries both.
`status().running` and the health list count only the archive services (`archiveServices(config)`).

**Supervisor choice: ClickHouse excluded.** Its service set is `archiveServices(config)` (ClickHouse never counts as
"not running"), and with ClickHouse on its start-only command names those services (`nameServices`), so `--wait`
cannot fail on an unhealthy ClickHouse and trigger backoff. ClickHouse itself relies on `restart: unless-stopped` and
`devstation up`.

**Migrations** (`packages/ingest/src/ch-migrate.ts`, SQL in `packages/ingest/clickhouse/migrations/NNN_name.sql`):
- `ingest.up` applies them as `devstation` once ClickHouse is healthy, after the collector has started.
- Bootstrap creates `otel` and `otel.schema_migrations(version, name, checksum, applied_at)`; each migration is
  recorded with its file's SHA-256 after all its statements succeed.
- A re-run is a no-op. A database newer than the code is refused ("refusing to downgrade"), as are an applied
  migration whose file changed, duplicate versions and unknown applied versions. Statements are `IF NOT EXISTS`, so a
  migration that failed half-way re-runs cleanly.
- `001_otel_schema`: the prototype's tuned `otel_logs` and `otel_traces` plus `engineer` and `team` (§7: "columns
  exist from M1"). The record-hash `ReplacingMergeTree` is M2's. Its checksum is pinned in `ch-migrate.test.ts`.

**doctor.** New check `clickhouse` after `queue`: skipped with "disabled (clickhouse.enabled is false in
config.json)" when off; when on, `/ping` plus the schema version as `devstation`, ok only when it equals the code's
("healthy at http://127.0.0.1:8123; schema version 1 (current)"), else fix `devstation up`. `data_location` lists
`clickhouse-data` when on.

**Tests.**
- `ingest/test/clickhouse.test.ts`: off = byte-identical render, no ClickHouse anywhere; on = pinned image, loopback
  HTTP only, no native port, 1 GiB, volume, health check, configs, hashes only; a property over ports; XML contents;
  secrets file.
- `ingest/test/ch-migrate.test.ts` (fake client): ordering, idempotence, downgrade refused, checksum, failure
  mid-migration, and the fast-check property "applying any prefix twice equals applying it once" (and the rest then
  equals applying all at once).
- `ingest/test/module.test.ts`: up/doctor on and off; with ClickHouse's compose up failing, a migration throwing, or
  its port held, `up` resolves with the collector started and `doctor` reports the problem; the next `up` heals.
- `daemon/test/supervisor.test.ts`: a down ClickHouse container outside the set is never acted on; `nameServices`
  names the services in the start command.
- `ingest/test/clickhouse.int.test.ts`: throwaway stack, free ports, torn down. ClickHouse starts, migrations apply
  and re-apply as a no-op, only the HTTP port is published on 127.0.0.1, 1 GiB cap, no passwordless default user.
  `agent_ro` can SELECT and SHOW COLUMNS on `otel`; INSERT, DROP, TRUNCATE, ALTER DELETE and CREATE are refused (164
  or 497); SET and `SETTINGS` refused (164); CREATE USER refused (497); `system.query_log`, `users`, `processes`,
  `parts`, `quotas`, `information_schema`, `url()` and `file()` refused (497); row, rows-read, memory and time limits
  hit (396, 158, 241, 159). `doctor` healthy.
- **Finding:** ClickHouse always serves its metadata tables (`system.tables`, `columns`, `databases`, `settings`,
  `functions`, `one`) to every user, filtered to what the user may see: for `agent_ro`, `system.tables` lists only
  `otel`. So "no `system.*`" holds for every data-bearing system table, not for these.

**Enabling it on the live stack** (owner step; not done): set `"clickhouse": {"enabled": true}` in
`~/.devstation/config.json`, restart devstationd, run `devstation up` (renders the service, generates
`clickhouse.json`, applies migration 1), then `devstation doctor`. The restart alone does not add the service (the
supervisor does not re-render the compose file and does not supervise ClickHouse); `devstation up` does.

**Pre-existing flaky property (not this change).** `supervisor.test.ts` "action spacing respects the backoff" fails
rarely: reproduced on unmodified `main` (`cbb5e28`) with numRuns raised to 4000, seed -1593326010, counterexample
`[containerStops rustfs, tick2, tick2, containerStops rustfs, tick2, wait 10000]`: "expected 0 to be ≥ 30000" (two
actions at the same instant). It is the one unit failure seen before the rebase. Resolved as a test-model artifact (see "Backoff
spacing rule" in "Stack supervisor").

Undo: flag off and restart devstationd; `up` does not remove orphans, so remove the container
(`docker compose -p devstation rm -s -f clickhouse`), then `docker volume rm devstation_clickhouse-data` and
`~/.devstation/clickhouse.json`.


## ClickHouse M2: record-hash dedupe, rebuild from the archive, dimension tables (2027-01-01, branch `feat/clickhouse-m2`)

Plan: `docs/plans/clickhouse.md` (milestone M2). The collector and the read path are still untouched: ClickHouse
holds what `devstation clickhouse rebuild` put there, and the dimension tables the daemon writes.

**Migration 002** (`packages/ingest/clickhouse/migrations/002_dedupe_dimensions.sql`, checksum pinned):
- `-- apply: rebuild` header, new in the runner (`ch-migrate.ts`, `applyModeOf`). For each `CREATE TABLE` whose
  table exists, the runner creates `<t>__rebuild`, copies the inserted columns (`DESCRIBE`: no `MATERIALIZED`, so
  those are recomputed), `EXCHANGE TABLES`, drops the old one. The live table holds every row at every step, so a
  run that stops anywhere re-runs cleanly (fast-check: a crash at any statement, then a re-run, ends as one clean
  run). Rows inserted between the copy and the exchange would be lost: nothing inserts yet (M3), and
  `clickhouse rebuild` restores them from the archive.
- `otel_logs`, `otel_traces`: `ReplacingMergeTree`, `ORDER BY (tool, session_id, Timestamp, rec_hash)`.
  `rec_hash` = `cityHash64` over **every** column the exporter inserts (16 for logs, 23 for spans; a unit test keeps
  the SQL and `ch-rows.ts` `LOG_COLUMNS`/`SPAN_COLUMNS` equal). Logs gain `event_kind`, `turn_id`,
  `parent_agent_id`, `tool_use_id` (+ bloom index) and the Codex `thread_id` session fallback; spans the fallback
  and the six `turn_*_tokens` from `codex.turn.token_usage.*`.
- Dimension tables, each with `engineer` (empty locally): `session_location` (RMT(updated_at), (tool, session_id)),
  `session_links` (MergeTree, (tool, session_id, at), with `pr_repo_key`), `pr_outcomes` (RMT(checked_at),
  (repo_key, pr_number)), `repo_alias` (MergeTree, alias), `codex_prices` (MergeTree, model).

**Rows = the exporter's rows** (`packages/ingest/src/ch-rows.ts`). The mapping mirrors collector-contrib 0.167.0's
ClickHouse exporter: pdata `AsString` (Go float format, base64 bytes, arrays/maps as JSON **without** HTML escapes
but with `\u2028`/`\u2029` escaped), observed time for logs without `timeUnixNano`, lowercase hex ids (all-zero →
""), Go enum names, unsigned `Duration`, `EventName`, `ScopeAttributes` last. Findings from the real exporter:
- **Map keys are sorted.** The exporter builds attribute maps with clickhouse-go's `orderedmap.CollectN`, which
  sorts with Go's `slices.SortFunc`: byte order, and *not stable*, so a repeated key's values come out in pdqsort's
  order. `packages/contracts/src/go-sort.ts` (in ingest until the live parity sweep) ports it line for line (cross-checked against Go 1.26's binary on 4,000
  inputs up to 1,904 elements, 0 mismatches; two Go-printed vectors pinned in `go-sort.test.ts`).
- Identity keys (`AGENT_IDENTITY_ATTRS`, moved to contracts) are dropped from resource, scope, record and span-event
  attributes; `clickhouseRedactProcessor()` is the same redaction as a collector transform for M3.

**Parity evidence.**
- `ingest/test/clickhouse-m2.int.test.ts`: a fixture of edge cases (doubles 1e21/1.5e-7, arrays with `<&>`,
  U+2028/9, control chars, kvlists, int-like keys, a repeated key, 20 attributes with repeats, logs without time,
  events, links, kinds, status, identity keys) goes through the stack's collector into the archive, and through a
  throwaway collector-contrib 0.167.0 (route → redact → `clickhouse` exporter, `create_schema: false`) into the
  test's ClickHouse. `SELECT *` plus hashes after `rebuildFromArchive` equals the exporter's rows exactly.
- Real data (read-only, counts only): 1,600 archive objects (400 per tool × signal, evenly spaced; 8,233 logs,
  9,732 spans), and separately all 4 objects with repeated keys (6,223 spans): the exporter's and the mapping's
  rows, compared as multisets of `(rec_hash, cityHash64(*))`, differ in 0 rows.

**`devstation clickhouse rebuild [--dry-run] [--from <time>] [--to <time>]`** (CLI-local like `telemetry purge`;
`packages/ingest/src/ch-replay.ts`). Needs `clickhouse.enabled` and `clickhouse.json`. Applies pending migrations
(dry run: reports them), then reads `agent/<tool>/{logs,traces}/` with `list`/`get` only (metrics stay
archive-only), objects whose key hour overlaps the window, maps and inserts in batches of 10,000 rows / 4 MiB as
`devstation` (a 16 MiB batch hit the writer's 512 MiB query cap on live data: the INSERT builds text indexes in
memory), then `OPTIMIZE … PARTITION ID … FINAL` on each day it wrote and counts them. Progress (last object per
prefix) goes to `<state dir>/clickhouse-rebuild.json` after each batch: a re-run of the same window resumes, a
finished run removes it. Unreadable objects are skipped and their keys logged. Audited (`clickhouseRebuild`, counts).
`ch replay` is not separate: `--from/--to` is the replay.

**Dimension writers** (`packages/daemon/src/clickhouse.ts`, `ch-dims.ts`; best-effort, skipped with one warning per
cause when passwords are missing, ClickHouse is down or the schema is older than the code):
- `session_location`: job `clickhouse-location` every `jobs.indexer_seconds` (30 s), sessions seen in the last hour
  with no row; first after start and then hourly, every session with no row (so rebuilt history is located).
  `SessionLocator` as the read path uses it. Insert-only, newest `updated_at` wins.
- `session_links`, `pr_outcomes`, `repo_alias`: after each outcome-checker pass (`jobs.outcomes_minutes`), when the
  listing of `index/outcomes/` changed; full replace via `<t>__refresh` + `EXCHANGE TABLES`. Source: the
  `index/outcomes/session/` objects (names only), not the raw link files (they hold paths). `pr_repo_key` is the
  PR's repo exactly as `agent_outcomes` resolves the link (the stored PR object's GitHub name, else the spelling),
  lowercased; `repo_alias` maps every spelling and GitHub name to the newest check's repo.
- `codex_prices`: replaced from `CODEX_PRICES` on the first pass after start (long-context prices 0 when none).

**Live run** (after the gates; live archive read-only; branch CLI; `--to 2027-01-01T05:59:59.999Z`):
- Dry run: 13,345 objects, 435.6 MB, 107,874 log and 73,509 span records, 11 s.
- First real run applied 002 through the runner (v1 → v2, tables empty) and stopped at the 16 MiB batch
  (MEMORY_LIMIT_EXCEEDED); with 4 MiB batches the re-run resumed after 3,571 objects and finished. Then, from
  truncated tables, a clean run: 21 s, rows = records exactly (107,874 logs: claude-code 106,823, codex 1,051;
  73,509 spans: 59,416 / 14,093), `count()` = `FINAL` = `uniqExact(rec_hash)`. A second run: same counts (no-op).
- Peak container memory 300 MiB of 1 GiB (baseline 107 MiB).
- Cost: Claude Code `api_request` `sum(cost_usd)` (FINAL) vs `agent_insights` `overall.totals` (tool claude-code),
  2026-12-18T00:00Z..2027-01-01T05:00Z: 17,373 requests and $945.146218545 on both sides (difference 0); last
  24 h: 4,410 and $238.65100729 both (difference 3e-14, float summation order). Tolerance set at ±$0.01; sessions
  22 vs 21 (insights counts sessions with any record, the query only those with an api_request).
- Dimensions filled once with the branch code: `pr_outcomes` 28 (= 28 distinct GitHub repo#number over 31 PR
  objects), `session_links` 182 (= the links in the 6 session objects), `repo_alias` 6, `codex_prices` 5,
  `session_location` 16 (9 sessions have no local log); a second refresh was a no-op; store object count unchanged.

**Deviations from the plan.**
- The rebuild maps in TypeScript instead of a one-shot replay collector: no extra container, own batching, resume
  and dry-run counts; parity with the real exporter is tested instead.
- `rec_hash` covers every inserted column, not six: two records differing only in, say, severity stay two rows.
- Apply-rebuild migrations run automatically (`devstation up`, `clickhouse rebuild`) by copy + `EXCHANGE`, not a
  blue/green procedure behind `--yes`: the tables are derived and the copy is crash-safe.
- `session_links` comes from `index/outcomes/session/` objects (not `links/*.jsonl`) and adds `pr_repo_key`;
  `pr_outcomes` keys on `repo_key` (lowercased GitHub name) as `outcomes-query.ts` does, not a repo id.
- `codex_prices` rows are written by the daemon from code, not generated into a migration.
- Not in M2: `trace_session` (with the views, M5), column `COMMENT`s (with the schema doc, M4), the collector's
  `fix_ts` (M3). Codex logs carry no `timeUnixNano`, so their `Timestamp` is the observed time, as the live
  exporter will write it; the index uses `event.timestamp` (<1 s apart on the 42 logs that have both).

**Tests.** Unit: `ch-rows.test.ts` (AsString, goldens, properties: pure, collision-free on distinct records,
redaction; SQL agrees with the column lists), `go-sort.test.ts`, `ch-migrate-rebuild.test.ts` (crash property),
`ch-replay.test.ts` (read-only store, idempotent, dry run, window, resume, "replay twice = once" property),
`ch-dims.test.ts`, `daemon/test/clickhouse.test.ts` (dims skip/timing, CLI usage, dry run, migrations, audit).
Int: `clickhouse-m2.int.test.ts` (002 over v1 with duplicate rows, fresh = migrated by `SHOW CREATE`, parity,
re-run no-op, live+replay collapse, no identity keys, rec_hash property on the real server, dimensions filled and
idempotent); `clickhouse.int.test.ts` now lists the M2 tables.

**Deploy (owner).** The running daemon is main's: its `doctor` now says "schema version 2, expected 1" (checked),
and its `devstation up` would log "refusing to downgrade" and carry on (ClickHouse is best-effort). After merging,
restart devstationd; the location job and the first outcomes pass fill the dimension tables (already filled once
live). To refill the raw tables at any time: `devstation clickhouse rebuild` (add `--from` for a recent window).
Undo: `DROP DATABASE otel` as `devstation` and `devstation up` (recreates v1+v2), or flag off as in M1.

## ClickHouse M3: live dual-write, gap fill, retention and purge in both stores (2027-01-01, branch `feat/clickhouse-m3`)

Plan: `docs/plans/clickhouse.md` (milestone M3). Read path and MCP untouched. Sources (v0.167.0):
[clickhouseexporter README](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.167.0/exporter/clickhouseexporter/README.md),
[exporterhelper README](https://github.com/open-telemetry/opentelemetry-collector/blob/v0.167.0/exporter/exporterhelper/README.md),
[OTTL functions](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.167.0/pkg/ottl/ottlfuncs/README.md),
and the exporter source at that tag (`exporter_logs.go`, `exporter_traces.go`, `internal/clickhouse.go`).

**Collector** (`collector.ts`, only with `clickhouse.enabled`; off renders byte-for-byte what main renders, pinned by
`test/fixtures/collector-default.yaml`):
- The OTLP receiver fans out to the unchanged archive pipelines and to `logs/clickhouse`, `traces/clickhouse`:
  route → `filter/clickhouse_agent` (only `devstation.kind = agent`) → `transform/clickhouse_redact` (identity keys
  off resource, scope, record and span-event attributes) → logs only `transform/clickhouse_time` → `clickhouse`.
  Fan-out clones data for mutating processors, so the archive stays raw. No metrics pipeline to ClickHouse.
- Exporter: `create_schema: false`, `async_insert: false`, timeout 30 s, user `otel_writer` (new: INSERT and
  SHOW COLUMNS on the two raw tables only; password from env `CLICKHOUSE_COLLECTOR_PASSWORD`). Its own queue:
  `file_storage/clickhouse_queue` on the volume `collector-clickhouse-queue`, `sizer: bytes`, 1 GiB,
  `block_on_overflow: false`, retry 5 s..30 s for at most 1 h. No `depends_on`.
- Time fix: a log with no `timeUnixNano` and an exact `event.timestamp` (`YYYY-MM-DDTHH:MM:SS.mmmZ`) gets that time
  (OTTL `Time(…, "%Y-%m-%dT%H:%M:%S.%LZ", "UTC")` behind an `IsMatch` guard); `ch-rows.ts` does the same for the
  rebuild. Checked on the real 0.167 collector: invalid dates, hour 24, 2-digit ms and non-strings keep the observed
  time. Live (read-only): 42 of 1,051 Codex logs carry `event.timestamp`; Claude Code logs all carry `timeUnixNano`.
- The compose file holds the collector's plaintext password (INSERT-only user) and is chmod 0600 when ClickHouse is
  on; the writer and `agent_ro` stay hash-only. `clickhouse.json` gains `collector_password` (added to an M2 file,
  the others kept).

**Migration 003** (`003_live_rows.sql`, `-- apply: alter`, new header `-- replay: all`): drops and recreates the raw
tables without `EventName` (logs) and `ScopeAttributes` (traces). Reason, from the exporter source: at start it runs
`DESC TABLE` once and inserts those two columns only if it saw them; when ClickHouse does not answer then (reboot,
first `up` starts the collector before ClickHouse) it omits them for its whole life, and its rows would hash
differently from the rebuild's. Live they held little (EventName: a source location on Codex logs; span
ScopeAttributes: empty in all 73,509 spans); the archive keeps both. After any applied migration `up` restarts the
collector so its column check re-reads the tables.

**Replays** (`ch-sync.ts`, in the daemon, background, one at a time, never blocking `up`):
- Before migrations run, `up` writes `clickhouse-replay.json`: `replay: all` → the whole archive; `apply: rebuild`
  → from the migration's start − 1 h (the copy window). `clickhouse rebuild` honours it (writes it, clears it
  only when its window covers it, says so otherwise).
- Gap fill on every `up` with ClickHouse on: from ClickHouse's newest row as read *before* the collector restarts,
  − 1 h (empty → everything; the earlier of that and a pending marker), to now, via `rebuildFromArchive`. Dedupe
  makes overlap free. Limitation: a hole inside an outage (queue overflow, retries expired) is not found by the
  newest-row rule; doctor shows it and `devstation clickhouse rebuild --from` fills it.

**Retention, purge, storage.** TTL `toDateTime(Timestamp) + INTERVAL agent_days DAY` set at `up` and on every
retention change (`applyRetention`), only where `engine_full` differs. The daily sweep drops partitions before
`keepFromDay(agent_days)`. The purge (UI and CLI) runs the ClickHouse half after the archive half, same `keep_from`:
all tools by `DROP PARTITION ID`, one tool by `DELETE … WHERE tool = … AND Timestamp < …`; best-effort, counts (or
the error) in the same audit entry. The storage panel shows "ClickHouse (query store, not in the bucket)" bytes
and rows from `system.tables` (the writer cannot read `system.parts`); absent when off.

**Health.** `doctor` check `clickhouse_ingest`: from the collector's 8888 metrics for `exporter="clickhouse"`:
sent log records and spans, queue bytes of capacity, `send_failed` (after retries), `enqueue_failed` (full queue),
and the last catch-up. Fails on any drop, with `devstation up` as the fix.

**Tests.** Unit: `collector-clickhouse.test.ts` (off = fixture bytes; on: archive config unchanged property, redact
only on ClickHouse pipelines, agent filter, no metrics, queue/retry, compose volume/env), `ch-sync.test.ts` (replay
modes, marker, catch-up window property, TTL property, partitions, tool purge property, size), `ch-rows.test.ts`
(time fix property, 003 columns = hash columns), `module.test.ts` (marker before migrate, rebuild-migration replay,
newest row read before the collector restart, collector restart after migrations, TTL, sweep, purge, doctor),
daemon purge/CLI tests, UI line. Int: `clickhouse-m3.int.test.ts` (12 tests, below); `clickhouse-m2.int.test.ts`
now also asserts the stack collector's own ClickHouse rows equal the bare exporter's and the rebuild's.

**Acceptance (throwaway stack, random ports, only its containers stopped/started):**
- Both stores within 20 s: archive 10.2 s, ClickHouse 10.2 s (the 10 s batch flush).
- ClickHouse stopped: the archive got the batch; on restart the exporter's queue drained in 7.1 s. Rows deleted
  from ClickHouse came back at the next `up` (gap fill).
- RustFS stopped: ClickHouse got the batch in 10.3 s; the archive got it after RustFS returned.
- Dedupe: after a full rebuild over live rows, per batch rows 2 = distinct `rec_hash` 2 = `FINAL` 2, hash list
  unchanged; M2 int: stack collector rows = bare exporter rows = rebuild rows (`SELECT *`).
- Purge: tool purge removed 2 Codex rows and left Claude Code's; purge at 30 days dropped 2 partitions, no row older
  than the cutoff; the TTL followed 365 → 15 days and the sweep left none older. No identity key in any row;
  no metric table. M1's key-layout tests unchanged (`stack.int.test.ts` passes).

**Deploy (owner).** See the report; in short: merge, restart devstationd, `devstation up` (applies 003 and replays
the whole archive in the background, which also fills 05:59:59Z → now), then `devstation doctor`.
Undo: `clickhouse.enabled=false` and `devstation up` (the collector renders as before M3).

## ClickHouse M4: `telemetry_sql`, the schema doc, the base views (2027-01-01, branch `feat/clickhouse-m4`)

Plan: `docs/plans/clickhouse.md` §4 and milestone M4. Rebased onto M3 (f1d9e67, migration 003): 004 follows it.
003 dropped `EventName` (logs) and `ScopeAttributes` (spans) and recreated the raw tables; no view used either.

**Migration 004** (`packages/ingest/clickhouse/migrations/004_views.sql`, `-- apply: alter`, checksum pinned):
`MODIFY COMMENT` on the seven tables, and three views, every column declared with a type and a `COMMENT`:
- `v_requests`: one row per model call. Claude `api_request` (cost as reported when `cost_usd` is present), Codex
  `response.completed` (uncached = input − cached, cost computed from `codex_prices` with the long-context rates
  past `long_context_threshold`). Repo and worktree: the record's tag, else `session_location`.
- `v_tool_calls`: one row per finished tool call (`tool_result`, `codex.tool_result`): the MCP label
  `mcp__server__tool`, success, error, `bash_class` (the classes of `bash-class.ts`), command, skill, sizes,
  `nested` (Codex code-mode `exec-` calls).
- `v_sessions`: one row per session, lifetime totals from the other two and `otel_logs`, with location and source.
- All reads are `FINAL`; no `engineer`/team columns and no identity keys (they were never written, M2).
- `bash_class` is SQL generated from `bash-class.ts` (`bashClassSql`, RE2 port: JS `\s` spelled out); a unit test
  keeps the migration equal to the generator, and an int property (fast-check, Unicode spaces included) checks
  ClickHouse's answer equals `bashCommandClass` on generated commands.

**`telemetry_sql`** (MCP over HTTP, and `POST /api/telemetry/sql`; `packages/read-path/src/sql.ts`):
- Input `{ sql?, params?, max_rows? }` (default 200, max 5000); no `sql` returns the schema doc. Output as §4:
  `{ columns, rows (arrays), row_count, truncated, truncated_by: "rows"|"bytes"|null, elapsed_ms, read_rows }`.
- Before sending: a lexer (nested `/* */`, `--`, `#`, three quote kinds with both escapes, `$` refused) and one
  statement starting SELECT/WITH/SHOW/DESCRIBE/DESC/EXPLAIN, with no write, admin, SET/SETTINGS or
  FORMAT/INTO keyword as code (`format(` and `system.columns` are names). Refused queries never reach ClickHouse.
- Runs as `agent_ro` (credentials in headers, `?database=otel&param_…`), format by the `X-ClickHouse-Format`
  header (an appended FORMAT binds to the inner query of an EXPLAIN). SELECT/WITH are wrapped
  `SELECT * FROM (…) LIMIT min(max_rows+1, 5000)`: without it the server throws at 5001 rows before sending any.
- **Byte cap**: the body is read as a stream and stops (reader cancelled, request aborted) when the kept lines
  reach the budget or a pending line outgrows it, so a single 1 MB-per-row block is never buffered past the budget;
  the budget is the `cappedResult` inner cap (`response_cap_bytes − 256) / 2.2`, and the final result is re-fitted.
- Time limit 15 s client side (the profile's 10 s `max_execution_time` first). Errors: `ClickHouse error N (NAME):
  first line`, ≤ 500 chars, no version, no stack; a mid-stream exception block (HTTP 200) is an error too.
- Logged as SQL hash, duration, rows, bytes only.
- Listed only when `mcp.sql_enabled` (default true, live toggle in Settings) **and** `clickhouse.enabled`;
  stdio MCP does not serve it (no ClickHouse credentials there).

**Schema doc**: built per call from `system.tables`/`system.columns` comments in `otel` (so always the server's);
views with columns, tables with comments, three examples. 3,380 bytes; cap `SQL_DOC_MAX_BYTES` 3,400 (ratchet),
and the int test checks the server's doc equals the doc the migration files declare.

**Context cost per session** (from `mcp-tools.json`): description 372 bytes (57 words), input schema 578, output
schema 893, the listing entry 1,892 bytes in all; the doc (3,453 bytes as JSON) only when fetched.

**Live check** (read-only, branch `SqlTool` as `agent_ro` on 127.0.0.1:8123, schema v3 with dual-write running:
the views are not there until 004 is applied, so the view examples ran with the view bodies inlined as `WITH`
CTEs; 5 runs, median): cost by repo and day 8 rows / 63 ms; slowest Bash calls 10 rows / 59 ms; rejections by
source 2 rows / 8 ms; top 20 of `v_sessions` 20 rows / 237 ms (347k rows read). A 30 MB one-block query: 0 rows,
`truncated_by: bytes`, 159 ms; `numbers(100000)`: 200 rows, `truncated_by: rows`, 3 ms.

**Tests.** Unit `read-path/test/sql.test.ts` (61): accept/refuse cases; fast-check ground truth over generated
fragments (strings and comments holding SQL never change the decision), "nothing refused is sent"; headers, URL,
wrap; byte cap on a 1 GiB lazy one-block stream (reader cancelled) and on many rows; row cap; output fits the cap
(property); UInt64 beyond 2^53 kept exact; errors; timeout; toggle through a real MCP client (flipped live);
doc size and drift. Int `daemon/test/telemetry-sql.int.test.ts` (11, throwaway ClickHouse, random free port): 004
applies and re-runs as a no-op; views return the fixture rows (a duplicate record counted once); bash_class
property; a 30-row × 1 MB one-block result truncated at a 50 KiB cap, and through MCP under `response_cap_bytes`;
aborted queries leave the 4 per-user slots free; row cap; lockdown (INSERT/DROP/SET/SETTINGS/TRUNCATE/ALTER refused
before sending, `system.users`, `system.processes`, `url()`, `file()` → 497); params; timeout → 159; the doc;
the examples; every accepted generated statement parses in ClickHouse (`EXPLAIN AST`) as a read-only root.
`clickhouse.int` and `clickhouse-m2.int` now expect the views (fresh = migrated 1 → 2 → latest by `SHOW CREATE`);
the M3 fake (`ch-fake.ts`) accepts 004's view and comment DDL, and `replayOf` says 004 replays nothing.
telemetry_sql reads only agent_ro's password (`readAgentRoPassword`), so a pre-M3 `clickhouse.json` works too.

**Deviations from the plan.**
- Views are versioned in migration 004 (as directed for M4), not `CREATE OR REPLACE`d at every start.
- Views read with `FINAL` (R2 accepted duplicates; at this size FINAL costs tens of ms).
- `bash_class` is inlined SQL, not a UDF: the writer cannot `CREATE FUNCTION` (needs `*.*`).
- The doc is ~3.4 KB, not ~1.5 KB, and built on demand rather than at start.
- The format is the `X-ClickHouse-Format` header, not `default_format` (a setting `readonly=1` refuses).
- Not added: `cancel_http_readonly_queries_on_client_close` (the int test shows aborted queries leave no slot).

**Deploy (owner).** M3 is live (v3), so 004 applies next in order: merge, restart devstationd, `devstation up`
(applies 004 with no replay; as after any applied migration, up restarts the collector; the tool appears on the
next MCP session). Rollback: `mcp.sql_enabled=false` (Settings, live) hides the tool; the views can
stay.

## Fix: `devstation up` recreates ClickHouse when its config changed (2027-01-01, branch `fix/clickhouse-recreate`)

**Bug (live M3 upgrade).** `devstation up` rendered the compose file with the new `otel_writer` user, but the running
ClickHouse container (from M1/M2) was left as it was: its `users.d/devstation.xml` had no `otel_writer`, and every
export failed with `code: 516 … Authentication failed` (the exporter's disk queue held the data). Repaired live by
hand with `up -d --no-deps --force-recreate --wait clickhouse`.

**Cause: Compose does not recreate for a changed inline `configs.content`.** Its `ServiceHash`
([compose v5.3.0 `pkg/compose/hash.go`](https://github.com/docker/compose/blob/v5.3.0/pkg/compose/hash.go)) hashes
the service's own definition (image, environment, ports, the config *references*); the top-level `configs:`
content is not part of it. Checked on this Mac's Compose 5.3.0 with a throwaway project: after changing only a
config's content, `up -d` kept the same container and the same `com.docker.compose.config-hash`, and the file in
the container still held the old content; `--force-recreate` applied it. The collector had the same gap and already
had its fix (force-recreate when `collector.yaml` changed).

**Fix** (`ingest/src/module.ts`, `clickhouseUp`): after `up -d --wait clickhouse`, the rendered server and users
files are compared with the files in the running container (`compose exec -T clickhouse cat …`; paths are logged,
never contents). If any differs: `up -d --wait --no-deps --force-recreate clickhouse`, ClickHouse only. A changed
image or service definition is already recreated by Compose itself. A file that cannot be read means no recreate;
all of it is best-effort and never throws (a failed recreate is kept for `doctor`). Reading the container rather
than a stamp file also covers containers recreated by hand and stacks from before this fix.

**Supervisor and daemon restart.** Neither applies a new ClickHouse config, by design: the supervisor repairs with
`docker compose up -d --no-recreate` (start-only) on the existing compose file, names only the archive services,
and runs the full bring-up only when no compose file exists; a daemon restart does not re-render. A new config
(users, server XML, collector) reaches the containers only through `devstation up`. A colima restart restarts the
containers as they were.

**Tests.** Unit (`module.test.ts`; the fake Compose keeps a ClickHouse container's files as real Compose does):
unchanged config → no recreate over two `up`s; an M2-era users file → one `--no-deps --force-recreate clickhouse`
and the file then has `otel_writer`; a rotated password in `clickhouse.json` → one more, then none; no archive
service is ever force-recreated; unreadable files → no recreate, no throw. Int (`clickhouse-recreate.int.test.ts`,
throwaway stack): ClickHouse recreated with M2-era users rejects `otel_writer` (516); a plain `compose up` keeps the
container and the rejection; the M3 `up` recreates ClickHouse alone (archive services and collector keep their
container ids), `otel_writer` authenticates, and a live OTLP record is in ClickHouse in about 10 s. On main's
`module.ts` the same test fails (ClickHouse container id unchanged).

## ClickHouse M5: backend flag, shadow mode, parity harness, Codex views (2027-01-01, branch `feat/clickhouse-m5`)

Plan: `docs/plans/clickhouse.md` §3 and milestone M5. Follows M4 (migration 004); 005 follows it.

**Backend flag** `read_path.backend.telemetry_list` and `read_path.backend.token_spend`: `index` (default) |
`clickhouse` | `shadow`, live settings (Settings shows a select). Both read `index` while `clickhouse.enabled` is off.
App-kind `telemetry_list` always reads the archive. Routing is `read-path/src/backends.ts` (`ReadBackends`):
- `clickhouse`: ClickHouse answers; on an error or after 15 s the index answers instead (counted as a fallback) and
  ClickHouse is skipped for 60 s.
- `shadow`: the index answers, unchanged: the ClickHouse query starts after the index answer is ready, in the
  background, at most one per tool (else `skipped_busy`), 5 s time box, skipped for 60 s after a failure
  (`skipped_unhealthy`), every error caught and counted. The window is pinned before dispatch (both read the same
  `from`/`to`) and both get the same cap. Verdicts (`read-path/src/parity.ts`): `equal`; `unsettled` when every
  difference is explained by records newer than 10 minutes (list: the differing sessions were seen within 10 min,
  matched by tool and id; spend: the window ends within 10 min); else `differed`. Non-equal answers go to
  `~/.devstation/parity.log` (JSON lines: input, verdict, first 20 diff paths with both values), rolled to
  `parity.log.1` at 5 MB (10 MB in all).
- `doctor` gets a `read_backends` check (composed in `daemon/src/server.ts`, so ingest's `module.ts` is untouched):
  skipped while both tools read the index; else per tool compared/equal/unsettled/differed, failures, fallbacks,
  p50 of each side, the last difference's paths. Fails on a settled difference or a ClickHouse failure.
- Reads go as the writer `devstation` with `readonly=1` and `max_execution_time` on every request (`ch-read.ts`;
  the server refuses writes with READONLY (164) and stops a query the client gave up on; both settings in the URL
  were checked against the live server with SELECTs). Not agent_ro: its
  2,000/h quota and 5,000-row cap are the agents' `telemetry_sql` budget.

**ClickHouse backends** (`read-path/src/ch-sql.ts`, `ch-queries.ts`): one SQL pass gathers per-session facts
(list) or per session × model × day × cost-source token sums (spend); paging, cursors, caps, grouping, sort order and
the output are the index's own code, moved to `list-spend.ts` and shared (`agentListPage`, `SpendGroups`,
`spendDays`). `source_keys` are derived (summary, detail and rollup keys the index would have read), so they compare
exactly too. Tolerances (`TOLERANCES`): `cost_usd` within 1e-6 relative (or 1e-9 absolute), every other field
exact, including order. Measured difference on the harness and live: 0 (both sum integer nano-dollars).

**Migration 005** (`005_codex_views.sql`, `-- apply: alter`, no replay, checksum pinned):
- `v_requests` recreated, same columns: the Codex session id as the index reads it (`conversation.id`, else
  `thread_id`; 004 used the `session_id` column, `session.id` first, and missed thread-only sessions), the event
  name from the body when the attribute is absent, cost rounded half up to 1e-9 as the index does.
- `v_codex_turns`: one row per Codex turn (session, turn id, start, requests, tokens, cost, `tokens_from`,
  effort) with the index's split (`agg.ts turnTokens`): a turn with a `session_task.turn` span shows the span's
  usage; `(none)` gives up what the spans claimed beyond their own rows; orphans join through their trace.
- Shorter comments on `pr_outcomes`, `session_links`, `v_requests`, and a shorter doc header and examples: the
  schema doc is 3,398 bytes under the unchanged 3,400 cap.

**The off-by-4** (plan §2): the prototype's totals query counted `event_name = 'api_request'`, which is Claude's
event name; a Codex model call is `codex.sse_event` with `event.kind = response.completed`, so it found 0 Codex
requests where the index has 4 ($0.1513996, 3 sessions, window 2026-12-18 → 2027-01-01T04:00Z). 004's
`v_requests` already counted them; 005 also counts thread-id-only sessions. Live now: the ClickHouse `token_spend`
gives 4 requests, $0.1513996, 3 sessions, equal to the index. Regression test in the parity suite.

**Found by the harness and fixed:**
- `locateSessions` (M3, `ingest/src/ch-dims.ts`) found sessions from `otel_logs.session_id` only, so sessions
  named only by spans or by `thread_id` got no `session_location` row (the index locates them: branch differed).
  It now reads logs and spans with the index's session id.
- Codex spans carrying only `session.id`: the materialized `session_id` column takes it, the index does not; the
  backends use the index's rule.

**Known divergence (documented, not fixed):** the index forgets a trace after 48 h of archive time without a record
(`TRACE_TTL_HOURS`), so an orphan (no session id) arriving later is dropped there and attributed in ClickHouse.
Live: 0 of 15,056 Codex orphans come more than 47 h after their trace's previous record. The generator keeps orphans
within that bound.

**Parity harness** (`daemon/test/parity/`, reusable for M6–M9): `archive.ts` (fast-check archives of Claude and
Codex sessions: requests with costs off the grid, prompts and commands, tool results, errors, rejections, Codex
long-context and unpriced models, orphans on traces, session-less traces, turn spans with usage, spans across hours
and days, sub-ms times, tags on resource or record, transcript locations); `clickhouse.ts` (throwaway ClickHouse
on a free port, migrated); `harness.ts` (`ParityHarness.start()`, `load(archive, now)` → index `Queries` over an
indexed MemoryStore and `ChQueries` over `rebuildFromArchive` + `locateSessions`, and `diff(tool, a, b)` with
the shadow tolerances). `parity.int.test.ts`: `token_spend` and `telemetry_list` (every page, following cursors)
over generated windows (day and hour edges), tools, repos (one or a list), worktrees, services, statuses, limits
and caps (25 runs each by default, `PARITY_RUNS`; clean at list 4 × 60, spend and views 2 × 50, the whole suite at 60); the off-by-4
regression; `v_requests` per session and `v_codex_turns` per turn equal the index.

**Live parity** (read-only: S3 reads, ClickHouse SELECTs as the writer with `readonly=1`; counts only): 69 answers
(common: 24 h, 7 d, 30 d, by tool, by repo, ending now; plus 50 generated, with up to 3 pages each): 58 equal,
11 unsettled, 0 differed. Every unsettled one is the session active at the live edge (lifetime totals,
`last_seen_at`, tool calls; spend totals of windows ending now). Timings p50 (max): index 9–68 ms (992 ms cold),
ClickHouse 293–392 ms (428 ms). ClickHouse is slower than the warm index at this size: each query decodes the
attribute maps (≈85 ms logs, ≈50 ms spans); orphan attribution moved to a window function (one scan per table),
which took the list from ≈510 to ≈380 ms. Materialized session-id and token columns would likely remove most of the rest (not measured).

**Tests.** Unit: `backends.test.ts` (routing per value, live flag, clickhouse.enabled off, fallback and unhealthy
skip, shadow serves the same object before ClickHouse answers, failures/hangs/throws swallowed and counted, busy
skip per tool, settled vs unsettled, parity.log rollover, a fast-check property that every call is counted once and
the served answer is always the index's, the doctor check), `parity.test.ts` (diff paths, tolerance, verdicts,
JSON-copy property), `ch-read.test.ts` (request shape, errors, abort, array-literal property), settings and UI
select tests, `ch-dims` session discovery. Int: the parity suite above; the M4 and M1 int tests list the new view.

**Deviations from the plan.**
- Reads as the writer with `readonly=1`, not a `devstation_ro` user (not created yet; agent_ro's quota is the agents').
- No `trace_session` table: orphans are attributed in SQL (a window over the trace) per query.
- Codex turns are `v_codex_turns` (Codex only), not a `v_turns` for both tools; prompts, tool calls and errors per
  turn are left out of it to fit the doc cap (they are in `v_tool_calls` and `otel_logs`).
- Shadow differences go to `parity.log` and `doctor`, not a metric.
- ClickHouse is not faster for these two tools at today's size (above).

**Deploy (owner).** Merge, restart devstationd, `devstation up` (applies 004 if not yet, then 005; no replay).
Both flags stay `index`. Then in Settings set both `read_path.backend.*` to `shadow`; after a day of use check
`devstation doctor` (`read_backends`: differed 0) and `parity.log`. Then set them to `clickhouse`. Rollback: set
them back to `index` (live, no restart).

## ClickHouse M6: `telemetry_get` on ClickHouse (2027-01-01, branch `feat/clickhouse-m6`)

Plan: `docs/plans/clickhouse.md` §3 and milestone M6. Follows M5; no migration.

**Flag** `read_path.backend.telemetry_get`: `index` (default) | `clickhouse` | `shadow`, live, in Settings, listed in
`BACKEND_TOOLS`, so `doctor`'s `read_backends` check covers it (unit test). One flag for the four views: no view needed
its own (every view is equal on the harness and live, below). Kind app always reads the archive.

**Backend** (`read-path/src/ch-session.ts`, `ch-records.ts`):
- Summary and turns: ClickHouse returns the session's records with only the attributes the fold reads
  (`FOLD_ATTRIBUTE_KEYS`, derived from `normalize.ts`'s key lists minus the display-only text), each row becomes the
  index's `DecodedRecord` (`rowToDecodedRecord`), and the index's own fold (`buildDelta`/`applyDelta`/
  `canonicalDetail`), summary stages, turn and prompt code run on them (`session-views.ts`, moved out of
  `queries.ts` and shared). A property test checks that folding only those attributes gives the same fold and
  prompts as folding all of them.
- Timeline and raw: SQL pages over `(Timestamp, rec_hash, table)`, at most 301 (timeline) or 101 (raw) whole rows a
  page, then the index's page fitting (`recordsPage`). Raw records are rebuilt as OTLP JSON from the row.
- Session membership as the index has it: own records by the index's session id, plus records without one on a
  trace the session owns (the earliest record naming a session), as M5's orphan rule. Claude's id is read from the
  `session_id` column, Codex's from the attributes (`conversation.id`, else `thread_id`).
- Input errors (unknown session, bad cursor) are answers, not ClickHouse failures: no fallback in `clickhouse`
  mode, compared as `{error}` in shadow.
- Object keys: hour locators `agent/<tool>/<signal>/YYYY/MM/DD/HH/`. A span's hour is the hour it ended, when the
  SDK exported it; turn spans run for hours, so the start hour was 2 h off on the harness.

**Cursors.** Timeline and raw cursors are per backend (`get-cursors.ts`): the index's `{p:{t,k,i}}`, ClickHouse's
`{c:{n,h,s}}` (nanoseconds, `rec_hash`, table). A cursor is always answered by the backend that issued it, whatever
the flag says (`ReadBackends.runOn`). So a flag flipped mid-paging continues that backend's pages, and the pages
join to exactly that backend's whole answer (int test, all four flip directions). A ClickHouse cursor while
ClickHouse is off, failing or hanging is a 400 (`BadRequestError`): "this cursor was issued by the ClickHouse
backend, which cannot answer now (…); start again without a cursor". It is never answered with the index's page.
Each backend's decoder also refuses the other's cursor with a 400 that says the same. Turns cursors are offsets and
are shared, so they are compared in shadow. Shadow does not compare cursored timeline or raw calls: it counts them
as `skipped_cursor`, shown in `doctor` as "N cursor calls not compared".

**Tolerances** (`read-path/src/parity-get.ts`, used by shadow and the harness through `diffAnswers`):
- Keys (`raw_keys`, `source_key`, raw `key`): match when tool and signal agree and the hours are at most 1 h apart.
  `raw_keys_total` and `raw_keys_truncated` count objects on one side and hours on the other, so they are not
  compared. A truncated list is compared by its first key.
- Summary stages: shorter keys can fit a fuller stage, so both sides are compared at the leaner stage.
- Timeline and raw: records of one millisecond may come in any order. When a page is cut by the cap at a different
  record, the shorter page must say there is more, and the last millisecond run is not compared.
- Raw records are compared as the exporter stores them: values as text, the log time fix, lowercase ids, no all-zero
  ids, a key sent twice once with its last value; observed time, `eventName`, dropped counts and flags left out.
- Turns: exact. The Codex prompt is found within ±5 s (`PROMPT_SLACK_MS`) on both sides, by the same code.
- `cost_usd` within 1e-6 relative. Everything else is exact.
- Verdict: `unsettled` when the session's last record (the index's `last_seen_at`) is within 10 minutes.

**Found and fixed:**
- Reader (M5, `ch-read.ts`): an exception was detected by `text.includes("__exception__")` anywhere in the body,
  so a live session whose tool input quoted `ch-read.ts` itself failed as "Code: 62 Syntax error". Only a line
  that starts with the marker (or `Code: N.`) is an exception now; record text is data. Unit test with that text.
- Codex spans that send `thread.id` or `outcome` twice (live: 2 sessions) hold one map entry in ClickHouse. The raw
  tolerance keeps the last value, as the exporter does.
- `diffOutputs` (M5): -0 and 0 differed (a JSON copy turns -0 into 0); found by the M5 JSON-copy property on a new
  seed.
- Harness generator: records repeated to the nanosecond are one row in ClickHouse (the `rec_hash` dedupe) and two
  in the index, so generated events carry `event.sequence`, as Claude Code's do. Spans are written in the hour they
  end, as the exporter does. Logs are written in time order, and same-millisecond events a nanosecond apart: with
  two prompts of one turn in one millisecond, the index took the first in the file and ClickHouse the first by
  `(Timestamp, rec_hash)`; they agree when the SDK's times follow its send order, as real ones do.
- Speed: under `FINAL` the server does not move conditions to PREWHERE, so the session queries read every row of the
  tool with its attribute maps (1.2 GB for the largest session). The cheap conditions (sort key, TraceId, position)
  are now an explicit PREWHERE (safe under FINAL, because rows with one sort key are copies of one record). Claude's
  session id comes from the `session_id` column, not the map. First page of the largest session: 1.0 s → 0.26 s
  server time.

**Parity harness** (`daemon/test/parity/`):
- Property: every session of generated archives, all four views: summary with random `sections`, turns on every
  page, timeline and raw followed on each backend's own cursors. Both first pages and both whole streams must
  compare equal. Each record is returned once: the pages put together equal one unbounded page. Every page must be
  ≤ the cap (caps 1.5 KB to 50 KB).
- The generator now also makes Claude turns (`prompt.id`), mid-turn prompts, prompt, tool input and output text,
  and records that share a millisecond.
- A long-session test: Claude with 1,020 records over 3 hours and Codex with 400 records, mostly orphans. It
  checks every view at three caps, the four flag flips mid-paging, and shadow counts (3 compared, 3 equal,
  1 `skipped_cursor`). A ClickHouse cursor with ClickHouse turned off gives a 400.
- `PARITY_RUNS`: 60 clean for the whole suite; 150 clean for the get property and the long-session tests.

**Live parity** (read-only: S3 index reads; ClickHouse SELECTs as the writer with `readonly=1`; counts only, no
content):
25 sessions (22 Claude, 3 Codex) over 30 days, every view: 173 answers, 164 equal, 9 unsettled,
0 differed.
- Summary (default sections, and all sections): 23 + 23 equal, 2 + 2 unsettled.
- Turns: first pages 24 equal, 1 unsettled; later pages 6 equal, 4 unsettled.
- First pages of timeline and raw: 25 + 25 equal.
- Whole streams on each backend's own cursors: timeline 21 equal, raw 17 equal. The sessions over 40 pages were not
  followed (4 timeline, 8 raw).
- Every unsettled answer is one of the two sessions active during the run, where ClickHouse held newer records
  than the index (`last_seen_at`, counts, the last turn).
- Timings p50 (max), index vs ClickHouse:
  - summary 4 ms (22) vs 76 ms (1,933);
  - turns first page 7 ms (132) vs 62 ms (1,901);
  - timeline first page 32 ms (85) vs 64 ms (284);
  - raw first page 4 ms (82) vs 64 ms (348).
- Before the PREWHERE fix, ClickHouse took 370–440 ms p50 (2.9 s max).
- The maximum is the largest session (101k records):
  - 0.6 s server time and 102 MB of fold attributes, mostly `tool_parameters` and prompts;
  - 0.5 s to parse the JSON rows;
  - 0.6 s to fold.
  - Under the 5 s shadow box and the 15 s serve timeout.
- Map decoding, measured: reading the attribute maps of the 94k log rows of that session costs about 80 ms server
  time, but without PREWHERE every row of the tool was read (1.2 GB). The remaining cost is the volume of fold
  attributes. Materialized fold columns would cut it; that is a schema change and was left out.

**Tests.**
- `get-backend.test.ts`: cursor round trip (property), cross-backend refusals, `runOn` for every flag, off, failing
  and hanging, input errors in both modes, the verdict's settle rule, the doctor line.
- `parity-get.test.ts`: every tolerance, plus the cases it must still catch.
- `fold-keys.test.ts`: a fold over only the `FOLD_ATTRIBUTE_KEYS` attributes is the same fold (property).
- `daemon/test/ch-records.test.ts`: ClickHouse rows built by `ch-rows.ts` from generated OTLP read the same to every
  normalize function as the index's decoded records, and their raw records project equal (property). It bites:
  changing the duration or body mapping fails it.
- `ch-read.test.ts`: exception lines vs record text. Int: the parity suite above.

**Deviations from the plan.**
- Summary and turns fold the records in TypeScript; they do not use `v_sessions`/`v_turns` SQL. The result is exact
  by construction, and the SQL port of the insights is M8's. Cost: every summary and turns call reads the session's
  fold attributes (100 MB for the largest live session, about 2 s end to end).
- Raw "record content exact" holds for what the exporter stores. Typed values, observed time and `eventName` are
  not in ClickHouse.
- The hour locator of a span is its end hour.
- ClickHouse matches a session id as given and lowercased. Ids that the index merges by sanitizing
  (`sanitizeSegment`) stay apart (0 live).
- Claude's session id is the `session_id` column. It differs from the index's `session.id` only for a Claude record
  with no `session.id` and a `conversation.id` or `thread_id` (Claude Code sends neither; 0 live).
- Shadow skips cursored timeline and raw calls (above).
- Records in one millisecond: each backend keeps its own order (index: object and position; ClickHouse:
  nanosecond, then `rec_hash`). A turn's prompt is the first prompt in that order, so two prompts of one turn in one
  millisecond and out of time order in the file could pick different text (not seen live).

**Deploy (owner).** Merge and restart devstationd (no migration, no `devstation up` needed). `telemetry_get` stays on
`index`. Set `read_path.backend.telemetry_get` to `shadow`, use it for a day, check `doctor` (`read_backends`:
differed 0) and `parity.log`, then set it to `clickhouse`. Rollback: set it back to `index` (live). A client holding
a ClickHouse cursor then gets a 400 telling it to start again.

## ClickHouse M7: `telemetry_search` on ClickHouse, the window lifted (2027-01-01, branch `feat/clickhouse-m7`)

Plan: `docs/plans/clickhouse.md` §3, §5 "Search window lifted" and milestone M7. Follows M6 (rebased on it); adds
migration 006.

**Backend flag** `read_path.backend.telemetry_search`: `index` (default) | `clickhouse` | `shadow`, live (Settings
select), through M5's `ReadBackends`. Kind agent only; kind app always scans the archive. While
`clickhouse.enabled` is off every search reads the index.

**ClickHouse backend** (`read-path/src/ch-search.ts`), same contract and compact reply shaping as the index:
- One SQL of both raw tables (`UNION ALL`), newest first in the total order (Timestamp ns, rec_hash, signal), no
  `FINAL` (an unmerged duplicate has the same rec_hash and time, so it sits next to its twin and is skipped).
  Filters: tool, the window (floored to the ms as the index reads times), worktree and service and exact attributes
  on the record's value else the resource's, and the query, lowercased, with `LIKE '%…%'` on one expression: the
  body or span name, the attribute values and the resource values joined by NUL, lowercased (migration 006's
  index expression). Each exact value (attribute, worktree, service) gets the same `LIKE` as a prefilter.
- The window is read in chunks of 1, 2, 4, … days from the newest, each `LIMIT` the matches still missing; a full
  chunk continues after its last row. A common query stops in the first chunk; a rare one reads every chunk.
- Every candidate row becomes a decoded record and goes through the index's own match and shaping code
  (`search-match.ts`, shared by both backends), which has the last word (a match across the NUL joins, or a case
  fold ClickHouse and JS disagree on, is refused there).
- `scanned_objects` is 0 and `scan_capped` false; a verbose `source_key` is the hour prefix
  `agent/<tool>/<signal>/YYYY/MM/DD/HH/` (no object key in ClickHouse).

**Shared match rule** (`search-match.ts`; a change to the index's answers): ClickHouse keeps every attribute value
as text (the exporter's `AsString`), and the agents send one key with different types (live survey of 195,688
records: Claude `duration_ms` a number in 19,463 records and a string in 14,893; Codex `success` boolean 983 /
string 9), so no type registry can restore them. Both backends now match and show numbers and booleans as text:
the query matches a number's text, an exact attribute `{"duration_ms": 30}` matches `"30"` and `30`, attributes
come in sorted key order and are matched in that order (the snippet names the first matching key), and an all-zero
trace id is null. Edge cases not covered (no agent sends them today): a map-valued attribute's or a structured
body's key order, `-0`, U+2028/U+2029 inside arrays, an attribute with no value (absent on the index, `""` in
ClickHouse).

**Migration 006** (`006_search_ngram.sql`, `-- apply: alter`, no replay, checksum pinned): `idx_search_text`,
`ngrambf_v1(4, 131072, 2, 0) GRANULARITY 1` on the expression above for `otel_logs` and `otel_traces`, then
`MATERIALIZE INDEX` (a background mutation; until it finishes a search reads those parts in full, same answer).
Chosen by measurement on a throwaway ClickHouse under the stack's config, 90 days at live density (below; two
rows on an earlier fixture with ≈ 700 bytes of attributes a record), 5 runs, a fresh needle each run (the query
condition cache answers a repeated filter):

| 90 days, one query, no chunks | rare or absent needle | common needle |
|---|---|---|
| no index, `positionCaseInsensitiveUTF8` per value | 1.25–1.35 s | — |
| same, ASCII `positionCaseInsensitive` | 1.14–1.28 s | — |
| one joined string, UTF-8 / ASCII search | 1.35–1.73 s / 1.22–1.37 s | — |
| `FINAL` added (earlier, smaller fixture) | +0.1–0.2 s | +0.1–0.2 s |
| `tokenbf_v1` on the joined text (earlier, smaller fixture) | 0.07–0.13 s | ≈ 1.0 s |
| `ngrambf_v1(4, 128 KiB)` on the joined text (chosen) | 0.14–0.16 s | 1.6–1.9 s (so: chunks) |
| attribute alone, no index / with the value's `LIKE` prefilter | 0.74–0.83 s / 0.12–0.15 s | — |

A token index cannot answer a substring (`ush --for` in `git push --force`), so it was not used; M1's text
indexes (exact attribute values, `splitByNonAlpha` body tokens) cannot either, and the span maps had none. A
minmax index on Timestamp for top-K gave nothing measurable. Sizing: live granules of 8,192 records hold 149,462
(logs) and 268,016 (spans) distinct 4-grams (read-only SELECT on the live tables), so a 128 KiB filter with 2
hashes says "maybe" for an absent 4-gram 6 % (logs) and 16 % (spans) of the time, and a needle of n characters
passes a granule by chance about 0.06^(n−3) / 0.16^(n−3); a 64 KiB filter would be 19 % / 41 %. The synthetic
granules hold fewer (93,106), so live pruning is somewhat weaker than measured. Needles under 4 characters cannot
use it and read every granule (they are usually common, so the first chunk fills the page). Cost: 20 MiB of
filter per 1.3 M records.

**Cursors** (`search-cursor.ts`): index `{s: {f, t, k, i}}` (as before), ClickHouse `{c: {f, t, w, n, h, s}}`: the
last returned row's Timestamp ns, rec_hash and signal (as text), the window pinned. A cursor is answered by the
backend that issued it whatever the flag says now, through M6's `ReadBackends.runOn` (counted in
`skipped_cursor`): a flag flip mid-paging continues the pages it started, never a page of the other order. When
ClickHouse cannot answer its cursor (off, failing, past the 15 s box), or a ClickHouse cursor comes with kind app,
the call is a 400: "this telemetry_search cursor was issued by the clickhouse backend, which cannot answer now
(…); repeat the search without cursor". A garbled cursor is "invalid cursor: repeat the search without cursor".
Shadow mode compares whole answers only: a first page with more to follow is skipped and counted
(`skipped_paged`, in `doctor`), since the backends cut pages at different places (the index stops at 2,000 objects
a call). Tested: flips in both directions, a ClickHouse cursor with ClickHouse off, on kind app, failing, hanging.

**Window lifted.** `mcp.max_search_window_days` is now nullable, default null: 7 days, or `retention.agent_days`
(365) for an agent search when the backend in effect is `clickhouse`; a number set by the user wins everywhere
(`contracts searchWindowDays`). `index` and `shadow` keep 7 days (shadow: both sides search the same pinned
window); kind app and trace lookups keep 7. Settings shows the field empty with an "auto" placeholder; clearing it
removes the override. The tool description is static and true for both backends: "at most 7 days by default;
agent searches served by ClickHouse may span the agent retention; window_capped, from and to say what was
searched". A description built from the flag at session start was rejected: the flag is live, so it could be
wrong within the session, and the reply's `window_capped`/`from`/`to` already say what was searched.

**Parity** (`daemon/test/parity/search.int.test.ts`, the M5 harness): generated archives now carry search text
(prompts, commands inside JSON `tool_parameters`/`arguments`, error messages: words with case, accents, CJK,
emoji, `%`, `_`, quotes, a backslash) and generated searches (queries from record text, pieces of words, other
case, SQL/JSON specials; exact attributes typed as numbers, booleans and strings; tools, worktrees, services,
windows up to 7 days and longer, limits 1–30, caps 2–50 KiB, verbose and fields). Property 1: every page
followed on both sides, the same matches (`diffAnswers` with `normalizeSearch`). Property 2: ClickHouse pages
in order, each match exactly once, equal to one page of 200. At 60 runs (after the rebase on M6): 247 searches
compared, 551 matches, 32 searches over several ClickHouse pages, 1 late span dropped, 16 multi-page runs of
property 2; clean. Tolerances: (1) a span that
started in the window but reached the archive more than an hour after `to` is found by ClickHouse only: the
index reads objects up to the hour after `to`, and the SDK sends a span when it ends (found once M6's archive put
spans at their end hour; live 6 of 82k spans last over an hour, max 1.5 h; the harness drops exactly those spans,
computed from the archive, from ClickHouse's side; shadow mode cannot tell them apart and would say `differed`).
(2) Not hit by the generator: case folding where ClickHouse `lowerUTF8` and JS `toLowerCase` differ (final sigma,
the Kelvin sign, dotted İ). Unit (`read-path/test/search-m7.test.ts`, 18): the text rule, the cursor round trip and
refusals, `normalizeSearch` invariance, verdicts, the router's paged and cursor calls, and ch-search against an
in-memory reader that evaluates the SQL's meaning: paging returns each match exactly once with ties and
duplicates (property), chunk counts (2 for a common needle, 7 for none over 90 days), the pinned window.

**Found by the harness and fixed:**
- The server sends 64-bit integers as JSON numbers, which `JSON.parse` rounds: a rec_hash came back rounded and
  a cursor repeated its own row (paging never ended). The search selects the position as text; the chunk loop
  also stops with an error if a full chunk does not move the position.
- `ch-read.ts` sent string parameters raw, but the server reads a `String` parameter escaped: a trailing
  backslash failed (code 25), a tab or newline failed (457), and `\n` typed by a user became a newline. Strings
  are now escaped; arrays stay quoted literals (checked against a server for both).
- The harness's throwaway ClickHouse reached its 768 MiB cap (code 241) in long shrinks: each load truncates,
  inserts and OPTIMIZEs, and outdated parts stay loaded for `old_parts_lifetime` (8 min). The harness sets it to
  1 s on its own tables (RSS then levels at ≈ 240 MiB instead of climbing ≈ 5 MiB/s).
- Live, a record quoting `__exception__` read as a server error; M6 fixed the same in `ch-read.ts` meanwhile
  (its fix kept; a mid-stream exception's message no longer ends in `\r`).

**Speed** (`daemon/test/parity/search-perf.int.test.ts`; `synthetic.ts` writes 90 days at the live rate straight
into a throwaway ClickHouse: 792,000 logs and 522,000 spans, 6.4× the live tables of 2027-01-01 (123,679 logs and
80,579 spans over 14 days), 883 and 923 bytes of attribute map text a record (live 892 and 948); pseudo-words, no
real data). Through `ChQueries.search` over HTTP with `readonly=1`, median of 5, a fresh value each run: a planted
needle on days 2, 45 and 89 (every chunk read) 395 ms, a query matching nothing 369 ms, a common word 61 ms, a rare
exact attribute alone 392 ms; after the rebase on M6, on a busier machine (load average ≈ 3), 556, 523, 87 and
554 ms (two runs alike; not chased). Without migration 006: planted ≈ 1.35 s (that run repeated one needle, so only its first run missed the
condition cache), nothing 1,299 ms, common 59 ms, attribute 2,208 ms. Asserted under 1 s.

**Live parity** (read-only: S3 reads for the index, SELECTs as the writer with `readonly=1`; counts and timings
only; windows pinned as `Queries.search` pins them, ending 15 min before the run or at its start): 53 searches,
every page followed on both sides: 39 words of agent work (commands, tools, event names, numbers, booleans, single
letters) over 6 h, 13 of them with a tool filter; 7 exact attributes (string, boolean, event names) over 24 h; 5
words over 7 days; 2 over the 24 h ending at the start. **53 equal, 0 unsettled, 0 differed**, 192,575 matches
compared. Whole answers (all pages) median: index 2,594 ms, ClickHouse 431 ms (max 29.3 s and 22.0 s: 24,444
matches in 123 pages of 200); first page (limit 50) median: index 286 ms, ClickHouse 74 ms. A live 90-day search on
ClickHouse (the live tables hold 14 days, no migration 006 yet): a query matching nothing 567–579 ms, common words
111–225 ms. (Run before rebasing on M6; the search code is unchanged by the rebase, the reader's exception check is
M6's.) An earlier run with the last 7 windows left open (`to` = now, read ≈ 25 s apart by the two sides): 46
equal, 1 unsettled, 6 differed, 5 of them in `from`/`to` only with equal matches, 1 (the 24 h ending now) also
by 2 of 997 matches; shadow mode pins the window before both run, as the second run did.

**Tests.** Unit: `search-m7.test.ts` (above), `ch-read.test.ts` (string escaping property; 26.8's mid-stream
exception block), settings (`searchWindowDays`, the nullable window, the telemetry_search setting), UI (empty
window is null, "auto"), `ch-migrate.test.ts` (006's checksum), `ch-sync.test.ts` (006 replays nothing; the
migration fake accepts `ADD INDEX`/`MATERIALIZE INDEX`). Int: `search.int.test.ts`,
`search-perf.int.test.ts`; the M5/M6 parity suite, M1/M2 ClickHouse tests, telemetry_sql (schema doc still under
its cap: indexes are not in it) and ui-live still pass (gate output below).

**Gates** (2027-01-01, on the rebased branch): `pnpm lint` (oxlint and eslint) clean; `pnpm typecheck` clean;
`pnpm schemas --check` clean; `pnpm test` 84 files, 960 tests passed (one earlier run failed once in M6's
`ch-records.test.ts` property, the worktree column, seed -1805402167; it passed in 4 reruns and the next full run;
that code is unchanged here); int: the parity suite, telemetry_sql, ClickHouse M1/M2, ui-live, search and
search-perf, 7 files, 43 tests passed (335 s).

**Deviations from the plan.**
- The match and the replies changed on the index too (numbers and booleans as text, sorted attributes, zero trace
  id null), so that both backends give the same answer; the plan assumed the contract unchanged.
- The text match is `LIKE` on one lowercased joined expression, not `positionCaseInsensitive` on Body and
  `mapValues` (what migration 006 can index); the JS rule decides.
- Migration 006 (ngram skip index): the plan said "consider"; without it a rare 90-day search took 1.3–2.2 s.
- No `FINAL`; duplicates are skipped by adjacency in the order.
- Shadow compares whole answers only (`skipped_paged`); cursor calls go to their issuer (M6's `runOn`).
- ClickHouse also finds long spans the index misses when a window ends during them (tolerance 1 above).
- `mcp.max_search_window_days` became nullable (null = by backend) instead of a default of 365 on ClickHouse, so
  an explicit 7 stays 7 on ClickHouse; the UI got an "auto" placeholder (`SettingMeta.emptyLabel`).
- The description is one static text for both backends.

**Pending / not verified.**
- Migration 006 has run only on throwaway servers: on the live tables (≈ 205k records) `MATERIALIZE INDEX` should
  take seconds; not measured live (no DDL against live).
- Live pruning with real text is estimated from the 4-gram counts above, not measured (the live 90-day time below
  is without the index).

**Deploy (owner).** Merge, restart devstationd, `devstation up` (applies 006: two `ADD INDEX`, two background
`MATERIALIZE INDEX`; no replay). `telemetry_search` stays on `index`. Set `read_path.backend.telemetry_search` to
`shadow`, use it for a day, check `doctor` (`read_backends`: differed 0; `skipped_paged` counts first pages not
compared) and `parity.log`, then set it to `clickhouse`: agent searches may then span 365 days unless
`mcp.max_search_window_days` is set. Rollback: set it back to `index` (live); the index stays on 7 days. A client
holding a ClickHouse cursor then gets a 400 telling it to search again without the cursor.

## Live parity sweep: `devstation clickhouse parity` (2027-01-01, branch `feat/live-parity`)

Evidence for moving `telemetry_list`, `token_spend`, `telemetry_get` and `telemetry_search` from `shadow` to
`clickhouse`, and a command that repeats it before any later cutover.

**Command** `devstation clickhouse parity [--tools a,b] [--seed n] [--json]` (runs locally like `clickhouse
rebuild`; `daemon/src/parity-{sweep,run,report}.ts`). Read-only: the index side is `Queries` over the S3 archive
with no ClickHouse backend (reads objects only), the ClickHouse side `ChQueries` as the writer with `readonly=1`
(SELECTs only); nothing is written to the store, ClickHouse, `config.json` or `parity.log`. Exit 1 when a case
differed or errored. Cases run one at a time; a call that fails (not an input error) is asked again once after
2 s and counted (`retried`), and a second failure makes the case `errored`.
- Inputs (`planSweep`, deterministic for the facts and seed; every input validates against its tool's schema,
  property-tested) come from facts read off the data: the sessions of the last 30 days (index list), tool names
  and models by use, services (SELECTs). Windows: 1 h, 24 h, 7 d and 30 d ending 15 minutes before the run,
  7 days on day edges, 3 seeded windows on hour edges ±1 ms, and 1 h and 24 h ending at the run's start.
- token_spend: every window by every `group_by`, plus tool, each repo, a repo list, a repo that matches nothing,
  each worktree and tool with repo on 7 and 30 days (90 cases).
- telemetry_list: every window; tool, repo, worktree, service and status filters; limits 1, 5, 10, 20, 50, 200;
  every page compared on the shared cursor (33 cases).
- telemetry_get: up to 30 sessions (all 25 of the last 30 days live, 3 of them Codex), the largest of each tool
  first; summary (default and all sections), turns (every page), timeline and raw first pages, and for 12
  sessions (the largest of each tool and 10 others) timeline and raw followed on each side's own cursors to the
  end and compared whole (125 cases; page cap 400).
- telemetry_search: 50 searches over 24 h and 7 d (common words, rare words and LIKE specials `%`, `_`, a quote,
  a backslash; tool and model names; exact attributes, string and boolean; tool filters; four strings that match
  nothing; `verbose`, `fields`, limit 7), every page followed on each side, whole answers compared.
- Verdicts: the shadow ones (`parity.ts` `verdict`, with `parity-get.ts` and `normalizeSearch`), the session's
  last record settling telemetry_get views, plus M7's late-span tolerance (spans found in archive objects after
  the hour after `to` are dropped from ClickHouse's side; none can exist for windows ending under an hour ago).
  The report prints, per case not equal, its input and the diff paths only, never values.

**Found and fixed: the raw tolerance for a repeated attribute** (a tolerance bug, not ClickHouse's or the index's).
The first run had 1 differed case: the raw stream of a Codex session, 3 spans whose `thread.id` is sent twice.
M6's projection kept the last value on the wire; the exporter sorts each map by key with Go's unstable sort
(`go-sort.ts`), and ClickHouse reads back the last repeat in that order. Up to 12 entries the sort keeps the wire
order (the harness's spans are that small), above it can reorder the repeats: recomputed with the Go sort, 5 of 5
repeated keys in that session agree with ClickHouse, with the wire order 2 of 5. `parity-get.ts` now sorts as the
exporter does before keeping the last value; `go-sort.ts` moved from ingest to contracts for it (failing test
first in `parity-get.test.ts`). After the fix that stream is equal.

**Live results** (2027-01-01, four runs, all read-only; the table takes list and spend from the full run of
19:03-19:55 UTC, get and search from the runs of the committed code, `--tools telemetry_get` 20:40-20:47 and
`--tools telemetry_search` 20:01-20:40; times per case and side, a case being every page of it, in ms):

| tool | cases | equal | unsettled | differed | errored | capped | retried calls | index p50 / p95 | ClickHouse p50 / p95 |
|---|---|---|---|---|---|---|---|---|---|
| token_spend | 90 | 90 | 0 | 0 | 0 | 0 | 0 | 67 / 611 | 259 / 308 |
| telemetry_list | 33 | 23 | 10 | 0 | 0 | 0 | 0 | 46 / 613 | 299 / 600 |
| telemetry_get | 125 | 121 | 2 | 0 | 0 | 2 | 2 | 6 / 440 | 84 / 3,302 |
| telemetry_search | 50 | 49 | 0 | 0 | 0 | 1 | 0 | 24,857 / 99,982 | 1,065 / 40,681 |

- **Unsettled**: every one is a session active during the run (this agent's among them): lifetime totals and
  `last_seen_at` of a session seen within 10 minutes (10 list cases; 2 summaries). No settled answer differed.
- **Capped** (paging stopped at 400 pages a side, so not compared to the end): the largest session's timeline and
  raw (about 101k records, M6; their first pages were equal), and one 7-day search of a short tool name that also
  matches the `hook_execution_*` event names as a substring.
- **Memory (code 241).** Every failure in the four runs was the server's total memory cap
  (`max_server_memory_usage` 768 MiB in the 1 GiB container), never a wrong answer: run 1 (18:13-18:55, before the
  fix and the retry) 7 cases errored (2 lists, the largest session's raw stream, 4 searches); run 2 asked 24 calls
  again: 19 passed, and the 5 views of the largest session failed twice (its summary needs about 100 MB of fold
  attributes, M6); the get run asked 2 calls again, the search run none. Six of run 1's failed cases rerun alone
  passed, with 36-119 MiB of query memory (list 119 MiB, search pages about 40 MiB, raw pages 81 MiB; from
  `X-ClickHouse-Summary`). Between queries the server held 355-600 MiB resident (`docker stats`), leaving roughly
  170-400 MiB for queries, merges and inserts together. The writer cannot read `system.*` (M1), so what holds that
  memory (mark and index caches, query condition cache, allocator) was not measured. Ingest was not affected (`clickhouse_ingest`: failed after retries 0).
- Speed: ClickHouse is 4-7x slower than the warm index for spend and list (as M5 measured) and about 14x for a
  get view (median 84 vs 6 ms), and 23x faster for whole searches (median 1.1 s vs 24.9 s). Paging the largest
  session cost ClickHouse 360-390 ms a page (index 24-37 ms): 400 timeline pages in 145 s, 400 raw pages in 155 s.

**What the evidence supports**
- token_spend: yes. 90 of 90 equal in both full runs, no failure.
- telemetry_list: yes. 0 differed in 66 cases over two runs; 10 of 33 were unsettled (active sessions) and every
  settled session was equal. The 2 memory failures of run 1 would have been answered by the index in `clickhouse`
  mode (fallback).
- telemetry_get: the answers support it (0 differed in 250 cases over the two runs after the tolerance fix; run 1's
  one difference was that tolerance), the headroom does not yet: in run 2 the largest session could not be read on ClickHouse at all, and in
  `clickhouse` mode a failing first page falls back to the index but a failing ClickHouse timeline or raw cursor is
  a 400 for the client (M6). Give ClickHouse more memory first (the container and `max_server_memory_usage`, or
  smaller caches: a stack config change, the owner's), then rerun `devstation clickhouse parity --tools
  telemetry_get`.
- telemetry_search: yes on the answers (0 differed in 148 cases over three runs, 49 of 50 equal on the committed
  code), with the same headroom caveat: a failing ClickHouse cursor is a 400 ("repeat the search without cursor"),
  and run 1 had 4 searches fail on the memory cap. Switch it with or after the memory fix.

**Tests.** `daemon/test/parity-sweep.test.ts` (plan: determinism and schema validity as properties, `--tools`,
window, filter, session and search coverage; report: nearest-rank percentiles (property), counts, the text; runner
over fake backends: cursors followed, verdicts, errors and retries, input errors compared, followed streams, the
late-span tolerance, page caps, and a property that differing values never reach the result or the report);
`daemon/test/clickhouse.test.ts` (the command's usage errors, ClickHouse off, tools and seed passed, exit codes);
`read-path/test/parity-get.test.ts` (the repeated-key order).

**Gates** (2027-01-01, on the branch): `pnpm lint` (oxlint and eslint) clean; `pnpm typecheck` clean; `pnpm schemas
--check` clean; `pnpm test` 85 files, 983 tests passed; int: `parity.int.test.ts` and `search.int.test.ts` 2 files,
10 tests passed (173 s), `ingest/test/clickhouse-m2.int.test.ts` (the real exporter against `ch-rows.ts`, after the
`go-sort.ts` move) 9 tests passed.

## ClickHouse M8: `agent_insights` on ClickHouse, section by section (2027-01-01, branch `feat/clickhouse-m8`)

Plan: `docs/plans/clickhouse.md` §3 (the `agent_insights` row) and milestone M8. Follows M7; no migration.

**Backend flags** `read_path.backend.agent_insights.<part>`, nine parts: `core` and the eight sections (`cost`,
`subagents`, `cache`, `latency`, `quality`, `tools`, `skills`, `bash_commands`), each `index` (default) |
`clickhouse` | `shadow`, live, one Settings select each, and each its own `BackendTool` (`agent_insights.<part>`:
its own line in `doctor`'s `read_backends`, its own counters and `parity.log` entries). Why this shape:
- The plan says "flag per section", but an answer also holds what no section owns (rows and their counts,
  `overall` counts, `turns` with the turn-cost percentiles, sessions, paging): that is `core`.
- One flag per part lets a section be shadowed or cut over alone; one flag for the tool could not, and nine flat
  `read_path.backend.agent_insights_<part>` keys would not read as one tool.
- Routing (`ReadBackends.runParts`): ClickHouse serves a call only when `core` and every section the call asks
  for (default cost, cache, latency, quality) are on `clickhouse`. Otherwise the index serves; if any asked part is
  on `shadow` or `clickhouse`, one background ClickHouse run (M5's box: 5 s, one at a time, unhealthy skip) is
  compared part by part, each part counted on its own (`parity.ts insightsPart`: core is the answer without
  insights; a section is its `INSIGHT_SECTION_KEYS`, overall and per row by key). A part on `clickhouse` whose
  call is still served by the index is compared as if on shadow.
- Config: a nested object under `read_path.backend` with `.prefault({})`, so a config without it (the live one)
  reads all nine as `index`. Shadow verdicts: unsettled when `to` is within `SETTLE_MS` of now, and for core when
  every difference is in `overall.turns` (a turn started in the window is costed whole and may still run).
- Cursors are offsets in both backends (the shared paging code), so a flag flip mid-paging continues correctly.

**ClickHouse backend** (`read-path/src/ch-insights.ts`): all aggregation in SQL, one query per call; TypeScript
only puts the summed cells back into one `SessionAgg` per group and runs the index's own code on it
(`insights-answer.ts`: rows, overall, turn-cost quantiles, paging and the byte cap, moved verbatim out of
`queries.ts` and shared by both backends; `agg.ts toInsights`, `histQuantile`). Shape:
- One pass over each raw table (`FINAL`, explicit `PREWHERE tool`): every record gets the facts the index's fold
  reads (`normalize.ts factsOf`, `tokenRow`) and its session: its own id (Claude: the materialized `session_id`,
  as M6), else its trace's owner from `owners`, a `GROUP BY` over the narrow key columns of the traces that have
  orphans (M5's rule). For worktree/repo grouping and filters, `tags` (the least tag of the session's records
  over its life, the index's summary rule; another narrow `GROUP BY`) and `session_location` are joined in.
- Records become cells `(group key, cell, name, name2, bucket, sums, min, max)`, summed with `sumForEach`. Per
  section (a section's cells are in the SQL only when it is asked for):

| Part | Cells (SQL) | TS |
|---|---|---|
| core | `b` (25 scalar counters: records, prompts, commands, tool calls, errors, retries, compactions, cache writes, time split), `s` (sessions per group), `tok` (tokens and nano-dollars per model × query source × cost source), `h ttft`, `tool` (per tool × duration bucket), `turn` (per turn over the session's life: first time, row cost, turn-span cost; `HAVING` keeps turns started in the window) | fold into `SessionAgg`; turn costs and their quantiles |
| cost | none beyond core (`cost_split`, `top_sources` are from `tok`) | `toInsights` |
| cache | `co`, `mc` (outcomes, miss causes) | same |
| latency | `h api`, `h turn_ttft` (duration buckets) | `histQuantile` on the summed buckets |
| quality | none beyond core (`b`, `tool`) | same |
| tools / skills | `tool` / `skill` (name × bucket: calls, failures, rejections, ms, sizes) | same |
| bash_commands | `bash`: per command text × bucket, plus time-limit hits and subagent calls | the class of each distinct command text by `bashCommandClass` (the index's classifier), then summed per class |
| subagents | `sa` (per type: count, tokens, tool uses, ms) | same |

  Bash classification is in TypeScript, as the task allowed when SQL does not serve: the SQL port
  (`bashClassSql`, M4's, checked equal to the TS classifier) works, but its ≈ 16 RE2 patterns with wide Unicode
  classes run on every record, and their automata are memory ClickHouse's tracker does not see: with them a 30-day
  `bash_commands` call grouped by day failed on the live server 4 times in 5 (code 241), without them 1 in 5. So the SQL
  groups Bash calls by their command text (the minimal column: the text, the duration bucket and the sums), and
  the daemon classifies each distinct text once; the text stays in the daemon, only classes are answered.
  The plan's "one query per section" became one query per call: the scan is the cost, cells are cheap, and a
  call asks for several sections.
- Exactness, ported rather than approximated:
  - attribute values are text; numbers are read as JavaScript's `Number()` (`numSql`: a decimal with JS white
    space around it, then `toFloat64OrNull`, finite only; ClickHouse alone refuses a leading space), `count` as
    `>= 0` then `Math.round` half up (`jsRound`, exact for every double), booleans as `true`/`false`;
  - `tool_parameters` keys as `JSON.parse` reads them (`jsonStr`: the text an object, the value a JSON string;
    ClickHouse's `JSONExtractString` alone returns a number's digits, `"5"` for `{"full_command": 5}`);
  - histogram buckets: ClickHouse's `log(1.1)` is 0.09531017994926055, V8's `Math.log(1.1)` 0.09531017980432493,
    so a logarithm only estimates the bucket; `bucketSql` corrects it against the exact integer bounds
    `HIST_BOUNDS` (computed with `bucketOf`, to 2^53);
  - cost in integer nano-dollars (the 1e-9 grid), Codex prices inline from `CODEX_PRICES` with the long-context
    switch, in `codexCost`'s arithmetic order.
- Not covered (no agent sends them): hex/octal/binary number text (JS reads it, SQL gives null), duplicate keys in
  `tool_parameters` JSON (ClickHouse takes the first, JS the last; `JSON.stringify` never writes one; reading every
  key and raw value to take the last cost a Bash call ≈ 0.45 s on 30 live days), a lone surrogate escape in it
  (ClickHouse refuses the whole text), values above 2^53 (approximate bucket),
  same-millisecond ties for a trace's owner, and M5's 48 h trace memory on the index.
- Reads run with `readonly=1`, which refuses a `SETTINGS` clause; the query sets nothing (a lower `max_threads`
  did not stop the memory refusals).

**Found live, fixed before the harness could** (read-only runs against the live server): the first SQL attributed
orphans and tagged sessions with window functions over the wide rows; the live server (768 MiB cap, ≈ 492 MiB
resident idle) refused it at 1 d (code 241, 584 MiB). A second version found each window's sessions and their
records as M6 finds one session's (`IN` subqueries); ClickHouse re-ran its subplans (2.7M rows read for 213k
records) and also ran out. The third (above) reads each table once plus the two narrow passes: 0.45–0.92M rows,
20–50 MB peak. The live server still refuses one now and then: it counts its resident set at the cap (Docker shows
≈ 500–600 MiB) and stops the largest query, ours, whose tracked peak is 20–50 MB (15 of 150 timed ClickHouse calls in the first timings below, none of 135 in the final ones; 1 retry in the 90 parity answers before the fixes, none after; M6's own summary query was refused 12 times in the same hour, M5's list and spend not at all); a serving backend falls back to the index then (counted), shadow swallows it.

**Found by the harness**:
- The cell tuple aliased as `c` was shadowed by `cell.2 AS c` (ClickHouse error 43, first run).
- A Bash call whose `tool_parameters` was `{"full_command": 5}` (seed -730957500, shrunk to two records): the index
  reads no command (a number is not a string: `(unrecorded)`), ClickHouse's `JSONExtractString` read `"5"`
  (`other`). Fixed with `jsonStr` (above), used for every key the facts read (MCP server and tool, skill name,
  command); a building-block property checks it against `JSON.parse` on generated texts (objects, numbers,
  booleans, nulls, nested values, invalid JSON). Verified on the seed, then unpinned.
- Query analysis was most of a call: each ClickHouse call took ≈ 0.85 s in the harness on archives of a few
  records. `EXPLAIN QUERY TREE` alone took 0.95 s on the live server (parse 15 ms): the facts were aliases of one
  `SELECT` reading each other (`kind` reads `ev`, dozens read `kind`), and the analyzer resolved a copy of an
  alias's expression at each use; the Codex price lookup was inlined nine times per cost, twice. Now
  `factsSelect` computes the facts in nested levels by dependency (each level reads the ones below as columns),
  the cost inputs are named columns (`k_*`) and each `tool_parameters` key one column (`p_*`): SQL 117 KB to
  66 KB (all sections), analysis 0.95 s to 0.35 s; live, old and new SQL interleaved, median of 9 (30 days,
  load ≈ 5): all sections 2,340 to 1,874 ms, default 1,815 to 1,528 ms, `bash_commands` 1,948 to 1,702 ms (median of 7).
  Harness calls 0.85 to 0.55 s each.
- M6's `telemetry_get` property failed on the extended generator (seed -621455225): at its 1,500-byte test cap
  (below the smallest setting, 8 KiB) a raw record of ≈ 1.3 KB did not fit a page alone on the index (object
  key and cursor longer than ClickHouse's hour prefix), so `fitHead` consumed it unshown there, while ClickHouse
  showed it; at other seeds one side showed such a record truncated. Both are `fitHead`'s documented behaviour
  for an item too big alone (truncate, else skip), and it contradicts the tool's "each record once, for any
  page size" only for records bigger than the cap. The test now states it: each side's pages equal its unbounded
  stream with those records truncated or skipped, and when either side cut one the backends compare on the
  unbounded streams (`parity.int.test.ts shownOf`; `cap.ts` exports `SHRINK_STEPS`). Code unchanged.
- M5's `token_spend` property stopped reaching data often enough (its guard: more than a fifth of the answers
  non-empty; 26 against 27.2): the new Claude event kinds had diluted model calls from 5 in 11 to 5 in 16. Their
  weight is 9 in 20 now, as before; the guard is unchanged.
- The gate found a counterexample in `attribution.test.ts` (seed 977028825; M4's outcomes, not touched here):
  two links at the same millisecond, and the test moved the one `attribute` puts first (ties by target,
  `ordered`) past the other, a real change of owner. The test's order ignored that tie-break; it now sorts as
  `attribution.ts` does. Code unchanged; verified on the seed.
- At the first full int gate two files timed out (the insights property at 715 s, all sections at 1,200 s, M6's
  property at 900 s, and the M6 tests after it then found the harness ClickHouse reloaded under them) while other
  sessions loaded the machine (load average 5–10, other agents' containers in the same VM). Alone, the insights file
  took 105 s and M6's 139 s (after the fixes above); the gate below was run with nothing of this branch beside it.

**telemetry_get summary: not reused.** The summary's insights come from M6's fold of the session's records, which
the summary needs anyway for its counts, turns, `by_model` and `raw_keys`; the same fold yields the `SessionAgg`,
so the insights SQL would be a second query on top, not a replacement. The filter itself is clean
(`session: <id>` is a `WHERE` on the session). Measured live on the three largest sessions of 30 days (medians of 3 after a warm-up, final SQL, load ≈ 5, none refused): the whole summary 2,222, 1,568 and 427 ms, the insights SQL alone for the same session (all sections) 1,863, 1,704 and 1,531 ms (before the analysis fix: summary 2,288, 1,511, 426; SQL 2,268, 2,160, 1,949, with M6's summary query refused 12 times). Even where the SQL alone is faster than the whole summary, the summary still needs its fold for everything else, so the SQL would be added, not swapped in. The session filter does not prune the pass (every record is read, then filtered), so the SQL costs a whole-table pass for any session.

**Harness** (`packages/daemon/test/parity/insights.int.test.ts`; generator `archive.ts` extended): TTFT, durations
as ints, halves, padded text, exponents, garbage and negatives; near the Bash time limits; query sources (main,
agent, side); 5m/1h cache writes, cache outcomes and miss causes; Bash commands of every class with separators,
Read/Edit, Skill with and without a name, MCP tools via `tool_parameters`, garbled `tool_parameters`; Codex tools
with `mcp_server`; tool sizes; decisions (reject/deny/abort); retries exhausted; compactions (auto/manual);
subagent completions; `codex.turn_ttft`; `llm_request` `stop_reason`, `blocked_on_user` spans, Codex
`receive_wait_ms`; Codex turn ids. Properties:
- every part (`diff("agent_insights.<part>")`) and the whole answer, on every page, for generated windows, tool,
  repo (one or a list), worktree and session filters, groupings, sections, `row_insights`, limits and byte caps;
  the run asserts the data reached every part (tools, skills, bash classes, subagents, TTFT, cache outcomes,
  blocked time, retries, compactions, turns, paging);
- all sections at once, grouped each way, with row insights;
- building blocks on the real server: `bucketSql` = `bucketOf` for every integer to 2,000,000 and at and above
  each bound, and sampled to 2^53; `numSql`/`countSql` = `Number()`/`count` on generated text; `jsRound` =
  `Math.round`; `jsonStr` = `JSON.parse` on generated `tool_parameters` texts.
`PARITY_RUNS` 60 clean for the whole suite (317 s) before the `jsonStr` counterexample turned up at 25; 25 (the
default) clean on the final SQL (105 s alone).

**Live parity** (read-only: the index over the live store, ClickHouse SELECTs as the writer with `readonly=1`;
counts and verdicts only; windows end 15 min before the run): 90 answers: per window (1 d 29, 7 d 30, 30 d 31) every grouping with default and all sections, each section alone, and filters (the first sessions, worktrees and repos of the window; tool codex, claude-code); every part compared on every answer: **core 90, cost 69, cache 69, latency 69, quality 69, subagents 54, tools 54, skills 54, bash_commands 54 equal; 0 unsettled, 0 differed**, on the final SQL (2027-01-01 12:50), no memory refusal. The run before the fixes above gave the same counts, with one answer retried once after a memory refusal.

**Timings** (live, `group_by` tool, median of 5 after a warm-up, the same call on both sides, index and ClickHouse
calls interleaved): ms. Final SQL, 2027-01-01 13:00–13:06, with the machine loaded by other sessions (load
average 6.5–20; the index itself 40–80 % slower than in the first table); 135 ClickHouse runs timed, none refused:

| Section | 1 d index | 1 d ClickHouse | 7 d index | 7 d ClickHouse | 30 d index | 30 d ClickHouse |
|---|---|---|---|---|---|---|
| default (cost, cache, latency, quality) | 636 | 1,476 | 697 | 1,678 | 592 | 1,633 |
| cost | 559 | 1,325 | 531 | 1,380 | 813 | 1,650 |
| subagents | 563 | 1,402 | 524 | 1,443 | 868 | 1,677 |
| cache | 574 | 1,382 | 664 | 1,566 | 955 | 2,085 |
| latency | 598 | 1,390 | 535 | 1,437 | 756 | 1,580 |
| quality | 1,270 | 1,708 | 637 | 1,452 | 571 | 1,482 |
| tools | 562 | 1,323 | 681 | 1,443 | 573 | 1,508 |
| skills | 603 | 1,411 | 1,096 | 1,870 | 568 | 1,516 |
| bash_commands | 662 | 1,600 | 696 | 1,756 | 644 | 1,941 |

The first measurement, before the analysis fix (above), at lower load: 150 ClickHouse runs timed, 15 refused for
memory and run again (pauses not timed):

| Section | 1 d index | 1 d ClickHouse | 7 d index | 7 d ClickHouse | 30 d index | 30 d ClickHouse |
|---|---|---|---|---|---|---|
| default (cost, cache, latency, quality) | 550 | 1,159 | 414 | 1,235 | 376 | 1,278 |
| cost | 580 | 1,047 | 451 | 1,094 | 377 | 1,166 |
| subagents | 554 | 1,141 | 405 | 1,189 | 384 | 1,257 |
| cache | 594 | 1,137 | 375 | 1,162 | 367 | 1,253 |
| latency | 560 | 1,113 | 366 | 1,152 | 401 | 1,188 |
| quality | 711 | 1,061 | 374 | 1,116 | 375 | 1,177 |
| tools | 634 | 1,085 | 364 | 1,090 | 370 | 1,153 |
| skills | 661 | 1,121 | 382 | 1,135 | 383 | 1,247 |
| bash_commands | 434 | 1,302 | 342 | 1,374 | 376 | 1,516 |

The two tables are at different loads; the fix's own effect is the interleaved old/new measurement above (16–20 %
at 30 days). ClickHouse is 1.3–3.0 times slower than the index in the final table (1.5–4.0 in the first): every
call reads every record of the tools (≈ 213k live, 0.45M rows read with the owners pass) and computes every
fact per record, so the window hardly changes it; a fixed ≈ 0.3 s of it is still query analysis.

**Tests.** Unit: `backends.test.ts` (part routing: serve only when every asked part is on clickhouse, fallback
counted per part, shadow per part, a property over every flag mix and ClickHouse outcome), `parity.test.ts` (part
projection, verdicts, cost tolerance, `HIST_BOUNDS`, `bucketFromBounds` property), `settings.test.ts` (nine
live settings, `configuredBackend`, parts = core + sections), `screens.test.ts` (a select per part). Int: the new
suite above and the listed suites (gate output below).

**Gates** (2027-01-01, final tree): `pnpm lint` (`oxlint && eslint .`) exit 0; `pnpm typecheck` exit 0;
`pnpm schemas --check` exit 0; `pnpm test`: 84 files, 972 tests passed (42 s); int (`parity/`, `telemetry-sql`,
`clickhouse`, `ui-live`, `settings-ui`): 8 files, 46 tests passed, 436 s, exit 0. The run before it had the same
result except `clickhouse.int.test.ts`, whose Compose `up` could not bind its chosen host port ("address already
in use", a free-port race with other sessions); alone it passed 10 of 10, and the whole gate above.

**Deviations from the plan.**
- One query per call, not per section (above).
- A `core` flag besides the eight section flags.
- No `v_*` view and no migration: the cells are built per query.
- Outside M8's code: M6's test states `fitHead`'s cut of records bigger than the cap (`shownOf`, `cap.ts`
  exports `SHRINK_STEPS`), and `attribution.test.ts`'s tie order is fixed (above); no product code outside M8 changed.

**Pending / not verified.**
- ClickHouse is slower than the warm index on today's data (1.3–2.1 s against 0.52–1.27 s under load, 1.0–1.5 s against 0.34–0.71 s before the analysis fix at lower load; tables above; whole-table pass per call); the gain is in not folding index objects,
  not speed at this size. Not tuned further: the pass computes every fact per record, whichever sections are asked.
- The live server's memory headroom (≈ 270 MiB over its idle resident set) is the stack's config, not M8's.

**Deploy (owner).** Merge, restart devstationd. Nothing to apply (no migration). Every part starts on `index`.
Set the parts to `shadow` (all nine, or one section with `core`), use it for a day, check `doctor` (`read_backends`,
one line per part: differed 0) and `parity.log`, then set `core` and the sections to `clickhouse`. A section set to
`clickhouse` serves only together with `core` and the other asked sections. Rollback: back to `index` (live).

## Fix: ClickHouse memory (2027-01-01, branch `fix/clickhouse-memory`)

The live parity sweep (branch `feat/live-parity`) failed read calls with code 241 (the server's total memory cap,
768 MiB in a 1 GiB container). The writer could not read `system.*`, so what held the memory was not measured.

**How measured.** Live: SELECTs only, as the writer with `readonly=1`, and the container's cgroup files
(`memory.stat`). Throwaway: the pinned image (26.8.82.12) under the rendered config in a 1 GiB container, the
live-sized fixture (`synthetic.ts`, 14 days at the live rate) plus a Claude session of 112k-171k records on traces
of its own (live's largest: 107,627), 352k-446k records in all (live 221k), read through `ChQueries` as the
daemon does. Server state from `system.metrics`, `asynchronous_metrics`, `merges`, `jemalloc_bins` and
`query_log` (as an extra user on the throwaway only). Note: `X-ClickHouse-Summary`'s `memory_usage` is the memory
at the end of the query, not its peak (a page reported 27.5 MiB there and 148 MiB in `query_log`), so the sweep's
36-119 MiB figures understate the peaks.

**What held the memory** (measured):
- **Merges and inserts.** Each column written keeps a buffer of one compress block (1 MiB by default), and a
  horizontal merge writes all ~45 columns at once: one merge of small `otel_logs` parts took 223-257 MiB with or
  without any index (after a restart, 191 live allocations of 1.25 MiB, 239 MiB, were merge buffers), and up to 8
  ran at once (pool 4, ratio 2): the merges' tracker reached 520-670 MiB, and merges alone took the throwaway to
  241. A 100-row insert (the collector's size) took 63 MiB. The daemon's view of this is the memory "between
  queries".
- **The text index tokens cache** (new in 26.x, 512 MiB by default, filled by `TraceId IN` lookups through
  migration 001's text indexes): 123 MiB after one sweep, not evicted. Dropping it freed 98 MiB of tracked memory.
- **jemalloc fragmentation.** At idle after a sweep: 311 MiB allocated, 616 MiB resident (8 per-CPU arenas),
  cgroup anon 480 MiB. 26.x checks allocations against the cgroup's resident memory too (plus a reserve for
  growth), and refused them at "current RSS 760 MiB" while the tracker said 528-604 MiB.
- **The read queries' own peaks** (`query_log`): the fold of the large session (summary and each turns page)
  446 MiB median with parallel output formatting (64 MiB chunks for its 95 MB result), 227-310 MiB without; a
  timeline or raw page 140-160 MiB either way (each page reads ~2.4M rows: the session's CTEs are evaluated per
  page, read-path SQL not changed here).
- Not it: mark, index mark, primary index, uncompressed, query and page caches (< 1 MiB or 0), the query condition
  cache (0.3-0.7 MiB). The binary's 387 MiB of code is file-backed; `docker stats` counts some of it (active
  file pages), the server's checks do not. Live cgroup at idle: anon 322 MiB, kernel 42 MiB, active file 62 MiB
  (`docker stats` 510 MiB), `memory.peak` 1013 MiB, no OOM kill.

**The change** (config only, plus one read setting):
- `clickhouse.ts` server config: the three text index caches and the query condition cache at 16 MiB each;
  `merge_tree` `max_compress_block_size` 128 KiB and vertical merges at every size
  (`vertical_merge_algorithm_min_rows_to_activate` 1): one merge 37-40 MiB, a 100-row insert 20-22 MiB, about 8 %
  more compressed bytes (new parts only; old days keep their blocks); `merges_mutations_memory_usage_soft_limit`
  256 MiB. A concurrency ratio of 1 (4 merges) was tried and dropped: the pool thresholds of 4 count free slots,
  and with 4 slots a running merge holds back large merges and mutations.
- `max_server_memory_usage` 768 MiB to 1.5 GiB and the container's `mem_limit` 1 GiB to 2 GiB (`compose.ts`):
  with the caps alone, a second fold next to the paging still failed (below). The per-query cap stays 512 MiB.
- `ch-read.ts`: `output_format_parallel_formatting=0` on every read. Idle server, caps at 768 MiB: the fold failed
  3 of 3 with parallel formatting and passed 3 of 3 without (256-277 MiB); pages unchanged.
- The writer may SELECT `system.metrics`, `asynchronous_metrics`, `merges`, `parts` and `query_log`, for diagnosis
  (agent_ro still none; its lockdown tests unchanged). No `doctor` detail: the check lives in `ingest/src/module.ts`,
  left alone as asked.

**Before and after** (throwaway, restarted before each run, the same workload: summary with all sections, turns,
timeline and raw pages of the large session, 2 search loops following pages over 14 days, a collector-sized insert
every 2 s; tracked memory sampled every 250 ms; later runs on more data):

| run | calls | 241 errors | fold p50 / max | page p50 / max | insert p50 | merges peak | tracked peak / median |
|---|---|---|---|---|---|---|---|
| before: 1 GiB / 768 MiB, old config and reader (126k session) | 5,065 | 45 (turns stopped at 10 pages, raw at 20) | 446 / 482 | 140 / 152 | 48 | 423 | 753 / 417 |
| caps, 768 MiB (133k) | 12,489 | 0 | 227 / 340 | 143 / 158 | 22.5 | 47 | 552 / 309 |
| caps, 768 MiB, one more fold loop (150k) | 6,007 | 33 | 269 / 364 | 144 / 162 | 23.7 | 93 | 767 / 425 |
| caps, 2 GiB / 1.5 GiB, one more fold loop (158k) | 6,545 | 0 | 288 / 391 | 147 / 157 | 22.5 | 75 | 857 / 471 |

(MiB; turns 30 pages, timeline and raw 100 pages (40 in the last two).) Headroom at the sampled peak: 15 MiB
before, 216 MiB with the caps at 768 MiB (none with a second fold), 679 MiB at 1.5 GiB. Idle tracked memory
after a sweep: 344 MiB before, 215 MiB after. A run following every page (turns 42, then timeline and raw) at
1.5 GiB on the 171k-record session had no 241 but stopped on query time: 10 pages passed the 20 s limit while the
int tests ran on the same VM (pages read the whole session each time; not memory).

**Tests.** `ingest/test/clickhouse.test.ts` pins the caches, merge settings, caps and the writer's grants;
`read-path/test/ch-read.test.ts` the formatting setting; `ingest/test/clickhouse.int.test.ts` the 2 GiB
container. New `daemon/test/clickhouse-memory.int.test.ts` (throwaway, live-sized fixture, reads as the writer
through the new grants): a 100-row insert under 40 MiB (19.5), merges of small parts under 96 MiB each (39.5) and
under the soft limit plus one together, the large session's views and pages with searches running, no error, the
tokens cache at most 16 MiB. Before the fix its setup failed with 241.

**Gates** (2027-01-01, on the branch): `pnpm lint` (oxlint and eslint) clean; `pnpm typecheck` clean; `pnpm schemas
--check` clean; `pnpm test` 84 files, 965 tests passed; int: `parity.int.test.ts`, `clickhouse-memory.int.test.ts`,
ClickHouse M1, M2, M3 and recreate, `telemetry-sql.int.test.ts`, 7 files, 55 of 56 tests passed (700 s): the one
failure was the token_spend property's input-coverage check (28 of 154 generated inputs hit data, it wants a
fifth; it counts the index's answers, every comparison was equal); `parity.int.test.ts` rerun alone: 8 of 8 (151 s).

**Deploy (owner).** Merge, restart devstationd, `devstation up` (the rendered config differs, so ClickHouse is
recreated at 2 GiB; data stays in the volume). Then as the writer with `readonly=1`: `SELECT metric, value FROM
system.metrics WHERE metric IN ('MemoryTracking', 'MergesMutationsMemoryTracking', 'TextIndexTokensCacheBytes')`
(idle tracked expected about 200-300 MiB, tokens at most 16 MiB), `SELECT count(), max(memory_usage) FROM
system.merges`, and the read tools' peaks from `system.query_log` (`memory_usage` is the peak). Rerun `devstation
clickhouse parity --tools telemetry_get` (branch `feat/live-parity`): expected 0 errored and 0 retried.

**Lead's gate on the rebased branch (2027-01-01).** lint, typecheck, schemas exit 0; `pnpm test` 85 files, 998 passed;
int 14 files, 92 of 93 passed. The one failure was `insights.int.test.ts`'s coverage check: the random windows and
filters never reached a part, so its count was 0. It happened twice: `skills` at 0, then `bash` at 0. The check
reads only the index's answers, and every comparison was equal. Fix (test only): coverage is now pooled over both
properties and asserted in a last test. The second property asks for every section over everything, grouped each
way. The file then passed 3 runs of 3 (7 of 7 tests each).

## ClickHouse M9: `agent_outcomes` on ClickHouse, subagent runs, rejections, context overhead, routing lines (2027-01-01, branch `feat/clickhouse-m9`)

Plan: `docs/plans/clickhouse.md` §3 (the `agent_outcomes` row), §5 (the item-4 views) and milestone M9. Follows
M8; no migration, no view.

**agent_outcomes on ClickHouse** behind `read_path.backend.agent_outcomes` (`index` default | `clickhouse` |
`shadow`, live, a Settings select; its own `doctor` `read_backends` line and counters). The answer is the index's
own code over ClickHouse's data:
- `outcomes-query.ts agentOutcomes` (PR identity across spellings, attribution, rows, totals, the window split,
  paging) now reads an `OutcomeSources` (links, PR check, a session's attribution turns, the sessions in the
  window). The index's (`indexOutcomeSources`) are the store objects, as before (the outcomes and attribution
  tests unchanged and green). ClickHouse's (`ch-outcomes.ts`): `session_links` rows rebuilt into the checker's
  session objects (times through `toUnixTimestamp64Milli`, exact: the checker writes `toISOString()`), the PR
  check from `pr_outcomes FINAL` through the link row's `pr_repo_key`, and one SQL pass summing every session's
  turns over its life from M8's fact columns (`pickFacts`: only what the turn fold reads: first record, token-row
  nano-dollars and count, turn spans and their nano-dollars), with the session's repo (least tag, else location,
  M8's rule). TypeScript rebuilds each session's `TurnStat`s and runs the index's `attributionTurns` (Codex turn
  spans and the `(none)` unit split as `turnTokens` splits them) and `attribute`.
- So the plan's "turns ASOF JOIN `session_links`" is the index's `attribute()` in TypeScript (its tie order by
  target included; live: 219 links, ≈ 1,100 turns), and the PR is joined through `pr_repo_key` (the PR the checker
  stored under that link's spelling) instead of `repo_alias`: exact per PR, where `repo_alias` is per repo.
- Routing: `Queries.outcomes` pins the window (default 7 days) and calls `router.run("agent_outcomes", …)`;
  ClickHouse failing falls back to the index (counted). Shadow: cost fields within 1e-6 relative, `hours_open`
  within one 0.01 step (an open PR counts to now, which moves between the two calls), all else exact; a
  difference is unsettled when the window ends within `SETTLE_MS` or a session behind the answer (linked, or
  overlapping the window) was seen within it (`Queries.outcomesLatest`, read only when the answers differ: a PR's
  cost is its linked sessions' whole lives, so an active linked session moves it in any window).
- In `SWEEP_TOOLS` with its own cases (last in the plan, so the other tools' plans for a seed are unchanged):
  every window; on 30 and 7 days each tool, each repo the links and checks name (as spelled, and bare names), a
  list, one matching nothing, each state, a seeded field subset and all fields, limits 1 and 5, and tool with repo
  and state (52 cases live); the runner follows every page (offsets, shared).
- Live: the outcome turns pass reads ≈ 1.0M rows (logs, spans and the keys pass), 1.1–1.3 s, 108–117 MB peak.

**Item 4: ClickHouse only** (`ch-subagents.ts`). The index has no per-run, per-decision or first-request data, so:
- `agent_insights` sections `subagent_runs`, `rejections`, `context_overhead` (overall only) and
  `telemetry_get view=subagents` are served by ClickHouse whenever it is enabled, whatever the flags
  (`ReadBackends.runClickHouse`: timed and counted under the call's parts, core plus the index sections asked, or
  `telemetry_get`; no shadow, no index fallback). The index sections asked in the same call come from ClickHouse
  too (M8's parity covers them). No flags of their own: there is nothing to shadow against.
- ClickHouse off, absent or failing: a 400 naming the sections (or the view) and what to do ("enable ClickHouse
  (clickhouse.enabled in config.json, then devstation up) or ask without them"; for the view, or the summary's
  `subagents` section). Chosen over an empty section, which would read as "no runs" or "no rejections".
- Definitions, checked on the live data first (read-only SELECTs, counts only):
  - `subagent_completed` carries the subagent's own `agent_id` (224 of 224 completions match a run with its own
    `agent:*` requests), so no nearest-end join. A run is one `agent_id` of a Claude session; its type is the
    completion's `agent_type`, else the last segment of its `agent:*` query source (equal in 216 of 224; the rest
    are `agent:custom` with a named type).
  - Side queries carry `agent_id` too (`agent_summary` 4,702 requests, `web_fetch_apply`, `web_search_tool`,
    `compact`): a run's cost and requests count them; its prompt tokens are its first `agent:*` request's (input +
    cache read + cache write), not its first request's. Main-thread requests (`repl_main_thread`, and `sdk`
    twice) never carry `agent_id`.
  - Rejections: `tool_decision` with decision reject, rejected, deny, denied or abort, both agents. A hook
    rejection's rule is the nearest `hook_execution_complete` with `hook_event` `PreToolUse` and `num_blocking` > 0
    of the same session and subagent at most 10 s before (ASOF LEFT JOIN); live all 42 matched one, 0–17 ms
    before. The plan's sketch had neither the agent nor the bound. A Bash rule's command is the decision's own
    `tool_parameters` (on 12,374 of 17,081 decisions), classified in TypeScript as `bash_commands` does; otherwise
    `(not reported)`.
  - Context overhead: a context is a run or a session's main thread; its overhead is its first request's cached
    prefix (cache read + cache write), for contexts whose first request is in the window; by UTC day and kind
    (`main`, `subagent:<type>`), oldest first, the newest 120 rows; plus `contexts`, `p50_tokens`, `p90_tokens`.
  - Quantiles are nearest rank (as the turn-cost percentiles).
- SQL: one pass over Claude's logs (`FINAL`, `PREWHERE tool`) grouped by session and agent gives every context
  (runs and main threads) over the sessions' lives (live: 144k rows read, 0.42–0.49 s, 67 MB); one over the
  window's decisions with the ASOF JOIN to blocking hooks (30 d: 288k rows, 0.47–0.55 s, 64 MB); worktree and repo
  filters by M8's tags and location, joined after the aggregation. `view=subagents`: the session's runs in
  (start, agent id) order, a keyset cursor `{t, a}`, at most 50 a page, cut to the cap; a run's `pr` is
  agent_outcomes' target of its parent turn (the session's links and outcome turns, `attribute`).
- Turn fields `subagent_cost_usd` and `subagent_runs` on `TurnRow` (summary top turns) and `TurnListItem` (turns
  view), ClickHouse backend only: summed from the records M6's fold already reads (token rows with an `agent_id`,
  nano-dollars; distinct agent ids), absent when the index serves. Shadow's `telemetry_get` comparison leaves them
  out (`parity-get.ts`), and compares a turns page on the turns both returned when ClickHouse's (bigger by these
  fields) is the shorter and says there is more.

**Routing lines.** Each of the seven tool descriptions ends with one line naming the tool for the neighbouring
questions (`Cost totals → token_spend; …`). Measured before M9 (UTF-8 bytes of the seven descriptions): 3,001 (list
224, get 403, search 537, spend 118, insights 651, outcomes 696, sql 372). The plan's ratchet, "today's total plus
the telemetry_sql budget", was written before `telemetry_sql` existed; today's total already holds it, so
the budget is at most 3,001. After M9: 2,829 (list 312, get 413, search 414, spend 187, insights 544, outcomes
529, sql 430): the longer descriptions were tightened to make room. `descriptions.test.ts` pins 2,829, the reached
total (lead's review: a ratchet holds the state reached, not the old ceiling).

**Harness and fixtures.**
- `outcomes.int.test.ts`: generated archives (M5's generator, now also returning its session refs) with
  generated outcome objects (`outcome-arbs.ts`: links of some sessions before, at and days after their records,
  two in one millisecond, with and without repo or branch, PR numbers 1–4 under `acme/alpha`, `Acme/Alpha`,
  `old-org/alpha` and `acme/beta`, PRs the checker never reached, every state, CI unknown), loaded into the index
  store and through M2's dimension writer into ClickHouse; generated windows, tool, repo filters (names, bare
  names, other spellings, lists), states, fields, limits and caps; every page compared with the shadow
  tolerances. The run asserts rows with cost, paging, and all three parts of the window split. 40 runs clean
  (58 s); 5 runs once failed only the reach guard (no costed row in 5 small archives), not a parity check.
- `subagents.int.test.ts`: a hand-written fixture (two Claude sessions, one Codex; runs completed, errored and
  unfinished, a side query before a run's first request, the same agent id in two sessions, hook rejections
  matched, too far and of another subagent, config rejections of Bash and Edit, a Codex denial, a PR link) against
  hand-computed values for every field of the three sections (whole window, a window holding one run's start,
  repo, worktree, session and tool filters, the hook found at the window's edge), view=subagents (every field of
  three runs, the PR of the parent turn, none for Codex, unknown session, bad cursor), the turn fields (summary and
  turns), shadow's comparison leaving them out, the 400s with ClickHouse off, and the minimum cap. Property:
  view=subagents paging (0–70 runs, start ties, caps 2,000 B to 64 KiB) returns each run once, in order, every page
  under the cap; 25 runs clean. All 8 fixture tests passed on their first run.

**Live check** (read-only: SELECTs as the writer with `readonly=1`, the index over the live store; counts,
verdicts and timings only; 2027-01-01 14:25–14:35):
- `subagent_runs` since 2026-12-01: 208 runs in 10 types = 208 distinct (session, agent_id) = 208 distinct
  agent ids; completed 199 = 199 distinct completions; failed 0; 18,918 requests and $952.37 = the SQL sums of
  requests with an `agent_id`.
- `rejections`: 257 in 16 rows = 257 rejected decisions (config 215, hook 42 = 42 hook-source decisions, all 42
  with a hook rule).
- `context_overhead`: 224 contexts = 16 main-thread sessions + 208 subagent contexts; p50 54,135, p90 74,567
  tokens; 28 day × kind rows.
- `view=subagents`, the three sessions with most runs: run_count 116, 34, 25 = their distinct agent ids; every
  page at 8 KiB (6, 2, 2 pages) returned each run once; 106, 0 and 25 runs have a PR.
- Turn fields over every turns page of the same sessions (570, 172, 179 turns): Σ `subagent_cost_usd` $446.9801,
  $334.3223, $84.6153 = the SQL sums of their subagent requests' cost; Σ `subagent_runs` 745, 112, 216 against
  735, 112, 215 (turn, agent) pairs among their requests (a turn also counts an agent whose only records there
  are tool results or its completion).
- agent_outcomes on 1, 7, 30 and 60 days (limit 200): 1 d equal; 7, 30, 60 d each differ in `window.cost_usd`
  and `window.no_pr_cost_usd` only, by $0.1379, verdict unsettled: a linked session started 14 days ago was active
  (seen under a minute before; its lifetime cost differs between the stores by $0.1355, the index's fold lagging),
  and its costs go to a branch link. `devstation clickhouse parity --tools agent_outcomes` (seed 1, rerun from the start after a power loss, 16:03–16:07 local): 52 cases, **50 equal, 2 unsettled, 0 differed, 0 errored**, 0 retried, 107 pages a side; the two unsettled are the windows ending at the run's start (1 h and 24 h), differing in the window split only. p50 index 812 ms, ClickHouse 1,159 ms (p95 3,164 and 7,230) under the same load.
- Medians of 5, interleaved, while other sessions loaded the machine (load average 28 rising to 112 over the run): agent_outcomes 7 d index 203 ms,
  ClickHouse 1,218 ms; 30 d 237 and 1,292 ms. agent_insights 7 d (group by tool): `cost` alone 2,102 ms,
  `subagent_runs` 2,443, `rejections` 2,229, `context_overhead` 2,499; all three over 30 d 2,995.
  `telemetry_get` top session: view=subagents 1,486 ms, turns (ClickHouse, with the new fields) 3,453.

**Tests.** Unit: `descriptions.test.ts` (the ratchet; each description ends with a routing line),
`backends.test.ts` (`runClickHouse`: served whatever the flags, counted per part, refused when off or absent,
failure and timeout refused and counted, input errors pass), `parity.test.ts` (agent_outcomes tolerances and
verdicts), `parity-sweep.test.ts` (outcome cases, plan order, runner paging and the lazy settle time).

**Gates** (2027-01-01, final tree, rerun after the power loss): `pnpm lint` (`oxlint && eslint .`) exit 0, no warnings; `pnpm typecheck` exit 0; `pnpm schemas --check` exit 0; `pnpm test`: 86 files, 1,008 tests passed (75 s); int (`parity/` with the two new files, `telemetry-sql`, `clickhouse`, `ui-live`, `settings-ui`, `ui`): 11 files, 68 tests passed, 638 s, exit 0. (The first unit run before the power loss had one timeout in `worktrees/test/sqs-module.test.ts` under load; alone it passed, and the gate above.)

**Deviations from the plan.**
- agent_outcomes: attribution in TypeScript (the index's `attribute`), not an SQL ASOF JOIN; PRs joined through
  `session_links.pr_repo_key`, not `repo_alias`.
- The item-4 answers are ClickHouse-only and refuse when it is off (no index answer, no flag); no
  `v_subagent_runs` view or migration.
- The turn subagent fields are ClickHouse-backend only (absent from the index's answers).
- The SQL sketches' definitions changed where the data said so (above): prompt tokens from the first `agent:*`
  request, the hook join by agent and within 10 s, `sdk` main threads, Codex decisions counted.
- The description ratchet pins the total M9 reached (2,829; before M9 3,001, which already included `telemetry_sql`).

**Pending / not verified.**
- A PR linked under two spellings whose check objects differ: the index takes the object of the first link's
  spelling, ClickHouse the newest check per PR (`pr_outcomes` is one row per PR). The checker writes one object to
  every spelling, so they agree unless a write was partial; not generated by the harness.
- Timings were taken under heavy load from other sessions; ClickHouse is slower than the warm index here too
  (agent_outcomes 1.2–1.3 s against ≈ 0.2 s), as M5–M8 found at today's size.
- The `none` turn's and long turns' costs grow while a session runs, so agent_outcomes parity on live data is
  unsettled whenever a linked session is active (above).

**Deploy (owner).** Merge, restart devstationd. Nothing to apply (no migration). `agent_outcomes` starts on
`index`; set it to `shadow`, check `doctor` (`read_backends`: differed 0) and `parity.log` for a day, then
`clickhouse`. The new sections and view=subagents work as soon as ClickHouse is enabled (it is, live). Rollback:
`agent_outcomes` back to `index` (live); the new sections have no index answer.

## Cutover: every read tool on ClickHouse (2027-01-02 UTC)

Live `read_path.backend`: every flag is `clickhouse`. That covers `telemetry_list`, `token_spend`, `telemetry_get`,
`telemetry_search`, `agent_outcomes` and all nine `agent_insights.<part>`. The evidence, in the order the switches
were made:

- **Memory fix deployed first.** The ClickHouse container went to 2 GiB with a 1.5 GiB server cap, and idle tracked
  memory was 269 MiB. Recreating the container kept the data: 156,565 log rows and 98,483 spans, with continuous
  days. `token_spend` for 12-30 to 12-31 still gave $334.79 over 5,759 requests.
- **`telemetry_get` and `telemetry_search`.** The live sweep (`devstation clickhouse parity --tools
  telemetry_get,telemetry_search`, seed 1) ran 195 cases with 0 differed, 0 errored and 0 retried. Get had 143
  equal and 2 capped; search had 46 equal and 4 capped. Capped means the sweep's 400-page follow limit. The large
  session folds that failed with code 241 before the fix passed.
  - get p50/p95: index 9/341 ms, ClickHouse 132/2,630 ms.
  - search p50/p95: index 42.9/121.3 s, ClickHouse 1.5/55.5 s.
- **`agent_insights`.** Five settled calls in shadow after the fix compared every part: 4 or 5 equal per part,
  0 differed. This adds to M8's live parity of 90 of 90. p50: index 117 ms, ClickHouse 1.3 s.
- **`agent_outcomes`.** Shadow made 6 comparisons: 5 equal, 1 unsettled (a window ending now, with this session
  active) and 0 differed. This adds to M9's sweep of 50 equal, 2 unsettled and 0 differed. p50: index 296 ms,
  ClickHouse 622 ms.

**M10 clock.** M10 retires the index after 14 clean days with every flag on ClickHouse. That makes 2027-01-16 the
earliest date, if nothing regresses. The index keeps running until then, and a flag can go back to `index` or
`shadow` live.

**Follow-ups found on the way**
- Paging a large session on ClickHouse re-reads the whole session for each page. The sweep's followed timeline and
  raw cases took 140-193 s for 400 pages, against the index's 10-18 s. Keyset pages could read from the cursor's
  position onward.
- The shadow counters in `doctor` reset when the daemon restarts, as before.
- `doctor`'s `gh_auth` check failed once right after the reboot, while `gh auth status` passed from a shell. This is
  likely the keychain at boot; re-check it.
