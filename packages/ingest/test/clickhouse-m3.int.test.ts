/**
 * ClickHouse M3, live dual-write, against a real, throwaway stack (docs/plans/clickhouse.md §8 M3):
 * records land in the archive and ClickHouse within 20 s; ClickHouse stopped, the archive gets
 * everything and ClickHouse catches up on restart (the exporter's persistent queue, and the gap fill
 * of `devstation up`); RustFS stopped, ClickHouse gets everything; live and rebuild rows dedupe; no
 * identity attribute reaches ClickHouse; the Codex time fix; no metrics to ClickHouse; the TTL follows
 * Settings and the purge leaves no row older than its cutoff; doctor reads the exporter's metrics.
 * Free ports, a unique Compose project; only its containers are stopped and started; torn down after.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AGENT_IDENTITY_ATTRS } from "@devstation/contracts";
import { RAW_TABLES, rebuildFromArchive } from "../src/ch-replay.ts";
import { keepFromDay, ttlDaysOf } from "../src/ch-sync.ts";
import { CLICKHOUSE, httpChClient, loadClickHouseSecrets, type ChClient } from "../src/clickhouse.ts";
import { execFileRunner } from "../src/docker.ts";
import { createIngestModule } from "../src/module.ts";
import { postOtlp } from "../src/otlp-client.ts";
import { storedLogs, storedSpans, testStack, waitFor, type TestStack } from "./helpers.ts";

const DAY = 86_400_000;
let s: TestStack;
let ingest: ReturnType<typeof createIngestModule>;
let writer: ChClient;
let otlp: string;

beforeAll(async () => {
  s = await testStack({ clickhouse: { enabled: true } });
  ingest = createIngestModule(s.deps, { project: s.project, home: s.home });
  const status = await ingest.up();
  if (!status.running) throw new Error(`stack not up: ${JSON.stringify(status)}`);
  await ingest.clickhouseCatchUp();
  writer = httpChClient({ url: `http://127.0.0.1:${s.config.ports.clickhouse_http}`, user: CLICKHOUSE.users.writer, password: loadClickHouseSecrets(s.stateDir).writer_password, timeoutMs: 120_000 });
  otlp = `http://127.0.0.1:${s.config.ports.otlp_http}`;
}, 300_000);

afterAll(async () => {
  await s.cleanup();
}, 120_000);

/** Only this test's Compose project: stop or start one of its services. */
async function compose(action: "stop" | "start", service: string): Promise<void> {
  const r = await execFileRunner("docker", ["compose", "-p", s.project, action, service], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`compose ${action} ${service}: ${r.stderr}`);
}

// ---------------------------------------------------------------- fixtures (synthetic, no real data)

const sv = (v: string): { stringValue: string } => ({ stringValue: v });
const kv = (key: string, value: unknown): { key: string; value: unknown } => ({ key, value });
const identity = AGENT_IDENTITY_ATTRS.map((k) => kv(k, sv(`id-${k}`)));
const nanos = (ms: number): string => (BigInt(ms) * 1_000_000n).toString();

/** A batch: a Claude Code log (identity attributes on resource and record), a Codex log with no time of its own but an event.timestamp, and a span. */
function batch(label: string, atMs = Date.now()): { logs: unknown; spans: unknown; codexEventMs: number } {
  const codexEventMs = atMs - 2_345;
  const tag = kv("m3.batch", sv(label));
  return {
    codexEventMs,
    logs: {
      resourceLogs: [
        {
          resource: { attributes: [kv("service.name", sv("claude-code")), ...identity] },
          scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events" }, logRecords: [{ timeUnixNano: nanos(atMs), body: sv("claude_code.api_request"), attributes: [tag, kv("session.id", sv(`sess-${label}`)), ...identity] }] }],
        },
        {
          resource: { attributes: [kv("service.name", sv("codex_cli_rs"))] },
          scopeLogs: [{ scope: { name: "codex_otel" }, logRecords: [{ observedTimeUnixNano: nanos(atMs), body: sv("codex.sse_event"), attributes: [tag, kv("thread_id", sv(`thread-${label}`)), kv("event.timestamp", sv(new Date(codexEventMs).toISOString()))] }] }],
        },
      ],
    },
    spans: {
      resourceSpans: [
        {
          resource: { attributes: [kv("service.name", sv("claude-code")), ...identity] },
          scopeSpans: [{ scope: { name: "com.anthropic.claude_code.tracing" }, spans: [{ traceId: "5b8efff798038103d269b633813fc60c", spanId: label.padEnd(16, "0").slice(0, 16).replaceAll(/[^0-9a-f]/g, "a"), name: "claude_code.llm_request", kind: 3, startTimeUnixNano: nanos(atMs), endTimeUnixNano: nanos(atMs + 10), attributes: [tag, kv("session.id", sv(`sess-${label}`)), ...identity] }] }],
        },
      ],
    },
  };
}
const N_LOGS = 2;
const N_SPANS = 1;

async function send(label: string, atMs?: number): Promise<{ codexEventMs: number }> {
  const b = batch(label, atMs);
  await postOtlp(otlp, "logs", b.logs, fetch, 30_000);
  await postOtlp(otlp, "traces", b.spans, fetch, 30_000);
  return b;
}

const chLogs = async (label: string, final = false): Promise<number> =>
  Number((await writer.query(`SELECT count() AS n FROM ${RAW_TABLES.logs}${final ? " FINAL" : ""} WHERE LogAttributes['m3.batch'] = '${label}'`))[0]?.n);
const chSpans = async (label: string, final = false): Promise<number> =>
  Number((await writer.query(`SELECT count() AS n FROM ${RAW_TABLES.traces}${final ? " FINAL" : ""} WHERE SpanAttributes['m3.batch'] = '${label}'`))[0]?.n);
const inClickHouse = async (label: string): Promise<true | null> => ((await chLogs(label)) >= N_LOGS && (await chSpans(label)) >= N_SPANS ? true : null);
const archivedLogs = async (label: string): Promise<number> => (await storedLogs(s.store, "agent/")).filter((r) => r.attributes["m3.batch"] === label).length;
const archivedSpans = async (): Promise<number> => (await storedSpans(s.store, "agent/")).length;
const inArchive = async (label: string): Promise<true | null> => ((await archivedLogs(label)) >= N_LOGS ? true : null);

describe("dual-write", () => {
  it("a record lands in the archive and in ClickHouse within 20 s", async () => {
    const t0 = Date.now();
    await send("a");
    const both = await Promise.all([
      waitFor("archive", async () => ((await inArchive("a")) === null ? null : Date.now() - t0), 20_000, 250),
      waitFor("clickhouse", async () => ((await inClickHouse("a")) === null ? null : Date.now() - t0), 20_000, 250),
    ]);
    console.log(`M3 latency ms: archive ${both[0]}, clickhouse ${both[1]}`);
    expect(Math.max(...both)).toBeLessThanOrEqual(20_000);
    expect([await chLogs("a"), await chSpans("a"), await archivedLogs("a")]).toEqual([N_LOGS, N_SPANS, N_LOGS]);
  }, 60_000);

  it("no identity attribute reaches ClickHouse (resource, record, scope, span events), and the archive keeps them", async () => {
    const keys = `[${AGENT_IDENTITY_ATTRS.map((k) => `'${k}'`).join(", ")}]`;
    const logs = await writer.query(`SELECT count() AS n FROM ${RAW_TABLES.logs} WHERE hasAny(mapKeys(LogAttributes), ${keys}) OR hasAny(mapKeys(ResourceAttributes), ${keys}) OR hasAny(mapKeys(ScopeAttributes), ${keys})`);
    const spans = await writer.query(`SELECT count() AS n FROM ${RAW_TABLES.traces} WHERE hasAny(mapKeys(SpanAttributes), ${keys}) OR hasAny(mapKeys(ResourceAttributes), ${keys}) OR arrayExists(m -> hasAny(mapKeys(m), ${keys}), Events.Attributes)`);
    expect([Number(logs[0]?.n), Number(spans[0]?.n)]).toEqual([0, 0]);
    const archived = (await storedLogs(s.store, "agent/")).find((r) => r.attributes["m3.batch"] === "a" && "session.id" in r.attributes);
    expect(Object.keys(archived?.attributes ?? {})).toEqual(expect.arrayContaining([...AGENT_IDENTITY_ATTRS]));
  });

  it("the Codex time fix: a record with no time of its own is at its event.timestamp, not the collector's clock", async () => {
    const { codexEventMs } = await send("tfix");
    await waitFor("clickhouse", () => inClickHouse("tfix"), 30_000, 250);
    const [row] = await writer.query(`SELECT toUnixTimestamp64Milli(Timestamp) AS t FROM ${RAW_TABLES.logs} WHERE LogAttributes['m3.batch'] = 'tfix' AND tool = 'codex'`);
    expect(Number(row?.t)).toBe(codexEventMs);
  }, 60_000);

  it("live rows and rebuild rows dedupe: the same rec_hash, one row per record after the rebuild", async () => {
    await waitFor("archive", () => inArchive("tfix"), 30_000, 250);
    const before = await writer.query(`SELECT toString(rec_hash) AS h FROM ${RAW_TABLES.logs} WHERE LogAttributes['m3.batch'] IN ('a', 'tfix') ORDER BY h`);
    const r = await rebuildFromArchive({ store: s.store, client: writer, dryRun: false, from: null, to: null, progressFile: null });
    expect(r.unreadable).toBe(0);
    for (const label of ["a", "tfix"]) {
      const [row] = await writer.query(`SELECT count() AS n, uniqExact(rec_hash) AS h FROM ${RAW_TABLES.logs} WHERE LogAttributes['m3.batch'] = '${label}'`);
      console.log(`M3 dedupe ${label}: rows ${String(row?.n)}, distinct rec_hash ${String(row?.h)}, FINAL ${await chLogs(label, true)}`);
      expect(Number(row?.h)).toBe(N_LOGS);
      expect(await chLogs(label, true)).toBe(N_LOGS);
      expect(await chSpans(label, true)).toBe(N_SPANS);
    }
    // The rebuild merged the partitions it wrote: the live rows and the replayed ones are one row each.
    await writer.exec(`OPTIMIZE TABLE ${RAW_TABLES.logs} FINAL`);
    expect(await writer.query(`SELECT toString(rec_hash) AS h FROM ${RAW_TABLES.logs} WHERE LogAttributes['m3.batch'] IN ('a', 'tfix') ORDER BY h`)).toEqual(before);
  }, 120_000);

  it("no metrics go to ClickHouse: metrics reach the archive and ClickHouse has no metric table or rows", async () => {
    const metric = { resourceMetrics: [{ resource: { attributes: [kv("service.name", sv("claude-code"))] }, scopeMetrics: [{ metrics: [{ name: "claude_code.token.usage", sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [{ asInt: "7", timeUnixNano: nanos(Date.now()), attributes: [kv("m3.batch", sv("metric"))] }] } }] }] }] };
    await postOtlp(otlp, "metrics", metric, fetch, 30_000);
    await waitFor("archived metric", async () => ((await s.store.list("agent/")).some((o) => o.key.includes("/metrics/")) ? true : null), 30_000, 500);
    const tables = (await writer.query("SELECT name FROM system.tables WHERE database = 'otel' ORDER BY name")).map((x) => String(x.name));
    expect(tables.filter((t) => t.includes("metric"))).toEqual([]);
  }, 60_000);

  it("doctor reads the exporter's state from the collector's metrics", async () => {
    const check = (await ingest.doctor()).checks.find((c) => c.name === "clickhouse_ingest");
    console.log(`M3 doctor clickhouse_ingest: ok ${String(check?.ok)}`);
    expect(check).toMatchObject({ ok: true, skipped: false });
    expect(check?.detail).toMatch(/sent [1-9]\d* log records and [1-9]\d* spans/);
    expect(check?.detail).toMatch(/failed after retries 0; refused by a full queue 0/);
  });
});

describe("outages", () => {
  it("ClickHouse stopped: the archive receives everything; ClickHouse catches up from the exporter's queue on restart", async () => {
    await compose("stop", CLICKHOUSE.service);
    try {
      await send("b");
      await waitFor("archive while ClickHouse is down", () => inArchive("b"), 30_000, 250);
      expect(await archivedLogs("b")).toBe(N_LOGS);
    } finally {
      await compose("start", CLICKHOUSE.service);
    }
    const t0 = Date.now();
    await waitFor("ClickHouse catch-up from the queue", () => inClickHouse("b").catch(() => null), 180_000, 1_000);
    console.log(`M3 queue drain after ClickHouse restart ms: ${Date.now() - t0}`);
    expect([await chLogs("b", true), await chSpans("b", true)]).toEqual([N_LOGS, N_SPANS]);
  }, 300_000);

  it("rows ClickHouse lost come back from the archive at the next devstation up (gap fill from its newest row minus the margin)", async () => {
    await writer.exec(`DELETE FROM ${RAW_TABLES.logs} WHERE LogAttributes['m3.batch'] = 'b'`);
    await writer.exec(`DELETE FROM ${RAW_TABLES.traces} WHERE SpanAttributes['m3.batch'] = 'b'`);
    expect(await chLogs("b")).toBe(0);
    const again = createIngestModule(s.deps, { project: s.project, home: s.home });
    expect((await again.up()).running).toBe(true);
    const r = await again.clickhouseCatchUp();
    expect(r?.error).toBeNull();
    expect(r?.from).not.toBeNull();
    expect([await chLogs("b", true), await chSpans("b", true)]).toEqual([N_LOGS, N_SPANS]);
  }, 300_000);

  it("RustFS stopped: ClickHouse receives everything; the archive gets it after RustFS returns", async () => {
    const spansBefore = await archivedSpans();
    await compose("stop", "rustfs");
    try {
      const t0 = Date.now();
      await send("c");
      await waitFor("ClickHouse while RustFS is down", () => inClickHouse("c"), 20_000, 250);
      console.log(`M3 ClickHouse latency with RustFS down ms: ${Date.now() - t0}`);
      expect([await chLogs("c"), await chSpans("c")]).toEqual([N_LOGS, N_SPANS]);
    } finally {
      await compose("start", "rustfs");
    }
    await waitFor("archive after RustFS restart", () => inArchive("c").catch(() => null), 180_000, 1_000);
    expect(await archivedLogs("c")).toBe(N_LOGS);
    await waitFor("archived span after RustFS restart", async () => ((await archivedSpans()) > spansBefore ? true : null), 60_000, 1_000);
  }, 300_000);
});

const ttls = async (): Promise<(number | null)[]> =>
  (await writer.query(`SELECT name, engine_full FROM system.tables WHERE database = 'otel' AND name IN ('otel_logs', 'otel_traces') ORDER BY name`)).map((r) => ttlDaysOf(String(r.engine_full)));
const olderThan = async (t: string, day: string): Promise<number> => Number((await writer.query(`SELECT count() AS n FROM ${t} WHERE Timestamp < toDateTime64('${day} 00:00:00', 9, 'UTC')`))[0]?.n);

describe("retention and purge", () => {
  it("after a purge, no ClickHouse row is older than the cutoff; a tool's purge leaves the other tool", async () => {
    const now = Date.now();
    await send("old40", now - 40 * DAY);
    await send("old10", now - 10 * DAY);
    await send("new1", now - DAY);
    for (const l of ["old40", "old10", "new1"]) await waitFor(`rows ${l}`, () => inClickHouse(l), 30_000, 250);

    // Codex only, older than 5 days (the purge's tool filter): rows by DELETE; Claude Code's stay.
    const codexCut = keepFromDay(5, new Date(now));
    const byTool = await ingest.purgeClickHouse({ keep_from: codexCut, tool: "codex" });
    const toolOld = async (tool: string): Promise<number> =>
      Number((await writer.query(`SELECT count() AS n FROM ${RAW_TABLES.logs} WHERE tool = '${tool}' AND Timestamp < toDateTime64('${codexCut} 00:00:00', 9, 'UTC')`))[0]?.n);
    expect(byTool?.rows).toBe(2);
    expect([await toolOld("codex"), await toolOld("claude-code")]).toEqual([0, 2]);

    // Everything older than 30 days: whole partitions.
    const cut = keepFromDay(30, new Date(now));
    const all = await ingest.purgeClickHouse({ keep_from: cut });
    expect(all?.partitions).toBeGreaterThan(0);
    expect([await olderThan(RAW_TABLES.logs, cut), await olderThan(RAW_TABLES.traces, cut)]).toEqual([0, 0]);
    expect([await chLogs("old40"), await chSpans("old40"), await chLogs("old10"), await chLogs("new1")]).toEqual([0, 0, 1, N_LOGS]);
    console.log(`M3 purge: tool rows ${String(byTool?.rows)}, partitions ${String(all?.partitions)} (${String(all?.rows)} rows); left old40 0, old10 1, new1 ${N_LOGS}`);
  }, 120_000);

  it("the TTL follows Settings (set at up, changed with the retention), and the daily sweep drops partitions older than it", async () => {
    expect(await ttls()).toEqual([s.config.retention.agent_days, s.config.retention.agent_days]);
    await send("old20", Date.now() - 20 * DAY);
    await waitFor("rows old20", () => inClickHouse("old20"), 30_000, 250);
    s.deps.config.retention.agent_days = 15;
    await ingest.applyRetention();
    expect(await ttls()).toEqual([15, 15]);
    await ingest.sweepRetention();
    const cut = keepFromDay(15, new Date());
    expect([await olderThan(RAW_TABLES.logs, cut), await olderThan(RAW_TABLES.traces, cut)]).toEqual([0, 0]);
    expect([await chLogs("old20"), await chLogs("old10"), await chLogs("new1")]).toEqual([0, 1, N_LOGS]);
  }, 120_000);

  it("the storage panel's ClickHouse line: bytes and rows of the otel database", async () => {
    const size = await ingest.clickhouseStorage();
    expect(size?.rows).toBeGreaterThan(0);
    expect(size?.bytes).toBeGreaterThan(0);
  });
});
