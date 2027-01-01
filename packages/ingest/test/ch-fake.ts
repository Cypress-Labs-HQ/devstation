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
    const a = this.answers.find((x) => sql.includes(x.match));
    if (a !== undefined) return Promise.resolve(a.rows.map((r) => ({ ...r })));
    return Promise.reject(new Error(`fake: unexpected query ${sql.slice(0, 80)}`));
  }

  insert(): Promise<void> {
    return Promise.reject(new Error("fake: insert() is not used"));
  }
}
