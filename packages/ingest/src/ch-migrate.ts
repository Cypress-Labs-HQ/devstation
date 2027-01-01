/**
 * ClickHouse schema migrations (docs/plans/clickhouse.md "Schema versioning"): numbered SQL files
 * `clickhouse/migrations/NNN_name.sql`, applied in order at `devstation up` when ClickHouse is on.
 * `otel.schema_migrations` records each applied version with the file's SHA-256, so a re-run is a
 * no-op, an edited applied migration is refused, and a database newer than the code is refused
 * (no downgrade). ClickHouse DDL is not transactional: every statement is written to be safe to
 * re-run (`IF NOT EXISTS`), and a migration is recorded only after all its statements succeed.
 *
 * A file's first line may be `-- apply: alter` (the default) or `-- apply: rebuild`. In a rebuild
 * migration, a `CREATE TABLE IF NOT EXISTS db.t` whose table exists replaces it (an engine or ORDER BY
 * change, which ALTER cannot make): create `db.t__rebuild` from the statement, copy the inserted
 * (non-MATERIALIZED) columns both tables have, `EXCHANGE TABLES`, drop the old table. `db.t` holds all
 * rows at every step, so a run stopped anywhere re-runs cleanly (the copy is simply made again).
 * Rows inserted into `db.t` between the copy and the exchange are not carried over: with the live
 * writer (M3), the caller replays that window from the archive afterwards (`replayOf`, `ch-sync.ts`).
 *
 * A header line `-- replay: all` (in the leading comment block) asks for the whole archive to be
 * replayed once the migration is applied: for a change in how rows are mapped (M3's time fix).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "@devstation/contracts";
import { CLICKHOUSE, ChError, type ChClient } from "./clickhouse.ts";

export const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "clickhouse", "migrations");
export const MIGRATIONS_TABLE = `${CLICKHOUSE.database}.schema_migrations`;

export type ApplyMode = "alter" | "rebuild";

export interface Migration {
  version: number;
  name: string;
  /** From the file's `-- apply:` header; see the module comment. */
  apply: ApplyMode;
  /** The file's text; the checksum covers all of it. */
  sql: string;
  checksum: string;
  statements: string[];
}

export interface MigrateResult {
  /** Schema version before the run (0: none applied). */
  from: number;
  to: number;
  applied: number[];
}

export class MigrationError extends Error {}

export const checksumOf = (sql: string): string => crypto.createHash("sha256").update(sql).digest("hex");

/**
 * Statements of a SQL file: split on `;` outside quotes ('…', "…", `…`) and comments. `--` line
 * comments are dropped; pieces left empty are dropped.
 */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  const push = (): void => {
    const s = cur.trim();
    if (s !== "") out.push(s);
    cur = "";
  };
  while (i < sql.length) {
    const c = sql.charAt(i);
    const next = sql.charAt(i + 1);
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      cur += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      while (j < sql.length) {
        const d = sql.charAt(j);
        if (d === "\\") j += 2;
        else if (d === c && sql.charAt(j + 1) === c) j += 2;
        else if (d === c) break;
        else j += 1;
      }
      cur += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ";") push();
    else cur += c;
    i += 1;
  }
  push();
  return out;
}

const FILE = /^(\d{3})_([a-z0-9_]+)\.sql$/;
const APPLY = /^-- apply: (\S+)\s*$/;

/** The `-- apply:` header of a migration's first line; `alter` without one. */
export function applyModeOf(sql: string): ApplyMode {
  const m = APPLY.exec(sql.split("\n", 1)[0] ?? "");
  if (m === null) return "alter";
  if (m[1] === "alter" || m[1] === "rebuild") return m[1];
  throw new MigrationError(`unknown apply mode "${m[1] ?? ""}" (expected alter or rebuild)`);
}

/** What a migration needs replayed from the archive once applied. */
export type ReplayMode = "none" | "window" | "all";

const REPLAY = /^-- replay: (\S+)\s*$/;

/**
 * `all` for a `-- replay: all` header line (the leading comment block); else `window` for a rebuild
 * migration (the rows written during its copy), `none` for an alter.
 */
export function replayOf(m: Migration): ReplayMode {
  for (const line of m.sql.split("\n")) {
    if (!line.startsWith("--")) break;
    const r = REPLAY.exec(line);
    if (r === null) continue;
    if (r[1] === "all") return "all";
    throw new MigrationError(`migration ${m.version} (${m.name}): unknown replay "${r[1] ?? ""}" (expected all)`);
  }
  return m.apply === "rebuild" ? "window" : "none";
}

/** Every `NNN_name.sql` in a directory, in version order. */
export function loadMigrations(dir: string): Migration[] {
  return fs
    .readdirSync(dir)
    .flatMap((f) => {
      const m = FILE.exec(f);
      if (m === null) return [];
      const sql = fs.readFileSync(path.join(dir, f), "utf8");
      return [{ version: Number(m[1]), name: m[2] ?? "", apply: applyModeOf(sql), sql, checksum: checksumOf(sql), statements: splitStatements(sql) }];
    })
    .toSorted((a, b) => a.version - b.version);
}

export const latestVersion = (migrations: readonly Migration[]): number => Math.max(0, ...migrations.map((m) => m.version));

const BOOTSTRAP = [
  `CREATE DATABASE IF NOT EXISTS ${CLICKHOUSE.database}`,
  `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (version UInt32, name String, checksum String, applied_at DateTime64(3, 'UTC')) ENGINE = MergeTree ORDER BY version`,
];

interface Applied {
  version: number;
  name: string;
  checksum: string;
}

async function appliedRows(client: ChClient): Promise<Applied[]> {
  const rows = await client.query(`SELECT version, name, checksum FROM ${MIGRATIONS_TABLE} ORDER BY version`);
  return rows.map((r) => ({ version: Number(r.version), name: String(r.name), checksum: String(r.checksum) }));
}

/** ClickHouse "unknown table" (60) and "unknown database" (81). */
const isMissing = (err: unknown): boolean => err instanceof ChError ? err.code === 60 || err.code === 81 : /Code: (60|81)\./.test(errorMessage(err));

/** The highest applied version; 0 when nothing (not even the migrations table) exists. */
export async function schemaVersion(client: ChClient): Promise<number> {
  try {
    return Math.max(0, ...(await appliedRows(client)).map((r) => r.version));
  } catch (err) {
    if (isMissing(err)) return 0;
    throw err;
  }
}

const CREATE_TABLE = /^CREATE TABLE IF NOT EXISTS ([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b/i;

const quoteIdent = (name: string): string => `\`${name.replace(/`/g, "``")}\``;

/** Columns an INSERT writes (not MATERIALIZED, ALIAS or EPHEMERAL), from `DESCRIBE TABLE`. */
async function insertedColumns(client: ChClient, table: string): Promise<string[]> {
  const rows = await client.query(`DESCRIBE TABLE ${table}`);
  return rows.filter((r) => r.default_type === "" || r.default_type === "DEFAULT").map((r) => String(r.name));
}

async function tableExists(client: ChClient, table: string): Promise<boolean> {
  const [row] = await client.query(`EXISTS TABLE ${table}`);
  return Number(row?.result) === 1;
}

/** One statement of a migration; in a rebuild migration, an existing table's CREATE replaces it. */
async function runStatement(client: ChClient, m: Migration, sql: string): Promise<void> {
  const t = m.apply === "rebuild" ? CREATE_TABLE.exec(sql) : null;
  const table = t === null ? null : `${t[1] ?? ""}.${t[2] ?? ""}`;
  if (table === null || !(await tableExists(client, table))) {
    await client.exec(sql);
    return;
  }
  const next = `${table}__rebuild`;
  await client.exec(`DROP TABLE IF EXISTS ${next}`);
  await client.exec(sql.replace(CREATE_TABLE, `CREATE TABLE ${next}`));
  const old = new Set(await insertedColumns(client, table));
  const cols = (await insertedColumns(client, next)).filter((c) => old.has(c)).map(quoteIdent).join(", ");
  await client.exec(`INSERT INTO ${next} (${cols}) SELECT ${cols} FROM ${table}`);
  await client.exec(`EXCHANGE TABLES ${table} AND ${next}`);
  await client.exec(`DROP TABLE ${next}`);
}

/** `2027-01-01 00:00:00.000`, the DateTime64(3) text ClickHouse reads. */
const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

/** Applies every pending migration in version order; see the module comment for the guarantees. */
export async function migrate(client: ChClient, migrations: readonly Migration[], now: Date): Promise<MigrateResult> {
  const ordered = migrations.toSorted((a, b) => a.version - b.version);
  for (let k = 1; k < ordered.length; k++) {
    if (ordered[k]?.version === ordered[k - 1]?.version) throw new MigrationError(`duplicate migration version ${ordered[k]?.version ?? ""}`);
  }
  const latest = latestVersion(ordered);

  for (const sql of BOOTSTRAP) await client.exec(sql);
  const applied = await appliedRows(client);
  const from = Math.max(0, ...applied.map((r) => r.version));
  if (from > latest) {
    throw new MigrationError(`ClickHouse schema version ${from} is newer than this code's ${latest}; refusing to downgrade (run the newer Devstation, or drop the otel database to rebuild)`);
  }
  const done = new Set<number>();
  for (const r of applied) {
    const m = ordered.find((x) => x.version === r.version);
    if (m === undefined) throw new MigrationError(`applied migration ${r.version} (${r.name}) is unknown to this code`);
    if (m.checksum !== r.checksum) {
      throw new MigrationError(`migration ${r.version} (${r.name}) was applied with checksum ${r.checksum}, but this code's file has ${m.checksum}; applied migrations never change, add a new one`);
    }
    done.add(r.version);
  }
  const pending = ordered.filter((m) => !done.has(m.version));
  const early = pending.find((m) => m.version < from);
  if (early !== undefined) throw new MigrationError(`migration ${early.version} (${early.name}) is older than the applied version ${from}`);

  for (const m of pending) {
    for (const [i, sql] of m.statements.entries()) {
      try {
        await runStatement(client, m, sql);
      } catch (err) {
        throw new MigrationError(`migration ${m.version} (${m.name}) failed at statement ${i + 1}: ${errorMessage(err)}`, { cause: err });
      }
    }
    await client.insert(MIGRATIONS_TABLE, [{ version: m.version, name: m.name, checksum: m.checksum, applied_at: chTime(now) }]);
  }
  return { from, to: pending.length > 0 ? latest : from, applied: pending.map((m) => m.version) };
}
