/**
 * `rebuildFromArchive` (ch-replay.ts) against a MemoryStore archive and a fake ClickHouse: it reads
 * only agent logs and traces in the window, inserts the exporter's rows, is idempotent after the merge,
 * never writes the archive, and resumes after a failed batch.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { StoreClient } from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { logLine, logRows, spanLine, spanRows } from "../src/ch-rows.ts";
import { keyInWindow, rebuildFromArchive, RAW_TABLES, type RebuildOptions } from "../src/ch-replay.ts";
import { FakeCh } from "./ch-fake.ts";
import { logRequest, spanRequest } from "./otlp-arb.ts";

const sv = (s: string): { stringValue: string } => ({ stringValue: s });
const res = (tool: string): { attributes: unknown[] } => ({ attributes: [{ key: "service.name", value: sv(tool) }, { key: "devstation.tool", value: sv(tool) }] });

const logsBody = (tool: string, n: number, at: bigint): unknown => ({
  resourceLogs: [
    {
      resource: res(tool),
      scopeLogs: [{ scope: { name: "s" }, logRecords: Array.from({ length: n }, (_, i) => ({ timeUnixNano: (at + BigInt(i)).toString(), body: sv(`r${i}`), attributes: [{ key: "session.id", value: sv("s1") }] })) }],
    },
  ],
});
const spansBody = (tool: string, n: number, at: bigint): unknown => ({
  resourceSpans: [{ resource: res(tool), scopeSpans: [{ spans: Array.from({ length: n }, (_, i) => ({ traceId: "ab".repeat(16), spanId: `${i}`.padStart(16, "0"), name: "x", startTimeUnixNano: (at + BigInt(i)).toString(), endTimeUnixNano: (at + 10n).toString() })) }] }],
});

const T0 = 1_797_879_009_000_000_000n; // 2026-12-21T18:50:09Z
const key = (tool: string, signal: string, hour: string, id: string): string => `agent/${tool}/${signal}/${hour}/${id}.json.gz`;
type Encoding = "plain" | "stored" | "gzip";
const encode = (v: unknown, e: Encoding): Uint8Array => {
  const b = Buffer.from(JSON.stringify(v));
  return e === "plain" ? b : zlib.gzipSync(b, { level: e === "stored" ? 0 : 6 });
};

/** An archive that refuses every write: a rebuild must only list and get. */
function readOnly(store: MemoryStore): StoreClient & { writes: number } {
  const ro = {
    bucket: store.bucket,
    writes: 0,
    put: () => {
      ro.writes += 1;
      return Promise.reject(new Error("archive is read-only"));
    },
    delete: () => {
      ro.writes += 1;
      return Promise.reject(new Error("archive is read-only"));
    },
    deletePrefix: () => {
      ro.writes += 1;
      return Promise.reject(new Error("archive is read-only"));
    },
    get: (k: string) => store.get(k),
    list: (p: string, o?: Parameters<StoreClient["list"]>[1]) => store.list(p, o),
    ensureBucket: () => Promise.resolve(),
    putLifecycle: () => Promise.reject(new Error("archive is read-only")),
    getLifecycle: () => store.getLifecycle(),
  };
  return ro;
}

async function fixture(): Promise<MemoryStore> {
  const s = new MemoryStore();
  await s.put(key("claude-code", "logs", "2026/12/21/18", "a"), encode(logsBody("claude-code", 3, T0), "plain"));
  await s.put(key("claude-code", "logs", "2026/12/21/18", "b"), encode(logsBody("claude-code", 2, T0 + 100n), "stored"));
  // An exporter retry: the same records again, under another key.
  await s.put(key("claude-code", "logs", "2026/12/21/19", "c"), encode(logsBody("claude-code", 3, T0), "gzip"));
  await s.put(key("claude-code", "traces", "2026/12/21/18", "d"), encode(spansBody("claude-code", 4, T0), "gzip"));
  await s.put(key("codex", "logs", "2026/12/22/01", "e"), encode(logsBody("codex", 1, T0 + 86_400_000_000_000n), "gzip"));
  await s.put(key("claude-code", "metrics", "2026/12/21/18", "m"), encode({ resourceMetrics: [] }, "gzip"));
  await s.put("app/wt/svc/logs/2026/12/21/18/x.json.gz", encode(logsBody("svc", 1, T0), "gzip"));
  await s.put(key("claude-code", "logs", "2026/12/21/20", "bad"), Buffer.from("not json"));
  return s;
}

const tmpFile = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ch-replay-")), "progress.json");

function opts(store: StoreClient, client: FakeCh, extra: Partial<RebuildOptions> = {}): RebuildOptions {
  return { store, client, dryRun: false, from: null, to: null, progressFile: tmpFile(), batchRows: 2, ...extra };
}

describe("rebuildFromArchive", () => {
  it("inserts the rows of every agent log and trace object, skips metrics, app and unreadable objects, merges what it wrote", async () => {
    const store = readOnly(await fixture());
    const ch = new FakeCh();
    const r = await rebuildFromArchive(opts(store, ch));
    expect(store.writes).toBe(0);
    expect(r).toMatchObject({ dry_run: false, objects: 6, objects_resumed: 0, unreadable: 1, rows: { otel_logs: 9, otel_traces: 4 }, partitions: { otel_logs: 2, otel_traces: 1 }, rows_after: { otel_logs: 6, otel_traces: 4 } });
    // The retried object collapsed in the merge.
    expect(ch.rows(RAW_TABLES.logs)).toHaveLength(6);
    expect(ch.finalRows(RAW_TABLES.logs)).toEqual([...logRows(logsBody("claude-code", 3, T0)), ...logRows(logsBody("claude-code", 2, T0 + 100n)), ...logRows(logsBody("codex", 1, T0 + 86_400_000_000_000n))].map(logLine).toSorted());
    expect(ch.finalRows(RAW_TABLES.traces)).toEqual(spanRows(spansBody("claude-code", 4, T0)).map(spanLine).toSorted());
    expect(ch.executed.filter((s) => s.startsWith("OPTIMIZE"))).toEqual([
      "OPTIMIZE TABLE otel.otel_logs PARTITION ID '20261221' FINAL",
      "OPTIMIZE TABLE otel.otel_logs PARTITION ID '20261222' FINAL",
      "OPTIMIZE TABLE otel.otel_traces PARTITION ID '20261221' FINAL",
    ]);
  });

  it("a second run changes nothing", async () => {
    const store = await fixture();
    const ch = new FakeCh();
    await rebuildFromArchive(opts(store, ch));
    const once = { logs: ch.rows(RAW_TABLES.logs).toSorted(), traces: ch.rows(RAW_TABLES.traces).toSorted() };
    const again = await rebuildFromArchive(opts(store, ch));
    expect({ logs: ch.rows(RAW_TABLES.logs).toSorted(), traces: ch.rows(RAW_TABLES.traces).toSorted() }).toEqual(once);
    expect(again.rows_after).toEqual({ otel_logs: 6, otel_traces: 4 });
  });

  it("a dry run reads and maps everything, counts the partitions, and writes nothing", async () => {
    const ch = new FakeCh();
    const r = await rebuildFromArchive(opts(await fixture(), ch, { dryRun: true }));
    expect(r).toMatchObject({ dry_run: true, objects: 6, rows: { otel_logs: 9, otel_traces: 4 }, rows_after: null, partitions: { otel_logs: 2, otel_traces: 1 } });
    expect(ch.executed).toEqual([]);
  });

  it("reads only the objects whose key hour overlaps the window", async () => {
    const ch = new FakeCh();
    const r = await rebuildFromArchive(opts(await fixture(), ch, { from: new Date("2026-12-21T18:30:00Z"), to: new Date("2026-12-21T18:59:59Z") }));
    expect(r).toMatchObject({ objects: 3, rows: { otel_logs: 5, otel_traces: 4 } });
  });

  it("resumes after a failed batch: the second run starts after the last inserted object and ends as a clean run", async () => {
    const store = await fixture();
    const clean = new FakeCh();
    await rebuildFromArchive(opts(store, clean));
    const ch = new FakeCh();
    ch.failInsertAt = 3;
    const progressFile = tmpFile();
    await expect(rebuildFromArchive(opts(store, ch, { progressFile }))).rejects.toThrow(/Memory limit/);
    expect(fs.existsSync(progressFile)).toBe(true);
    const r = await rebuildFromArchive(opts(store, ch, { progressFile }));
    expect(r.objects_resumed).toBeGreaterThan(0);
    expect(fs.existsSync(progressFile)).toBe(false);
    expect(ch.finalRows(RAW_TABLES.logs)).toEqual(clean.finalRows(RAW_TABLES.logs));
    expect(ch.finalRows(RAW_TABLES.traces)).toEqual(clean.finalRows(RAW_TABLES.traces));
    expect(ch.rows(RAW_TABLES.logs).length).toBe(clean.rows(RAW_TABLES.logs).length);
  });

  it("progress from another window is not resumed", async () => {
    const store = await fixture();
    const ch = new FakeCh();
    ch.failInsertAt = 2;
    const progressFile = tmpFile();
    await expect(rebuildFromArchive(opts(store, ch, { progressFile, to: new Date("2026-12-23T00:00:00Z") }))).rejects.toThrow();
    const r = await rebuildFromArchive(opts(store, ch, { progressFile }));
    expect(r.objects_resumed).toBe(0);
  });

  it("property: replaying twice equals replaying once after the merge, and the rows are the mapped records", async () => {
    const hour = fc.constantFrom("2026/12/21/18", "2026/12/21/19", "2026/12/22/00");
    const object = fc.oneof(
      fc.record({ tool: fc.constantFrom("claude-code", "codex"), signal: fc.constant("logs"), hour, body: logRequest, enc: fc.constantFrom<Encoding>("plain", "stored", "gzip") }),
      fc.record({ tool: fc.constantFrom("claude-code", "codex"), signal: fc.constant("traces"), hour, body: spanRequest, enc: fc.constantFrom<Encoding>("plain", "stored", "gzip") }),
    );
    await fc.assert(
      fc.property(fc.array(object, { maxLength: 6 }), fc.integer({ min: 1, max: 5 }), async (objects, batchRows) => {
        const store = new MemoryStore();
        // Each object also stored a second time (a retry) half of the time.
        for (const [i, o] of objects.entries()) {
          await store.put(key(o.tool, o.signal, o.hour, `o${i}`), encode(o.body, o.enc));
          if (i % 2 === 0) await store.put(key(o.tool, o.signal, o.hour, `r${i}`), encode(o.body, "gzip"));
        }
        const ch = new FakeCh();
        await rebuildFromArchive(opts(store, ch, { batchRows }));
        const once = { logs: ch.rows(RAW_TABLES.logs).toSorted(), traces: ch.rows(RAW_TABLES.traces).toSorted() };
        await rebuildFromArchive(opts(store, ch, { batchRows }));
        expect({ logs: ch.rows(RAW_TABLES.logs).toSorted(), traces: ch.rows(RAW_TABLES.traces).toSorted() }).toEqual(once);
        expect(once.logs).toEqual([...new Set(objects.filter((o) => o.signal === "logs").flatMap((o) => logRows(o.body).map(logLine)))].toSorted());
        expect(once.traces).toEqual([...new Set(objects.filter((o) => o.signal === "traces").flatMap((o) => spanRows(o.body).map(spanLine)))].toSorted());
      }),
      { numRuns: 60 },
    );
  });
});

describe("keyInWindow", () => {
  const k = key("codex", "logs", "2026/12/21/18", "a");
  it("includes a key whose hour overlaps [from, to]", () => {
    expect(keyInWindow(k, null, null)).toBe(true);
    expect(keyInWindow(k, new Date("2026-12-21T18:59:59Z"), null)).toBe(true);
    expect(keyInWindow(k, new Date("2026-12-21T19:00:00Z"), null)).toBe(false);
    expect(keyInWindow(k, null, new Date("2026-12-21T18:00:00Z"))).toBe(true);
    expect(keyInWindow(k, null, new Date("2026-12-21T17:59:59Z"))).toBe(false);
    expect(keyInWindow("app/wt/svc/logs/2026/12/21/18/x.json.gz", null, null)).toBe(false);
  });
});
