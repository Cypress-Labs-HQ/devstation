/**
 * ClickHouse M2 in the daemon and CLI: the dimension writers (best-effort, when they run, what they
 * skip), `devstation clickhouse rebuild` (usage, dry run, migrations first, audit) and `devstation clickhouse
 * parity` (usage, exit codes; the sweep itself is faked). Fakes only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { ROUTES, STATE_FILES, prOutcomeKey, type Logger } from "@devstation/contracts";
import { MIGRATIONS_DIR, latestVersion, loadMigrations, type ChClient } from "@devstation/ingest";
import { MemoryStore } from "@devstation/store";
import { ClickHouseDims, LOCATE_LIMIT } from "../src/clickhouse.ts";
import { runCli, type CliIo } from "../src/cli.ts";
import type { SweepReport } from "../src/parity-report.ts";

const tmpDirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-ch-test-"));
  tmpDirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const SHIPPED = loadMigrations(MIGRATIONS_DIR);

/** Records every statement; answers the migrations table (at `version`) and scripted queries. */
class RecordingCh implements ChClient {
  executed: string[] = [];
  queries: string[] = [];
  version = latestVersion(SHIPPED);
  down = false;
  candidates: Record<string, unknown>[] = [];

  ping(): Promise<void> {
    return Promise.resolve();
  }
  exec(sql: string): Promise<void> {
    if (this.down) return Promise.reject(new Error("fetch failed"));
    this.executed.push(sql.split("\n", 1)[0] ?? "");
    return Promise.resolve();
  }
  query(sql: string): Promise<Record<string, unknown>[]> {
    if (this.down) return Promise.reject(new Error("fetch failed"));
    this.queries.push(sql);
    if (sql.includes("schema_migrations")) return Promise.resolve(SHIPPED.filter((m) => m.version <= this.version).map((m) => ({ version: m.version, name: m.name, checksum: m.checksum })));
    if (sql.includes("NOT IN (SELECT tool, session_id FROM otel.session_location)")) return Promise.resolve(this.candidates);
    if (sql.startsWith("SELECT count() AS n")) return Promise.resolve([{ n: "2" }]);
    if (sql.startsWith("SELECT _partition_id AS id")) return Promise.resolve(sql.includes("otel_logs") ? [{ id: "20261101", n: "3" }] : []);
    return Promise.reject(new Error(`unexpected query ${sql.slice(0, 60)}`));
  }
  insert(): Promise<void> {
    return Promise.resolve();
  }
}

function recordingLog(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
}

const PRICES = { table: { m: { input: 1, cached_input: 0.1, output: 2, cache_write: 1, long: null } }, longContextThreshold: 272_000 };

function dims(ch: RecordingCh | null, store = new MemoryStore(), now = { t: Date.parse("2027-01-01T00:00:00Z") }, log = recordingLog()): { d: ClickHouseDims; log: ReturnType<typeof recordingLog>; now: { t: number }; located: string[] } {
  const located: string[] = [];
  const d = new ClickHouseDims({
    client: () => ch,
    store,
    locate: (tool, id) => {
      located.push(`${tool}/${id}`);
      return Promise.resolve({ repo: "r", worktree: null, branch: null, source: "claude-code-log" });
    },
    prices: PRICES,
    log,
    now: () => new Date(now.t),
  });
  return { d, log, now, located };
}

describe("ClickHouseDims", () => {
  it("skips, never throws, without passwords, with ClickHouse down or at an older schema; warns once per cause", async () => {
    const none = dims(null);
    expect(await none.d.locate()).toEqual({ skipped: "no ClickHouse passwords yet (run devstation up)" });
    const ch = new RecordingCh();
    ch.version = 1;
    const old = dims(ch);
    expect(await old.d.locate()).toEqual({ skipped: `schema version 1, this code needs ${latestVersion(SHIPPED)} (run devstation up)` });
    expect(await old.d.outcomes()).toMatchObject({ skipped: expect.stringMatching(/schema version 1/) as unknown });
    expect(old.log.lines.filter((l) => l.startsWith("warn"))).toHaveLength(1);
    ch.down = true;
    expect(await old.d.locate()).toEqual({ skipped: "ClickHouse not answering: fetch failed" });
    expect(ch.executed).toEqual([]);
  });

  it("the first pass replaces codex_prices and looks at every session; later passes at the last hour; a full pass again after an hour", async () => {
    const ch = new RecordingCh();
    ch.candidates = [{ tool: "claude-code", session_id: "s1", last: "x" }];
    const t = dims(ch);
    expect(await t.d.locate()).toEqual({ candidates: 1, located: 1, full: true, codex_prices: 1 });
    expect(ch.executed).toContain("CREATE TABLE otel.codex_prices__refresh AS otel.codex_prices");
    expect(ch.executed).toContain("INSERT INTO otel.session_location SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow");
    expect(ch.queries.at(-1)).not.toContain("Timestamp >=");
    expect(ch.queries.at(-1)).toContain(`LIMIT ${LOCATE_LIMIT.full}`);
    t.now.t += 30_000;
    expect(await t.d.locate()).toMatchObject({ full: false, codex_prices: null });
    expect(ch.queries.at(-1)).toContain("Timestamp >= parseDateTime64BestEffort('2026-12-31T23:00:30.000Z', 9)");
    expect(ch.queries.at(-1)).toContain(`LIMIT ${LOCATE_LIMIT.recent}`);
    t.now.t += 3_600_000;
    expect(await t.d.locate()).toMatchObject({ full: true });
    expect(ch.executed.filter((s) => s.includes("codex_prices__refresh AS"))).toHaveLength(1);
  });

  it("refreshes the outcome tables when the outcome objects changed, not otherwise", async () => {
    const ch = new RecordingCh();
    const store = new MemoryStore();
    const t = dims(ch, store);
    expect(await t.d.outcomes()).toEqual({ refreshed: true, session_links: 0, pr_outcomes: 0, repo_alias: 0 });
    expect(await t.d.outcomes()).toEqual({ refreshed: false });
    await store.put(
      prOutcomeKey("a/b", 1),
      JSON.stringify({ schema_version: 1, repo: "a/b", number: 1, title: "t", url: "https://github.com/a/b/pull/1", state: "open", created_at: "2026-12-20T00:00:00Z", merged_at: null, closed_at: null, head_branch: "x", additions: 0, deletions: 0, commits: 1, fix_rounds: 0, ci: { runs: 0, failures: 0, pending: 0, conclusions: {}, first_run_passed: null }, final: false, checked_at: "2026-12-20T00:00:00Z" }),
    );
    expect(await t.d.outcomes()).toEqual({ refreshed: true, session_links: 0, pr_outcomes: 1, repo_alias: 1 });
  });
});

// ---------------------------------------------------------------- CLI

function cliIo(dir: string, ch: RecordingCh, store: MemoryStore): CliIo & { outs: string[]; errs: string[] } {
  const outs: string[] = [];
  const errs: string[] = [];
  return {
    outs,
    errs,
    out: (x) => outs.push(x),
    err: (x) => errs.push(x),
    env: { DEVSTATION_HOME: dir, HOME: dir },
    cwd: dir,
    fetch: () => Promise.reject(new Error("the rebuild does not call the daemon")),
    spawnDaemon: () => undefined,
    openUrl: () => undefined,
    store: () => store,
    clickhouse: () => ch,
    now: () => new Date("2027-01-01T00:00:00Z"),
  };
}

function stateWith(enabled: boolean): string {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, STATE_FILES.config), JSON.stringify({ clickhouse: { enabled } }));
  return dir;
}

async function archive(): Promise<MemoryStore> {
  const store = new MemoryStore();
  const body = { resourceLogs: [{ resource: { attributes: [{ key: "devstation.tool", value: { stringValue: "codex" } }] }, scopeLogs: [{ logRecords: [{ timeUnixNano: "1797879009000000000", body: { stringValue: "x" } }] }] }] };
  await store.put("agent/codex/logs/2026/12/21/18/a.json.gz", zlib.gzipSync(JSON.stringify(body)));
  return store;
}

describe("devstation clickhouse rebuild", () => {
  it("refuses bad times, --from after --to, and ClickHouse off", async () => {
    const ch = new RecordingCh();
    const store = await archive();
    for (const argv of [
      ["clickhouse", "rebuild", "--from", "soon"],
      ["clickhouse", "rebuild", "--to"],
      ["clickhouse", "rebuild", "--from", "2026-12-22", "--to", "2026-12-21"],
    ]) {
      const io = cliIo(stateWith(true), ch, store);
      expect(await runCli(argv, io), argv.join(" ")).toBe(2);
      expect(io.errs.join("\n")).toContain("usage: devstation clickhouse rebuild");
    }
    const off = cliIo(stateWith(false), ch, store);
    expect(await runCli(["clickhouse", "rebuild"], off)).toBe(1);
    expect(off.errs.join("\n")).toContain("ClickHouse is off");
    expect(ch.executed).toEqual([]);
  });

  it("without clickhouse.json, says to run devstation up first", async () => {
    const dir = stateWith(true);
    const io = { ...cliIo(dir, new RecordingCh(), await archive()), clickhouse: undefined };
    expect(await runCli(["clickhouse", "rebuild", "--dry-run"], io)).toBe(1);
    expect(io.errs.join("\n")).toContain("run devstation up first");
  });

  it("--dry-run reports the schema and the rows it would write, and writes nothing", async () => {
    const ch = new RecordingCh();
    ch.version = 1;
    const dir = stateWith(true);
    const io = cliIo(dir, ch, await archive());
    expect(await runCli(["clickhouse", "rebuild", "--dry-run", "--json"], io)).toBe(0);
    expect(JSON.parse(io.outs.join(""))).toMatchObject({ schema: { version: 1, latest: latestVersion(SHIPPED), pending: SHIPPED.slice(1).map((m) => m.version) }, dry_run: true, objects: 1, rows: { otel_logs: 1, otel_traces: 0 } });
    expect(ch.executed).toEqual([]);
    expect(fs.existsSync(path.join(dir, STATE_FILES.auditLog))).toBe(false);
  });

  it("applies pending migrations, rebuilds the window, merges, and audits", async () => {
    const ch = new RecordingCh();
    const dir = stateWith(true);
    const io = cliIo(dir, ch, await archive());
    expect(await runCli(["clickhouse", "rebuild", "--from", "2026-12-21", "--json"], io)).toBe(0);
    const out = JSON.parse(io.outs.join("")) as Record<string, unknown>;
    expect(out).toMatchObject({ schema: { version: latestVersion(SHIPPED), applied: [] }, dry_run: false, from: "2026-12-21T00:00:00.000Z", to: null, rows: { otel_logs: 1 }, rows_after: { otel_logs: 2 } });
    expect(ch.executed).toContain("OPTIMIZE TABLE otel.otel_logs PARTITION ID '20261221' FINAL");
    const audit = fs.readFileSync(path.join(dir, STATE_FILES.auditLog), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; ok: boolean });
    expect(audit).toMatchObject([{ action: "clickhouseRebuild", ok: true }]);
    expect(fs.existsSync(path.join(dir, STATE_FILES.clickhouseRebuild))).toBe(false);
  });

  it("a failed batch stops with a resume hint", async () => {
    class FailingCh extends RecordingCh {
      override exec(sql: string): Promise<void> {
        return sql.startsWith("INSERT") ? Promise.reject(new Error("Code: 241. Memory limit")) : super.exec(sql);
      }
    }
    const dir = stateWith(true);
    const io = cliIo(dir, new FailingCh(), await archive());
    expect(await runCli(["clickhouse", "rebuild"], io)).toBe(1);
    expect(io.errs.join("\n")).toContain("clickhouse rebuild stopped (run it again to resume)");
  });
});

describe("devstation clickhouse rebuild and the replay a migration needs (M3)", () => {
  it("writes the replay marker before the migrations; a windowed run leaves it (and says so), a full run clears it", async () => {
    const ch = new RecordingCh();
    ch.version = 2;
    const dir = stateWith(true);
    const marker = path.join(dir, STATE_FILES.clickhouseReplay);
    const io = cliIo(dir, ch, await archive());
    expect(await runCli(["clickhouse", "rebuild", "--dry-run", "--json"], io)).toBe(0);
    expect(JSON.parse(io.outs.join(""))).toMatchObject({ schema: { pending: SHIPPED.filter((m) => m.version > 2).map((m) => m.version), replay: { from: null, reason: "migration 3 (live_rows)" } } });
    expect(fs.existsSync(marker)).toBe(false);

    const windowed = cliIo(dir, ch, await archive());
    expect(await runCli(["clickhouse", "rebuild", "--from", "2026-12-21", "--json"], windowed)).toBe(0);
    expect(ch.executed).toContain("DROP TABLE IF EXISTS otel.otel_logs SYNC");
    expect(JSON.parse(fs.readFileSync(marker, "utf8"))).toEqual({ from: null, reason: "migration 3 (live_rows)" });
    expect(windowed.errs.join("\n")).toContain("ClickHouse still needs a replay from the start of the archive");

    ch.version = latestVersion(SHIPPED);
    const full = cliIo(dir, ch, await archive());
    expect(await runCli(["clickhouse", "rebuild", "--json"], full)).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe("devstation telemetry purge with ClickHouse on (M3)", () => {
  it("purges the same days from ClickHouse, prints and audits both stores", async () => {
    const ch = new RecordingCh();
    const dir = stateWith(true);
    const calls: string[] = [];
    const io = {
      ...cliIo(dir, ch, await archive()),
      fetch: (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        calls.push(new URL(url).pathname);
        return Promise.resolve(new Response(JSON.stringify(url.endsWith(ROUTES.indexRebuild.path) ? { sessions_written: 0 } : { ok: true })));
      },
    };
    expect(await runCli(["telemetry", "purge", "--older-than", "30", "--yes", "--json"], io)).toBe(0);
    const out = JSON.parse(io.outs.join("")) as Record<string, unknown>;
    expect(out).toMatchObject({ dry_run: false, clickhouse: { partitions: 1, rows: 3 } });
    expect(ch.executed).toContain("ALTER TABLE otel.otel_logs DROP PARTITION ID '20261101'");
    expect(ch.queries.some((q) => q.includes("toDate(Timestamp) < toDate('2026-12-02')"))).toBe(true);
    const [entry] = fs.readFileSync(path.join(dir, STATE_FILES.auditLog), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; detail: Record<string, unknown> });
    expect(entry).toMatchObject({ action: "agentPurge", detail: { keep_from: "2026-12-02", clickhouse: { partitions: 1, rows: 3 } } });
    expect(calls).toContain(ROUTES.indexRebuild.path);
  });

  it("a ClickHouse that does not answer: the archive purge stands, the error is printed and audited", async () => {
    const ch = new RecordingCh();
    ch.down = true;
    const dir = stateWith(true);
    const io = {
      ...cliIo(dir, ch, await archive()),
      fetch: () => Promise.resolve(new Response(JSON.stringify({ ok: true }))),
    };
    expect(await runCli(["telemetry", "purge", "--older-than", "30", "--yes", "--json"], io)).toBe(0);
    expect(JSON.parse(io.outs.join(""))).toMatchObject({ clickhouse: { error: "fetch failed" } });
    expect(io.errs.join("\n")).toContain("ClickHouse not purged");
  });
});

const parityReport = (differed: number): SweepReport => ({
  started_at: "2027-01-01T00:00:00.000Z",
  finished_at: "2027-01-01T00:01:00.000Z",
  seed: 1,
  tools: [{ tool: "token_spend", cases: 2, equal: 2 - differed, unsettled: 0, differed, errored: 0, capped: 0, retried: 0, pages: { index: 2, clickhouse: 2 }, index: { p50_ms: 10, p95_ms: 12 }, clickhouse: { p50_ms: 300, p95_ms: 320 } }],
  cases: differed === 0 ? [] : [{ tool: "token_spend", label: "30d by day", input: { group_by: "day" }, outcome: "differed", paths: ["rows[0].cost_usd"], error: null, ms: { index: 1, clickhouse: 2 }, pages: { index: 1, clickhouse: 1 }, retried: 0, retry_errors: [] }],
});

describe("devstation clickhouse parity", () => {

  it("refuses unknown tools, a bad seed and ClickHouse off, before reading anything", async () => {
    let ran = 0;
    const sweep = () => {
      ran += 1;
      return Promise.resolve(parityReport(0));
    };
    for (const argv of [
      ["clickhouse", "parity", "--tools", "nope"],
      ["clickhouse", "parity", "--tools"],
      ["clickhouse", "parity", "--seed", "x"],
      ["clickhouse", "parity", "extra"],
    ]) {
      const io = { ...cliIo(stateWith(true), new RecordingCh(), new MemoryStore()), paritySweep: sweep };
      expect(await runCli(argv, io), argv.join(" ")).toBe(2);
      expect(io.errs.join("\n")).toContain("usage: devstation clickhouse parity");
    }
    const off = { ...cliIo(stateWith(false), new RecordingCh(), new MemoryStore()), paritySweep: sweep };
    expect(await runCli(["clickhouse", "parity"], off)).toBe(1);
    expect(off.errs.join("\n")).toContain("ClickHouse is off");
    expect(ran).toBe(0);
  });

  it("runs the sweep for the tools and seed given; prints the table (or JSON); exits 1 when a case differed", async () => {
    const seen: { tools: readonly string[]; seed: number }[] = [];
    const io = {
      ...cliIo(stateWith(true), new RecordingCh(), new MemoryStore()),
      paritySweep: (o: { tools: readonly string[]; seed: number }) => {
        seen.push({ tools: o.tools, seed: o.seed });
        return Promise.resolve(parityReport(0));
      },
    };
    expect(await runCli(["clickhouse", "parity", "--tools", "telemetry_search,token_spend", "--seed", "7"], io)).toBe(0);
    expect(seen).toEqual([{ tools: ["token_spend", "telemetry_search"], seed: 7 }]);
    expect(io.outs.join("\n")).toContain("every case equal");
    const bad = { ...cliIo(stateWith(true), new RecordingCh(), new MemoryStore()), paritySweep: () => Promise.resolve(parityReport(1)) };
    expect(await runCli(["clickhouse", "parity", "--json"], bad)).toBe(1);
    expect(JSON.parse(bad.outs.join(""))).toMatchObject({ cases: [{ outcome: "differed", paths: ["rows[0].cost_usd"] }] });
  });
});
