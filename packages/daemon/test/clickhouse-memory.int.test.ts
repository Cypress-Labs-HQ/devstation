/**
 * ClickHouse memory under the stack's own config (STATUS.md "Fix: ClickHouse memory"): the server's
 * cap is shared by merges, inserts, queries and caches, and at the live volume the read tools hit it
 * (code 241). Measured on a throwaway server with the live-sized fixture (synthetic.ts, 14 days at the
 * live rate) and a large session, before the fix: one merge of small parts 257 MiB and 8 at a time, a
 * 100-row insert 63 MiB, the text index tokens cache 123 MiB after one sweep; this file's setup itself
 * failed with code 241.
 *
 * Read as the writer, which may read system.metrics, merges and query_log (clickhouse.ts). A throwaway
 * ClickHouse on a free port, removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema, INSIGHT_SECTIONS } from "@devstation/contracts";
import { CLICKHOUSE } from "@devstation/ingest";
import { ChQueries, httpChReader } from "@devstation/read-path";
import { startClickHouse, type ThrowawayClickHouse } from "./parity/clickhouse.ts";
import { insertSynthetic } from "./parity/synthetic.ts";

const MiB = 1024 * 1024;
const DAY = 86_400_000;
const END = Date.parse("2027-01-01T00:00:00.000Z");
const BIG = "6b1a0000-0000-4000-8000-00000000b16b";
const COLS = "Timestamp, TraceId, SpanId, TraceFlags, SeverityText, SeverityNumber, ServiceName, Body, ResourceSchemaUrl, ResourceAttributes, ScopeSchemaUrl, ScopeName, ScopeVersion, ScopeAttributes, LogAttributes";

let ch: ThrowawayClickHouse;
let q: ChQueries;
beforeAll(async () => {
  ch = await startClickHouse("memory");
  await insertSynthetic(ch.writer, { endMs: END, days: 14, logsPerDay: 8800, spansPerDay: 5800 });
  // A large Claude session on traces of its own: copies of a third of the Claude logs and spans.
  const trace = "concat(lower(hex(cityHash64(TraceId, 1))), lower(hex(cityHash64(TraceId, 2))))";
  for (let k = 0; k < 3; k++) {
    await ch.writer.exec(`INSERT INTO otel.otel_logs (Timestamp, TraceId, SpanId, ServiceName, Body, ResourceAttributes, ScopeName, LogAttributes)
      SELECT Timestamp + toIntervalMillisecond(1), ${trace}, SpanId, 'claude-code', Body, ResourceAttributes, ScopeName, mapUpdate(LogAttributes, map('session.id', '${BIG}'))
      FROM otel.otel_logs WHERE ServiceName = 'claude-code' AND cityHash64(rec_hash) % 9 = ${k}`);
    await ch.writer.exec(`INSERT INTO otel.otel_traces (Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, ResourceAttributes, ScopeName, SpanAttributes, Duration, StatusCode)
      SELECT Timestamp + toIntervalMillisecond(1), ${trace}, SpanId, ParentSpanId, SpanName, SpanKind, 'claude-code', ResourceAttributes, ScopeName, mapUpdate(SpanAttributes, map('session.id', '${BIG}')), Duration, StatusCode
      FROM otel.otel_traces WHERE ServiceName = 'claude-code' AND cityHash64(rec_hash) % 9 = ${k}`);
  }
  const target = { url: ch.url, user: CLICKHOUSE.users.writer, password: ch.secrets.writer_password };
  q = new ChQueries({ reader: httpChReader(() => target, { timeoutMs: 20_000 }), clock: { now: () => new Date(END) }, config: ConfigSchema.parse({ clickhouse: { enabled: true } }) });
}, 600_000);
afterAll(async () => {
  await ch.stop();
}, 120_000);

const num = async (sql: string): Promise<number> => Number(Object.values((await ch.writer.query(sql))[0] ?? {})[0]);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The memory a statement used, from the server's X-ClickHouse-Summary header. */
async function memoryOf(sql: string): Promise<number> {
  const res = await fetch(`${ch.url}/`, { method: "POST", headers: { "X-ClickHouse-User": CLICKHOUSE.users.writer, "X-ClickHouse-Key": ch.secrets.writer_password }, body: sql });
  const text = await res.text();
  if (!res.ok) throw new Error(text.slice(0, 300));
  const summary = JSON.parse(res.headers.get("X-ClickHouse-Summary") ?? "{}") as { memory_usage?: string };
  return Number(summary.memory_usage);
}

describe("ClickHouse memory at the live volume", () => {
  it("a collector-sized insert (100 records) writes with small buffers (before: 63 MiB)", async () => {
    const used = await memoryOf(`INSERT INTO otel.otel_logs (${COLS}) SELECT ${COLS} FROM otel.otel_logs WHERE toDate(Timestamp) = '2026-12-30' LIMIT 100`);
    console.log("insert of 100 logs, MiB", (used / MiB).toFixed(1));
    expect(used).toBeLessThan(40 * MiB);
  });

  it("merges of small parts: each under 96 MiB and together under the 256 MiB soft limit plus one (before: 257 MiB each, 520-670 MiB together)", async () => {
    await ch.writer.exec("CREATE TABLE otel.merge_probe AS otel.otel_logs");
    await ch.writer.exec("SYSTEM STOP MERGES otel.merge_probe");
    for (let k = 0; k < 8; k++) await ch.writer.exec(`INSERT INTO otel.merge_probe (${COLS}) SELECT ${COLS} FROM otel.otel_logs WHERE rec_hash % 8 = ${k}`);
    await ch.writer.exec("SYSTEM START MERGES otel.merge_probe");
    let one = 0;
    let together = 0;
    let concurrent = 0;
    let idle = 0;
    for (const t0 = Date.now(); Date.now() - t0 < 120_000 && idle < 30; ) {
      const [r] = await ch.writer.query("SELECT max(memory_usage) AS m, sum(memory_usage) AS s, count() AS n FROM system.merges WHERE database = 'otel' AND table = 'merge_probe'");
      one = Math.max(one, Number(r?.m));
      together = Math.max(together, Number(r?.s));
      concurrent = Math.max(concurrent, Number(r?.n));
      idle = Number(r?.n) === 0 ? idle + 1 : 0;
      await sleep(100);
    }
    console.log("merges: one at most MiB", (one / MiB).toFixed(1), "together MiB", (together / MiB).toFixed(1), "at a time", concurrent);
    await ch.writer.exec("DROP TABLE otel.merge_probe SYNC");
    expect(concurrent).toBeGreaterThan(0);
    expect(one).toBeLessThan(96 * MiB);
    expect(together).toBeLessThan(256 * MiB + 96 * MiB);
  }, 180_000);

  it("the large session's views and pages, with searches running: no memory error, a capped text index cache", async () => {
    const records = await num(`SELECT (SELECT count() FROM otel.otel_logs WHERE session_id = '${BIG}') + (SELECT count() FROM otel.otel_traces WHERE session_id = '${BIG}')`);
    expect(records).toBeGreaterThan(30_000);
    const done = new AbortController();
    const searches = [0, 1].map(async (s) => {
      const words = ["karo", "tunse", "vorpe", "zzqnothing", "claude-opus", "full_command"];
      for (let i = s; !done.signal.aborted; i++) await q.search({ kind: "agent", query: words[i % words.length], from: new Date(END - 14 * DAY).toISOString(), to: new Date(END).toISOString() });
    });
    try {
      await q.get({ kind: "agent", id: BIG, view: "summary", sections: [...INSIGHT_SECTIONS] });
      await q.get({ kind: "agent", id: BIG, view: "turns" });
      for (const view of ["timeline", "raw"] as const) {
        let cursor: string | undefined;
        for (let page = 0; page < 10; page++) {
          const r = await q.get({ kind: "agent", id: BIG, view, ...(cursor === undefined ? {} : { cursor }) });
          if (!("next_cursor" in r) || r.next_cursor === null) break;
          cursor = r.next_cursor;
        }
      }
    } finally {
      done.abort();
      await Promise.all(searches);
    }
    const tokens = await num("SELECT value FROM system.metrics WHERE metric = 'TextIndexTokensCacheBytes'");
    console.log("text index tokens cache MiB", (tokens / MiB).toFixed(1));
    expect(tokens).toBeLessThanOrEqual(16 * MiB);
  }, 300_000);
});
