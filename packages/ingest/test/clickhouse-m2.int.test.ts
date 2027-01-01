/**
 * ClickHouse M2 against a real, throwaway stack (docs/plans/clickhouse.md M2): migration 002 over a
 * v1 database with rows (and 003 after it), exporter parity (the rebuild's rows equal what the real
 * clickhouse exporter of the pinned collector-contrib inserts for the same records, both in a bare
 * container and in the stack's own collector since M3), idempotent rebuild, live and replay rows
 * collapsing, and the dimension tables. Free ports, a unique Compose project, torn down after.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { stringify } from "yaml";
import { AGENT_IDENTITY_ATTRS, IMAGES, prOutcomeKey, sessionLinksKey, type IngestModule, type PrOutcome, type SessionLinks } from "@devstation/contracts";
import { MIGRATIONS_DIR, MIGRATIONS_TABLE, latestVersion, loadMigrations, migrate, schemaVersion } from "../src/ch-migrate.ts";
import { DIM_TABLES, codexPriceRows, locateSessions, outcomeDimRows, refreshOutcomeDims, syncCodexPrices } from "../src/ch-dims.ts";
import { clickhouseRedactProcessor, insertSql, logLine, logRows, spanLine, spanRows } from "../src/ch-rows.ts";
import { RAW_TABLES, rebuildFromArchive } from "../src/ch-replay.ts";
import { CLICKHOUSE, httpChClient, loadClickHouseSecrets, type ChClient } from "../src/clickhouse.ts";
import { collectorConfigObject } from "../src/collector.ts";
import { execFileRunner } from "../src/docker.ts";
import { createIngestModule } from "../src/module.ts";
import { postOtlp } from "../src/otlp-client.ts";
import { inflateStored } from "@devstation/store";
import { freePort, testStack, waitFor, type TestStack } from "./helpers.ts";

let s: TestStack;
let ingest: IngestModule;
let writer: ChClient;
let writerPassword: string;
const parity = { name: "", port: 0 };

const MIGRATIONS = loadMigrations(MIGRATIONS_DIR);
const V1 = MIGRATIONS.filter((m) => m.version === 1);
const TO_V2 = MIGRATIONS.filter((m) => m.version <= 2);

beforeAll(async () => {
  s = await testStack({ clickhouse: { enabled: true } });
  ingest = createIngestModule(s.deps, { project: s.project, home: s.home });
  const status = await ingest.up();
  if (!status.running) throw new Error(`stack not up: ${JSON.stringify(status)}`);
  writerPassword = loadClickHouseSecrets(s.stateDir).writer_password;
  writer = httpChClient({ url: `http://127.0.0.1:${s.config.ports.clickhouse_http}`, user: CLICKHOUSE.users.writer, password: writerPassword, timeoutMs: 120_000 });
  parity.name = `${s.project}-parity`;
  parity.port = await freePort(new Set(Object.values(s.config.ports)));
}, 300_000);

afterAll(async () => {
  // The parity collector first: it is attached to the project's network, which `down` removes.
  if (parity.name !== "") await execFileRunner("docker", ["rm", "-f", parity.name]);
  await s.cleanup();
}, 120_000);

const count = async (table: string, final = false): Promise<number> => Number((await writer.query(`SELECT count() AS n FROM ${table}${final ? " FINAL" : ""}`))[0]?.n);

async function dropOtelTables(): Promise<void> {
  for (const r of await writer.query("SELECT name FROM system.tables WHERE database = 'otel'")) await writer.exec(`DROP TABLE otel.${String(r.name)} SYNC`);
}

// ---------------------------------------------------------------- fixtures (synthetic, no real data)

const sv = (v: string): { stringValue: string } => ({ stringValue: v });
const kv = (key: string, value: unknown): { key: string; value: unknown } => ({ key, value });
const T = BigInt(Date.parse("2026-12-21T18:50:09.123Z")) * 1_000_000n;
const ns = (offsetMs: number, extra = 0n): string => (T + BigInt(offsetMs) * 1_000_000n + extra).toString();
const identity = AGENT_IDENTITY_ATTRS.map((k) => kv(k, sv(`id-${k}`)));

/** What an agent sends (before the collector routes it). */
const AGENT_LOGS = {
  resourceLogs: [
    {
      resource: { attributes: [kv("service.name", sv("claude-code")), kv("service.version", sv("2.1.0")), kv("host.arch", sv("arm64"))] },
      scopeLogs: [
        {
          scope: { name: "com.anthropic.claude_code.events", version: "2.1.0" },
          logRecords: [
            {
              timeUnixNano: ns(0, 7n),
              observedTimeUnixNano: ns(1),
              body: sv("claude_code.api_request"),
              attributes: [
                kv("event.name", sv("api_request")),
                kv("session.id", sv("sess-1")),
                kv("prompt.id", sv("p-1")),
                ...identity,
                kv("cost_usd", { doubleValue: 0.0123456789 }),
                kv("tiny", { doubleValue: 1.5e-7 }),
                kv("huge", { doubleValue: 1e21 }),
                kv("input_tokens", { intValue: "12345" }),
                kv("n", { intValue: 42 }),
                kv("ok", { boolValue: true }),
                kv("7", sv("integer-like key")),
                kv("list", { arrayValue: { values: [sv("<a&b> \u2028\u2029 é \b\f\u0001\u007f"), { intValue: "1" }, { doubleValue: 2.5 }, { boolValue: false }, { kvlistValue: { values: [kv("z", sv("1")), kv("a", sv("2"))] } }] } }),
                kv("Zed", sv("upper case sorts first")),
                kv("unicode", sv("héllo → 世界 \u2028 \"q\" \\ \n")),
                kv("event.timestamp", sv("2026-12-21T18:50:09.123Z")),
              ],
              traceId: "0AF7651916CD43DD8448EB211C80319C",
              spanId: "00F067AA0BA902B7",
              flags: 1,
            },
            { timeUnixNano: ns(5), severityNumber: 9, severityText: "INFO", body: sv("claude_code.tool_result"), attributes: [kv("event.name", sv("tool_result")), kv("session.id", sv("sess-1")), kv("tool_name", sv("Bash")), kv("tool_parameters", sv('{"full_command":"git status"}'))] },
          ],
        },
      ],
    },
    {
      resource: { attributes: [kv("service.name", sv("codex_cli_rs")), ...identity] },
      scopeLogs: [
        {
          scope: { name: "codex_otel", attributes: [kv("organization.id", sv("org")), kv("scope.attr", sv("kept"))] },
          logRecords: [
            // No timeUnixNano: the exporter uses the observed time. A session only in thread_id.
            { observedTimeUnixNano: ns(10), eventName: "codex.sse_event", body: { kvlistValue: { values: [kv("b", sv("2")), kv("a", { intValue: "1" })] } }, attributes: [kv("event.name", sv("codex.sse_event")), kv("event.kind", sv("response.completed")), kv("thread_id", sv("thread-9")), kv("turn_id", sv("turn-3"))] },
            { timeUnixNano: ns(11), body: sv("codex.user_prompt"), attributes: [kv("event.name", sv("codex.user_prompt")), kv("conversation.id", sv("conv-2")), kv("prompt", sv("hello"))] },
          ],
        },
      ],
    },
  ],
};

const AGENT_SPANS = {
  resourceSpans: [
    {
      resource: { attributes: [kv("service.name", sv("claude-code")), ...identity] },
      scopeSpans: [
        {
          scope: { name: "com.anthropic.claude_code.tracing", version: "2.1.0" },
          spans: [
            {
              traceId: "5B8EFFF798038103D269B633813FC60C",
              spanId: "EEE19B7EC3C1B174",
              parentSpanId: "EEE19B7EC3C1B173",
              traceState: "vendor=1",
              name: "claude_code.llm_request",
              kind: 3,
              startTimeUnixNano: ns(0),
              endTimeUnixNano: ns(1500, 11n),
              attributes: [kv("session.id", sv("sess-1")), kv("dup", sv("first")), kv("dup", sv("second")), kv("user.email", sv("e")), kv("arr", { arrayValue: { values: [{ intValue: "1" }, { intValue: "2" }] } })],
              events: [{ timeUnixNano: ns(100), name: "retry", attributes: [kv("attempt", { intValue: "2" }), kv("user.id", sv("u"))] }],
              links: [{ traceId: "5b8efff798038103d269b633813fc60d", spanId: "eee19b7ec3c1b175", traceState: "", attributes: [kv("k", sv("v"))] }],
              status: { code: 2, message: "overloaded" },
            },
            {
              traceId: "5b8efff798038103d269b633813fc60c",
              spanId: "aaa19b7ec3c1b174",
              name: "claude_code.tool",
              kind: 1,
              startTimeUnixNano: ns(2000),
              endTimeUnixNano: ns(2100),
              // More than 12 attributes with repeated keys: Go's sort (not stable) orders the repeats.
              attributes: ["k3", "k1", "k2", "k1", "k0", "k2", "k3", "k1", "k0", "k2", "k1", "k3", "k0", "k2", "k1", "k3", "k2", "k0", "k1", "k2"].map((k, i) => kv(k, sv(`v${i}`))),
              status: {},
            },
          ],
        },
      ],
    },
    {
      resource: { attributes: [kv("service.name", sv("codex_cli_rs"))] },
      scopeSpans: [
        {
          scope: { name: "codex_otel" },
          spans: [
            {
              traceId: "6b8efff798038103d269b633813fc60c",
              spanId: "fee19b7ec3c1b174",
              name: "session_task.turn",
              kind: 1,
              startTimeUnixNano: ns(3000),
              endTimeUnixNano: ns(9000),
              attributes: [kv("thread_id", sv("thread-9")), kv("turn.id", sv("turn-3")), kv("codex.turn.token_usage.input_tokens", { intValue: "300000" }), kv("codex.turn.token_usage.cached_input_tokens", { intValue: "1000" })],
            },
          ],
        },
      ],
    },
  ],
};
const N_LOGS = 4;
const N_SPANS = 3;

/** Every inserted column, some MATERIALIZED ones, and the hash (as text: a UInt64 does not fit a JS number). */
const LOG_SELECT = "SELECT *, tool, session_id, event_kind, turn_id, toString(rec_hash) AS rec_hash, mapKeys(ResourceAttributes) AS kr, mapKeys(LogAttributes) AS kl FROM otel.otel_logs ORDER BY Timestamp, Body";
const SPAN_SELECT = "SELECT *, tool, session_id, turn_input_tokens, toString(rec_hash) AS rec_hash FROM otel.otel_traces ORDER BY Timestamp, SpanId";
const rowsOf = async (sql: string): Promise<Record<string, unknown>[]> => writer.query(sql);

function parityCollectorConfig(): string {
  const processors = collectorConfigObject(s.config).processors as Record<string, unknown>;
  const exporter = {
    endpoint: `tcp://${CLICKHOUSE.service}:9000?dial_timeout=10s`,
    database: CLICKHOUSE.database,
    username: CLICKHOUSE.users.writer,
    password: writerPassword,
    create_schema: false,
    async_insert: false,
    timeout: "30s",
    sending_queue: { enabled: false },
    retry_on_failure: { enabled: false },
  };
  return stringify(
    {
      receivers: { otlp: { protocols: { http: { endpoint: "0.0.0.0:4318" } } } },
      processors: { "transform/route_logs": processors["transform/route_logs"], "transform/route_traces": processors["transform/route_traces"], "transform/ch_redact": clickhouseRedactProcessor() },
      exporters: { clickhouse: exporter },
      service: {
        pipelines: {
          logs: { receivers: ["otlp"], processors: ["transform/route_logs", "transform/ch_redact"], exporters: ["clickhouse"] },
          traces: { receivers: ["otlp"], processors: ["transform/route_traces", "transform/ch_redact"], exporters: ["clickhouse"] },
        },
        telemetry: { logs: { level: "warn" } },
      },
    },
    { lineWidth: 0 },
  );
}

/** The M3 ClickHouse branch, for now in its own container: route, redact, clickhouse exporter (pinned image). */
async function startParityCollector(): Promise<string> {
  const r = await execFileRunner("docker", [
    "run", "-d", "--rm", "--name", parity.name, "--network", `${s.project}_default`, "-p", `127.0.0.1:${parity.port}:4318`,
    "-e", `CFG=${parityCollectorConfig()}`, IMAGES.collector, "--config=env:CFG",
  ]);
  if (r.code !== 0) throw new Error(`parity collector: ${r.stderr}`);
  const url = `http://127.0.0.1:${parity.port}`;
  await waitFor("parity collector", async () => {
    try {
      await postOtlp(url, "logs", { resourceLogs: [] });
      return true;
    } catch {
      return null;
    }
  }, 60_000, 500);
  return url;
}

async function sendToParity(url: string): Promise<void> {
  await postOtlp(url, "logs", AGENT_LOGS, fetch, 30_000);
  await postOtlp(url, "traces", AGENT_SPANS, fetch, 30_000);
}

const agentKeys = async (): Promise<string[]> => (await s.store.list("agent/")).map((o) => `${o.key}\0${o.size}\0${o.lastModified.toISOString()}`);

describe("migration 002", () => {
  it("applies over a v1 database with rows: ReplacingMergeTree, every row kept, the new columns computed, duplicates merged", async () => {
    await dropOtelTables();
    expect(await migrate(writer, V1, new Date())).toMatchObject({ from: 0, to: 1 });
    const logs = [...logRows(AGENT_LOGS)].map(logLine);
    const spans = [...spanRows(AGENT_SPANS)].map(spanLine);
    // Twice: the duplicates a v1 table could hold.
    for (let i = 0; i < 2; i++) {
      await writer.exec(insertSql(RAW_TABLES.logs, logs));
      await writer.exec(insertSql(RAW_TABLES.traces, spans));
    }
    expect(await migrate(writer, TO_V2, new Date())).toMatchObject({ from: 1, to: 2, applied: [2] });
    const engines = await writer.query("SELECT name, engine FROM system.tables WHERE database = 'otel' ORDER BY name");
    expect(engines).toEqual([
      { name: "codex_prices", engine: "MergeTree" },
      { name: "otel_logs", engine: "ReplacingMergeTree" },
      { name: "otel_traces", engine: "ReplacingMergeTree" },
      { name: "pr_outcomes", engine: "ReplacingMergeTree" },
      { name: "repo_alias", engine: "MergeTree" },
      { name: "schema_migrations", engine: "MergeTree" },
      { name: "session_links", engine: "MergeTree" },
      { name: "session_location", engine: "ReplacingMergeTree" },
    ]);
    // The copy is one INSERT … SELECT, and ReplacingMergeTree merges within an inserted block
    // (optimize_on_insert): the v1 duplicates are gone at once.
    expect(await count(RAW_TABLES.logs)).toBe(logs.length);
    expect(await count(RAW_TABLES.logs, true)).toBe(logs.length);
    expect(await count(RAW_TABLES.traces, true)).toBe(spans.length);
    const distinct = await writer.query("SELECT uniqExact(rec_hash) AS h FROM otel.otel_logs");
    expect(Number(distinct[0]?.h)).toBe(logs.length);
    // MATERIALIZED columns are recomputed by the copy: the Codex thread_id fallback of 002.
    expect((await writer.query("SELECT session_id FROM otel.otel_logs WHERE event_kind = 'response.completed' LIMIT 1"))[0]).toEqual({ session_id: "thread-9" });
    await writer.exec("OPTIMIZE TABLE otel.otel_logs FINAL");
    expect(await count(RAW_TABLES.logs)).toBe(logs.length);
    expect(await schemaVersion(writer)).toBe(2);
  }, 120_000);

  it("a fresh database equals one migrated 1 -> 2 -> latest (SHOW CREATE of every table and view)", async () => {
    expect(await migrate(writer, MIGRATIONS, new Date())).toMatchObject({ from: 2, to: latestVersion(MIGRATIONS), applied: MIGRATIONS.filter((m) => m.version > 2).map((m) => m.version) });
    // 003 recreates the raw tables empty: the replay refills them (ch-sync).
    expect(await count(RAW_TABLES.logs)).toBe(0);
    const showAll = async (): Promise<Record<string, string>> => {
      const out: Record<string, string> = {};
      for (const r of await writer.query("SELECT name FROM system.tables WHERE database = 'otel' AND name != 'schema_migrations' ORDER BY name")) {
        out[String(r.name)] = String((await writer.query(`SHOW CREATE TABLE otel.${String(r.name)}`))[0]?.statement);
      }
      return out;
    };
    const migrated = await showAll();
    await dropOtelTables();
    await migrate(writer, MIGRATIONS, new Date());
    expect(await showAll()).toEqual(migrated);
    expect(Object.keys(migrated).some((n) => n.includes("__"))).toBe(false);
    expect((await writer.query(`SELECT version FROM ${MIGRATIONS_TABLE} ORDER BY version`)).map((r) => r.version)).toEqual(MIGRATIONS.map((m) => m.version));
  }, 120_000);
});

describe("exporter parity and the rebuild", () => {
  let exporterLogs: Record<string, unknown>[] = [];
  let exporterSpans: Record<string, unknown>[] = [];
  let stackLogs: Record<string, unknown>[] = [];
  let stackSpans: Record<string, unknown>[] = [];

  it("the fixture reaches the archive, and ClickHouse (M3 dual-write), through the stack's own collector", async () => {
    const otlp = `http://127.0.0.1:${s.config.ports.otlp_http}`;
    await postOtlp(otlp, "logs", AGENT_LOGS, fetch, 30_000);
    await postOtlp(otlp, "traces", AGENT_SPANS, fetch, 30_000);
    /** Records in the archive under a prefix, read as the rebuild reads them. */
    const archived = async (signal: "logs" | "traces"): Promise<number> => {
      let n = 0;
      for (const o of await s.store.list("agent/")) {
        if (!o.key.includes(`/${signal}/`)) continue;
        const json: unknown = JSON.parse(inflateStored((await s.store.get(o.key)) ?? new Uint8Array()).toString("utf8"));
        n += signal === "logs" ? logRows(json).length : spanRows(json).length;
      }
      return n;
    };
    await waitFor("archived records", async () => ((await archived("logs")) >= N_LOGS && (await archived("traces")) >= N_SPANS ? true : null), 90_000);
    expect([await archived("logs"), await archived("traces")]).toEqual([N_LOGS, N_SPANS]);
    // The stack's collector wrote them to ClickHouse as well; nothing of it is still in flight after this.
    await waitFor("dual-written rows", async () => ((await count(RAW_TABLES.logs)) >= N_LOGS && (await count(RAW_TABLES.traces)) >= N_SPANS ? true : null), 90_000, 500);
    stackLogs = await rowsOf(LOG_SELECT);
    stackSpans = await rowsOf(SPAN_SELECT);
    expect([stackLogs.length, stackSpans.length]).toEqual([N_LOGS, N_SPANS]);
  }, 120_000);

  it("the real clickhouse exporter (route, redact, export) inserts the fixture", async () => {
    await writer.exec(`TRUNCATE TABLE ${RAW_TABLES.logs}`);
    await writer.exec(`TRUNCATE TABLE ${RAW_TABLES.traces}`);
    const url = await startParityCollector();
    await sendToParity(url);
    await waitFor("exporter rows", async () => ((await count(RAW_TABLES.logs)) >= N_LOGS && (await count(RAW_TABLES.traces)) >= N_SPANS ? true : null), 60_000, 500);
    exporterLogs = await rowsOf(LOG_SELECT);
    exporterSpans = await rowsOf(SPAN_SELECT);
    expect(exporterLogs).toHaveLength(N_LOGS);
    expect(exporterSpans).toHaveLength(N_SPANS);
  }, 120_000);

  it("the rebuild from the archive inserts exactly the exporter's rows, and never writes the archive", async () => {
    await writer.exec(`TRUNCATE TABLE ${RAW_TABLES.logs}`);
    await writer.exec(`TRUNCATE TABLE ${RAW_TABLES.traces}`);
    const before = await agentKeys();
    const r = await rebuildFromArchive({ store: s.store, client: writer, dryRun: false, from: null, to: null, progressFile: null });
    expect(r).toMatchObject({ rows: { otel_logs: N_LOGS, otel_traces: N_SPANS }, rows_after: { otel_logs: N_LOGS, otel_traces: N_SPANS }, unreadable: 0 });
    expect(await rowsOf(LOG_SELECT)).toEqual(exporterLogs);
    expect(await rowsOf(SPAN_SELECT)).toEqual(exporterSpans);
    // And the stack's own ClickHouse pipeline (filter, redact, time fix, exporter) wrote the same rows.
    expect(stackLogs).toEqual(exporterLogs);
    expect(stackSpans).toEqual(exporterSpans);
    expect(await agentKeys()).toEqual(before);
  }, 120_000);

  it("a re-run changes nothing, and live rows of the same records collapse with the replayed ones", async () => {
    await rebuildFromArchive({ store: s.store, client: writer, dryRun: false, from: null, to: null, progressFile: null });
    expect(await count(RAW_TABLES.logs)).toBe(N_LOGS);
    await sendToParity(`http://127.0.0.1:${parity.port}`);
    await waitFor("live duplicates", async () => ((await count(RAW_TABLES.logs)) >= 2 * N_LOGS ? true : null), 60_000, 500);
    expect(await count(RAW_TABLES.logs, true)).toBe(N_LOGS);
    await rebuildFromArchive({ store: s.store, client: writer, dryRun: false, from: null, to: null, progressFile: null });
    expect(await count(RAW_TABLES.logs)).toBe(N_LOGS);
    expect(await count(RAW_TABLES.traces)).toBe(N_SPANS);
    expect(await rowsOf(LOG_SELECT)).toEqual(exporterLogs);
  }, 120_000);

  it("no identity key is in any row", async () => {
    const keys = `[${AGENT_IDENTITY_ATTRS.map((k) => `'${k}'`).join(", ")}]`;
    const logs = await writer.query(`SELECT count() AS n FROM otel.otel_logs WHERE hasAny(mapKeys(LogAttributes), ${keys}) OR hasAny(mapKeys(ResourceAttributes), ${keys}) OR hasAny(mapKeys(ScopeAttributes), ${keys})`);
    const spans = await writer.query(
      `SELECT count() AS n FROM otel.otel_traces WHERE hasAny(mapKeys(SpanAttributes), ${keys}) OR hasAny(mapKeys(ResourceAttributes), ${keys}) OR arrayExists(m -> hasAny(mapKeys(m), ${keys}), Events.Attributes)`,
    );
    expect([Number(logs[0]?.n), Number(spans[0]?.n)]).toEqual([0, 0]);
  });

  it("property: the real rec_hash is collision-free on distinct records and equal on equal ones", async () => {
    const rec = fc.record({ body: fc.string({ maxLength: 8 }), attr: fc.string({ maxLength: 8 }), offset: fc.integer({ min: 0, max: 3 }) });
    await fc.assert(
      fc.property(fc.array(rec, { minLength: 1, maxLength: 8 }), async (recs) => {
        const req = { resourceLogs: [{ resource: { attributes: [kv("devstation.tool", sv("codex"))] }, scopeLogs: [{ logRecords: recs.map((r) => ({ timeUnixNano: ns(r.offset), body: sv(r.body), attributes: [kv("a", sv(r.attr)), kv("session.id", sv("prop"))] })) }] }] };
        const lines = logRows(req).map(logLine);
        await writer.exec("DELETE FROM otel.otel_logs WHERE session_id = 'prop'");
        await writer.exec(insertSql(RAW_TABLES.logs, lines));
        const [row] = await writer.query("SELECT uniqExact(rec_hash) AS h, count() AS n FROM otel.otel_logs WHERE session_id = 'prop'");
        expect({ h: Number(row?.h), n: Number(row?.n) }).toEqual({ h: new Set(lines).size, n: lines.length });
      }),
      { numRuns: 15 },
    );
    await writer.exec("DELETE FROM otel.otel_logs WHERE session_id = 'prop'");
  }, 120_000);
});

/** The dimension tables, as the test compares them. */
const snapshot = async (): Promise<Record<string, unknown[]>> => ({
  links: await writer.query(`SELECT tool, session_id, toString(at) AS at, method, agent_id, kinds, repo, branch, sha, pr_number, pr_repo_key FROM ${DIM_TABLES.sessionLinks} ORDER BY at`),
  prs: await writer.query(`SELECT repo_key, pr_number, repo, title, state, toString(merged_at) AS merged_at, ci_runs, ci_conclusions, ci_first_run_passed, final FROM ${DIM_TABLES.prOutcomes} FINAL ORDER BY repo_key`),
  alias: await writer.query(`SELECT alias, repo_key, repo FROM ${DIM_TABLES.repoAlias} ORDER BY alias`),
  prices: await writer.query(`SELECT model, input, long_input, long_context_threshold FROM ${DIM_TABLES.codexPrices} ORDER BY model`),
  location: await writer.query(`SELECT tool, session_id, repo, worktree, branch, source FROM ${DIM_TABLES.sessionLocation} FINAL ORDER BY tool, session_id`),
});

/** A locator that knows every fixture session but conv-2. */
const locate = (tool: string, id: string): Promise<{ repo: string; worktree: string | null; branch: string; source: string } | null> =>
  Promise.resolve(id === "conv-2" ? null : { repo: "workstation", worktree: tool === "codex" ? "wt-1" : null, branch: "main", source: `${tool}-log` });

describe("the dimension tables", () => {
  const AT = "2026-12-20T10:00:00.000Z";
  const links: SessionLinks = {
    schema_version: 1,
    tool: "claude-code",
    session_id: "sess-1",
    links: [
      { at: AT, method: "hook", agent_id: null, kinds: ["push", "pr_create"], repo: "Old/Repo", branch: "feat/x", sha: "abc1234", pr: 5, pr_checked_at: AT },
      { at: "2026-12-20T11:00:00.000Z", method: "backfill", agent_id: "a1", kinds: ["commit"], repo: "Old/Repo", branch: "feat/x", sha: "def5678", pr: null, pr_checked_at: null },
    ],
    updated_at: AT,
  };
  const pr: PrOutcome = {
    schema_version: 1,
    repo: "New/Repo",
    number: 5,
    title: "a title",
    url: "https://github.com/New/Repo/pull/5",
    state: "merged",
    created_at: AT,
    merged_at: "2026-12-20T12:00:00.000Z",
    closed_at: "2026-12-20T12:00:00.000Z",
    head_branch: "feat/x",
    additions: 10,
    deletions: 2,
    commits: 3,
    fix_rounds: 1,
    ci: { runs: 2, failures: 1, pending: 0, conclusions: { success: 1, failure: 1 }, first_run_passed: false },
    final: true,
    checked_at: "2026-12-20T13:00:00.000Z",
  };

  it("are filled from their sources, and a second refresh changes nothing", async () => {
    await s.store.put(sessionLinksKey("claude-code", "sess-1"), JSON.stringify(links));
    await s.store.put(prOutcomeKey("Old/Repo", 5), JSON.stringify(pr));
    await s.store.put(prOutcomeKey("New/Repo", 5), JSON.stringify(pr));
    const prices = codexPriceRows({ "gpt-x": { input: 1, cached_input: 0.1, output: 5, cache_write: 1.25, long: { input: 2, cached_input: 0.2, output: 7.5, cache_write: 2.5 } }, "gpt-y": { input: 3, cached_input: 0.3, output: 9, cache_write: 3, long: null } }, 272_000);
    const first = await refreshOutcomeDims(writer, s.store, null);
    expect(first.rows).toEqual({ session_links: 2, pr_outcomes: 1, repo_alias: 2 });
    await syncCodexPrices(writer, prices);
    expect(await locateSessions(writer, locate, { since: null, limit: 1000, now: new Date() })).toEqual({ candidates: 3, located: 2 });
    const once = await snapshot();
    const want = outcomeDimRows([links], new Map([[prOutcomeKey("Old/Repo", 5), pr], [prOutcomeKey("New/Repo", 5), pr]]));
    expect(once.links).toEqual(want.session_links.map((l) => ({ tool: l.tool, session_id: l.session_id, at: String(l.at).replace("T", " ").replace("Z", ""), method: l.method, agent_id: l.agent_id, kinds: l.kinds, repo: l.repo, branch: l.branch, sha: l.sha, pr_number: l.pr_number, pr_repo_key: l.pr_repo_key })));
    expect(once.prs).toEqual([{ repo_key: "new/repo", pr_number: 5, repo: "New/Repo", title: "a title", state: "merged", merged_at: "2026-12-20 12:00:00.000", ci_runs: 2, ci_conclusions: { success: 1, failure: 1 }, ci_first_run_passed: false, final: true }]);
    expect(once.alias).toEqual([
      { alias: "new/repo", repo_key: "new/repo", repo: "New/Repo" },
      { alias: "old/repo", repo_key: "new/repo", repo: "New/Repo" },
    ]);
    expect(once.prices).toEqual([
      { model: "gpt-x", input: 1, long_input: 2, long_context_threshold: 272_000 },
      { model: "gpt-y", input: 3, long_input: 0, long_context_threshold: 272_000 },
    ]);
    expect(once.location).toEqual([
      { tool: "claude-code", session_id: "sess-1", repo: "workstation", worktree: "", branch: "main", source: "claude-code-log" },
      { tool: "codex", session_id: "thread-9", repo: "workstation", worktree: "wt-1", branch: "main", source: "codex-log" },
    ]);

    // Again: same sources, same tables; located sessions are not asked again.
    expect((await refreshOutcomeDims(writer, s.store, first.fingerprint)).refreshed).toBe(false);
    await refreshOutcomeDims(writer, s.store, null);
    await syncCodexPrices(writer, prices);
    expect(await locateSessions(writer, locate, { since: null, limit: 1000, now: new Date() })).toEqual({ candidates: 1, located: 0 });
    expect(await snapshot()).toEqual(once);
    const tables = (await writer.query("SELECT name FROM system.tables WHERE database = 'otel' ORDER BY name")).map((r) => String(r.name));
    expect(tables.filter((t) => t.includes("__"))).toEqual([]);
  }, 120_000);
});
