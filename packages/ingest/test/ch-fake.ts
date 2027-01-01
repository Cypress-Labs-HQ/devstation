/**
 * An in-memory ClickHouse for the rebuild and dimension tests. Raw tables model ReplacingMergeTree on
 * the record hash: a row is its JSONEachRow line (a pure function of every exporter column, as
 * rec_hash is), parts keep duplicates until `OPTIMIZE … PARTITION ID … FINAL` merges a partition.
 * Other tables keep their inserted rows; `replaceTable`'s staging and EXCHANGE are modelled.
 */
import type { ChClient } from "../src/clickhouse.ts";

const INSERT = /^INSERT INTO (\S+) SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow\n/;

export const partitionOfLine = (line: string): string => {
  const ts = (JSON.parse(line) as { Timestamp?: string }).Timestamp ?? "";
  return ts.slice(0, 10).replaceAll("-", "");
};

const dayOfLine = (line: string): string => ((JSON.parse(line) as { Timestamp?: string }).Timestamp ?? "").slice(0, 10);
const toolOfLine = (line: string): string => (JSON.parse(line) as { ResourceAttributes?: Record<string, string> }).ResourceAttributes?.["devstation.tool"] ?? "";

export class FakeCh implements ChClient {
  /** Table to rows (raw tables: JSON lines; others: parsed objects). */
  tables = new Map<string, string[]>();
  executed: string[] = [];
  queries: string[] = [];
  /** Throws on the n-th INSERT (1-based), once. */
  failInsertAt: number | null = null;
  inserts = 0;
  /** Answers for queries the test scripts (matched by substring). */
  answers: { match: string; rows: Record<string, unknown>[] }[] = [];
  down = false;
  /** TTL days per raw table (`engine_full`), changed by `MODIFY TTL`. */
  ttl = new Map<string, number>([
    ["otel_logs", 365],
    ["otel_traces", 365],
  ]);
  /** Overrides otel_traces' newest row time (epoch ms) for `latestRowTime`. */
  spanLatest: number | null = null;
  /**
   * Runs the migration files too: the migrations table is kept, other DDL (views and comments, 004,
 * included) is recorded and accepted
   * (`EXISTS TABLE` answers 0, so a rebuild migration creates its tables as written). `DROP TABLE` of a
   * raw table empties it, as migration 003 does.
   */
  migrations = false;
  applied: Record<string, unknown>[] = [];

  ping(): Promise<void> {
    return this.down ? Promise.reject(new Error("fetch failed")) : Promise.resolve();
  }

  rows(table: string): string[] {
    return this.tables.get(table) ?? [];
  }

  /** Distinct rows: what `FINAL` reads. */
  finalRows(table: string): string[] {
    return [...new Set(this.rows(table))].toSorted();
  }

  exec(sql: string): Promise<void> {
    if (this.down) return Promise.reject(new Error("fetch failed"));
    this.executed.push(sql.split("\n", 1)[0] ?? "");
    const ins = INSERT.exec(sql);
    if (ins !== null) {
      this.inserts += 1;
      if (this.failInsertAt === this.inserts) {
        this.failInsertAt = null;
        return Promise.reject(new Error("Code: 241. DB::Exception: Memory limit exceeded"));
      }
      const table = ins[1] ?? "";
      const lines = sql.slice(ins[0].length).split("\n").filter((l) => l !== "");
      for (const l of lines) JSON.parse(l);
      this.tables.set(table, [...this.rows(table), ...lines]);
      return Promise.resolve();
    }
    let m = /^OPTIMIZE TABLE (\S+) PARTITION ID '(\d{8})' FINAL$/.exec(sql);
    if (m !== null) {
      const [table = "", id = ""] = [m[1], m[2]];
      const seen = new Set<string>();
      this.tables.set(
        table,
        this.rows(table).filter((l) => {
          if (partitionOfLine(l) !== id) return true;
          if (seen.has(l)) return false;
          seen.add(l);
          return true;
        }),
      );
      return Promise.resolve();
    }
    m = /^ALTER TABLE (\S+) DROP PARTITION ID '(\d{8})'$/.exec(sql);
    if (m !== null) {
      const id = m[2] ?? "";
      this.tables.set(m[1] ?? "", this.rows(m[1] ?? "").filter((l) => partitionOfLine(l) !== id));
      return Promise.resolve();
    }
    m = /^DELETE FROM (\S+) WHERE tool = '([^']+)' AND Timestamp < toDateTime64\('(\d{4}-\d{2}-\d{2}) 00:00:00', 9, 'UTC'\)$/.exec(sql);
    if (m !== null) {
      const [table = "", tool = "", day = ""] = [m[1], m[2], m[3]];
      this.tables.set(table, this.rows(table).filter((l) => !(toolOfLine(l) === tool && dayOfLine(l) < day)));
      return Promise.resolve();
    }
    m = /^ALTER TABLE otel\.(\w+) MODIFY TTL toDateTime\(Timestamp\) \+ INTERVAL (\d+) DAY DELETE$/.exec(sql);
    if (m !== null) {
      this.ttl.set(m[1] ?? "", Number(m[2]));
      return Promise.resolve();
    }
    m = /^DROP TABLE (?:IF EXISTS )?(\S+)$/.exec(sql);
    if (m !== null) {
      this.tables.delete(m[1] ?? "");
      return Promise.resolve();
    }
    m = /^CREATE TABLE (\S+) AS (\S+)$/.exec(sql);
    if (m !== null) {
      this.tables.set(m[1] ?? "", []);
      return Promise.resolve();
    }
    m = /^EXCHANGE TABLES (\S+) AND (\S+)$/.exec(sql);
    if (m !== null) {
      const a = this.rows(m[1] ?? "");
      this.tables.set(m[1] ?? "", this.rows(m[2] ?? ""));
      this.tables.set(m[2] ?? "", a);
      return Promise.resolve();
    }
    if (this.migrations && /^(CREATE (DATABASE|TABLE|OR REPLACE VIEW)|DROP TABLE|ALTER TABLE \S+\s+(MODIFY COMMENT|ADD INDEX|MATERIALIZE INDEX))/.test(sql)) {
      const drop = /^DROP TABLE IF EXISTS (\S+) SYNC$/.exec(sql);
      if (drop !== null) this.tables.delete(drop[1] ?? "");
      return Promise.resolve();
    }
    return Promise.reject(new Error(`fake: unexpected exec ${sql.slice(0, 80)}`));
  }

  query(sql: string): Promise<Record<string, unknown>[]> {
    if (this.down) return Promise.reject(new Error("fetch failed"));
    this.queries.push(sql);
    const m = /^SELECT count\(\) AS n FROM (\S+) WHERE _partition_id IN \((.*)\)$/.exec(sql);
    if (m !== null) {
      const ids = new Set((m[2] ?? "").split(", ").map((s) => s.replace(/'/g, "")));
      return Promise.resolve([{ n: String(this.rows(m[1] ?? "").filter((l) => ids.has(partitionOfLine(l))).length) }]);
    }
    let q = /^SELECT count\(\) AS n, toUnixTimestamp64Milli\(max\(Timestamp\)\) AS t FROM (\S+) WHERE Timestamp <= now64\(9\) \+ INTERVAL 1 HOUR$/.exec(sql);
    if (q !== null) {
      const table = q[1] ?? "";
      if (table === "otel.otel_traces" && this.spanLatest !== null) return Promise.resolve([{ n: "1", t: String(this.spanLatest) }]);
      const times = this.rows(table).map((l) => Date.parse((JSON.parse(l) as { Timestamp: string }).Timestamp));
      return Promise.resolve([{ n: String(times.length), t: String(times.length === 0 ? 0 : Math.max(...times)) }]);
    }
    q = /^SELECT _partition_id AS id, count\(\) AS n FROM (\S+) WHERE toDate\(Timestamp\) < toDate\('(\d{4}-\d{2}-\d{2})'\) GROUP BY id ORDER BY id$/.exec(sql);
    if (q !== null) {
      const counts = new Map<string, number>();
      for (const l of this.rows(q[1] ?? "")) if (dayOfLine(l) < (q[2] ?? "")) counts.set(partitionOfLine(l), (counts.get(partitionOfLine(l)) ?? 0) + 1);
      return Promise.resolve([...counts].toSorted().map(([id, n]) => ({ id, n: String(n) })));
    }
    q = /^SELECT count\(\) AS n FROM (\S+) WHERE tool = '([^']+)' AND Timestamp < toDateTime64\('(\d{4}-\d{2}-\d{2}) 00:00:00', 9, 'UTC'\)$/.exec(sql);
    if (q !== null) {
      const [table = "", tool = "", day = ""] = [q[1], q[2], q[3]];
      return Promise.resolve([{ n: String(this.rows(table).filter((l) => toolOfLine(l) === tool && dayOfLine(l) < day).length) }]);
    }
    if (sql.startsWith("SELECT name, engine_full FROM system.tables")) {
      return Promise.resolve([...this.ttl].map(([name, days]) => ({ name, engine_full: `ReplacingMergeTree PARTITION BY toDate(Timestamp) ORDER BY (tool, session_id, Timestamp, rec_hash) TTL toDateTime(Timestamp) + toIntervalDay(${days}) SETTINGS index_granularity = 8192` })));
    }
    if (this.migrations && sql.includes("otel.schema_migrations")) return Promise.resolve(this.applied.map((r) => ({ ...r })));
    if (this.migrations && sql.startsWith("EXISTS TABLE")) return Promise.resolve([{ result: 0 }]);
    const a = this.answers.find((x) => sql.includes(x.match));
    if (a !== undefined) return Promise.resolve(a.rows.map((r) => ({ ...r })));
    return Promise.reject(new Error(`fake: unexpected query ${sql.slice(0, 80)}`));
  }

  insert(table: string, rows: Record<string, unknown>[]): Promise<void> {
    if (this.down) return Promise.reject(new Error("fetch failed"));
    if (!this.migrations || table !== "otel.schema_migrations") return Promise.reject(new Error("fake: insert() is only for the migrations table"));
    this.applied.push(...rows);
    return Promise.resolve();
  }
}
