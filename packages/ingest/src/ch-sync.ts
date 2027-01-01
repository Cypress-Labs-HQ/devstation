/**
 * Keeping ClickHouse in step with the archive once the collector writes live (docs/plans/clickhouse.md
 * M3). The archive is the source of truth; ClickHouse is derived, so every repair is a replay of
 * archive objects (`rebuildFromArchive`), and the record hash absorbs any overlap with live rows.
 *
 * - **Catch-up** (`devstation up`, in the background): from ClickHouse's newest row minus a margin,
 *   or the whole archive when the tables are empty, to now. It covers the start of dual-write and an
 *   outage the collector's queue did not cover.
 * - **Replay marker** (`clickhouse-replay.json`): before a migration that loses live rows (a
 *   rebuild's copy) or changes the mapping (`-- replay: all`), the window it needs is written down, so
 *   a daemon that stops before the replay ends still replays it at the next `up`.
 * - **Retention**: the Settings retention as the tables' TTL, and partition drops by event day for the
 *   daily retention job and the one-off purge.
 * - **Storage**: the `otel` tables' bytes and rows, from `system.tables`.
 */
import fs from "node:fs";
import path from "node:path";
import { STATE_FILES, type AgentTool, type StoreClient } from "@devstation/contracts";
import { replayOf, type Migration } from "./ch-migrate.ts";
import { RAW_TABLES, rebuildFromArchive, type RebuildResult } from "./ch-replay.ts";
import type { ChClient } from "./clickhouse.ts";

const DAY_MS = 86_400_000;
/** The overlap replayed before a catch-up's start: rows near the boundary may not have been written yet. */
export const CATCH_UP_MARGIN_MS = 3_600_000;

const RAW = [RAW_TABLES.logs, RAW_TABLES.traces] as const;

// ---------------------------------------------------------------- replay marker

export interface ReplayMarker {
  /** ISO start of the window still to replay; null: the whole archive. */
  from: string | null;
  reason: string;
}

const markerFile = (stateDir: string): string => path.join(stateDir, STATE_FILES.clickhouseReplay);

/** The pending replay, or null. A file that cannot be read asks for the whole archive: never a silent skip. */
export function readReplayMarker(stateDir: string): ReplayMarker | null {
  const file = markerFile(stateDir);
  if (!fs.existsSync(file)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ReplayMarker> | null;
    const from = m?.from;
    if ((from === null || (typeof from === "string" && !Number.isNaN(Date.parse(from)))) && typeof m?.reason === "string") return { from, reason: m.reason };
  } catch {
    // Unreadable: below.
  }
  return { from: null, reason: `unreadable ${STATE_FILES.clickhouseReplay}` };
}

/** Writes the marker; an existing one is widened, never narrowed (the earlier start wins). */
export function writeReplayMarker(stateDir: string, m: ReplayMarker): void {
  const prev = readReplayMarker(stateDir);
  const from = prev === null ? m.from : earliest(prev.from, m.from);
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = `${markerFile(stateDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ from, reason: m.reason })}\n`);
  fs.renameSync(tmp, markerFile(stateDir));
}

export function clearReplayMarker(stateDir: string): void {
  fs.rmSync(markerFile(stateDir), { force: true });
}

/** The earlier of two window starts (null, the whole archive, is earliest). */
function earliest(a: string | null, b: string | null): string | null {
  if (a === null || b === null) return null;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/** The replay the pending migrations need, or null; `now` is before the first of them starts. */
export function replayFor(pending: readonly Migration[], now: Date): ReplayMarker | null {
  let marker: ReplayMarker | null = null;
  for (const m of pending) {
    const mode = replayOf(m);
    if (mode === "none") continue;
    const reason = `migration ${m.version} (${m.name})`;
    if (mode === "all") return { from: null, reason };
    marker ??= { from: new Date(now.getTime() - CATCH_UP_MARGIN_MS).toISOString(), reason };
  }
  return marker;
}

// ---------------------------------------------------------------- catch-up

/**
 * The newest row time over the raw tables: the earlier of the two tables' newest rows (a table with
 * no rows is ignored), rows dated more than an hour ahead ignored (a skewed clock must not hide a
 * gap). Null when both tables are empty.
 */
export async function latestRowTime(client: ChClient): Promise<Date | null> {
  let latest: number | null = null;
  for (const table of RAW) {
    const [row] = await client.query(`SELECT count() AS n, toUnixTimestamp64Milli(max(Timestamp)) AS t FROM ${table} WHERE Timestamp <= now64(9) + INTERVAL 1 HOUR`);
    if (Number(row?.n ?? 0) === 0) continue;
    const t = Number(row?.t);
    latest = latest === null ? t : Math.min(latest, t);
  }
  return latest === null ? null : new Date(latest);
}

/** Where a catch-up starts: the newest row minus the margin, or a pending marker's start if earlier; null: everything. */
export function catchUpFrom(latest: Date | null, marker: ReplayMarker | null): Date | null {
  if (latest === null || marker?.from === null) return null;
  const fromLatest = latest.getTime() - CATCH_UP_MARGIN_MS;
  return new Date(marker === null ? fromLatest : Math.min(fromLatest, Date.parse(marker.from)));
}

export interface CatchUpOptions {
  client: ChClient;
  store: StoreClient;
  stateDir: string;
  /** From `catchUpFrom`; null replays the whole archive. */
  from: Date | null;
  progress?: (p: Record<string, unknown>) => void;
}

/**
 * Replays the archive from `from` to now (`rebuildFromArchive`, no resume file: the window is short,
 * or the marker keeps it). A marker the window covers is removed; a failure keeps it and throws.
 */
export async function catchUp(o: CatchUpOptions): Promise<RebuildResult> {
  const marker = readReplayMarker(o.stateDir);
  const r = await rebuildFromArchive({ store: o.store, client: o.client, dryRun: false, from: o.from, to: null, progressFile: null, ...(o.progress === undefined ? {} : { progress: o.progress }) });
  if (marker !== null && (o.from === null || (marker.from !== null && o.from.getTime() <= Date.parse(marker.from)))) clearReplayMarker(o.stateDir);
  return r;
}

// ---------------------------------------------------------------- retention

const TTL_DAYS = /\bTTL toDateTime\(Timestamp\) \+ toIntervalDay\((\d+)\)/;

/** The days of a raw table's TTL, from `system.tables.engine_full`; null without one. */
export function ttlDaysOf(engineFull: string): number | null {
  const m = TTL_DAYS.exec(engineFull);
  return m === null ? null : Number(m[1]);
}

/**
 * Sets both raw tables' TTL to `retention.agent_days` where it differs (docs/plans/clickhouse.md §6).
 * With `ttl_only_drop_parts` and daily partitions, expiry drops whole days, as the archive's rule does.
 */
export async function syncTtl(client: ChClient, days: number): Promise<{ days: number; changed: string[] }> {
  if (!Number.isInteger(days) || days < 1) throw new Error(`retention.agent_days must be a positive integer, got ${days}`);
  const names = RAW.map((t) => t.split(".")[1] ?? "");
  const rows = await client.query(`SELECT name, engine_full FROM system.tables WHERE database = 'otel' AND name IN (${names.map((n) => `'${n}'`).join(", ")})`);
  const changed: string[] = [];
  for (const r of rows) {
    const name = String(r.name);
    if (!names.includes(name) || ttlDaysOf(String(r.engine_full)) === days) continue;
    await client.exec(`ALTER TABLE otel.${name} MODIFY TTL toDateTime(Timestamp) + INTERVAL ${days} DAY DELETE`);
    changed.push(name);
  }
  return { days, changed: changed.toSorted() };
}

/**
 * The first day kept by a cutoff of N days: the day after the last whole day that ended at least N
 * days ago. The same day as the archive purge's `keep_from` (retention.ts `agentPurgePlan`).
 */
export function keepFromDay(olderThanDays: number, now: Date): string {
  const lastGone = Math.floor((now.getTime() - (olderThanDays + 1) * DAY_MS) / DAY_MS) * DAY_MS;
  return new Date(lastGone + DAY_MS).toISOString().slice(0, 10);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function checkDay(day: string): void {
  if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) throw new Error(`not a day: ${day}`);
}

export interface ChPurged {
  /** Partitions (table × day) dropped. */
  partitions: number;
  rows: number;
}

/** Drops every partition (event day) before `keepFrom` in both raw tables; rows counted first. */
export async function dropPartitionsBefore(client: ChClient, keepFrom: string): Promise<ChPurged> {
  checkDay(keepFrom);
  const out: ChPurged = { partitions: 0, rows: 0 };
  for (const table of RAW) {
    const parts = await client.query(`SELECT _partition_id AS id, count() AS n FROM ${table} WHERE toDate(Timestamp) < toDate('${keepFrom}') GROUP BY id ORDER BY id`);
    for (const p of parts) {
      const id = String(p.id);
      if (!/^\d{8}$/.test(id)) throw new Error(`unexpected partition id ${id} in ${table}`);
      await client.exec(`ALTER TABLE ${table} DROP PARTITION ID '${id}'`);
      out.partitions += 1;
      out.rows += Number(p.n);
    }
  }
  return out;
}

/**
 * The one-off purge's ClickHouse half: partitions before `keep_from` for all tools, or with a tool a
 * lightweight DELETE of its rows before that day. ClickHouse cuts by event day, the archive by the
 * key's write day; both keep the `keep_from` day whole.
 */
export async function purgeClickHouse(client: ChClient, input: { keep_from: string; tool?: AgentTool }): Promise<ChPurged> {
  checkDay(input.keep_from);
  if (input.tool === undefined) return dropPartitionsBefore(client, input.keep_from);
  if (!/^[a-z-]+$/.test(input.tool)) throw new Error(`not a tool: ${input.tool}`);
  const where = `tool = '${input.tool}' AND Timestamp < toDateTime64('${input.keep_from} 00:00:00', 9, 'UTC')`;
  let rows = 0;
  for (const table of RAW) {
    const [row] = await client.query(`SELECT count() AS n FROM ${table} WHERE ${where}`);
    const n = Number(row?.n ?? 0);
    if (n === 0) continue;
    await client.exec(`DELETE FROM ${table} WHERE ${where}`);
    rows += n;
  }
  return { partitions: 0, rows };
}

// ---------------------------------------------------------------- storage

/** Bytes on disk and rows of every `otel` table (`system.tables`, which the writer may read for its own database). */
export async function clickhouseSize(client: ChClient): Promise<{ bytes: number; rows: number }> {
  const [row] = await client.query("SELECT sum(total_bytes) AS bytes, sum(total_rows) AS rows FROM system.tables WHERE database = 'otel'");
  return { bytes: Number(row?.bytes ?? 0), rows: Number(row?.rows ?? 0) };
}
