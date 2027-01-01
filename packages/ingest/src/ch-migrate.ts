/**
 * ClickHouse schema migrations (docs/plans/clickhouse.md "Schema versioning"): numbered SQL files
 * `clickhouse/migrations/NNN_name.sql`, applied in order at `devstation up` when ClickHouse is on.
 * `otel.schema_migrations` records each applied version with the file's SHA-256, so a re-run is a
 * no-op, an edited applied migration is refused, and a database newer than the code is refused
 * (no downgrade). ClickHouse DDL is not transactional: every statement is written to be safe to
 * re-run (`IF NOT EXISTS`), and a migration is recorded only after all its statements succeed.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { errorMessage } from "@devstation/contracts";
import { CLICKHOUSE, ChError, type ChClient } from "./clickhouse.ts";

export const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "clickhouse", "migrations");
export const MIGRATIONS_TABLE = `${CLICKHOUSE.database}.schema_migrations`;

export interface Migration {
  version: number;
  name: string;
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

/** Every `NNN_name.sql` in a directory, in version order. */
export function loadMigrations(dir: string): Migration[] {
  return fs
    .readdirSync(dir)
    .flatMap((f) => {
      const m = FILE.exec(f);
      if (m === null) return [];
      const sql = fs.readFileSync(path.join(dir, f), "utf8");
      return [{ version: Number(m[1]), name: m[2] ?? "", sql, checksum: checksumOf(sql), statements: splitStatements(sql) }];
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
        await client.exec(sql);
      } catch (err) {
        throw new MigrationError(`migration ${m.version} (${m.name}) failed at statement ${i + 1}: ${errorMessage(err)}`, { cause: err });
      }
    }
    await client.insert(MIGRATIONS_TABLE, [{ version: m.version, name: m.name, checksum: m.checksum, applied_at: chTime(now) }]);
  }
  return { from, to: pending.length > 0 ? latest : from, applied: pending.map((m) => m.version) };
}
