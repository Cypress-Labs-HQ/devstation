/**
 * ClickHouse in the stack (docs/plans/clickhouse.md, M1): off by default, and when on, a pinned
 * image on 127.0.0.1 only (HTTP, never the native port), a 2 GiB cap, the low-memory server config
 * and the two users, with passwords only as SHA-256 in the rendered files.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import { ConfigSchema, IMAGES, STATE_FILES, defaultConfig, type DevstationConfig, type DevstationConfigInput } from "@devstation/contracts";
import { CLICKHOUSE, clickhouseServerXml, clickhouseUsersXml, loadClickHouseSecrets, readAgentRoPassword, readClickHouseSecrets, readWriterPassword, type ClickHouseSecrets } from "../src/clickhouse.ts";
import { archiveServices, composeObject, expectedServices, renderCompose } from "../src/compose.ts";

type Obj = Record<string, unknown>;
const cfg = (input: DevstationConfigInput = {}): DevstationConfig => ConfigSchema.parse(input);
const on = (input: DevstationConfigInput = {}): DevstationConfig => cfg({ ...input, clickhouse: { enabled: true } });
const SECRETS: ClickHouseSecrets = { writer_password: "w-secret-for-tests-0123456789", agent_ro_password: "r-secret-for-tests-9876543210", collector_password: "c-secret-for-tests-5555555555" };
const sha = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");

function get(o: unknown, ...keys: string[]): unknown {
  let cur = o;
  for (const k of keys) {
    if (typeof cur !== "object" || cur === null) return undefined;
    cur = (cur as Obj)[k];
  }
  return cur;
}

/** The compose document with the collector config masked: the collector is not this feature's to change. */
function masked(config: DevstationConfig, secrets?: ClickHouseSecrets): string {
  const o = composeObject(config, "devstation", secrets);
  const configs = o.configs as Record<string, { content: string }>;
  if (configs.collector !== undefined) configs.collector.content = "<collector config>";
  return stringify(o, { lineWidth: 0 });
}

describe("ClickHouse off (the default)", () => {
  it("defaults: clickhouse.enabled false, ports.clickhouse_http 8123", () => {
    const c = defaultConfig();
    expect(c.clickhouse.enabled).toBe(false);
    expect(c.ports.clickhouse_http).toBe(8123);
  });

  it("renders the compose file byte-identical to before ClickHouse existed", () => {
    // Fixture written from `main` before this feature. A deliberate compose change regenerates it.
    const before = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "compose-default.yaml"), "utf8");
    expect(masked(defaultConfig())).toBe(before);
    expect(masked(defaultConfig(), SECRETS)).toBe(before);
  });

  it("has no ClickHouse service, config, volume or port", () => {
    const text = renderCompose(cfg({ ports: { clickhouse_http: 18123 } }), "p", SECRETS);
    expect(text.toLowerCase()).not.toContain("clickhouse");
    expect(text).not.toContain("18123");
    expect(expectedServices(defaultConfig())).not.toContain(CLICKHOUSE.service);
  });
});

describe("ClickHouse on", () => {
  const doc = parse(renderCompose(on({ ports: { clickhouse_http: 18123 } }), "p", SECRETS)) as Obj;
  const svc = get(doc, "services", CLICKHOUSE.service) as Obj;

  it("runs the pinned LTS image, never a floating tag", () => {
    expect(svc.image).toBe(IMAGES.clickhouse);
    expect(IMAGES.clickhouse).toMatch(/^clickhouse\/clickhouse-server:\d+\.\d+\.\d+\.\d+$/);
  });

  it("publishes only the HTTP port, on 127.0.0.1, and never the native port", () => {
    expect(svc.ports).toEqual(["127.0.0.1:18123:8123"]);
    expect(JSON.stringify(svc.ports)).not.toMatch(/:(9000|9009|9004|9005)\b/);
    expect(svc.expose).toBeUndefined();
    expect(svc.network_mode).toBeUndefined();
  });

  it("caps memory at 2 GiB and CPUs at 2, restarts unless stopped, keeps data in a named volume, has a health check", () => {
    expect(svc.mem_limit).toBe("2g");
    expect(svc.cpus).toBe(2);
    expect(svc.restart).toBe("unless-stopped");
    expect(svc.volumes).toEqual([`${CLICKHOUSE.volume}:/var/lib/clickhouse`]);
    expect(get(doc, "volumes", CLICKHOUSE.volume)).toEqual({});
    expect(get(svc, "healthcheck", "test")).toEqual(["CMD", "wget", "-qO-", "http://127.0.0.1:8123/ping"]);
  });

  it("gets its server and users config the way the other services do (inline Compose configs, no bind mounts)", () => {
    expect(svc.configs).toEqual([
      { source: "clickhouse_server", target: "/etc/clickhouse-server/config.d/devstation.xml" },
      { source: "clickhouse_users", target: "/etc/clickhouse-server/users.d/devstation.xml" },
    ]);
    expect(get(doc, "configs", "clickhouse_server", "content")).toBe(clickhouseServerXml());
    expect(get(doc, "configs", "clickhouse_users", "content")).toBe(clickhouseUsersXml(SECRETS));
    expect(JSON.stringify(svc.volumes)).not.toContain("/etc/");
  });

  it("never renders a password in plain text", () => {
    const text = renderCompose(on(), "p", SECRETS);
    expect(text).not.toContain(SECRETS.writer_password);
    expect(text).not.toContain(SECRETS.agent_ro_password);
    expect(text).toContain(sha(SECRETS.writer_password));
    expect(text).toContain(sha(SECRETS.agent_ro_password));
  });

  it("has no depends_on from the collector (a broken ClickHouse must never stop the archive)", () => {
    expect(JSON.stringify(get(doc, "services", "collector", "depends_on") ?? {})).not.toContain(CLICKHOUSE.service);
  });

  it("is an expected service, started with the infrastructure before the collector", () => {
    expect(expectedServices(on())).toEqual(["rustfs", "postgres", "elasticmq", CLICKHOUSE.service, "collector"]);
  });

  it("is not an archive service: nothing that keeps the archive up waits on it", () => {
    expect(archiveServices(on())).toEqual(["rustfs", "postgres", "elasticmq", "collector"]);
    expect(archiveServices(defaultConfig())).toEqual(expectedServices(defaultConfig()));
  });

  it("refuses to render without credentials", () => {
    expect(() => renderCompose(on(), "p")).toThrow(/credentials/);
  });

  it("property: every published port is loopback, ClickHouse publishes exactly its HTTP port", async () => {
    const port = fc.integer({ min: 1024, max: 65535 });
    await fc.assert(
      fc.property(port, (ch) => {
        const d = parse(renderCompose(on({ ports: { clickhouse_http: ch } }), "p", SECRETS)) as Obj;
        const published = Object.values(get(d, "services") as Obj).flatMap((s) => (get(s, "ports") ?? []) as string[]);
        for (const p of published) expect(p.startsWith("127.0.0.1:")).toBe(true);
        expect(get(d, "services", CLICKHOUSE.service, "ports")).toEqual([`127.0.0.1:${ch}:8123`]);
      }),
    );
  });
});

describe("clickhouseServerXml (the prototype's low-memory config)", () => {
  const xml = clickhouseServerXml();

  it("caps the server below the container limit and keeps caches small", () => {
    expect(xml).toContain("<max_server_memory_usage>1610612736</max_server_memory_usage>");
    expect(xml).toContain("<uncompressed_cache_size>0</uncompressed_cache_size>");
  });

  it("runs a small background pool, with the merge_tree thresholds the small pool needs to start", () => {
    expect(xml).toContain("<background_pool_size>4</background_pool_size>");
    for (const k of ["number_of_free_entries_in_pool_to_execute_mutation", "number_of_free_entries_in_pool_to_lower_max_size_of_merge", "number_of_free_entries_in_pool_to_execute_optimize_entire_partition"]) {
      expect(xml).toContain(`<${k}>4</${k}>`);
    }
  });

  it("caps the caches added since the low-memory guide (512 MiB and 100 MiB by default; the text index tokens held 123 MiB after one sweep)", () => {
    for (const k of ["text_index_tokens_cache_size", "text_index_header_cache_size", "text_index_postings_cache_size", "query_condition_cache_size"]) {
      expect(xml).toContain(`<${k}>16777216</${k}>`);
    }
  });

  it("keeps merges small: 128 KiB compress blocks and vertical merges (one merge 257 MiB to under 40 MiB), none started past 256 MiB", () => {
    expect(xml).toMatch(/<merge_tree>[\s\S]*<max_compress_block_size>131072<\/max_compress_block_size>[\s\S]*<\/merge_tree>/);
    expect(xml).toMatch(/<merge_tree>[\s\S]*<vertical_merge_algorithm_min_rows_to_activate>1<\/vertical_merge_algorithm_min_rows_to_activate>[\s\S]*<\/merge_tree>/);
    // The thresholds count free slots of 8 (pool 4 × the default ratio 2); a ratio of 1 would leave none free while merging.
    expect(xml).not.toContain("background_merges_mutations_concurrency_ratio");
    expect(xml).toContain("<merges_mutations_memory_usage_soft_limit>268435456</merges_mutations_memory_usage_soft_limit>");
  });

  it("turns system logs off except a query_log with a 1-day TTL", () => {
    for (const log of ["metric_log", "asynchronous_metric_log", "trace_log", "text_log", "part_log", "session_log", "query_thread_log"]) {
      expect(xml).toContain(`<${log} remove="1"/>`);
    }
    expect(xml).toMatch(/<query_log replace="1">[\s\S]*<ttl>event_date \+ INTERVAL 1 DAY DELETE<\/ttl>[\s\S]*<\/query_log>/);
  });

  it("makes system tables need a grant", () => {
    expect(xml).toContain("<select_from_system_db_requires_grant>true</select_from_system_db_requires_grant>");
    expect(xml).toContain("<select_from_information_schema_requires_grant>true</select_from_information_schema_requires_grant>");
  });
});

describe("clickhouseUsersXml", () => {
  const xml = clickhouseUsersXml(SECRETS);

  it("removes the passwordless default user", () => {
    expect(xml).toContain('<default remove="1"/>');
  });

  it("gives the writer all rights on the otel database only", () => {
    expect(xml).toMatch(new RegExp(`<${CLICKHOUSE.users.writer}>[\\s\\S]*<password_sha256_hex>${sha(SECRETS.writer_password)}</password_sha256_hex>[\\s\\S]*GRANT ALL ON otel\\.\\*[\\s\\S]*</${CLICKHOUSE.users.writer}>`));
  });

  it("lets the writer read the system tables that show memory, merges and per-query peaks, and no others", () => {
    const user = new RegExp(`<${CLICKHOUSE.users.writer}>([\\s\\S]*?)</${CLICKHOUSE.users.writer}>`).exec(xml)?.[1] ?? "";
    expect([...user.matchAll(/<query>([^<]*)<\/query>/g)].map((m) => m[1])).toEqual([
      "GRANT ALL ON otel.*",
      "GRANT SELECT ON system.metrics",
      "GRANT SELECT ON system.asynchronous_metrics",
      "GRANT SELECT ON system.merges",
      "GRANT SELECT ON system.parts",
      "GRANT SELECT ON system.query_log",
    ]);
    const reader = new RegExp(`<users>[\\s\\S]*<${CLICKHOUSE.users.reader}>([\\s\\S]*?)</${CLICKHOUSE.users.reader}>`).exec(xml)?.[1] ?? "";
    expect(reader).not.toContain("system.");
  });

  it("gives the collector's otel_writer INSERT (and the exporter's DESC TABLE) on the two raw tables only (M3)", () => {
    const user = new RegExp(`<${CLICKHOUSE.users.collector}>([\\s\\S]*)</${CLICKHOUSE.users.collector}>`).exec(xml)?.[1] ?? "";
    expect(user).toContain(`<password_sha256_hex>${sha(SECRETS.collector_password)}</password_sha256_hex>`);
    expect([...user.matchAll(/<query>([^<]*)<\/query>/g)].map((m) => m[1])).toEqual(["GRANT INSERT, SHOW COLUMNS ON otel.otel_logs", "GRANT INSERT, SHOW COLUMNS ON otel.otel_traces"]);
    expect(xml).not.toContain(SECRETS.collector_password);
  });

  it("makes agent_ro read-only with the prototype's limits, SELECT on otel only, and a quota", () => {
    expect(CLICKHOUSE.users.reader).toBe("agent_ro");
    expect(xml).toMatch(/<agent_ro>[\s\S]*<password_sha256_hex>[0-9a-f]{64}<\/password_sha256_hex>[\s\S]*GRANT SELECT, SHOW COLUMNS ON otel\.\*[\s\S]*<\/agent_ro>/);
    for (const [k, v] of [
      ["readonly", "1"],
      ["max_execution_time", "10"],
      ["max_memory_usage", "268435456"],
      ["max_threads", "2"],
      ["max_rows_to_read", "500000000"],
      ["max_query_size", "65536"],
      ["max_result_rows", "5000"],
      ["max_concurrent_queries_for_user", "4"],
      ["allow_introspection_functions", "0"],
      ["allow_ddl", "0"],
    ]) {
      expect(xml).toMatch(new RegExp(`<profiles>[\\s\\S]*<agent_ro>[\\s\\S]*<${k}>${v}</${k}>[\\s\\S]*</agent_ro>[\\s\\S]*</profiles>`));
    }
    expect(xml).toMatch(/<quotas>[\s\S]*<agent_ro>[\s\S]*<duration>3600<\/duration>[\s\S]*<queries>2000<\/queries>/);
  });
});

describe("loadClickHouseSecrets", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ch-secrets-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("generates three distinct random passwords once, in a 0600 file, and reuses them", () => {
    const a = loadClickHouseSecrets(dir);
    const file = path.join(dir, STATE_FILES.clickhouseSecrets);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(a.writer_password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(a.agent_ro_password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(a.collector_password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(new Set([a.writer_password, a.agent_ro_password, a.collector_password]).size).toBe(3);
    expect(loadClickHouseSecrets(dir)).toEqual(a);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ch-secrets-"));
    try {
      expect(loadClickHouseSecrets(other).writer_password).not.toBe(a.writer_password);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it("adds the collector's password to a file from before M3 and keeps the other two (the running server's hashes stay valid)", () => {
    const file = path.join(dir, STATE_FILES.clickhouseSecrets);
    fs.writeFileSync(file, JSON.stringify({ writer_password: "old-writer", agent_ro_password: "old-reader" }), { mode: 0o600 });
    // The daemon and the CLI need only the writer (and telemetry_sql agent_ro); the full set waits for devstation up.
    expect(readWriterPassword(dir)).toBe("old-writer");
    expect(readAgentRoPassword(dir)).toBe("old-reader");
    expect(readClickHouseSecrets(dir)).toBeNull();
    const s = loadClickHouseSecrets(dir);
    expect(s).toMatchObject({ writer_password: "old-writer", agent_ro_password: "old-reader" });
    expect(s.collector_password).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(readClickHouseSecrets(dir)).toEqual(s);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("refuses an unreadable secrets file instead of replacing it (the running server keeps the old hashes)", () => {
    fs.writeFileSync(path.join(dir, STATE_FILES.clickhouseSecrets), "{not json");
    expect(() => loadClickHouseSecrets(dir)).toThrow(/clickhouse\.json/);
  });
});
