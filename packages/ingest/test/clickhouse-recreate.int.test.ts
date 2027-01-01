/**
 * The M3 upgrade path against a real, throwaway stack: a ClickHouse container created with M2-era users
 * (no `otel_writer`), then the M3 `devstation up`. Compose alone does not recreate a running container
 * for a changed inline `configs.content` (shown here on the real service), so `up` must: afterwards
 * `otel_writer` authenticates and live OTLP records reach ClickHouse within 20 s. Free ports, a unique
 * Compose project; only its containers are recreated; torn down after.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { STATE_FILES } from "@devstation/contracts";
import { RAW_TABLES } from "../src/ch-replay.ts";
import { CLICKHOUSE, clickhouseUsersXml, httpChClient, loadClickHouseSecrets, type ChClient, type ClickHouseSecrets } from "../src/clickhouse.ts";
import { execFileRunner } from "../src/docker.ts";
import { createIngestModule } from "../src/module.ts";
import { postOtlp } from "../src/otlp-client.ts";
import { testStack, waitFor, type TestStack } from "./helpers.ts";

let s: TestStack;
let secrets: ClickHouseSecrets;
let composeFile: string;
let http: string;

beforeAll(async () => {
  s = await testStack({ clickhouse: { enabled: true } });
  const ingest = createIngestModule(s.deps, { project: s.project, home: s.home });
  if (!(await ingest.up()).running) throw new Error("stack not up");
  await ingest.clickhouseCatchUp();
  secrets = loadClickHouseSecrets(s.stateDir);
  composeFile = path.join(s.stateDir, STATE_FILES.compose);
  http = `http://127.0.0.1:${s.config.ports.clickhouse_http}`;
}, 300_000);

afterAll(async () => {
  await s.cleanup();
}, 120_000);

const client = (user: string, password: string): ChClient => httpChClient({ url: http, user, password, timeoutMs: 30_000 });
const collectorAuth = async (): Promise<string> => {
  try {
    await client(CLICKHOUSE.users.collector, secrets.collector_password).query("SELECT 1 AS one");
    return "ok";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
};
const containerId = async (): Promise<string> => (await execFileRunner("docker", ["compose", "-p", s.project, "ps", "-q", CLICKHOUSE.service])).stdout.trim();
const composeUp = async (...args: string[]): Promise<void> => {
  const r = await execFileRunner("docker", ["compose", "-p", s.project, "-f", composeFile, "up", "-d", "--wait", ...args, CLICKHOUSE.service], { timeoutMs: 180_000 });
  if (r.code !== 0) throw new Error(`compose up: ${r.stderr}`);
};

const sv = (v: string): { stringValue: string } => ({ stringValue: v });

/** The users file as M1/M2 rendered it: no `otel_writer`. */
function m2UsersXml(): string {
  const xml = clickhouseUsersXml(secrets);
  const start = xml.indexOf(`<${CLICKHOUSE.users.collector}>`);
  const end = xml.indexOf(`</${CLICKHOUSE.users.collector}>`) + `</${CLICKHOUSE.users.collector}>`.length;
  return xml.slice(0, start) + xml.slice(end);
}

describe("upgrading a ClickHouse created with M2-era users", () => {
  it("setup: a ClickHouse container with M2-era users rejects otel_writer", async () => {
    const m3 = fs.readFileSync(composeFile, "utf8");
    const doc = parse(m3) as { configs: Record<string, { content: string }> };
    const m2 = doc.configs.clickhouse_users;
    if (m2 === undefined) throw new Error("no clickhouse_users config");
    m2.content = m2UsersXml();
    fs.writeFileSync(composeFile, stringify(doc, { lineWidth: 0 }));
    await composeUp("--no-deps", "--force-recreate");
    fs.writeFileSync(composeFile, m3);
    expect(await collectorAuth()).toMatch(/Authentication failed|516/);
  }, 240_000);

  it("Compose alone does not apply the new users file to the running container", async () => {
    const before = await containerId();
    await composeUp();
    expect(await containerId()).toBe(before);
    const auth = await collectorAuth();
    console.log(`recreate int: plain compose up kept the container; otel_writer: ${/Authentication failed/.test(auth) ? "Authentication failed" : auth}`);
    expect(auth).toMatch(/Authentication failed|516/);
  }, 240_000);

  it("the M3 devstation up recreates ClickHouse alone: otel_writer authenticates and live records arrive within 20 s", async () => {
    const services = async (): Promise<Record<string, string>> => {
      const r = await execFileRunner("docker", ["compose", "-p", s.project, "ps", "--format", "{{.Service}} {{.ID}}"]);
      return Object.fromEntries(r.stdout.trim().split("\n").map((l) => l.split(" ") as [string, string]));
    };
    const before = await services();
    const ingest = createIngestModule(s.deps, { project: s.project, home: s.home });
    expect((await ingest.up()).running).toBe(true);
    await ingest.clickhouseCatchUp();
    const after = await services();
    expect(after[CLICKHOUSE.service]).not.toBe(before[CLICKHOUSE.service]);
    for (const svc of ["rustfs", "postgres", "elasticmq", "collector"]) expect(after[svc], svc).toBe(before[svc]);
    expect(await collectorAuth()).toBe("ok");

    const writer = client(CLICKHOUSE.users.writer, secrets.writer_password);
    const t0 = Date.now();
    await postOtlp(`http://127.0.0.1:${s.config.ports.otlp_http}`, "logs", {
      resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: sv("claude-code") }] }, scopeLogs: [{ logRecords: [{ timeUnixNano: (BigInt(t0) * 1_000_000n).toString(), body: sv("claude_code.api_request"), attributes: [{ key: "recreate.probe", value: sv("1") }] }] }] }],
    }, fetch, 30_000);
    const ms = await waitFor("live row", async () => (Number((await writer.query(`SELECT count() AS n FROM ${RAW_TABLES.logs} WHERE LogAttributes['recreate.probe'] = '1'`))[0]?.n) > 0 ? Date.now() - t0 : null), 20_000, 250);
    console.log(`recreate int: after devstation up only clickhouse was recreated; otel_writer ok; live record in ClickHouse after ${ms} ms`);
    expect(ms).toBeLessThanOrEqual(20_000);
  }, 300_000);
});
