/**
 * `-- apply: rebuild` migrations (ch-migrate.ts): an existing table whose CREATE changes engine or
 * ORDER BY is rebuilt by copy and EXCHANGE, keeping every row, and a run stopped at any statement
 * re-runs to the same end state. Against a fake that models tables, columns and rows.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { MIGRATIONS_TABLE, MigrationError, applyModeOf, checksumOf, migrate, splitStatements, type Migration } from "../src/ch-migrate.ts";
import type { ChClient } from "../src/clickhouse.ts";

const NOW = new Date("2027-01-01T00:00:00Z");

interface Column {
  name: string;
  default_type: string;
}
interface Table {
  engine: string;
  columns: Column[];
  rows: Record<string, string>[];
}

/** Columns of `(a String, b String MATERIALIZED a)`: name and default kind. */
function columnsOf(body: string): Column[] {
  return body.split(",").map((c) => {
    const [name = "", , kind = ""] = c.trim().split(/\s+/);
    return { name, default_type: kind === "MATERIALIZED" ? "MATERIALIZED" : "" };
  });
}

class TableCh implements ChClient {
  tables = new Map<string, Table>();
  migrations: Record<string, unknown>[] = [];
  /** Throws on this exec call (0-based), once. */
  crashAt: number | null = null;
  execs = 0;

  ping(): Promise<void> {
    return Promise.resolve();
  }

  private crash(): void {
    const n = this.execs++;
    if (this.crashAt === n) {
      this.crashAt = null;
      throw new Error("Code: 210. DB::NetException: Connection reset");
    }
  }

  exec(sql: string): Promise<void> {
    try {
      this.crash();
      this.run(sql);
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private run(sql: string): void {
    if (sql.startsWith("CREATE DATABASE") || sql.includes(MIGRATIONS_TABLE)) return;
    let m = /^CREATE TABLE( IF NOT EXISTS)? (\S+) \((.*)\) ENGINE = (\w+)/s.exec(sql);
    if (m !== null) {
      const name = m[2] ?? "";
      if (this.tables.has(name)) {
        if (m[1] !== undefined) return;
        throw new Error(`Code: 57. Table ${name} already exists`);
      }
      this.tables.set(name, { engine: m[4] ?? "", columns: columnsOf(m[3] ?? ""), rows: [] });
      return;
    }
    m = /^DROP TABLE( IF EXISTS)? (\S+)$/.exec(sql);
    if (m !== null) {
      if (!this.tables.delete(m[2] ?? "") && m[1] === undefined) throw new Error("Code: 60. Unknown table");
      return;
    }
    m = /^INSERT INTO (\S+) \((.*)\) SELECT (.*) FROM (\S+)$/.exec(sql);
    if (m !== null) {
      const to = this.table(m[1] ?? "");
      const from = this.table(m[4] ?? "");
      const cols = (m[2] ?? "").split(", ").map((c) => c.replace(/`/g, ""));
      for (const r of from.rows) to.rows.push(Object.fromEntries(cols.map((c) => [c, r[c] ?? ""])));
      return;
    }
    m = /^EXCHANGE TABLES (\S+) AND (\S+)$/.exec(sql);
    if (m !== null) {
      const a = this.table(m[1] ?? "");
      const b = this.table(m[2] ?? "");
      this.tables.set(m[1] ?? "", b);
      this.tables.set(m[2] ?? "", a);
      return;
    }
    throw new Error(`fake: unexpected ${sql}`);
  }

  private table(name: string): Table {
    const t = this.tables.get(name);
    if (t === undefined) throw new Error(`Code: 60. Unknown table ${name}`);
    return t;
  }

  query(sql: string): Promise<Record<string, unknown>[]> {
    if (sql.includes(MIGRATIONS_TABLE)) return Promise.resolve(this.migrations);
    let m = /^EXISTS TABLE (\S+)$/.exec(sql);
    if (m !== null) return Promise.resolve([{ result: this.tables.has(m[1] ?? "") ? 1 : 0 }]);
    m = /^DESCRIBE TABLE (\S+)$/.exec(sql);
    if (m !== null) {
      const t = this.tables.get(m[1] ?? "");
      return t === undefined ? Promise.reject(new Error("Code: 60. Unknown table")) : Promise.resolve(t.columns.map((c) => ({ ...c })));
    }
    return Promise.reject(new Error(`fake: unexpected query ${sql}`));
  }

  insert(table: string, rows: Record<string, unknown>[]): Promise<void> {
    if (table === MIGRATIONS_TABLE) this.migrations.push(...rows);
    return Promise.resolve();
  }
}

const migration = (version: number, sql: string): Migration => ({ version, name: `m${version}`, apply: applyModeOf(sql), sql, checksum: checksumOf(sql), statements: splitStatements(sql) });

const V1 = migration(1, "CREATE TABLE IF NOT EXISTS otel.t (a String, b String, m String MATERIALIZED a) ENGINE = MergeTree ORDER BY a;");
const V2 = migration(
  2,
  [
    "-- apply: rebuild",
    "CREATE TABLE IF NOT EXISTS otel.t (a String, b String, m String MATERIALIZED a, h String MATERIALIZED b) ENGINE = ReplacingMergeTree ORDER BY (a, h);",
    "CREATE TABLE IF NOT EXISTS otel.d (x String) ENGINE = MergeTree ORDER BY x;",
  ].join("\n"),
);

function seeded(rows: Record<string, string>[]): TableCh {
  const ch = new TableCh();
  ch.tables.set("otel.t", { engine: "MergeTree", columns: columnsOf("a String, b String, m String MATERIALIZED a"), rows: rows.map((r) => ({ ...r })) });
  ch.migrations.push({ version: 1, name: "m1", checksum: V1.checksum });
  return ch;
}

const endState = (ch: TableCh): { tables: string[]; engine: string | undefined; rows: Record<string, string>[] } => ({
  tables: [...ch.tables.keys()].toSorted(),
  engine: ch.tables.get("otel.t")?.engine,
  rows: (ch.tables.get("otel.t")?.rows ?? []).toSorted((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
});

describe("applyModeOf", () => {
  it("reads the first line's header; alter without one; anything else is refused", () => {
    expect(applyModeOf("-- apply: rebuild\nCREATE …")).toBe("rebuild");
    expect(applyModeOf("-- apply: alter\n")).toBe("alter");
    expect(applyModeOf("-- v1: tables\n-- apply: rebuild\n")).toBe("alter");
    expect(() => applyModeOf("-- apply: recreate\n")).toThrow(MigrationError);
  });
});

describe("a rebuild migration", () => {
  const ROWS = [
    { a: "1", b: "x" },
    { a: "2", b: "y" },
    { a: "2", b: "y" },
  ];

  it("rebuilds an existing table: the new engine, every row's inserted columns, no staging table left", async () => {
    const ch = seeded(ROWS);
    const r = await migrate(ch, [V1, V2], NOW);
    expect(r).toEqual({ from: 1, to: 2, applied: [2] });
    expect(endState(ch)).toEqual({ tables: ["otel.d", "otel.t"], engine: "ReplacingMergeTree", rows: endState(seeded(ROWS)).rows });
  });

  it("creates a table that does not exist yet as written (a fresh database)", async () => {
    const ch = new TableCh();
    await migrate(ch, [V1, V2], NOW);
    expect(endState(ch)).toEqual({ tables: ["otel.d", "otel.t"], engine: "ReplacingMergeTree", rows: [] });
  });

  it("an alter migration runs its CREATE as is, even over an existing table", async () => {
    const ch = seeded(ROWS);
    await migrate(ch, [V1, { ...V2, apply: "alter" }], NOW);
    expect(ch.tables.get("otel.t")?.engine).toBe("MergeTree");
  });

  it("property: stopped at any statement and run again, it ends as an uninterrupted run, with every row", async () => {
    const clean = seeded(ROWS);
    await migrate(clean, [V1, V2], NOW);
    const want = endState(clean);
    const total = clean.execs;
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: total - 1 }), fc.integer({ min: 0, max: 2 }), async (crashAt, extraRuns) => {
        const ch = seeded(ROWS);
        ch.crashAt = crashAt;
        await expect(migrate(ch, [V1, V2], NOW)).rejects.toThrow(/Connection reset/);
        for (let i = 0; i <= extraRuns; i++) await migrate(ch, [V1, V2], NOW);
        expect(endState(ch)).toEqual(want);
        expect(ch.migrations.map((m) => m.version)).toEqual([1, 2]);
      }),
    );
  });
});
