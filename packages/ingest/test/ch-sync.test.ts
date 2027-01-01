/**
 * Keeping ClickHouse in step with the archive once the collector writes live (docs/plans/clickhouse.md
 * M3): the replay a migration needs (a rebuild-mode copy loses rows written during it), the catch-up
 * window at `devstation up`, the TTL from Settings, the partition drops of retention and purge, and
 * the storage line. Against a MemoryStore archive and the fake ClickHouse.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { STATE_FILES } from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { checksumOf, loadMigrations, MIGRATIONS_DIR, replayOf, type Migration } from "../src/ch-migrate.ts";
import { logLine, logRows } from "../src/ch-rows.ts";
import { RAW_TABLES } from "../src/ch-replay.ts";
import {
  CATCH_UP_MARGIN_MS,
  catchUp,
  catchUpFrom,
  clearReplayMarker,
  clickhouseSize,
  dropPartitionsBefore,
  keepFromDay,
  latestRowTime,
  purgeClickHouse,
  readReplayMarker,
  replayFor,
  syncTtl,
  ttlDaysOf,
  writeReplayMarker,
} from "../src/ch-sync.ts";
import { FakeCh } from "./ch-fake.ts";

const NOW = new Date("2027-01-01T12:00:00Z");
const HOUR = 3_600_000;
const tmpDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "ch-sync-"));

const mig = (version: number, header: string, statements: string[] = ["SELECT 1"]): Migration => {
  const sql = `${header}\n${statements.map((s) => `${s};\n`).join("")}`;
  const apply = header.startsWith("-- apply: rebuild") ? "rebuild" : "alter";
  return { version, name: `m${version}`, apply, sql, checksum: checksumOf(sql), statements };
};

const sv = (s: string): { stringValue: string } => ({ stringValue: s });
const logsAt = (tool: string, msList: number[]): unknown => ({
  resourceLogs: [
    {
      resource: { attributes: [{ key: "service.name", value: sv(tool) }, { key: "devstation.tool", value: sv(tool) }] },
      scopeLogs: [{ scope: { name: "s" }, logRecords: msList.map((ms, i) => ({ timeUnixNano: (BigInt(ms) * 1_000_000n).toString(), body: sv(`r${i}`), attributes: [{ key: "session.id", value: sv("s1") }] })) }],
    },
  ],
});
const keyAt = (tool: string, ms: number, id: string): string => {
  const d = new Date(ms).toISOString();
  return `agent/${tool}/logs/${d.slice(0, 4)}/${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(11, 13)}/${id}.json`;
};

describe("replayOf: what a migration needs replayed from the archive once it is applied", () => {
  it("a rebuild migration: the window of its copy; an alter migration: nothing, unless its header says all", () => {
    expect(replayOf(mig(1, "-- apply: rebuild"))).toBe("window");
    expect(replayOf(mig(1, "-- apply: alter"))).toBe("none");
    expect(replayOf(mig(1, "-- v1"))).toBe("none");
    expect(replayOf(mig(1, "-- apply: alter\n-- replay: all"))).toBe("all");
    expect(replayOf(mig(1, "-- apply: rebuild\n-- replay: all"))).toBe("all");
    // Only the leading comment block is the header.
    expect(replayOf(mig(1, "-- apply: alter\nSELECT 2;\n-- replay: all"))).toBe("none");
    expect(() => replayOf(mig(1, "-- apply: alter\n-- replay: some"))).toThrow(/replay/);
  });

  it("the shipped migrations: 002 (rebuild) replays its window, 003 (the time fix) the whole archive, 004 and 005 (views) and 006 (an index) nothing", () => {
    const shipped = loadMigrations(MIGRATIONS_DIR);
    expect(shipped.map((m) => [m.version, replayOf(m)])).toEqual([
      [1, "none"],
      [2, "window"],
      [3, "all"],
      [4, "none"],
      [5, "none"],
      [6, "none"],
    ]);
  });
});

describe("replayFor: the marker written before pending migrations run", () => {
  it("nothing pending that needs one: null", () => {
    expect(replayFor([], NOW)).toBeNull();
    expect(replayFor([mig(3, "-- apply: alter")], NOW)).toBeNull();
  });

  it("a rebuild migration: from its start minus the margin (the rows written during its copy come back)", () => {
    expect(replayFor([mig(3, "-- apply: alter"), mig(4, "-- apply: rebuild")], NOW)).toEqual({ from: new Date(NOW.getTime() - CATCH_UP_MARGIN_MS).toISOString(), reason: "migration 4 (m4)" });
    expect(CATCH_UP_MARGIN_MS).toBe(HOUR);
  });

  it("any migration asking for all: the whole archive", () => {
    expect(replayFor([mig(3, "-- apply: rebuild"), mig(4, "-- apply: alter\n-- replay: all")], NOW)).toEqual({ from: null, reason: "migration 4 (m4)" });
  });
});

describe("the replay marker", () => {
  it("round-trips, is cleared, and a corrupt file means the whole archive (never a silent skip)", () => {
    const dir = tmpDir();
    expect(readReplayMarker(dir)).toBeNull();
    writeReplayMarker(dir, { from: "2027-01-01T10:00:00.000Z", reason: "x" });
    expect(readReplayMarker(dir)).toEqual({ from: "2027-01-01T10:00:00.000Z", reason: "x" });
    clearReplayMarker(dir);
    expect(readReplayMarker(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, STATE_FILES.clickhouseReplay), "{nope");
    expect(readReplayMarker(dir)).toEqual({ from: null, reason: `unreadable ${STATE_FILES.clickhouseReplay}` });
  });
});

describe("catchUpFrom: where the catch-up starts", () => {
  const latest = new Date("2027-01-01T05:59:59Z");

  it("from ClickHouse's latest row minus the margin", () => {
    expect(catchUpFrom(latest, null)).toEqual(new Date(latest.getTime() - HOUR));
  });

  it("empty tables, or a marker for the whole archive: from the beginning (null)", () => {
    expect(catchUpFrom(null, null)).toBeNull();
    expect(catchUpFrom(latest, { from: null, reason: "m" })).toBeNull();
  });

  it("property: never later than the latest row minus the margin, nor than a pending marker", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }), fc.option(fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }), { nil: null }), (l, m) => {
        const from = catchUpFrom(new Date(l), m === null ? null : { from: new Date(m).toISOString(), reason: "m" });
        expect(from).not.toBeNull();
        const t = from?.getTime() ?? 0;
        expect(t).toBeLessThanOrEqual(l - HOUR);
        if (m !== null) expect(t).toBeLessThanOrEqual(m);
        expect(t === l - HOUR || t === m).toBe(true);
      }),
    );
  });
});

describe("latestRowTime", () => {
  it("the earlier of the two tables' newest rows (rows dated in the future skipped); null when both are empty", async () => {
    const ch = new FakeCh();
    expect(await latestRowTime(ch)).toBeNull();
    const a = Date.parse("2027-01-01T05:00:00Z");
    const b = Date.parse("2027-01-01T05:59:59Z");
    await ch.exec(`INSERT INTO ${RAW_TABLES.logs} SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow\n${logRows(logsAt("claude-code", [a - HOUR, b])).map(logLine).join("\n")}`);
    expect(await latestRowTime(ch)).toEqual(new Date(b));
    ch.spanLatest = a;
    expect(await latestRowTime(ch)).toEqual(new Date(a));
    expect(ch.queries.every((q) => q.includes("Timestamp <= now64"))).toBe(true);
  });
});

describe("catchUp", () => {
  it("replays the archive from the window start to now, clears a marker it covers, and dedupes against live rows", async () => {
    const dir = tmpDir();
    const store = new MemoryStore();
    const old = Date.parse("2026-12-31T20:00:00Z");
    const recent = Date.parse("2027-01-01T11:30:00Z");
    await store.put(keyAt("claude-code", old, "a"), Buffer.from(JSON.stringify(logsAt("claude-code", [old]))));
    await store.put(keyAt("claude-code", recent, "b"), Buffer.from(JSON.stringify(logsAt("claude-code", [recent, recent + 1]))));
    const ch = new FakeCh();
    // A row the collector already wrote live: the replay inserts it again, and the merge keeps one.
    const [live] = logRows(logsAt("claude-code", [recent, recent + 1])).map(logLine);
    await ch.exec(`INSERT INTO ${RAW_TABLES.logs} SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow\n${live ?? ""}`);
    writeReplayMarker(dir, { from: "2027-01-01T11:00:00.000Z", reason: "migration 4" });
    const r = await catchUp({ client: ch, store, stateDir: dir, from: new Date("2027-01-01T10:00:00Z") });
    expect(r.objects).toBe(1);
    expect(ch.finalRows(RAW_TABLES.logs)).toHaveLength(2);
    expect(ch.rows(RAW_TABLES.logs)).toHaveLength(2);
    expect(readReplayMarker(dir)).toBeNull();
  });

  it("keeps a marker that starts before the window (a later up covers it)", async () => {
    const dir = tmpDir();
    writeReplayMarker(dir, { from: "2027-01-01T09:00:00.000Z", reason: "m" });
    await catchUp({ client: new FakeCh(), store: new MemoryStore(), stateDir: dir, from: new Date("2027-01-01T10:00:00Z") });
    expect(readReplayMarker(dir)).not.toBeNull();
    await catchUp({ client: new FakeCh(), store: new MemoryStore(), stateDir: dir, from: null });
    expect(readReplayMarker(dir)).toBeNull();
  });

  it("a failed replay keeps the marker", async () => {
    const dir = tmpDir();
    writeReplayMarker(dir, { from: null, reason: "m" });
    const store = new MemoryStore();
    await store.put(keyAt("claude-code", NOW.getTime(), "a"), Buffer.from(JSON.stringify(logsAt("claude-code", [NOW.getTime()]))));
    const ch = new FakeCh();
    ch.failInsertAt = 1;
    await expect(catchUp({ client: ch, store, stateDir: dir, from: null })).rejects.toThrow(/Memory limit/);
    expect(readReplayMarker(dir)).toEqual({ from: null, reason: "m" });
  });
});

describe("TTL follows Settings (retention.agent_days)", () => {
  it("reads the days from the table's engine", () => {
    expect(ttlDaysOf("ReplacingMergeTree PARTITION BY toDate(Timestamp) ORDER BY (tool) TTL toDateTime(Timestamp) + toIntervalDay(365) SETTINGS index_granularity = 8192")).toBe(365);
    expect(ttlDaysOf("MergeTree ORDER BY x")).toBeNull();
  });

  it("alters only a table whose TTL differs, and is a no-op the second time", async () => {
    const ch = new FakeCh();
    ch.ttl.set("otel_logs", 365);
    ch.ttl.set("otel_traces", 30);
    expect(await syncTtl(ch, 30)).toEqual({ days: 30, changed: ["otel_logs"] });
    expect(ch.executed.filter((s) => s.startsWith("ALTER"))).toEqual(["ALTER TABLE otel.otel_logs MODIFY TTL toDateTime(Timestamp) + INTERVAL 30 DAY DELETE"]);
    expect(await syncTtl(ch, 30)).toEqual({ days: 30, changed: [] });
  });

  it("property: after a sync, both tables' TTL is the setting", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 3650 }), fc.integer({ min: 1, max: 3650 }), fc.integer({ min: 1, max: 3650 }), async (a, b, days) => {
        const ch = new FakeCh();
        ch.ttl.set("otel_logs", a);
        ch.ttl.set("otel_traces", b);
        await syncTtl(ch, days);
        expect([ch.ttl.get("otel_logs"), ch.ttl.get("otel_traces")]).toEqual([days, days]);
      }),
    );
  });
});

describe("keepFromDay", () => {
  it("is the purge's keep_from: the day after the last whole day older than N days", () => {
    expect(keepFromDay(1, new Date("2027-01-10T12:00:00Z"))).toBe("2027-01-09");
    expect(keepFromDay(365, new Date("2027-01-01T00:00:00Z"))).toBe("2026-01-01");
  });
});

const daysLeft = (ch: FakeCh, tool?: string): string[] =>
  [...new Set(ch.rows(RAW_TABLES.logs).filter((l) => tool === undefined || l.includes(`"devstation.tool":"${tool}"`)).map((l) => (JSON.parse(l) as { Timestamp: string }).Timestamp.slice(0, 10)))].toSorted();

describe("dropPartitionsBefore and purgeClickHouse", () => {
  const days = ["2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23"];
  async function filled(): Promise<FakeCh> {
    const ch = new FakeCh();
    for (const tool of ["claude-code", "codex"]) {
      const lines = logRows(logsAt(tool, days.map((d) => Date.parse(`${d}T12:00:00Z`)))).map(logLine);
      await ch.exec(`INSERT INTO ${RAW_TABLES.logs} SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow\n${lines.join("\n")}`);
    }
    return ch;
  }

  it("drops every partition (day) before the cutoff, in both tables, and reports rows", async () => {
    const ch = await filled();
    const r = await dropPartitionsBefore(ch, "2026-12-22");
    expect(r).toEqual({ partitions: 2, rows: 4 });
    expect(daysLeft(ch)).toEqual(["2026-12-22", "2026-12-23"]);
    expect(ch.executed.filter((s) => s.includes("DROP PARTITION"))).toEqual([
      "ALTER TABLE otel.otel_logs DROP PARTITION ID '20261220'",
      "ALTER TABLE otel.otel_logs DROP PARTITION ID '20261221'",
    ]);
  });

  it("a purge with a tool deletes only that tool's rows before the cutoff", async () => {
    const ch = await filled();
    expect(await purgeClickHouse(ch, { keep_from: "2026-12-22", tool: "codex" })).toEqual({ partitions: 0, rows: 2 });
    expect(daysLeft(ch, "codex")).toEqual(["2026-12-22", "2026-12-23"]);
    expect(daysLeft(ch, "claude-code")).toEqual(days);
  });

  it("property: after a purge, no row is older than the cutoff, and every row from the cutoff on is kept", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 5 }), fc.option(fc.constantFrom("claude-code" as const, "codex" as const), { nil: undefined }), async (k, tool) => {
        const ch = await filled();
        const cutoff = new Date(Date.parse("2026-12-19T00:00:00Z") + k * 86_400_000).toISOString().slice(0, 10);
        await purgeClickHouse(ch, { keep_from: cutoff, ...(tool === undefined ? {} : { tool }) });
        for (const t of ["claude-code", "codex"]) {
          const left = daysLeft(ch, t);
          const purged = tool === undefined || tool === t;
          expect(left).toEqual(purged ? days.filter((d) => d >= cutoff) : days);
        }
      }),
    );
  });
});

describe("clickhouseSize", () => {
  it("sums the otel tables' bytes and rows", async () => {
    const ch = new FakeCh();
    ch.answers.push({ match: "FROM system.tables", rows: [{ bytes: "1234", rows: "56" }] });
    expect(await clickhouseSize(ch)).toEqual({ bytes: 1234, rows: 56 });
  });
});
