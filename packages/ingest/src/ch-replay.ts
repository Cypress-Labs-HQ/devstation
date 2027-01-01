/**
 * ClickHouse rebuild from the archive (docs/plans/clickhouse.md M2, `devstation clickhouse rebuild`).
 *
 * - Reads the raw `agent/<tool>/{logs,traces}/` objects in key order, only with `list` and `get`: the
 *   archive is never written. Metrics stay in the archive only (decision D3).
 * - Maps each object to the exporter's rows (`ch-rows.ts`) and inserts them in batches.
 * - Idempotent: the tables are ReplacingMergeTree on the record hash, and the run ends with
 *   `OPTIMIZE … PARTITION … FINAL` on every partition it wrote, so a second run changes nothing.
 * - Resumable: after each batch the last object fully inserted is written to the progress file. A
 *   run over the same window continues after it; a finished run removes the file.
 * - The window is on the key hour (the collector's write hour): an object is read when its hour
 *   overlaps [from, to]. Rows keep their own event time, which can fall in the neighbouring hour.
 */
import fs from "node:fs";
import path from "node:path";
import { AGENT_TOOLS, parseRawKey, type StoreClient } from "@devstation/contracts";
import { inflateStored } from "@devstation/store";
import { CLICKHOUSE, type ChClient } from "./clickhouse.ts";
import { insertSql, logLine, logRows, spanLine, spanRows } from "./ch-rows.ts";

export const RAW_TABLES = { logs: `${CLICKHOUSE.database}.otel_logs`, traces: `${CLICKHOUSE.database}.otel_traces` } as const;
type RawSignal = keyof typeof RAW_TABLES;
const RAW_SIGNALS: readonly RawSignal[] = ["logs", "traces"];

export interface RebuildOptions {
  /** The archive; only `list` and `get` are called. */
  store: StoreClient;
  /** The writer; unused on a dry run. */
  client: ChClient;
  dryRun: boolean;
  from: Date | null;
  to: Date | null;
  /** Where progress is kept for a resume; null: no resume. */
  progressFile: string | null;
  /**
   * A batch is inserted at this many rows or bytes, whichever comes first. The writer's queries are
   * capped at 512 MiB, and an INSERT builds the text indexes of its parts in memory: on the live
   * archive a 16 MiB batch hit the cap (MEMORY_LIMIT_EXCEEDED), 4 MiB stays well under it.
   */
  batchRows?: number;
  batchBytes?: number;
  /** Objects fetched ahead of the one being mapped. */
  prefetch?: number;
  /** Progress lines (counts only). */
  progress?: (p: Record<string, unknown>) => void;
  now?: () => number;
}

export interface TableCounts {
  otel_logs: number;
  otel_traces: number;
}

export interface RebuildResult {
  dry_run: boolean;
  from: string | null;
  to: string | null;
  /** Objects in the window, and of them the ones an earlier, interrupted run had already inserted. */
  objects: number;
  objects_resumed: number;
  bytes: number;
  /** Objects that could not be read as OTLP JSON (skipped, keys logged). */
  unreadable: number;
  /** Rows mapped (dry run) or inserted by this run. */
  rows: TableCounts;
  /** Partitions (days) the rows fall in, per table: optimized at the end (a dry run only counts them). */
  partitions: TableCounts;
  /** After the merge: the rows in the partitions this run wrote. Null on a dry run. */
  rows_after: TableCounts | null;
  duration_ms: number;
}

interface Progress {
  v: 1;
  from: string | null;
  to: string | null;
  /** Per signal prefix, the last key whose rows are all inserted. */
  done: Record<string, string>;
  /** Partition ids written so far, per table. */
  partitions: Record<RawSignal, string[]>;
}

const HOUR_MS = 3_600_000;

/** True when the key's hour overlaps [from, to]. */
export function keyInWindow(key: string, from: Date | null, to: Date | null): boolean {
  const k = parseRawKey(key);
  if (k?.kind !== "agent") return false;
  const start = Date.parse(`${k.hour.replaceAll("/", "-").replace(/-(\d{2})$/, "T$1")}:00:00Z`);
  if (from !== null && start + HOUR_MS <= from.getTime()) return false;
  if (to !== null && start > to.getTime()) return false;
  return true;
}

function readProgress(file: string | null, from: string | null, to: string | null): Progress | null {
  if (file === null || !fs.existsSync(file)) return null;
  try {
    const p = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Progress> | null;
    if (p?.v !== 1 || p.from !== from || p.to !== to || typeof p.done !== "object" || typeof p.partitions !== "object") return null;
    return { v: 1, from, to, done: p.done, partitions: { logs: p.partitions.logs, traces: p.partitions.traces } };
  } catch {
    return null;
  }
}

function writeProgress(file: string | null, p: Progress): void {
  if (file === null) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(p)}\n`);
  fs.renameSync(tmp, file);
}

/** `toDate(Timestamp)`'s partition id (`YYYYMMDD`) of a nanosecond timestamp. */
export const partitionOf = (ns: bigint): string => new Date(Number(ns / 1_000_000n)).toISOString().slice(0, 10).replaceAll("-", "");

/** The rows of one archive object as JSONEachRow lines, with their partitions. Throws on bytes that are not OTLP JSON. */
export function objectLines(signal: RawSignal, bytes: Uint8Array): { lines: string[]; partitions: Set<string> } {
  const json: unknown = JSON.parse(inflateStored(bytes).toString("utf8"));
  const partitions = new Set<string>();
  if (signal === "logs") {
    const rows = logRows(json);
    for (const r of rows) partitions.add(partitionOf(r.Timestamp));
    return { lines: rows.map(logLine), partitions };
  }
  const rows = spanRows(json);
  for (const r of rows) partitions.add(partitionOf(r.Timestamp));
  return { lines: rows.map(spanLine), partitions };
}

const tableKey = (s: RawSignal): keyof TableCounts => (s === "logs" ? "otel_logs" : "otel_traces");

export async function rebuildFromArchive(o: RebuildOptions): Promise<RebuildResult> {
  const now = o.now ?? Date.now;
  const started = now();
  const batchRows = o.batchRows ?? 10_000;
  const batchBytes = o.batchBytes ?? 4 * 1024 * 1024;
  const prefetch = Math.max(1, o.prefetch ?? 8);
  const from = o.from?.toISOString() ?? null;
  const to = o.to?.toISOString() ?? null;
  const resumed = o.dryRun ? null : readProgress(o.progressFile, from, to);
  const progress: Progress = resumed ?? { v: 1, from, to, done: {}, partitions: { logs: [], traces: [] } };
  const result: RebuildResult = {
    dry_run: o.dryRun,
    from,
    to,
    objects: 0,
    objects_resumed: 0,
    bytes: 0,
    unreadable: 0,
    rows: { otel_logs: 0, otel_traces: 0 },
    partitions: { otel_logs: 0, otel_traces: 0 },
    rows_after: null,
    duration_ms: 0,
  };
  const partitions: Record<RawSignal, Set<string>> = { logs: new Set(progress.partitions.logs), traces: new Set(progress.partitions.traces) };
  let lastReport = now();
  const report = (stage: string, extra: Record<string, unknown> = {}): void => {
    o.progress?.({ stage, objects: result.objects, rows: { ...result.rows }, mb: Math.round(result.bytes / 1e5) / 10, elapsed_s: Math.round((now() - started) / 100) / 10, ...extra });
  };

  for (const tool of AGENT_TOOLS) {
    for (const signal of RAW_SIGNALS) {
      const prefix = `agent/${tool}/${signal}/`;
      const table = RAW_TABLES[signal];
      const after = progress.done[prefix];
      const inWindow = (await o.store.list(prefix)).filter((x) => keyInWindow(x.key, o.from, o.to));
      const objects = inWindow.filter((x) => after === undefined || x.key > after);
      result.objects += inWindow.length;
      result.objects_resumed += inWindow.length - objects.length;

      let lines: string[] = [];
      let bytes = 0;
      let lastKey: string | null = null;
      const flush = async (): Promise<void> => {
        if (lines.length > 0 && !o.dryRun) await o.client.exec(insertSql(table, lines));
        lines = [];
        bytes = 0;
        if (lastKey !== null && !o.dryRun) {
          progress.done[prefix] = lastKey;
          progress.partitions[signal] = [...partitions[signal]].toSorted();
          writeProgress(o.progressFile, progress);
        }
      };

      // A bounded window of gets in flight, consumed in key order.
      const gets = new Map<number, Promise<Uint8Array | null>>();
      const fetchAt = (i: number): void => {
        const obj = objects[i];
        if (obj !== undefined && !gets.has(i)) gets.set(i, o.store.get(obj.key));
      };
      for (let i = 0; i < objects.length; i++) {
        for (let k = i; k < i + prefetch; k++) fetchAt(k);
        const obj = objects[i];
        const body = await gets.get(i);
        gets.delete(i);
        if (obj === undefined) continue;
        if (body === null || body === undefined) {
          result.unreadable += 1;
          o.progress?.({ stage: "missing", key: obj.key });
          continue;
        }
        result.bytes += body.length;
        let mapped: { lines: string[]; partitions: Set<string> };
        try {
          mapped = objectLines(signal, body);
        } catch {
          result.unreadable += 1;
          o.progress?.({ stage: "unreadable", key: obj.key });
          continue;
        }
        for (const p of mapped.partitions) partitions[signal].add(p);
        for (const l of mapped.lines) {
          lines.push(l);
          bytes += l.length;
        }
        result.rows[tableKey(signal)] += mapped.lines.length;
        lastKey = obj.key;
        if (lines.length >= batchRows || bytes >= batchBytes) await flush();
        if (now() - lastReport >= 5_000) {
          lastReport = now();
          report("replay", { prefix });
        }
      }
      await flush();
    }
  }
  report("replayed");

  for (const signal of RAW_SIGNALS) result.partitions[tableKey(signal)] = partitions[signal].size;
  if (!o.dryRun) {
    const after: TableCounts = { otel_logs: 0, otel_traces: 0 };
    for (const signal of RAW_SIGNALS) {
      const ids = [...partitions[signal]].toSorted();
      for (const id of ids) await o.client.exec(`OPTIMIZE TABLE ${RAW_TABLES[signal]} PARTITION ID '${id}' FINAL`);
      if (ids.length > 0) {
        const [row] = await o.client.query(`SELECT count() AS n FROM ${RAW_TABLES[signal]} WHERE _partition_id IN (${ids.map((id) => `'${id}'`).join(", ")})`);
        after[tableKey(signal)] = Number(row?.n ?? 0);
      }
    }
    result.rows_after = after;
    if (o.progressFile !== null) fs.rmSync(o.progressFile, { force: true });
  }
  result.duration_ms = now() - started;
  return result;
}
