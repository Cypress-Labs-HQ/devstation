/**
 * The ClickHouse migration runner against a fake client: versioned SQL files applied in order, a
 * recorded schema version, idempotent, refusing a downgrade or an edited migration.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  MIGRATIONS_DIR,
  MIGRATIONS_TABLE,
  MigrationError,
  checksumOf,
  latestVersion,
  loadMigrations,
  migrate,
  schemaVersion,
  splitStatements,
  type Migration,
} from "../src/ch-migrate.ts";
import type { ChClient } from "../src/clickhouse.ts";

const NOW = new Date("2027-01-01T00:00:00Z");

interface Recorded {
  version: number;
  name: string;
  checksum: string;
  applied_at: string;
}

/** An in-memory ClickHouse: records the migrations table and every other statement it runs. */
class FakeCh implements ChClient {
  rows: Recorded[] = [];
  executed: string[] = [];
  /** Statements that throw (a failing migration). */
  failOn = new Set<string>();
  hasTable = false;

  ping(): Promise<void> {
    return Promise.resolve();
  }

  exec(sql: string): Promise<void> {
    if (this.failOn.has(sql)) return Promise.reject(new Error(`Code: 62. DB::Exception: Syntax error in ${sql}`));
    if (sql.includes(MIGRATIONS_TABLE)) this.hasTable = true;
    else if (!/^CREATE DATABASE IF NOT EXISTS otel$/.test(sql)) this.executed.push(sql);
    return Promise.resolve();
  }

  query(sql: string): Promise<Record<string, unknown>[]> {
    if (!sql.includes(MIGRATIONS_TABLE)) return Promise.reject(new Error(`unexpected query ${sql}`));
    if (!this.hasTable) return Promise.reject(new Error("Code: 60. DB::Exception: Unknown table"));
    return Promise.resolve(this.rows.toSorted((a, b) => a.version - b.version).map((r) => ({ ...r })));
  }

  insert(table: string, rows: Record<string, unknown>[]): Promise<void> {
    if (table !== MIGRATIONS_TABLE) return Promise.reject(new Error(`unexpected insert into ${table}`));
    for (const r of rows) this.rows.push(r as unknown as Recorded);
    return Promise.resolve();
  }

  state(): { rows: Omit<Recorded, "applied_at">[]; executed: string[] } {
    return { rows: this.rows.map(({ version, name, checksum }) => ({ version, name, checksum })), executed: [...this.executed] };
  }
}

const mig = (version: number, statements: string[], name = `m${version}`): Migration => {
  const sql = statements.map((s) => `${s};\n`).join("");
  return { version, name, apply: "alter", sql, checksum: checksumOf(sql), statements };
};

describe("migrate", () => {
  it("applies pending migrations in version order, whatever order they are given in, and records each", async () => {
    const ch = new FakeCh();
    const r = await migrate(ch, [mig(3, ["C3"]), mig(1, ["A1", "B1"]), mig(2, ["A2"])], NOW);
    expect(ch.executed).toEqual(["A1", "B1", "A2", "C3"]);
    expect(ch.rows.map((x) => x.version)).toEqual([1, 2, 3]);
    expect(r).toEqual({ from: 0, to: 3, applied: [1, 2, 3] });
    expect(ch.rows[0]).toMatchObject({ name: "m1", checksum: checksumOf("A1;\nB1;\n") });
    expect(ch.rows[0]?.applied_at).toBe("2027-01-01 00:00:00.000");
  });

  it("is a no-op the second time", async () => {
    const ch = new FakeCh();
    const all = [mig(1, ["A1"]), mig(2, ["A2"])];
    await migrate(ch, all, NOW);
    const before = ch.state();
    expect(await migrate(ch, all, NOW)).toEqual({ from: 2, to: 2, applied: [] });
    expect(ch.state()).toEqual(before);
  });

  it("applies only what is new after an upgrade", async () => {
    const ch = new FakeCh();
    await migrate(ch, [mig(1, ["A1"])], NOW);
    expect(await migrate(ch, [mig(1, ["A1"]), mig(2, ["A2"])], NOW)).toEqual({ from: 1, to: 2, applied: [2] });
    expect(ch.executed).toEqual(["A1", "A2"]);
  });

  it("refuses a downgrade: the database is newer than this code, and nothing runs", async () => {
    const ch = new FakeCh();
    await migrate(ch, [mig(1, ["A1"]), mig(2, ["A2"]), mig(3, ["A3"])], NOW);
    const before = ch.state();
    await expect(migrate(ch, [mig(1, ["A1"]), mig(2, ["A2"])], NOW)).rejects.toThrow(MigrationError);
    await expect(migrate(ch, [mig(1, ["A1"]), mig(2, ["A2"])], NOW)).rejects.toThrow(/schema version 3 is newer than this code's 2/);
    expect(ch.state()).toEqual(before);
  });

  it("refuses an applied migration whose SQL changed", async () => {
    const ch = new FakeCh();
    await migrate(ch, [mig(1, ["A1"])], NOW);
    await expect(migrate(ch, [mig(1, ["A1 edited"]), mig(2, ["A2"])], NOW)).rejects.toThrow(/migration 1 .*checksum/);
    expect(ch.executed).toEqual(["A1"]);
  });

  it("refuses duplicate versions", async () => {
    await expect(migrate(new FakeCh(), [mig(1, ["A"]), mig(1, ["B"])], NOW)).rejects.toThrow(/duplicate migration version 1/);
  });

  it("records nothing for a migration that fails, and a re-run applies it", async () => {
    const ch = new FakeCh();
    ch.failOn.add("B2");
    const all = [mig(1, ["A1"]), mig(2, ["A2", "B2"]), mig(3, ["A3"])];
    await expect(migrate(ch, all, NOW)).rejects.toThrow(/migration 2 \(m2\).*Syntax error/);
    expect(ch.rows.map((x) => x.version)).toEqual([1]);
    ch.failOn.clear();
    expect(await migrate(ch, all, NOW)).toEqual({ from: 1, to: 3, applied: [2, 3] });
  });

  it("property: applying any prefix twice equals applying it once", async () => {
    const statement = fc.stringMatching(/^[A-Z][A-Za-z0-9 _]{0,12}$/);
    const migrations = fc.array(fc.array(statement, { minLength: 1, maxLength: 4 }), { maxLength: 6 }).map((ms) => ms.map((s, i) => mig(i + 1, s)));
    await fc.assert(
      fc.property(migrations, fc.nat(), async (all, k) => {
        const prefix = all.slice(0, k % (all.length + 1));
        const once = new FakeCh();
        await migrate(once, prefix, NOW);
        const twice = new FakeCh();
        await migrate(twice, prefix, NOW);
        const second = await migrate(twice, prefix, NOW);
        expect(second.applied).toEqual([]);
        expect(twice.state()).toEqual(once.state());
        // And the rest applies on top as if all had run at once.
        const full = new FakeCh();
        await migrate(full, all, NOW);
        await migrate(twice, all, NOW);
        expect(twice.state()).toEqual(full.state());
      }),
    );
  });
});

describe("schemaVersion", () => {
  it("is 0 before any migration, then the highest applied version", async () => {
    const ch = new FakeCh();
    expect(await schemaVersion(ch)).toBe(0);
    await migrate(ch, [mig(1, ["A"]), mig(2, ["B"])], NOW);
    expect(await schemaVersion(ch)).toBe(2);
  });
});

describe("splitStatements", () => {
  it("splits on semicolons outside strings, quoted names and comments, and drops comments-only pieces", () => {
    const sql = [
      "-- header; not a statement",
      "CREATE TABLE a (x String DEFAULT ';') ENGINE = Memory;",
      "/* block; comment */ SELECT `we;ird`, \"q;q\" FROM a;",
      "SELECT 'it''s; fine', 'back\\'; slash';",
      "-- trailing comment only",
    ].join("\n");
    expect(splitStatements(sql)).toEqual([
      "CREATE TABLE a (x String DEFAULT ';') ENGINE = Memory",
      "/* block; comment */ SELECT `we;ird`, \"q;q\" FROM a",
      "SELECT 'it''s; fine', 'back\\'; slash'",
    ]);
  });

  it("property: statements joined with semicolons split back into themselves", async () => {
    const stmt = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ,()'=]{0,20}$/).filter((s) => (s.match(/'/g) ?? []).length % 2 === 0);
    await fc.assert(
      fc.property(fc.array(stmt, { minLength: 1, maxLength: 5 }), (stmts) => {
        const trimmed = stmts.map((s) => s.trim()).filter((s) => s !== "");
        expect(splitStatements(trimmed.map((s) => `${s};`).join("\n"))).toEqual(trimmed);
      }),
    );
  });
});

describe("the shipped migrations", () => {
  const shipped = loadMigrations(MIGRATIONS_DIR);

  it("are numbered from 1 with no gaps, named NNN_name.sql", () => {
    expect(shipped.map((m) => m.version)).toEqual(shipped.map((_, i) => i + 1));
    expect(shipped[0]?.name).toBe("otel_schema");
    expect(latestVersion(shipped)).toBe(shipped.length);
  });

  it("001 creates the otel database, otel_logs and otel_traces, each statement safe to re-run", () => {
    const first = shipped[0];
    expect(first?.statements.map((s) => /^CREATE (DATABASE|TABLE) IF NOT EXISTS (\S+)/.exec(s)?.[2])).toEqual(["otel", "otel.otel_logs", "otel.otel_traces"]);
  });

  it("001 has the team-hosting columns (engineer, team) from M1, empty locally", () => {
    for (const table of ["otel_logs", "otel_traces"]) {
      const create = shipped[0]?.statements.find((s) => s.includes(`otel.${table}`)) ?? "";
      expect(create).toMatch(/`engineer` LowCardinality\(String\) MATERIALIZED ResourceAttributes\['devstation\.engineer'\]/);
      expect(create).toMatch(/`team` LowCardinality\(String\) MATERIALIZED ResourceAttributes\['devstation\.team'\]/);
    }
  });

  it("checksums are pinned: an applied migration's SQL never changes", () => {
    expect(shipped.map((m) => [m.version, m.checksum])).toEqual([
      [1, "88fd13410d47a8d19a2704df124604554a0ba54b7c245c3278484ab6ec355860"],
      [2, "ad9fdcd9e4a790501a652370cc257a98121d03976b0a167d42e96ba3a439e99d"],
      [3, "f8980dad4c3f0b1999a6574dead962eb2fbec6e798ab14d446a2b9fc71ace509"],
      [4, "410e043ab97724749a572abf134e0bbab87fb5fc2cb1875f3168abf4b0d5f54c"],
      [5, "de7a03430f1a9ae6e572daf6663d5ebd719d4b4b096072bceeb2ed25a521c2f2"],
      [6, "771d51f068090e64afeff647eee862c31df7b2325892c75c9e55ac10721b5f8e"],
    ]);
  });
});
