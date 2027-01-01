import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  ConfigSchema,
  ConflictError,
  STATE_FILES,
  hourPartition,
  type DevstationConfigInput,
  type ModuleDeps,
  type Notification,
} from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { parse } from "yaml";
import { agentsSetup } from "../src/agents.ts";
import type { Exec } from "../src/docker.ts";
import { createIngestModule, parsePrometheus, type IngestOptions } from "../src/module.ts";
import { renderCollectorConfig } from "../src/collector.ts";
import { renderCompose } from "../src/compose.ts";
import { lifecycleRules } from "../src/retention.ts";
import { MIGRATIONS_DIR, latestVersion, loadMigrations } from "../src/ch-migrate.ts";
import { CLICKHOUSE, loadClickHouseSecrets, type ChClient } from "../src/clickhouse.ts";
import { RAW_TABLES } from "../src/ch-replay.ts";
import { logLine, logRows } from "../src/ch-rows.ts";
import { CATCH_UP_MARGIN_MS, readReplayMarker, writeReplayMarker } from "../src/ch-sync.ts";
import { FakeCh } from "./ch-fake.ts";

const NOW = new Date("2026-12-17T12:00:00Z");

interface Harness {
  deps: ModuleDeps;
  store: MemoryStore;
  calls: string[][];
  notes: Omit<Notification, "id" | "at">[];
  running: Set<string>;
  collectorUp: { value: boolean };
  /** Containers of other projects publishing host ports (`docker ps`). */
  foreign: { container: string; project: string; service: string; port: number }[];
  /** Host ports held by a process outside Docker. */
  nonDocker: Set<number>;
  /** Services whose `compose up` fails (their health wait times out). */
  failUp: Set<string>;
  /**
   * The config files inside the ClickHouse container, as real Compose sets them: from the compose file
   * when the container is created or force-recreated, never when `up` finds it running (Compose does not
   * recreate for a changed inline `configs.content`). `exec -T clickhouse cat <path>` reads them.
   */
  chFiles: Map<string, string>;
  /** `exec` into ClickHouse fails (e.g. the container is gone). */
  chExecFails: { value: boolean };
  opts: IngestOptions;
}

let dir: string;
let home: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-mod-"));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-home-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

function harness(configInput: DevstationConfigInput = {}, over: Partial<IngestOptions> = {}): Harness {
  const config = ConfigSchema.parse(configInput);
  const store = new MemoryStore(config.store.bucket, () => NOW);
  const calls: string[][] = [];
  const notes: Omit<Notification, "id" | "at">[] = [];
  const running = new Set<string>();
  const collectorUp = { value: true };
  const foreign: Harness["foreign"] = [];
  const nonDocker = new Set<number>();
  const failUp = new Set<string>();
  const chFiles = new Map<string, string>();
  const chExecFails = { value: false };
  /** The ClickHouse config files the compose file on disk renders. */
  const renderedChFiles = (): Map<string, string> => {
    const doc = parse(fs.readFileSync(path.join(dir, STATE_FILES.compose), "utf8")) as { configs: Record<string, { content: string }> };
    return new Map([
      [CLICKHOUSE.serverConfigPath, doc.configs.clickhouse_server?.content ?? ""],
      [CLICKHOUSE.usersConfigPath, doc.configs.clickhouse_users?.content ?? ""],
    ]);
  };
  const ownPorts = (svc: string): number[] =>
    ({
      collector: [config.ports.otlp_http, config.ports.otlp_grpc],
      postgres: [config.ports.postgres],
      rustfs: [Number(new URL(config.store.endpoint ?? "http://x:1").port), config.ports.store_console],
      elasticmq: [Number(new URL(config.queue.endpoint).port)],
      clickhouse: [config.ports.clickhouse_http],
    })[svc] ?? [];
  const exec: Exec = (cmd, args) => {
    calls.push([cmd, ...args]);
    const a = args.join(" ");
    if (cmd === "docker" && args[0] === "ps") {
      const rows = [
        ...[...running].map((svc) => `ds-unit-${svc}-1\tds-unit\t${svc}\t${ownPorts(svc).map((p) => `127.0.0.1:${p}->${p}/tcp`).join(", ")}`),
        ...foreign.map((f) => `${f.container}\t${f.project}\t${f.service}\t127.0.0.1:${f.port}->${f.port}/tcp`),
      ];
      return Promise.resolve({ code: 0, stdout: rows.join("\n"), stderr: "" });
    }
    if (cmd === "docker" && a.includes(" ps --all")) {
      const rows = [...running].map((s) => JSON.stringify({ Service: s, State: "running", Health: "healthy" }));
      return Promise.resolve({ code: 0, stdout: rows.join("\n"), stderr: "" });
    }
    if (cmd === "docker" && a.includes(` exec -T ${CLICKHOUSE.service} cat `)) {
      const content = chFiles.get(args.at(-1) ?? "");
      if (chExecFails.value || !running.has(CLICKHOUSE.service) || content === undefined) return Promise.resolve({ code: 1, stdout: "", stderr: "service not running" });
      return Promise.resolve({ code: 0, stdout: content, stderr: "" });
    }
    if (cmd === "docker" && a.includes(" up -d")) {
      const named = args.slice(args.indexOf("--wait-timeout") + 2).filter((x) => !x.startsWith("--"));
      if (named.includes(CLICKHOUSE.service) && !failUp.has(CLICKHOUSE.service) && (!running.has(CLICKHOUSE.service) || args.includes("--force-recreate"))) {
        for (const [k, v] of renderedChFiles()) chFiles.set(k, v);
      }
      const failing = named.find((s) => failUp.has(s));
      if (failing !== undefined) return Promise.resolve({ code: 1, stdout: "", stderr: `container ds-unit-${failing}-1 is unhealthy` });
      for (const s of named.length > 0 ? named : ["rustfs", "postgres", "elasticmq", ...(config.clickhouse.enabled ? ["clickhouse"] : []), "collector"]) running.add(s);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    if (cmd === "docker" && a.includes(" down")) {
      running.clear();
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    if (cmd === "docker" && a.includes("pg_isready")) return Promise.resolve({ code: running.has("postgres") ? 0 : 1, stdout: "", stderr: "" });
    if (cmd === "docker" && a.includes(" port collector 8888")) return Promise.resolve({ code: 0, stdout: "127.0.0.1:55888\n", stderr: "" });
    return Promise.resolve({ code: 0, stdout: "ok", stderr: "" });
  };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url.includes("Action=ListQueues")) {
      // Anything on the port answers ListQueues, e.g. another project's ElasticMQ.
      const port = Number(new URL(url).port);
      if (!running.has("elasticmq") && !foreign.some((f) => f.port === port) && !nonDocker.has(port)) throw new TypeError("fetch failed");
      return new Response("<ListQueuesResponse/>", { status: 200 });
    }
    if (url.endsWith("/metrics")) {
      return new Response(
        [
          '# TYPE otelcol_exporter_send_failed_log_records_total counter',
          'otelcol_exporter_send_failed_log_records_total{exporter="awss3",otel_scope_name="x"} 2',
          'otelcol_exporter_send_failed_spans_total{exporter="awss3"} 1',
          'otelcol_exporter_send_failed_spans_total{exporter="other"} 50',
          'otelcol_exporter_queue_size{data_type="logs",exporter="awss3"} 7',
        ].join("\n"),
      );
    }
    const foreignCollector = foreign.some((f) => f.port === config.ports.otlp_http);
    if (!foreignCollector && (!collectorUp.value || !running.has("collector"))) throw new TypeError("fetch failed");
    // The fake collector writes what it receives, as the awss3 exporter would.
    const body = typeof init?.body === "string" ? init.body : "";
    const doc = JSON.parse(body) as { resourceLogs: { resource: { attributes: { key: string; value: { stringValue: string } }[] } }[] };
    for (const rl of doc.resourceLogs) {
      const attrs = new Map(rl.resource.attributes.map((a) => [a.key, a.value.stringValue]));
      const key = `app/${attrs.get("devstation.worktree") ?? "_unassigned"}/${attrs.get("service.name") ?? ""}/logs/${hourPartition(NOW)}/logs_1.json.gz`;
      await store.put(key, zlib.gzipSync(JSON.stringify({ resourceLogs: [rl] })));
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const deps: ModuleDeps = {
    config,
    stateDir: dir,
    store,
    clock: { now: () => NOW },
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    notify: (n) => notes.push(n),
    emit: () => undefined,
  };
  const opts: IngestOptions = {
    project: "ds-unit",
    home,
    exec,
    fetch: fakeFetch,
    isPortFree: (port) => Promise.resolve(!nonDocker.has(port) && !foreign.some((f) => f.port === port) && ![...running].some((svc) => ownPorts(svc).includes(port))),
    pollMs: 1,
    upTimeoutMs: 2_000,
    probeTimeoutMs: 500,
    ...over,
  };
  return { deps, store, calls, notes, running, collectorUp, foreign, nonDocker, failUp, chFiles, chExecFails, opts };
}

const composeCalls = (h: Harness): string[] => h.calls.filter((c) => c[1] === "compose").map((c) => c.slice(2).join(" "));

describe("renderers", () => {
  it("render from the module's config", () => {
    const h = harness({ ports: { otlp_http: 14318 } });
    const m = createIngestModule(h.deps, h.opts);
    expect(m.renderCollectorConfig()).toBe(renderCollectorConfig(h.deps.config));
    expect(m.renderCompose()).toBe(renderCompose(h.deps.config, "ds-unit"));
  });
});

describe("up", () => {
  it("writes the stack files, starts store and Postgres, ensures bucket and lifecycle, then starts the collector", async () => {
    const h = harness();
    const status = await createIngestModule(h.deps, h.opts).up();
    expect(fs.readFileSync(path.join(dir, STATE_FILES.compose), "utf8")).toBe(renderCompose(h.deps.config, "ds-unit"));
    expect(fs.readFileSync(path.join(dir, STATE_FILES.collectorConfig), "utf8")).toBe(renderCollectorConfig(h.deps.config));
    const ups = composeCalls(h).filter((c) => c.includes("up -d"));
    expect(ups).toHaveLength(2);
    expect(ups[0]).toMatch(/up -d --wait --wait-timeout \d+ rustfs postgres elasticmq$/);
    expect(ups[1]).toMatch(/up -d --wait --wait-timeout \d+$/);
    expect(await h.store.getLifecycle()).toEqual(lifecycleRules(h.deps.config));
    expect(status.running).toBe(true);
    expect(status.services.map((s) => [s.name, s.ok])).toEqual([
      ["collector", true],
      ["store", true],
      ["postgres", true],
      ["queue", true],
    ]);
  });

  it("refuses to start when a configured port is taken by something else, naming the port and config key", async () => {
    const h = harness({ ports: { otlp_http: 4318 } }, { isPortFree: (p) => Promise.resolve(p !== 4318) });
    const err = await createIngestModule(h.deps, h.opts)
      .up()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err)).toMatch(/4318.*ports\.otlp_http/);
    expect(composeCalls(h).some((c) => c.includes("up -d"))).toBe(false);
  });

  it("refuses to start when the queue endpoint's port is taken, naming queue.endpoint", async () => {
    const h = harness({}, { isPortFree: (p) => Promise.resolve(p !== 9324) });
    const err = await createIngestModule(h.deps, h.opts)
      .up()
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err)).toMatch(/9324.*queue\.endpoint/);
  });

  it("does not check ports already held by the stack's own running services", async () => {
    const checked: number[] = [];
    const h = harness({}, { isPortFree: (p) => (checked.push(p), Promise.resolve(true)) });
    h.running.add("collector");
    await createIngestModule(h.deps, h.opts).up();
    expect(checked).not.toContain(4318);
    expect(checked).toContain(9000);
  });

  it("recreates the collector when its rendered config changed since the last up", async () => {
    const h = harness();
    await createIngestModule(h.deps, h.opts).up();
    const changed = { ...h.deps, config: ConfigSchema.parse({ collector: { batch_seconds: 5 } }) };
    await createIngestModule(changed, h.opts).up();
    expect(composeCalls(h).filter((c) => c.includes("--force-recreate collector"))).toHaveLength(1);
  });
});

describe("down and status", () => {
  it("down stops the stack without removing volumes", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const s = await m.down();
    // Whole arguments only: the temp dir in `-f` is random and can contain "-v".
    const down = h.calls.find((c) => c[1] === "compose" && c.includes("down")) ?? [];
    expect(down).toContain("down");
    expect(down.filter((a) => a === "-v" || a === "--volumes")).toEqual([]);
    expect(s.running).toBe(false);
  });
});

describe("health", () => {
  it("raises one notification when the collector goes down, and none while it stays down", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    h.collectorUp.value = false;
    const checks = await m.health();
    expect(checks.find((c) => c.name === "collector")).toMatchObject({ ok: false, checked_at: NOW.toISOString() });
    await m.health();
    expect(h.notes.filter((n) => n.title.includes("ollector"))).toHaveLength(1);
    expect(h.notes[0]).toMatchObject({ level: "error", link: "/settings" });
  });
});

describe("port ownership (doctor and health)", () => {
  const PREVIEW = { container: "preview-photo-queue-1", project: "preview", service: "photo-queue", port: 9324 };

  it("fails the queue check, naming the holder, when another project's ElasticMQ answers on the queue port", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    // The live state: devstation's elasticmq exited, another project's container took 9324 and answers ListQueues.
    h.running.delete("elasticmq");
    h.foreign.push(PREVIEW);
    const r = await m.doctor();
    const queue = r.checks.filter((c) => c.name === "queue");
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ ok: false, skipped: false });
    expect(queue[0]?.detail).toMatch(/port 9324 \(queue\.endpoint\) is held by container preview-photo-queue-1 \(Compose project preview, service photo-queue\), not ds-unit's elasticmq/);
    expect(queue[0]?.fix).toBe("stop it (docker stop preview-photo-queue-1), then devstation up; or set queue.endpoint in config.json to another port");
    expect(r.ok).toBe(false);
    // The pipeline panel reads the same health checks.
    const checks = await m.health();
    expect(checks.find((c) => c.name === "queue")).toMatchObject({ ok: false, detail: expect.stringContaining("preview-photo-queue-1") as unknown });
  });

  it("passes the queue check only when the stack's own elasticmq publishes the port", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const r = await m.doctor();
    expect(r.checks.find((c) => c.name === "queue")).toMatchObject({ ok: true, detail: "ds-unit's elasticmq publishes 9324 and answers at http://localhost:9324" });
  });

  it("names a process outside Docker holding a port, with an lsof hint", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    h.running.delete("elasticmq");
    h.nonDocker.add(9324);
    const queue = (await m.doctor()).checks.find((c) => c.name === "queue");
    expect(queue).toMatchObject({ ok: false });
    expect(queue?.detail).toMatch(/port 9324 \(queue\.endpoint\) is held by a process outside Docker, not ds-unit's elasticmq/);
    expect(queue?.fix).toMatch(/lsof -nP -iTCP:9324 -sTCP:LISTEN.*queue\.endpoint/);
  });

  it("applies to the collector, store and Postgres ports too", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    h.running.delete("collector");
    h.foreign.push({ container: "agent-tracing-jaeger-1", project: "agent-tracing", service: "jaeger", port: 4318 });
    h.running.delete("postgres");
    h.nonDocker.add(5432);
    const checks = await m.health();
    expect(checks.find((c) => c.name === "collector")?.detail).toMatch(/port 4318 \(ports\.otlp_http\) is held by container agent-tracing-jaeger-1/);
    expect(checks.find((c) => c.name === "collector")?.ok).toBe(false);
    expect(checks.find((c) => c.name === "postgres")?.detail).toMatch(/port 5432 \(ports\.postgres\) is held by a process outside Docker/);
    expect(checks.find((c) => c.name === "store")?.ok).toBe(true);
    const doctor = await m.doctor();
    expect(doctor.checks.find((c) => c.name === "collector")?.fix).toMatch(/docker stop agent-tracing-jaeger-1.*ports\.otlp_http/);
  });

  it("does not judge ownership when Docker cannot be asked", async () => {
    const h = harness();
    const exec = h.opts.exec;
    const m = createIngestModule(h.deps, {
      ...h.opts,
      exec: (cmd, args, o) => (cmd === "docker" && args[0] === "ps" ? Promise.resolve({ code: 1, stdout: "", stderr: "Cannot connect" }) : (exec ?? (() => Promise.reject(new Error("no exec"))))(cmd, args, o)),
    });
    await m.up();
    expect((await m.health()).every((c) => c.ok)).toBe(true);
  });

  it("refuses to start naming the container that holds a port", async () => {
    const h = harness();
    h.foreign.push(PREVIEW);
    const err = await createIngestModule(h.deps, h.opts).up().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect(String(err)).toMatch(/port 9324 \(queue\.endpoint\) is held by container preview-photo-queue-1 \(Compose project preview, service photo-queue\)/);
  });
});

describe("health after down", () => {
  it("does not notify for a stack that was stopped on purpose, and notifies again after the next up", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    await m.down();
    await m.health();
    expect(h.notes).toEqual([]);
    await m.up();
    h.collectorUp.value = false;
    await m.health();
    expect(h.notes).toHaveLength(1);
  });
});

describe("sweepRetention", () => {
  const old = new Date(NOW.getTime() - 30 * 86_400_000);

  it("sweeps expired day prefixes when the store is the local RustFS", async () => {
    const h = harness();
    await h.store.put(`app/wt1/api/logs/${hourPartition(old)}/a.json.gz`, "x");
    await h.store.put(`agent/codex/logs/${hourPartition(old)}/b.json.gz`, "x");
    expect(await createIngestModule(h.deps, h.opts).sweepRetention()).toEqual({ deleted: 1 });
    expect((await h.store.list("")).map((o) => o.key)).toEqual([`agent/codex/logs/${hourPartition(old)}/b.json.gz`]);
  });

  it("is a no-op on AWS S3 once the lifecycle rules read back", async () => {
    const h = harness({ store: { endpoint: null } });
    await h.store.putLifecycle(lifecycleRules(h.deps.config));
    await h.store.put(`app/wt1/api/logs/${hourPartition(old)}/a.json.gz`, "x");
    expect(await createIngestModule(h.deps, h.opts).sweepRetention()).toEqual({ deleted: 0 });
  });

  it("falls back to sweeping on AWS S3 when the rules do not read back", async () => {
    const h = harness({ store: { endpoint: null } });
    await h.store.put(`app/wt1/api/logs/${hourPartition(old)}/a.json.gz`, "x");
    expect(await createIngestModule(h.deps, h.opts).sweepRetention()).toEqual({ deleted: 1 });
  });
});

describe("applyRetention (a live settings change)", () => {
  const DAY = 86_400_000;

  it("re-renders the rules from the running config, puts them on the bucket, and the sweeper uses the new days", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const key = `agent/codex/logs/${hourPartition(new Date(NOW.getTime() - 20 * DAY))}/a.json.gz`;
    await h.store.put(key, "x");
    expect(await m.sweepRetention()).toEqual({ deleted: 0 });
    // The daemon updates live settings in place on the shared config object.
    h.deps.config.retention.agent_days = 10;
    expect(await m.applyRetention()).toEqual({ applied: true, read_back: true, error: null });
    expect(await h.store.getLifecycle()).toEqual(lifecycleRules(ConfigSchema.parse({ retention: { agent_days: 10 } })));
    expect(await m.sweepRetention()).toEqual({ deleted: 1 });
    expect(await h.store.list("agent/")).toEqual([]);
  });

  it("reports a store that refuses the rules instead of throwing", async () => {
    const h = harness();
    h.store.putLifecycle = () => Promise.reject(new Error("store down"));
    expect(await createIngestModule(h.deps, h.opts).applyRetention()).toEqual({ applied: false, read_back: false, error: "store down" });
  });
});

describe("doctor", () => {
  it("passes after up, agents setup and the shell hook, and cleans up its probe record", async () => {
    const h = harness();
    await agentsSetup({ home, stateDir: h.deps.stateDir, dryRun: false, config: h.deps.config });
    fs.writeFileSync(path.join(home, ".zshrc"), 'eval "$(devstation shell-init zsh)"\n');
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    const r = await m.doctor();
    expect(r.checks.filter((c) => !c.ok && !c.skipped)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.name)).toEqual([
      "docker",
      "collector",
      "store",
      "postgres",
      "queue",
      "clickhouse",
      "clickhouse_ingest",
      "retention",
      "otlp_roundtrip",
      "claude_code_settings",
      "codex_settings",
      "shell_hook",
      "gh_auth",
      "data_location",
    ]);
    expect(await h.store.list("app/_doctor/")).toEqual([]);
  });

  it("fails with a fix for each missing piece", async () => {
    const h = harness();
    h.collectorUp.value = false;
    const r = await createIngestModule(h.deps, h.opts).doctor();
    expect(r.ok).toBe(false);
    const failed = Object.fromEntries(r.checks.filter((c) => !c.ok && !c.skipped).map((c) => [c.name, c.fix]));
    expect(Object.keys(failed)).toEqual(
      expect.arrayContaining(["collector", "otlp_roundtrip", "claude_code_settings", "codex_settings", "shell_hook"]),
    );
    expect(failed.claude_code_settings).toBe("devstation agents setup");
    expect(failed.shell_hook).toMatch(/shell-init/);
  });

  it("fails the queue check with a fix when ElasticMQ is down, and skips it for a remote queue endpoint", async () => {
    const h = harness();
    const r = await createIngestModule(h.deps, h.opts).doctor();
    expect(r.checks.find((c) => c.name === "queue")).toMatchObject({ ok: false, skipped: false, fix: "devstation up" });
    const remote = harness({ queue: { endpoint: "https://sqs.us-east-1.amazonaws.com" } });
    const r2 = await createIngestModule(remote.deps, remote.opts).doctor();
    expect(r2.checks.find((c) => c.name === "queue")).toMatchObject({ ok: false, skipped: true });
  });

  it("skips the Codex check when Codex is not installed", async () => {
    const h = harness();
    const exec = h.opts.exec;
    const r = await createIngestModule(h.deps, {
      ...h.opts,
      exec: (cmd, args, o) => (cmd === "sh" && args.join(" ").includes("codex") ? Promise.resolve({ code: 1, stdout: "", stderr: "" }) : (exec ?? (() => Promise.reject(new Error("no exec"))))(cmd, args, o)),
    }).doctor();
    expect(r.checks.find((c) => c.name === "codex_settings")).toMatchObject({ skipped: true });
  });
});

describe("collectorStats", () => {
  it("reads export failures and queue depth for the awss3 exporter from the collector's metrics", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    await h.store.put(`agent/codex/logs/${hourPartition(NOW)}/x.json.gz`, "x");
    const s = await m.collectorStats();
    expect(s).toMatchObject({ export_failures: 3, queue_depth: 7 });
    expect(s?.last_record).toEqual([
      { source: "claude-code", at: null },
      { source: "codex", at: NOW.toISOString() },
    ]);
  });

  it("parses Prometheus text with labels", () => {
    expect(parsePrometheus('a_total{x="1",y="a,b"} 3\n# c\nb 4.5\n')).toEqual([
      { name: "a_total", labels: { x: "1", y: "a,b" }, value: 3 },
      { name: "b", labels: {}, value: 4.5 },
    ]);
  });
});

/** A ClickHouse that answers while its container runs, and keeps the migrations table. */
class FakeClickHouse implements ChClient {
  rows: Record<string, unknown>[] = [];
  statements: string[] = [];
  up: () => boolean;
  constructor(up: () => boolean) {
    this.up = up;
  }
  private alive(): Promise<void> {
    return this.up() ? Promise.resolve() : Promise.reject(new TypeError("fetch failed"));
  }
  async ping(): Promise<void> {
    await this.alive();
  }
  /** Every statement after the bootstrap fails (a broken migration). */
  failExec = false;
  async exec(sql: string): Promise<void> {
    await this.alive();
    if (this.failExec && !/^CREATE DATABASE IF NOT EXISTS otel$|schema_migrations/.test(sql)) throw new Error("Code: 62. DB::Exception: Syntax error");
    this.statements.push(sql);
  }
  async query(): Promise<Record<string, unknown>[]> {
    await this.alive();
    return this.rows;
  }
  async insert(_table: string, rows: Record<string, unknown>[]): Promise<void> {
    await this.alive();
    this.rows.push(...rows);
  }
}

describe("ClickHouse (clickhouse.enabled)", () => {
  it("off: doctor reports it disabled (skipped), and up renders no ClickHouse and writes no credentials", async () => {
    const h = harness();
    const m = createIngestModule(h.deps, h.opts);
    await m.up();
    expect(composeCalls(h).some((c) => c.includes("clickhouse"))).toBe(false);
    expect(fs.existsSync(path.join(dir, STATE_FILES.clickhouseSecrets))).toBe(false);
    const check = (await m.doctor()).checks.find((c) => c.name === "clickhouse");
    expect(check).toMatchObject({ ok: false, skipped: true, fix: null });
    expect(check?.detail).toMatch(/^disabled/);
  });

  it("on: up generates the credentials, starts ClickHouse after the archive path, applies the migrations; doctor reports health and schema version", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const ch = new FakeClickHouse(() => h.running.has("clickhouse"));
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    const secrets = loadClickHouseSecrets(dir);
    expect(fs.readFileSync(path.join(dir, STATE_FILES.compose), "utf8")).toBe(renderCompose(h.deps.config, "ds-unit", secrets));
    expect(m.renderCompose()).toBe(renderCompose(h.deps.config, "ds-unit", secrets));
    const ups = composeCalls(h).filter((c) => c.includes("up -d"));
    // The archive path first and on its own; ClickHouse last, separately, so its health wait never blocks the collector.
    expect(ups[0]).toMatch(/up -d --wait --wait-timeout \d+ rustfs postgres elasticmq$/);
    expect(ups[1]).toMatch(/up -d --wait --wait-timeout \d+ rustfs postgres elasticmq collector$/);
    expect(ups[2]).toMatch(/up -d --wait --wait-timeout \d+ clickhouse$/);
    const latest = latestVersion(loadMigrations(MIGRATIONS_DIR));
    expect(ch.rows.map((r) => r.version)).toEqual(loadMigrations(MIGRATIONS_DIR).map((x) => x.version));
    const check = (await m.doctor()).checks.find((c) => c.name === "clickhouse");
    expect(check).toMatchObject({ ok: true, skipped: false, fix: null });
    expect(check?.detail).toContain(`schema version ${latest}`);
    // Re-running up applies nothing new.
    const before = ch.statements.length;
    await m.up();
    expect(ch.statements.slice(before).every((s) => /IF NOT EXISTS/.test(s))).toBe(true);
    expect(ch.rows).toHaveLength(loadMigrations(MIGRATIONS_DIR).length);
  });

  it("on: doctor fails with a fix when ClickHouse does not answer or its schema is behind", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const down = await createIngestModule(h.deps, { ...h.opts, clickhouseClient: new FakeClickHouse(() => false) }).doctor();
    expect(down.checks.find((c) => c.name === "clickhouse")).toMatchObject({ ok: false, skipped: false, fix: "devstation up" });
    const behind = await createIngestModule(h.deps, { ...h.opts, clickhouseClient: new FakeClickHouse(() => true) }).doctor();
    const check = behind.checks.find((c) => c.name === "clickhouse");
    expect(check).toMatchObject({ ok: false, fix: "devstation up" });
    expect(check?.detail).toMatch(/schema version 0, expected \d+/);
    expect(down.ok).toBe(false);
  });

  it("on: a held ClickHouse port does not stop up; the collector starts and doctor names the port", async () => {
    const h = harness({ clickhouse: { enabled: true }, ports: { clickhouse_http: 18123 } });
    h.nonDocker.add(18123);
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: new FakeClickHouse(() => h.running.has("clickhouse")) });
    const status = await m.up();
    expect(status.running).toBe(true);
    expect(h.running.has("collector")).toBe(true);
    expect(h.running.has("clickhouse")).toBe(false);
    const check = (await m.doctor()).checks.find((c) => c.name === "clickhouse");
    expect(check).toMatchObject({ ok: false, skipped: false, fix: "devstation up" });
    expect(check?.detail).toMatch(/18123 \(ports\.clickhouse_http\)/);
  });

  it("on: a ClickHouse that fails its health wait does not stop up; the collector starts and doctor reports it", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    h.failUp.add("clickhouse");
    const warnings: string[] = [];
    h.deps.log.warn = (msg) => {
      warnings.push(msg);
    };
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: new FakeClickHouse(() => h.running.has("clickhouse")) });
    const status = await m.up();
    expect(status.running).toBe(true);
    expect(status.services.every((c) => c.ok)).toBe(true);
    expect(h.running.has("collector")).toBe(true);
    expect(warnings.some((w) => /clickhouse/i.test(w))).toBe(true);
    const check = (await m.doctor()).checks.find((c) => c.name === "clickhouse");
    expect(check).toMatchObject({ ok: false, skipped: false, fix: "devstation up" });
    expect(check?.detail).toMatch(/unhealthy/);
  });

  it("on: a migration that throws does not stop up; doctor reports the error; the next up retries and heals", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const ch = new FakeClickHouse(() => h.running.has("clickhouse"));
    ch.failExec = true;
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    const status = await m.up();
    expect(status.running).toBe(true);
    expect(h.running.has("collector")).toBe(true);
    const check = (await m.doctor()).checks.find((c) => c.name === "clickhouse");
    expect(check).toMatchObject({ ok: false, fix: "devstation up" });
    expect(check?.detail).toMatch(/schema version 0, expected \d+/);
    expect(check?.detail).toMatch(/migration 1 \(otel_schema\) failed.*Code: 62/);
    ch.failExec = false;
    await m.up();
    const healed = (await m.doctor()).checks.find((c) => c.name === "clickhouse");
    expect(healed).toMatchObject({ ok: true, fix: null });
    expect(healed?.detail).not.toMatch(/failed/);
  });
});

// ---------------------------------------------------------------- M3: live dual-write

const sv = (v: string): { stringValue: string } => ({ stringValue: v });
const agentLogs = (ms: number[]): unknown => ({
  resourceLogs: [
    {
      resource: { attributes: [{ key: "service.name", value: sv("claude-code") }, { key: "devstation.tool", value: sv("claude-code") }, { key: "devstation.kind", value: sv("agent") }] },
      scopeLogs: [{ scope: { name: "s" }, logRecords: ms.map((t, i) => ({ timeUnixNano: (BigInt(t) * 1_000_000n).toString(), body: sv(`r${i}`), attributes: [{ key: "session.id", value: sv("s1") }] })) }],
    },
  ],
});
const agentKey = (ms: number, id: string): string => `agent/claude-code/logs/${hourPartition(new Date(ms))}/${id}.json.gz`;
const insertLive = (ch: FakeCh, ms: number[]): Promise<void> =>
  ch.exec(`INSERT INTO ${RAW_TABLES.logs} SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow\n${logRows(agentLogs(ms)).map(logLine).join("\n")}`);

/** A FakeCh that runs the shipped migrations and is up while its container runs. */
function chFor(h: Harness): FakeCh {
  const ch = new FakeCh();
  ch.migrations = true;
  const real = { exec: ch.exec.bind(ch), query: ch.query.bind(ch), ping: ch.ping.bind(ch) };
  const gate = (): Promise<void> => (h.running.has("clickhouse") ? Promise.resolve() : Promise.reject(new TypeError("fetch failed")));
  ch.exec = async (sql) => {
    await gate();
    return real.exec(sql);
  };
  ch.query = async (sql) => {
    await gate();
    return real.query(sql);
  };
  ch.ping = async () => {
    await gate();
    return real.ping();
  };
  return ch;
}

describe("ClickHouse M3: catch-up from the archive at up", () => {
  it("a fresh ClickHouse: the replay marker is written before the migrations, the whole archive is replayed, and the marker cleared", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const t = NOW.getTime() - 3 * 86_400_000;
    await h.store.put(agentKey(t, "a"), zlib.gzipSync(JSON.stringify(agentLogs([t, t + 1]))));
    const ch = chFor(h);
    const markers: unknown[] = [];
    const insert = ch.insert.bind(ch);
    ch.insert = (table, rows) => {
      // Recorded as each migration completes: the marker is already on disk.
      markers.push(readReplayMarker(dir));
      return insert(table, rows);
    };
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    expect(markers[0]).toEqual({ from: null, reason: "migration 3 (live_rows)" });
    const r = await m.clickhouseCatchUp();
    expect(r).toMatchObject({ from: null, objects: 1, rows: { otel_logs: 2, otel_traces: 0 }, error: null });
    expect(ch.finalRows(RAW_TABLES.logs)).toHaveLength(2);
    expect(readReplayMarker(dir)).toBeNull();
  });

  it("rebuild-after-migration: a pending marker (a rebuild migration's copy window) is replayed at the next up, and live rows dedupe", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const ch = chFor(h);
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    await m.clickhouseCatchUp();
    // Live rows up to now; a rebuild migration's copy two hours ago lost the rows between.
    const lost = NOW.getTime() - 2 * 3_600_000;
    await h.store.put(agentKey(lost, "lost"), zlib.gzipSync(JSON.stringify(agentLogs([lost]))));
    await h.store.put(agentKey(NOW.getTime() - 60_000, "live"), zlib.gzipSync(JSON.stringify(agentLogs([NOW.getTime() - 60_000]))));
    h.running.add("clickhouse");
    await insertLive(ch, [NOW.getTime() - 60_000]);
    writeReplayMarker(dir, { from: new Date(lost - CATCH_UP_MARGIN_MS).toISOString(), reason: "migration 9 (x)" });
    await m.up();
    const r = await m.clickhouseCatchUp();
    expect(r?.from).toBe(new Date(lost - CATCH_UP_MARGIN_MS).toISOString());
    expect(ch.finalRows(RAW_TABLES.logs)).toHaveLength(2);
    expect(ch.rows(RAW_TABLES.logs)).toHaveLength(2);
    expect(readReplayMarker(dir)).toBeNull();
  });

  it("starts from ClickHouse's newest row as it was before up restarted the collector, minus the margin", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const ch = chFor(h);
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    await m.clickhouseCatchUp();
    const newest = NOW.getTime() - 5 * 3_600_000;
    await insertLive(ch, [newest]);
    // Rows the new collector writes once up has started it must not move the window.
    const exec = h.opts.exec;
    h.opts.exec = async (cmd, args, o) => {
      const r = await (exec ?? (() => Promise.reject(new Error("no exec"))))(cmd, args, o);
      if (args.includes("up") && args.includes("collector")) await insertLive(ch, [NOW.getTime()]);
      return r;
    };
    const again = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await again.up();
    expect((await again.clickhouseCatchUp())?.from).toBe(new Date(newest - CATCH_UP_MARGIN_MS).toISOString());
  });

  it("after applying migrations, up restarts the collector (its exporter reads the table columns only at start); not when nothing was applied", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: chFor(h) });
    await m.up();
    const calls = composeCalls(h);
    const restart = calls.findIndex((c) => c.endsWith("restart collector"));
    expect(restart).toBeGreaterThan(calls.findIndex((c) => c.endsWith(" clickhouse")));
    await m.clickhouseCatchUp();
    const before = composeCalls(h).length;
    await m.up();
    expect(composeCalls(h).slice(before).some((c) => c.includes("restart"))).toBe(false);
  });

  it("recreates ClickHouse, and only ClickHouse, when the config in its container is not the rendered one; not when it is", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: chFor(h) });
    const recreates = (): string[] => composeCalls(h).filter((c) => c.includes("--force-recreate"));
    const upAndSettle = async (): Promise<void> => {
      await m.up();
      await m.clickhouseCatchUp();
    };
    await upAndSettle();
    await upAndSettle();
    // Unchanged config: Compose leaves the running container, and so does up.
    expect(recreates()).toEqual([]);

    // A container from before M3: its users file has no otel_writer (the live deploy bug).
    h.chFiles.set(CLICKHOUSE.usersConfigPath, "<clickhouse><users><devstation/></users></clickhouse>");
    await upAndSettle();
    expect(recreates()).toHaveLength(1);
    expect(recreates()[0]).toMatch(/up -d --wait --wait-timeout \d+ --no-deps --force-recreate clickhouse$/);
    expect(h.chFiles.get(CLICKHOUSE.usersConfigPath)).toContain(CLICKHOUSE.users.collector);

    // A changed password in clickhouse.json changes the users file: recreated once, then left alone.
    const secretsFile = path.join(dir, STATE_FILES.clickhouseSecrets);
    fs.writeFileSync(secretsFile, JSON.stringify({ ...(JSON.parse(fs.readFileSync(secretsFile, "utf8")) as Record<string, string>), agent_ro_password: "rotated-example" }));
    await upAndSettle();
    await upAndSettle();
    expect(recreates()).toHaveLength(2);
    // Never an archive service.
    expect(recreates().every((c) => c.endsWith(" clickhouse"))).toBe(true);
  });

  it("a ClickHouse whose files cannot be read: up goes on without recreating it and without throwing", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: chFor(h) });
    await m.up();
    await m.clickhouseCatchUp();
    h.chFiles.set(CLICKHOUSE.usersConfigPath, "stale");
    h.chExecFails.value = true;
    expect((await m.up()).running).toBe(true);
    expect(composeCalls(h).some((c) => c.includes("--force-recreate"))).toBe(false);
  });

  it("a down ClickHouse at up: the archive path is unaffected and no catch-up runs", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    h.failUp.add("clickhouse");
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: chFor(h) });
    expect((await m.up()).running).toBe(true);
    expect(await m.clickhouseCatchUp()).toBeNull();
  });
});

describe("ClickHouse M3: retention, purge and storage", () => {
  it("the TTL follows Settings: set at up, and again when the retention changes live", async () => {
    const h = harness({ clickhouse: { enabled: true }, retention: { agent_days: 90 } });
    const ch = chFor(h);
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    expect([...ch.ttl.values()]).toEqual([90, 90]);
    h.deps.config.retention.agent_days = 30;
    await m.applyRetention();
    expect([...ch.ttl.values()]).toEqual([30, 30]);
  });

  it("the daily retention job drops ClickHouse days older than retention.agent_days", async () => {
    const h = harness({ clickhouse: { enabled: true }, retention: { agent_days: 2 } });
    const ch = chFor(h);
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    await m.clickhouseCatchUp();
    const day = 86_400_000;
    await insertLive(ch, [NOW.getTime() - 5 * day, NOW.getTime() - 3 * day, NOW.getTime() - 2 * day, NOW.getTime()]);
    await m.sweepRetention();
    // keep_from for 2 days at 2026-12-17T12:00Z is 2026-12-15: the 14th and 12th are gone.
    expect(ch.rows(RAW_TABLES.logs).map((l) => (JSON.parse(l) as { Timestamp: string }).Timestamp.slice(0, 10)).toSorted()).toEqual(["2026-12-15", "2026-12-17"]);
  });

  it("purgeClickHouse drops the days before keep_from; null when ClickHouse is off", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const ch = chFor(h);
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    await m.clickhouseCatchUp();
    await insertLive(ch, [Date.parse("2026-12-10T10:00:00Z"), Date.parse("2026-12-16T10:00:00Z")]);
    expect(await m.purgeClickHouse({ keep_from: "2026-12-16" })).toEqual({ partitions: 1, rows: 1 });
    expect(ch.rows(RAW_TABLES.logs)).toHaveLength(1);
    const off = harness();
    expect(await createIngestModule(off.deps, off.opts).purgeClickHouse({ keep_from: "2026-12-16" })).toBeNull();
  });

  it("clickhouseStorage reports ClickHouse's bytes and rows; null when off", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const ch = chFor(h);
    ch.answers.push({ match: "FROM system.tables WHERE database = 'otel'", rows: [{ bytes: "2048", rows: "10" }] });
    const m = createIngestModule(h.deps, { ...h.opts, clickhouseClient: ch });
    await m.up();
    expect(await m.clickhouseStorage()).toEqual({ bytes: 2048, rows: 10 });
    const off = harness();
    expect(await createIngestModule(off.deps, off.opts).clickhouseStorage()).toBeNull();
  });
});

const metrics = (lines: string[]): typeof fetch => (input: string | URL | Request) =>
  Promise.resolve(new Response((input instanceof Request ? input.url : input.toString()).endsWith("/metrics") ? lines.join("\n") : "{}"));

describe("ClickHouse M3: doctor clickhouse_ingest", () => {

  it("reports the exporter's sends and queue from the collector's metrics; fails on drops with the catch-up as fix", async () => {
    const h = harness({ clickhouse: { enabled: true } });
    const ok = [
      'otelcol_exporter_sent_log_records_total{exporter="clickhouse"} 12',
      'otelcol_exporter_sent_spans_total{exporter="clickhouse"} 5',
      'otelcol_exporter_sent_log_records_total{exporter="awss3"} 99',
      'otelcol_exporter_queue_size{data_type="logs",exporter="clickhouse"} 0',
      'otelcol_exporter_queue_capacity{data_type="logs",exporter="clickhouse"} 1073741824',
    ];
    const check = async (lines: string[]): Promise<{ ok: boolean; detail: string; fix: string | null } | undefined> => {
      const m = createIngestModule(h.deps, { ...h.opts, fetch: metrics(lines), clickhouseClient: chFor(h) });
      return (await m.doctor()).checks.find((c) => c.name === "clickhouse_ingest");
    };
    const good = await check(ok);
    expect(good).toMatchObject({ ok: true, fix: null });
    expect(good?.detail).toContain("sent 12 log records and 5 spans");
    const bad = await check([...ok, 'otelcol_exporter_send_failed_log_records_total{exporter="clickhouse"} 3', 'otelcol_exporter_enqueue_failed_spans_total{exporter="clickhouse"} 2']);
    expect(bad).toMatchObject({ ok: false, fix: "devstation up (catches ClickHouse up from the archive)" });
    expect(bad?.detail).toMatch(/failed after retries 3; refused by a full queue 2/);
    const off = harness();
    expect((await createIngestModule(off.deps, off.opts).doctor()).checks.find((c) => c.name === "clickhouse_ingest")).toMatchObject({ skipped: true });
  });
});
