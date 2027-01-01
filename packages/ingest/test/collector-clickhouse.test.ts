/**
 * The collector's ClickHouse branch (docs/plans/clickhouse.md M3, live dual-write): off, the rendered
 * config is byte-identical to before M3; on, only the branch is added (the archive pipelines, queue and
 * exporter are untouched), with its own persistent queue, the identity drop only on the ClickHouse
 * pipelines, and no metrics to ClickHouse.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { AGENT_IDENTITY_ATTRS, AGENT_TOOLS, ConfigSchema, defaultConfig, type DevstationConfig, type DevstationConfigInput } from "@devstation/contracts";
import { CLICKHOUSE, type ClickHouseSecrets } from "../src/clickhouse.ts";
import { CH_PASSWORD_ENV, CONTAINER, collectorConfigObject, renderCollectorConfig } from "../src/collector.ts";
import { composeObject } from "../src/compose.ts";

type Obj = Record<string, unknown>;
const cfg = (input: DevstationConfigInput = {}): DevstationConfig => ConfigSchema.parse(input);
const on = (input: DevstationConfigInput = {}): DevstationConfig => cfg({ ...input, clickhouse: { enabled: true } });
const SECRETS: ClickHouseSecrets = { writer_password: "w-secret-for-tests-0123456789", agent_ro_password: "r-secret-for-tests-9876543210", collector_password: "c-secret-for-tests-5555555555" };

const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const pipelines = (c: Obj): Record<string, { receivers: string[]; processors: string[]; exporters: string[] }> =>
  obj(obj(c.service).pipelines) as Record<string, { receivers: string[]; processors: string[]; exporters: string[] }>;

/** Configs the branch must not disturb: batching, agent patterns, store endpoint (local, remote, AWS). */
const configInput: fc.Arbitrary<DevstationConfigInput> = fc.record({
  collector: fc.record({
    batch_seconds: fc.integer({ min: 1, max: 120 }),
    agent_service_patterns: fc.array(fc.record({ pattern: fc.constantFrom("^claude", "codex", "^my-agent$", "a|b"), tool: fc.constantFrom(...AGENT_TOOLS) }), { minLength: 1, maxLength: 3 }),
  }),
  store: fc.constantFrom({ endpoint: "http://127.0.0.1:9000" }, { endpoint: "https://s3.example.com" }, { endpoint: null }),
});

/** The enabled config with the ClickHouse branch taken out. */
const without = (o: unknown, drop: (k: string) => boolean): Obj => Object.fromEntries(Object.entries(obj(o)).filter(([k]) => !drop(k)));

const isBranch = (k: string): boolean => k.includes("clickhouse");

function withoutBranch(c: Obj): Obj {
  const service = obj(c.service);
  return {
    ...c,
    extensions: without(c.extensions, isBranch),
    processors: without(c.processors, isBranch),
    exporters: without(c.exporters, isBranch),
    service: { ...service, extensions: (service.extensions as string[]).filter((e) => !isBranch(e)), pipelines: without(service.pipelines, isBranch) },
  };
}

describe("ClickHouse off (the default)", () => {
  it("renders the collector config byte-identical to before M3", () => {
    // Written from `main` before M3 (3a0b1df). A deliberate collector change regenerates it.
    const before = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "collector-default.yaml"), "utf8");
    expect(renderCollectorConfig(defaultConfig())).toBe(before);
  });

  it("property: no ClickHouse anywhere in the collector config or the collector's Compose service", async () => {
    await fc.assert(
      fc.property(configInput, (input) => {
        const c = cfg(input);
        expect(renderCollectorConfig(c).toLowerCase()).not.toContain("clickhouse");
        const collector = obj(obj(composeObject(c, "p", SECRETS).services).collector);
        expect(JSON.stringify(collector)).not.toContain(SECRETS.collector_password);
        expect(JSON.stringify(collector).toLowerCase()).not.toContain("clickhouse");
      }),
    );
  });
});

describe("ClickHouse on: the branch", () => {
  const c = collectorConfigObject(on());
  const p = pipelines(c);
  const exporter = obj(obj(c.exporters).clickhouse);

  it("property: adds only the branch; the archive pipelines, queue and exporter are exactly the disabled ones", async () => {
    await fc.assert(
      fc.property(configInput, (input) => {
        const enabled = collectorConfigObject(cfg({ ...input, clickhouse: { enabled: true } }));
        expect(withoutBranch(enabled)).toEqual(collectorConfigObject(cfg(input)));
      }),
    );
  });

  it("feeds logs and traces from the same OTLP receiver into their own ClickHouse pipelines; metrics stay archive-only", () => {
    expect(p["logs/clickhouse"]).toEqual({
      receivers: ["otlp"],
      processors: ["transform/route_logs", "filter/clickhouse_agent", "transform/clickhouse_redact", "transform/clickhouse_time"],
      exporters: ["clickhouse"],
    });
    expect(p["traces/clickhouse"]).toEqual({
      receivers: ["otlp"],
      processors: ["transform/route_traces", "filter/clickhouse_agent", "transform/clickhouse_redact"],
      exporters: ["clickhouse"],
    });
    for (const [name, pipe] of Object.entries(p)) {
      if (name.startsWith("metrics")) expect(pipe.exporters).toEqual(["awss3"]);
      // Each exporter in its own pipeline: no pipeline writes to both stores.
      expect(pipe.exporters.length).toBe(1);
    }
    expect(Object.keys(p).toSorted()).toEqual(["logs", "logs/clickhouse", "metrics", "traces", "traces/clickhouse"]);
  });

  it("drops identity keys only on the ClickHouse pipelines: the archive stays raw", () => {
    for (const signal of ["logs", "traces", "metrics"]) expect(p[signal]?.processors).toEqual([`transform/route_${signal}`]);
    const redact = JSON.stringify(obj(c.processors)["transform/clickhouse_redact"]);
    for (const key of ["user.email", "user.id", "user.account_uuid", "user.account_id", "organization.id"]) {
      expect(AGENT_IDENTITY_ATTRS).toContain(key);
      expect(redact).toContain(key.replace(".", "\\\\\\\\."));
    }
    for (const ctx of ["resource", "log", "span"]) expect(redact).toContain(`"context":"${ctx}"`);
  });

  it("sends only agent records: app telemetry stays on the S3 path", () => {
    expect(obj(c.processors)["filter/clickhouse_agent"]).toEqual({
      error_mode: "ignore",
      logs: { log_record: ['resource.attributes["devstation.kind"] != "agent"'] },
      traces: { span: ['resource.attributes["devstation.kind"] != "agent"'] },
    });
  });

  it("writes into the M2 tables without creating schema, as the INSERT-only collector user, password from the environment", () => {
    expect(exporter).toMatchObject({
      endpoint: "tcp://clickhouse:9000?dial_timeout=10s",
      database: "otel",
      username: CLICKHOUSE.users.collector,
      password: `\${env:${CH_PASSWORD_ENV}}`,
      create_schema: false,
      logs_table_name: "otel_logs",
      traces_table_name: "otel_traces",
      async_insert: false,
    });
  });

  it("has its own persistent queue in its own directory, never blocking on overflow, with bounded retry", () => {
    const queue = obj(exporter.sending_queue);
    expect(queue).toMatchObject({ enabled: true, storage: "file_storage/clickhouse_queue", block_on_overflow: false, sizer: "bytes", queue_size: 1024 ** 3 });
    const archiveQueue = obj(obj(obj(c.exporters).awss3).sending_queue);
    expect(queue.storage).not.toBe(archiveQueue.storage);
    const ext = obj(obj(c.extensions)["file_storage/clickhouse_queue"]);
    expect(ext.directory).toBe(CONTAINER.chQueueDir);
    expect(ext.directory).not.toBe(obj(obj(c.extensions)["file_storage/queue"]).directory);
    expect(obj(c.service).extensions).toEqual(["file_storage/queue", "file_storage/clickhouse_queue"]);
    const retry = obj(exporter.retry_on_failure);
    expect(retry.enabled).toBe(true);
    expect(retry.max_elapsed_time).not.toBe("0s");
    expect(retry.max_elapsed_time).toMatch(/^\d+[hm]$/);
  });

  it("the time fix sets a log's time from event.timestamp only when it has none", () => {
    const stmt = JSON.stringify(obj(c.processors)["transform/clickhouse_time"]);
    expect(stmt).toContain("log.time_unix_nano == 0");
    expect(stmt).toContain('Time(log.attributes[\\"event.timestamp\\"]');
  });

  it("the YAML round-trips (what the collector reads is what is tested here)", () => {
    expect(parse(renderCollectorConfig(on()))).toEqual(c);
  });
});

describe("ClickHouse on: the collector's Compose service", () => {
  const collector = obj(obj(composeObject(on(), "p", SECRETS).services).collector);

  it("mounts the ClickHouse queue in its own named volume, apart from the archive queue", () => {
    expect(collector.volumes).toEqual([`collector-queue:${CONTAINER.queueDir}`, `${CLICKHOUSE.collectorQueueVolume}:${CONTAINER.chQueueDir}`]);
    expect(obj(composeObject(on(), "p", SECRETS).volumes)[CLICKHOUSE.collectorQueueVolume]).toEqual({});
  });

  it("gets only the collector user's password, never the writer's or agent_ro's, and still no depends_on ClickHouse", () => {
    expect(obj(collector.environment)[CH_PASSWORD_ENV]).toBe(SECRETS.collector_password);
    const text = JSON.stringify(composeObject(on(), "p", SECRETS));
    expect(text).not.toContain(SECRETS.writer_password);
    expect(text).not.toContain(SECRETS.agent_ro_password);
    expect(JSON.stringify(collector.depends_on ?? {})).not.toContain(CLICKHOUSE.service);
  });
});
