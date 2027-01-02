/**
 * ClickHouse M1 against a real, throwaway stack (docs/plans/clickhouse.md): the pinned image starts
 * under its low-memory config, `up` applies the migrations (and again as a no-op), `agent_ro` is
 * read-only and fenced to `otel`, and `doctor` reports it healthy. Free ports and a unique Compose
 * project, torn down afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { IngestModule } from "@devstation/contracts";
import { MIGRATIONS_DIR, MIGRATIONS_TABLE, latestVersion, loadMigrations, schemaVersion } from "../src/ch-migrate.ts";
import { CLICKHOUSE, ChError, httpChClient, loadClickHouseSecrets, type ChClient } from "../src/clickhouse.ts";
import { execFileRunner } from "../src/docker.ts";
import { createIngestModule } from "../src/module.ts";
import { testStack, waitFor, type TestStack } from "./helpers.ts";

let s: TestStack;
let ingest: IngestModule;
let writer: ChClient;
let reader: ChClient;
let url: string;

beforeAll(async () => {
  s = await testStack({ clickhouse: { enabled: true } });
  ingest = createIngestModule(s.deps, { project: s.project, home: s.home });
  url = `http://127.0.0.1:${s.config.ports.clickhouse_http}`;
}, 300_000);

afterAll(async () => {
  await s.cleanup();
}, 120_000);

/** The ClickHouse error code of a refused statement (e.g. 164 READONLY, 497 ACCESS_DENIED), or "ok". */
async function outcome(client: ChClient, sql: string): Promise<number | "ok"> {
  try {
    if (/^(SELECT|SHOW)\b/.test(sql)) await client.query(sql);
    else await client.exec(sql);
    return "ok";
  } catch (err) {
    if (err instanceof ChError && err.code !== null) return err.code;
    throw err;
  }
}

describe("ClickHouse in the stack", () => {
  it("`up` starts ClickHouse healthy and applies the migrations", async () => {
    const status = await ingest.up();
    expect(status.running, JSON.stringify(status)).toBe(true);
    const secrets = loadClickHouseSecrets(s.stateDir);
    writer = httpChClient({ url, user: CLICKHOUSE.users.writer, password: secrets.writer_password });
    reader = httpChClient({ url, user: CLICKHOUSE.users.reader, password: secrets.agent_ro_password });
    await writer.ping();
    const latest = latestVersion(loadMigrations(MIGRATIONS_DIR));
    expect(await schemaVersion(writer)).toBe(latest);
    const tables = (await writer.query("SELECT name FROM system.tables WHERE database = 'otel' ORDER BY name")).map((r) => r.name);
    expect(tables).toEqual(["codex_prices", "otel_logs", "otel_traces", "pr_outcomes", "repo_alias", "schema_migrations", "session_links", "session_location", "v_codex_turns", "v_requests", "v_sessions", "v_tool_calls"]);
  }, 300_000);

  it("publishes only its HTTP port, on 127.0.0.1, with the 2 GiB cap", async () => {
    const ps = await execFileRunner("docker", ["compose", "-p", s.project, "ps", "--format", "{{.Service}}\t{{.Ports}}"]);
    const line = ps.stdout.split("\n").find((l) => l.startsWith(`${CLICKHOUSE.service}\t`)) ?? "";
    const published = line.split("\t")[1]?.split(", ").filter((p) => p.includes("->")) ?? [];
    expect(published).toEqual([`127.0.0.1:${s.config.ports.clickhouse_http}->8123/tcp`]);
    const id = (await execFileRunner("docker", ["compose", "-p", s.project, "ps", "-q", CLICKHOUSE.service])).stdout.trim();
    const mem = (await execFileRunner("docker", ["inspect", "-f", "{{.HostConfig.Memory}}", id])).stdout.trim();
    expect(Number(mem)).toBe(2 * 1024 ** 3);
  });

  it("a second `up` is a no-op for the schema", async () => {
    const before = await writer.query(`SELECT version, checksum, applied_at FROM ${MIGRATIONS_TABLE} ORDER BY version`);
    await ingest.up();
    expect(await writer.query(`SELECT version, checksum, applied_at FROM ${MIGRATIONS_TABLE} ORDER BY version`)).toEqual(before);
  }, 300_000);

  it("the writer can insert into otel; the passwordless default user is gone", async () => {
    await writer.exec("INSERT INTO otel.otel_logs (Timestamp, Body, ResourceAttributes) VALUES (now64(9), 'int-test', map('devstation.tool', 'codex'))");
    expect(await writer.query("SELECT tool, engineer FROM otel.otel_logs WHERE Body = 'int-test'")).toEqual([{ tool: "codex", engineer: "" }]);
    const anon = httpChClient({ url, user: "default", password: "" });
    await expect(anon.query("SELECT 1")).rejects.toMatchObject({ code: 194 });
  });

  it("agent_ro can SELECT from otel", async () => {
    expect(await reader.query("SELECT count() AS n FROM otel.otel_logs WHERE Body = 'int-test'")).toEqual([{ n: 1 }]);
    expect(await outcome(reader, "SHOW COLUMNS FROM otel.otel_logs")).toBe("ok");
  });

  it("agent_ro cannot INSERT, DROP, SET, or change settings in the request", async () => {
    const refused = [164, 497];
    expect(refused).toContain(await outcome(reader, "INSERT INTO otel.otel_logs (Body) VALUES ('x')"));
    expect(refused).toContain(await outcome(reader, "DROP TABLE otel.otel_logs"));
    expect(refused).toContain(await outcome(reader, "TRUNCATE TABLE otel.otel_logs"));
    expect(refused).toContain(await outcome(reader, "ALTER TABLE otel.otel_logs DELETE WHERE 1"));
    expect(refused).toContain(await outcome(reader, "CREATE TABLE otel.x (a UInt8) ENGINE = Memory"));
    expect(await outcome(reader, "SET max_threads = 16")).toBe(164);
    expect(await outcome(reader, "SELECT 1 SETTINGS max_threads = 16")).toBe(164);
    expect(await outcome(reader, "CREATE USER x IDENTIFIED BY 'y'")).toBe(497);
    expect(await writer.query("SELECT count() AS n FROM otel.otel_logs WHERE Body = 'x'")).toEqual([{ n: 0 }]);
  });

  it("agent_ro cannot read system tables, other databases or table functions", async () => {
    // query_log exists once the server first flushes it (every 7.5 s); before that the answer is "unknown table".
    const queryLog = await waitFor("system.query_log to exist", async () => {
      const code = await outcome(reader, "SELECT count() FROM system.query_log");
      return code === 60 ? null : code;
    }, 30_000);
    expect(queryLog).toBe(497);
    for (const sql of [
      "SELECT name FROM system.users",
      "SELECT query FROM system.processes",
      "SELECT name FROM system.parts",
      "SELECT * FROM information_schema.tables",
      "SELECT * FROM url('http://127.0.0.1:1/', CSV, 'a String')",
      "SELECT * FROM file('/etc/passwd', CSV, 'a String')",
    ]) {
      expect(await outcome(reader, sql), sql).toBe(497);
    }
    for (const sql of ["SELECT count() FROM system.quotas", "SELECT count() FROM system.clusters", "SELECT count() FROM system.zookeeper WHERE path = '/'"]) {
      expect([497, 60], sql).toContain(await outcome(reader, sql));
    }
    // ClickHouse always serves its metadata tables (tables, columns, databases, settings, functions),
    // filtered to what the user may see: for agent_ro that is the otel database only.
    const dbs = (await reader.query("SELECT DISTINCT database FROM system.tables")).map((r) => r.database);
    expect(dbs).toEqual(["otel"]);
  });

  it("agent_ro hits its limits: result rows, rows read, memory and execution time", async () => {
    expect(await outcome(reader, "SELECT number FROM numbers(100000)")).toBe(396);
    expect(await outcome(reader, "SELECT count() FROM numbers_mt(1000000000000)")).toBe(158);
    expect(await outcome(reader, "SELECT groupArray(repeat('x', 1000)) FROM numbers(10000000)")).toBe(241);
    expect(await outcome(reader, "SELECT count() FROM numbers(400000000) WHERE cityHash64(repeat(toString(number), 50)) = 0")).toBe(159);
  }, 60_000);

  it("`doctor` reports ClickHouse healthy with the current schema version", async () => {
    const report = await ingest.doctor();
    const check = report.checks.find((c) => c.name === "clickhouse");
    expect(check, JSON.stringify(report, null, 2)).toMatchObject({ ok: true, skipped: false, fix: null });
    expect(check?.detail).toContain(`schema version ${latestVersion(loadMigrations(MIGRATIONS_DIR))}`);
  }, 120_000);

  it("the writer cannot touch other databases", async () => {
    await expect(writer.exec("CREATE DATABASE other")).rejects.toMatchObject({ code: 497 });
  });
});
