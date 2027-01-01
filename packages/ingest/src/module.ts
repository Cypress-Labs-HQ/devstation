/**
 * `createIngestModule` (contract `modules.ts`, IngestModule): the Compose stack, health, doctor,
 * collector stats and retention. Store access goes through `deps.store` only (S3 API).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_TOOLS,
  ConflictError,
  SIGNALS,
  STATE_FILES,
  UI_PATHS,
  agentSignalPrefix,
  appSignalPrefix,
  endpointPort,
  errorMessage,
  hourPrefix,
  type AgentPurgeInput,
  type CollectorStats,
  type DevstationConfig,
  type DoctorReport,
  type IngestModule,
  type ModuleDeps,
  type ServiceCheck,
  type StackStatus,
} from "@devstation/contracts";
import { checkClaude, checkCodex } from "./agents.ts";
import { MIGRATIONS_DIR, latestVersion, loadMigrations, migrate, schemaVersion } from "./ch-migrate.ts";
import {
  catchUp,
  catchUpFrom,
  clickhouseSize,
  dropPartitionsBefore,
  keepFromDay,
  latestRowTime,
  purgeClickHouse,
  readReplayMarker,
  replayFor,
  syncTtl,
  writeReplayMarker,
  type ChPurged,
} from "./ch-sync.ts";
import { CLICKHOUSE, clickhouseServerXml, clickhouseUsersXml, httpChClient, loadClickHouseSecrets, readWriterPassword, type ChClient, type ClickHouseSecrets } from "./clickhouse.ts";
import { CONTAINER, renderCollectorConfig, usesLocalStore } from "./collector.ts";
import { Compose, DEFAULT_COMPOSE_PROJECT_ENV, execFileRunner, isPortFree, publishedPorts, type Exec, type PortPublisher } from "./docker.ts";
import { DEFAULT_PROJECT, SERVICES, VOLUMES, archiveServices, renderCompose, usesLocalQueue } from "./compose.ts";
import { otlpLogs, postOtlp, readObjectText } from "./otlp-client.ts";
import { lifecycleMatches, lifecycleRules, sweep } from "./retention.ts";
import { hookInstalled, rcLine } from "./shell.ts";

export interface IngestOptions {
  /** Compose project name. Default: `$DEVSTATION_COMPOSE_PROJECT` or `devstation`. Tests use a unique one. */
  project?: string;
  /** Home directory whose agent settings and shell rc files `doctor` checks. Default: `os.homedir()`. */
  home?: string;
  exec?: Exec;
  fetch?: typeof fetch;
  isPortFree?: (port: number) => Promise<boolean>;
  /** Budget for `up` to get every service healthy. Default 180 s. */
  upTimeoutMs?: number;
  /** `doctor` round-trip budget (DESIGN.md: 20 seconds). */
  probeTimeoutMs?: number;
  pollMs?: number;
  /** ClickHouse as the writer user. Default: HTTP on `ports.clickhouse_http` with the generated password. Tests pass a fake. */
  clickhouseClient?: ChClient;
}

/** The last background catch-up of ClickHouse from the archive (`devstation up`), for `doctor` and tests. */
export interface CatchUpReport {
  at: string;
  /** Window start (ISO); null: the whole archive. */
  from: string | null;
  objects: number;
  rows: { otel_logs: number; otel_traces: number };
  duration_ms: number;
  error: string | null;
}

/** The ClickHouse exporter's state from the collector's own metrics (exporter="clickhouse"). */
export interface ChExporterState {
  sent: { logs: number; spans: number };
  /** Batches that failed after their retries (dropped from ClickHouse only). */
  send_failed: number;
  /** Records refused by a full queue (block_on_overflow false). */
  enqueue_failed: number;
  queue_size: number;
  queue_capacity: number;
}

export function clickhouseExporterState(samples: readonly PromSample[]): ChExporterState {
  const ours = samples.filter((x) => x.labels.exporter === "clickhouse");
  const sum = (re: RegExp): number => ours.filter((x) => re.test(x.name)).reduce((a, x) => a + x.value, 0);
  return {
    sent: { logs: sum(/^otelcol_exporter_sent_log_records(_total)?$/), spans: sum(/^otelcol_exporter_sent_spans(_total)?$/) },
    send_failed: sum(/^otelcol_exporter_send_failed_(log_records|spans)(_total)?$/),
    enqueue_failed: sum(/^otelcol_exporter_enqueue_failed_(log_records|spans)(_total)?$/),
    queue_size: sum(/^otelcol_exporter_queue_size$/),
    queue_capacity: sum(/^otelcol_exporter_queue_capacity$/),
  };
}

/** What the module offers beyond the contract: the ClickHouse catch-up (awaited by tests), and the contract's optional ClickHouse methods, always present. */
export interface IngestExtras {
  /** The catch-up in flight, or the last one's report (null before any). */
  clickhouseCatchUp(): Promise<CatchUpReport | null>;
  clickhouseStorage(): Promise<{ bytes: number; rows: number } | null>;
  purgeClickHouse(input: { keep_from: string; tool?: AgentPurgeInput["tool"] }): Promise<ChPurged | null>;
}

type CheckName = ServiceCheck["name"];
type DoctorCheck = DoctorReport["checks"][number];

/** A stack port served by something other than the stack's own service, and how to fix it. */
interface PortProblem {
  detail: string;
  fix: string;
}

function holderText(w: PortPublisher): string {
  if (w.project === null) return w.container;
  return `${w.container} (Compose project ${w.project}${w.service === null ? "" : `, service ${w.service}`})`;
}

/** Where `doctor`'s probe record lands; deleted after the check. */
export const PROBE = { service: "devstation-doctor", worktree: "_doctor" } as const;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));


async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} timed out after ${ms} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface PromSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** Parses the Prometheus text exposition format (enough for the collector's own metrics). */
export function parsePrometheus(text: string): PromSample[] {
  const out: PromSample[] = [];
  for (const line of text.split("\n")) {
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)/.exec(line.trim());
    if (!m) continue;
    const labels: Record<string, string> = {};
    for (const l of (m[2] ?? "").matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) labels[l[1] ?? ""] = l[2] ?? "";
    out.push({ name: m[1] ?? "", labels, value: Number(m[3]) });
  }
  return out;
}

function roundTripFailed(detail: string): DoctorCheck {
  return { name: "otlp_roundtrip", ok: false, skipped: false, detail, fix: "devstation up" };
}

export function createIngestModule(deps: ModuleDeps, opts: IngestOptions = {}): IngestModule & IngestExtras {
  const config: DevstationConfig = deps.config;
  const project = opts.project ?? (process.env[DEFAULT_COMPOSE_PROJECT_ENV] || DEFAULT_PROJECT);
  const home = opts.home ?? os.homedir();
  const exec = opts.exec ?? execFileRunner;
  const fetchImpl = opts.fetch ?? fetch;
  const portFree = opts.isPortFree ?? isPortFree;
  const upTimeoutMs = opts.upTimeoutMs ?? 180_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 20_000;
  const pollMs = opts.pollMs ?? 500;
  const composeFile = path.join(deps.stateDir, STATE_FILES.compose);
  const collectorFile = path.join(deps.stateDir, STATE_FILES.collectorConfig);
  const compose = new Compose(exec, project, composeFile);
  const local = usesLocalStore(config);
  const localQueue = usesLocalQueue(config);
  const otlpBase = `http://127.0.0.1:${config.ports.otlp_http}`;
  /** Rendered on every use: retention settings change live (the daemon updates `config` in place). */
  const rules = (): ReturnType<typeof lifecycleRules> => lifecycleRules(config);
  /** The archive path's services; ClickHouse is started best-effort after them and never counts here. */
  const expected: string[] = archiveServices(config);
  const clickhouseOn = config.clickhouse.enabled;
  const clickhouseUrl = `http://127.0.0.1:${config.ports.clickhouse_http}`;
  /** The ClickHouse passwords, generated on first use; undefined when ClickHouse is off. */
  const clickhouseSecrets = (): ClickHouseSecrets | undefined => (clickhouseOn ? loadClickHouseSecrets(deps.stateDir) : undefined);
  const writerClient = (password: string, timeoutMs?: number): ChClient =>
    opts.clickhouseClient ?? httpChClient({ url: clickhouseUrl, user: CLICKHOUSE.users.writer, password, fetch: fetchImpl, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  const clickhouse = (secrets: ClickHouseSecrets): ChClient => writerClient(secrets.writer_password);
  /** The writer from the passwords file (an M1/M2 file too), or null while ClickHouse is off or has none. */
  const existingWriter = (timeoutMs?: number): ChClient | null => {
    if (!clickhouseOn) return null;
    try {
      const password = readWriterPassword(deps.stateDir);
      return password === null ? null : writerClient(password, timeoutMs);
    } catch {
      return null;
    }
  };
  /** Why the last `up` could not start or migrate ClickHouse; null when it did. `doctor` shows it. */
  let clickhouseProblem: string | null = null;
  let catchUpRun: Promise<CatchUpReport | null> | null = null;
  let lastCatchUp: CatchUpReport | null = null;

  /** Lifecycle rules read back and the store is AWS S3: no sweeper needed. Null until checked. */
  let lifecycleTrusted: boolean | null = null;
  const lastOk = new Map<CheckName, boolean>();
  /** Set by `down()`: a stack stopped on purpose is not an outage. Cleared by `up()`. */
  let stopped = false;

  const published = (): { port: number; key: string; service: string }[] => [
    { port: config.ports.otlp_http, key: "ports.otlp_http", service: SERVICES.collector },
    { port: config.ports.otlp_grpc, key: "ports.otlp_grpc", service: SERVICES.collector },
    { port: config.ports.postgres, key: "ports.postgres", service: SERVICES.postgres },
    ...(config.store.endpoint !== null && local
      ? [
          { port: endpointPort(config.store.endpoint), key: "store.endpoint", service: SERVICES.store },
          { port: config.ports.store_console, key: "ports.store_console", service: SERVICES.store },
        ]
      : []),
    ...(localQueue ? [{ port: endpointPort(config.queue.endpoint), key: "queue.endpoint", service: SERVICES.queue }] : []),
    ...(clickhouseOn ? [{ port: config.ports.clickhouse_http, key: "ports.clickhouse_http", service: SERVICES.clickhouse }] : []),
  ];

  /**
   * Whether a published stack port is held by something other than this project's own service:
   * another container (named, from `docker ps`) or a process outside Docker. Null when it is ours
   * or free (then the service's own probe decides).
   */
  async function portProblem(p: { port: number; key: string; service: string }, publishers: Map<number, PortPublisher[]>): Promise<PortProblem | null> {
    const who = publishers.get(p.port) ?? [];
    const mine = `${project}'s ${p.service}`;
    const elsewhere = `or set ${p.key} in config.json to another port`;
    const other = who.find((w) => w.project !== project || w.service !== p.service);
    if (other !== undefined) {
      return { detail: `port ${p.port} (${p.key}) is held by container ${holderText(other)}, not ${mine}`, fix: `stop it (docker stop ${other.container}), then devstation up; ${elsewhere}` };
    }
    if (who.length === 0 && !(await portFree(p.port))) {
      return {
        detail: `port ${p.port} (${p.key}) is held by a process outside Docker, not ${mine}`,
        fix: `stop the process listening on ${p.port} (lsof -nP -iTCP:${p.port} -sTCP:LISTEN), then devstation up; ${elsewhere}`,
      };
    }
    return null;
  }

  /** Port problems by service; `verified` is false when Docker could not be asked (nothing judged). */
  async function portProblems(): Promise<{ verified: boolean; byService: Map<string, PortProblem> }> {
    const byService = new Map<string, PortProblem>();
    const publishers = await publishedPorts(exec);
    if (publishers === null) return { verified: false, byService };
    for (const p of published()) {
      if (byService.has(p.service)) continue;
      const problem = await portProblem(p, publishers);
      if (problem !== null) byService.set(p.service, problem);
    }
    return { verified: true, byService };
  }

  async function runningServices(): Promise<Set<string>> {
    try {
      return new Set((await compose.ps()).filter((s) => s.state === "running").map((s) => s.service));
    } catch {
      return new Set();
    }
  }

  async function applyLifecycle(): Promise<{ applied: boolean; read_back: boolean; error: string | null }> {
    let applied = false;
    let readBack = false;
    let error: string | null = null;
    const wanted = rules();
    try {
      await deps.store.putLifecycle(wanted);
      applied = true;
      readBack = lifecycleMatches(wanted, await deps.store.getLifecycle());
    } catch (err) {
      error = errorMessage(err);
      deps.log.warn("lifecycle rules could not be applied", { error });
    }
    // RustFS (or any S3-compatible store) is not trusted to expire objects until proven, so the
    // sweeper runs alongside it; it only deletes what the rules would delete anyway.
    lifecycleTrusted = readBack && config.store.endpoint === null;
    if (!readBack) deps.log.warn("lifecycle rules did not read back; retention sweeper on");
    return { applied, read_back: readBack, error };
  }

  async function lifecycleState(): Promise<{ readBack: boolean; trusted: boolean }> {
    let readBack = false;
    try {
      readBack = lifecycleMatches(rules(), await deps.store.getLifecycle());
    } catch {
      readBack = false;
    }
    lifecycleTrusted = readBack && config.store.endpoint === null;
    return { readBack, trusted: lifecycleTrusted };
  }

  async function checkCollector(): Promise<string | null> {
    try {
      await postOtlp(otlpBase, "logs", { resourceLogs: [] }, fetchImpl, 3_000);
      return null;
    } catch (err) {
      return `OTLP/HTTP receiver at ${otlpBase} not answering: ${errorMessage(err)}`;
    }
  }

  async function checkStore(): Promise<string | null> {
    try {
      await withTimeout(deps.store.list("index/", { limit: 1 }), 5_000, "store list");
      return null;
    } catch (err) {
      return `bucket ${deps.store.bucket} not reachable: ${errorMessage(err)}`;
    }
  }

  /** The shared ElasticMQ answers an SQS ListQueues (it accepts unsigned requests). */
  async function checkQueue(): Promise<string | null> {
    const url = `${config.queue.endpoint.replace(/\/$/, "")}/?Action=ListQueues`;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(3_000) });
      return res.ok ? null : `ListQueues at ${config.queue.endpoint} answered HTTP ${res.status}`;
    } catch (err) {
      return `SQS endpoint ${config.queue.endpoint} not answering: ${errorMessage(err)}`;
    }
  }

  async function checkPostgres(): Promise<string | null> {
    const r = await compose.run(["exec", "-T", SERVICES.postgres, "pg_isready", "-h", "127.0.0.1", "-U", config.postgres.user, "-d", "postgres"], 10_000);
    return r.code === 0 ? null : `pg_isready failed (${r.code}): ${(r.stderr || r.stdout).trim()}`;
  }

  /**
   * The service checks: each service answers its probe and, when Docker can tell, its published
   * ports belong to this project's own container (another project's ElasticMQ or Jaeger answers
   * the same protocol). `fixes` holds a specific fix for a port held by something else.
   */
  async function runChecks(): Promise<{ checks: ServiceCheck[]; fixes: Map<CheckName, string>; portsVerified: boolean }> {
    const at = deps.clock.now().toISOString();
    const probes: [CheckName, string, Promise<string | null>][] = [
      ["collector", SERVICES.collector, checkCollector()],
      ["store", SERVICES.store, checkStore()],
      ["postgres", SERVICES.postgres, checkPostgres()],
      ...(localQueue ? [["queue", SERVICES.queue, checkQueue()] as [CheckName, string, Promise<string | null>]] : []),
    ];
    const [results, ports] = await Promise.all([Promise.all(probes.map(([, , p]) => p)), portProblems()]);
    const fixes = new Map<CheckName, string>();
    const checks = probes.map(([name, service], i): ServiceCheck => {
      const problem = ports.byService.get(service);
      if (problem !== undefined) fixes.set(name, problem.fix);
      const detail = problem?.detail ?? results[i] ?? null;
      return { name, ok: detail === null, checked_at: at, detail };
    });
    return { checks, fixes, portsVerified: ports.verified };
  }

  async function health(): Promise<ServiceCheck[]> {
    const { checks } = await runChecks();
    for (const c of checks) {
      const before = lastOk.get(c.name) ?? true;
      if (before && !c.ok && !stopped && (c.name === "collector" || c.name === "store")) {
        deps.notify({
          level: "error",
          title: c.name === "collector" ? "Collector is down" : "Telemetry store is down",
          body: `${c.detail ?? ""}. Telemetry sent now is lost once the agents' retry buffers fill. Run \`devstation up\`.`,
          link: UI_PATHS.settings,
        });
      }
      lastOk.set(c.name, c.ok);
    }
    return checks;
  }

  async function status(): Promise<StackStatus> {
    const running = await runningServices();
    return { running: expected.every((s) => running.has(s)), services: await health() };
  }

  async function waitHealthy(deadline: number): Promise<void> {
    for (;;) {
      const checks = await health();
      const bad = checks.filter((c) => !c.ok);
      if (bad.length === 0) return;
      if (Date.now() > deadline) throw new Error(`stack not healthy: ${bad.map((c) => `${c.name}: ${c.detail ?? ""}`).join("; ")}`);
      await sleep(pollMs);
    }
  }

  async function ensureBucket(deadline: number): Promise<void> {
    for (;;) {
      try {
        await deps.store.ensureBucket();
        return;
      } catch (err) {
        if (Date.now() > deadline) throw new Error(`could not create bucket ${deps.store.bucket}: ${errorMessage(err)}`, { cause: err });
        await sleep(pollMs);
      }
    }
  }

  async function up(): Promise<StackStatus> {
    const deadline = Date.now() + upTimeoutMs;
    stopped = false;
    const waitSecs = String(Math.ceil(upTimeoutMs / 1000));
    const running = await runningServices();
    let publishers: Map<number, PortPublisher[]> | null | undefined;
    /** A held ClickHouse port skips ClickHouse; it never stops the archive path. */
    let clickhousePortHeld: string | null = null;
    for (const p of published()) {
      if (running.has(p.service)) continue;
      if (!(await portFree(p.port))) {
        publishers ??= await publishedPorts(exec);
        const problem = publishers === null ? null : await portProblem(p, publishers);
        const message = problem === null ? `port ${p.port} (${p.key}) is in use by another process; free it or set ${p.key} in config.json` : `${problem.detail}; ${problem.fix}`;
        if (p.service === SERVICES.clickhouse) clickhousePortHeld = message;
        else throw new ConflictError(message);
      }
    }
    // ClickHouse's newest row before the collector (re)starts: once the ClickHouse branch writes live,
    // the newest row no longer says where the archive is ahead. Undefined: unknown (asked again later).
    const latestBefore = await latestRowBefore();
    const collectorYaml = renderCollectorConfig(config);
    const previous = fs.existsSync(collectorFile) ? fs.readFileSync(collectorFile, "utf8") : null;
    fs.mkdirSync(path.dirname(composeFile), { recursive: true });
    const secrets = clickhouseSecrets();
    fs.writeFileSync(composeFile, renderCompose(config, project, secrets));
    // With ClickHouse on, the collector's environment holds its (INSERT-only) ClickHouse password.
    if (secrets !== undefined) fs.chmodSync(composeFile, 0o600);
    fs.writeFileSync(collectorFile, collectorYaml);

    // Store and Postgres first, so the bucket exists before the collector's first upload.
    const infra = expected.filter((s) => s !== SERVICES.collector);
    await compose.must(["up", "-d", "--wait", "--wait-timeout", waitSecs, ...infra], upTimeoutMs);
    await ensureBucket(deadline);
    await applyLifecycle();
    // With ClickHouse on, the archive services are named, so ClickHouse's health wait is not part of this one.
    await compose.must(["up", "-d", "--wait", "--wait-timeout", waitSecs, ...(secrets === undefined ? [] : expected)], upTimeoutMs);
    if (previous !== null && previous !== collectorYaml && running.has(SERVICES.collector)) {
      await compose.must(["up", "-d", "--wait", "--wait-timeout", waitSecs, "--force-recreate", SERVICES.collector], upTimeoutMs);
    }
    await waitHealthy(deadline);
    if (secrets !== undefined) await clickhouseUp(secrets, waitSecs, clickhousePortHeld, latestBefore);
    deps.log.info("stack up", { project });
    return status();
  }

  /** ClickHouse's newest row time, if it answers now (null: empty tables); undefined when it cannot be asked. */
  async function latestRowBefore(): Promise<Date | null | undefined> {
    const client = existingWriter(5_000);
    if (client === null) return undefined;
    try {
      return await latestRowTime(client);
    } catch {
      return undefined;
    }
  }

  /**
   * Best-effort, after the archive path is up: start ClickHouse, apply its migrations (writing down
   * first the replay they need), set the TTL from Settings, then catch ClickHouse up from the archive in
   * the background. A failure is logged and kept for `doctor`, never thrown; the next `up` tries again.
   */
  async function clickhouseUp(secrets: ClickHouseSecrets, waitSecs: string, portHeld: string | null, latestBefore: Date | null | undefined): Promise<void> {
    let problem = portHeld;
    if (problem === null) {
      const r = await compose.run(["up", "-d", "--wait", "--wait-timeout", waitSecs, SERVICES.clickhouse], upTimeoutMs);
      if (r.code !== 0) problem = `docker compose up ${SERVICES.clickhouse} failed (${r.code}): ${r.stderr.trim()}`;
    }
    if (problem === null) {
      // Compose recreates a container when its service definition changes, not when an inline
      // `configs.content` does (its config hash covers the service only), so a running ClickHouse keeps
      // the users and server files it was created with: recreate it, alone, when they are not the rendered ones.
      const stale = await clickhouseStaleConfigs(secrets);
      if (stale.length > 0) {
        deps.log.info("clickhouse config changed; recreating the clickhouse container", { files: stale });
        const r = await compose.run(["up", "-d", "--wait", "--wait-timeout", waitSecs, "--no-deps", "--force-recreate", SERVICES.clickhouse], upTimeoutMs);
        if (r.code !== 0) problem = `docker compose up --force-recreate ${SERVICES.clickhouse} failed (${r.code}): ${r.stderr.trim()}`;
      }
    }
    if (problem === null) {
      try {
        const client = clickhouse(secrets);
        const migrations = loadMigrations(MIGRATIONS_DIR);
        const now = deps.clock.now();
        const version = await schemaVersion(client);
        // Before the migrations run: a daemon stopped before the replay ends still replays at the next up.
        const marker = replayFor(migrations.filter((m) => m.version > version), now);
        if (marker !== null) writeReplayMarker(deps.stateDir, marker);
        const r = await migrate(client, migrations, now);
        deps.log.info("clickhouse migrations", { from: r.from, to: r.to, applied: r.applied, replay: marker });
        if (r.applied.length > 0) {
          // The clickhouse exporter reads the tables' columns once, at its start (DESC TABLE), and inserts
          // only those it saw then: restarted on the new tables, it never inserts a column a migration
          // dropped. Its queue and the archive's are on disk and survive the restart.
          const rc = await compose.run(["restart", SERVICES.collector], upTimeoutMs);
          if (rc.code !== 0) deps.log.warn("collector restart after the clickhouse migrations failed", { code: rc.code, stderr: rc.stderr.trim() });
        }
        const ttl = await syncTtl(client, config.retention.agent_days);
        if (ttl.changed.length > 0) deps.log.info("clickhouse ttl", ttl);
        startCatchUp(secrets, latestBefore);
      } catch (err) {
        problem = errorMessage(err);
      }
    }
    clickhouseProblem = problem;
    if (problem !== null) deps.log.warn("clickhouse not ready; the archive path is unaffected", { error: problem });
  }

  /**
   * The config files in the running ClickHouse container that differ from the rendered ones (paths
   * only; the users file holds password hashes). A file that cannot be read says nothing: none stale.
   */
  async function clickhouseStaleConfigs(secrets: ClickHouseSecrets): Promise<string[]> {
    const stale: string[] = [];
    for (const [file, want] of [
      [CLICKHOUSE.serverConfigPath, clickhouseServerXml()],
      [CLICKHOUSE.usersConfigPath, clickhouseUsersXml(secrets)],
    ] as const) {
      const r = await compose.run(["exec", "-T", SERVICES.clickhouse, "cat", file], 30_000);
      if (r.code !== 0) {
        deps.log.warn("clickhouse config not readable in its container; not recreating it", { file, code: r.code });
        return [];
      }
      if (r.stdout.trimEnd() !== want.trimEnd()) stale.push(file);
    }
    return stale;
  }

  /**
   * The background catch-up (docs/plans/clickhouse.md M3 "gap fill"): replays the archive from
   * ClickHouse's newest row minus an hour (or a pending replay's start, or everything when empty) to
   * now. One at a time; it never blocks `up` or the archive path.
   */
  function startCatchUp(secrets: ClickHouseSecrets, latestBefore: Date | null | undefined): void {
    if (catchUpRun !== null) return;
    // Long: OPTIMIZE … FINAL of a day can take a while.
    const client = writerClient(secrets.writer_password, 600_000);
    const at = deps.clock.now().toISOString();
    catchUpRun = (async (): Promise<CatchUpReport> => {
      let from: Date | null = null;
      try {
        const latest = latestBefore === undefined ? await latestRowTime(client) : latestBefore;
        from = catchUpFrom(latest, readReplayMarker(deps.stateDir));
        const r = await catchUp({ client, store: deps.store, stateDir: deps.stateDir, from });
        const report: CatchUpReport = { at, from: r.from, objects: r.objects, rows: r.rows, duration_ms: r.duration_ms, error: null };
        deps.log.info("clickhouse catch-up from the archive", { ...report });
        return report;
      } catch (err) {
        deps.log.warn("clickhouse catch-up failed; the next devstation up retries", { error: errorMessage(err) });
        return { at, from: from?.toISOString() ?? null, objects: 0, rows: { otel_logs: 0, otel_traces: 0 }, duration_ms: 0, error: errorMessage(err) };
      }
    })().then((r) => {
      lastCatchUp = r;
      catchUpRun = null;
      return r;
    });
  }

  async function down(): Promise<StackStatus> {
    stopped = true;
    const r = fs.existsSync(composeFile) ? await compose.run(["down"]) : await exec("docker", ["compose", "-p", project, "down"]);
    if (r.code !== 0) throw new Error(`docker compose down failed (${r.code}): ${r.stderr.trim()}`);
    return status();
  }

  async function roundTrip(): Promise<DoctorCheck> {
    const marker = `devstation-doctor-${crypto.randomUUID()}`;
    const started = Date.now();
    try {
      await postOtlp(otlpBase, "logs", otlpLogs([{ serviceName: PROBE.service, worktree: PROBE.worktree, body: marker }], deps.clock.now()), fetchImpl);
    } catch (err) {
      return roundTripFailed(`could not send a test record: ${errorMessage(err)}`);
    }
    const prefix = appSignalPrefix(PROBE.worktree, PROBE.service, "logs");
    const seen = new Set<string>();
    while (Date.now() - started <= probeTimeoutMs) {
      for (const o of await deps.store.list(prefix)) {
        if (seen.has(o.key)) continue;
        seen.add(o.key);
        if ((await readObjectText(deps.store, o.key))?.includes(marker) === true) {
          // Only the daemon deletes from the store; the probe's own objects are its to remove.
          await deps.store.delete([...seen]);
          return { name: "otlp_roundtrip", ok: true, skipped: false, detail: `test record landed under ${prefix} in ${Date.now() - started} ms`, fix: null };
        }
      }
      await sleep(pollMs);
    }
    return roundTripFailed(`test record did not land under ${prefix} within ${probeTimeoutMs / 1000} s`);
  }

  const lastUp = (): string => (clickhouseProblem === null ? "" : `; last devstation up: ${clickhouseProblem}`);

  /** ClickHouse answers, as the writer, and its schema is this code's version; "disabled" when off. */
  async function checkClickHouse(): Promise<{ ok: boolean; skipped: boolean; detail: string }> {
    const secrets = clickhouseSecrets();
    if (secrets === undefined) return { ok: false, skipped: true, detail: "disabled (clickhouse.enabled is false in config.json)" };
    const client = clickhouse(secrets);
    let version: number;
    try {
      await client.ping();
      version = await schemaVersion(client);
    } catch (err) {
      return { ok: false, skipped: false, detail: `ClickHouse at ${clickhouseUrl} not answering: ${errorMessage(err)}${lastUp()}` };
    }
    const latest = latestVersion(loadMigrations(MIGRATIONS_DIR));
    return version === latest
      ? { ok: true, skipped: false, detail: `healthy at ${clickhouseUrl}; schema version ${version} (current)` }
      : { ok: false, skipped: false, detail: `answers at ${clickhouseUrl}, but schema version ${version}, expected ${latest}${lastUp()}` };
  }

  async function onPath(bin: string): Promise<boolean> {
    return (await exec("sh", ["-c", `command -v ${bin}`])).code === 0;
  }

  async function doctor(): Promise<DoctorReport> {
    const checks: DoctorCheck[] = [];
    const add = (name: string, ok: boolean, detail: string, fix: string | null, skipped = false): void => {
      checks.push({ name, ok, skipped, detail, fix: ok || skipped ? null : fix });
    };

    const docker = await exec("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 });
    add("docker", docker.code === 0, docker.code === 0 ? `Docker ${docker.stdout.trim()}` : `Docker not reachable: ${docker.stderr.trim()}`, "start Docker (colima start)");

    const run = await runChecks();
    for (const c of run.checks) {
      const okDetail =
        c.name === "queue"
          ? run.portsVerified
            ? `${project}'s ${SERVICES.queue} publishes ${endpointPort(config.queue.endpoint)} and answers at ${config.queue.endpoint}`
            : `ElasticMQ answers at ${config.queue.endpoint} (Docker could not say which container serves it)`
          : "healthy";
      add(c.name, c.ok, c.detail ?? okDetail, run.fixes.get(c.name) ?? "devstation up");
    }
    if (!localQueue) add("queue", false, `queue endpoint ${config.queue.endpoint} is not local; not checked`, null, true);

    const ch = await checkClickHouse();
    add("clickhouse", ch.ok, ch.detail, "devstation up", ch.skipped);
    const ingest = await checkClickHouseIngest();
    add("clickhouse_ingest", ingest.ok, ingest.detail, "devstation up (catches ClickHouse up from the archive)", ingest.skipped);

    const lc = await lifecycleState();
    add(
      "retention",
      true,
      lc.trusted
        ? "bucket lifecycle rules read back through the S3 API"
        : `${lc.readBack ? "lifecycle rules read back" : "lifecycle rules missing or unsupported"}; daily retention sweeper on`,
      null,
    );

    checks.push(await roundTrip());

    const claude = checkClaude(home, config, deps.stateDir);
    add("claude_code_settings", claude.ok, claude.detail, "devstation agents setup");
    const codexInstalled = (await onPath("codex")) || fs.existsSync(path.join(home, ".codex"));
    if (codexInstalled) {
      const codex = checkCodex(home, config);
      add("codex_settings", codex.ok, codex.detail, "devstation agents setup");
    } else {
      add("codex_settings", false, "Codex not installed", null, true);
    }

    const hook = hookInstalled(home);
    add("shell_hook", hook, hook ? "shell rc evaluates devstation shell-init" : "no shell rc file evaluates devstation shell-init", `add \`${rcLine("zsh")}\` to ~/.zshrc`);

    const gh = await exec("gh", ["auth", "status"], { timeoutMs: 15_000 });
    add("gh_auth", gh.code === 0, gh.code === 0 ? "gh is authenticated" : `gh auth status failed: ${(gh.stderr || gh.stdout).trim().split("\n")[0] ?? ""}`, "gh auth login");

    add(
      "data_location",
      true,
      `data lives in Docker named volumes ${[...Object.values(VOLUMES), ...(clickhouseOn ? [CLICKHOUSE.volume, CLICKHOUSE.collectorQueueVolume] : [])]
        .map((v) => `${project}_${v}`)
        .join(", ")} inside the Docker VM (colima); \`colima delete\` or \`docker volume rm\` wipes it`,
      null,
    );

    return { ok: checks.every((c) => c.ok || c.skipped), checks };
  }

  /** The collector's own metrics (its ephemeral 8888 port), or null when they cannot be read. */
  async function collectorSamples(): Promise<PromSample[] | null> {
    const addr = await compose.port(SERVICES.collector, CONTAINER.metrics);
    if (addr === null) return null;
    try {
      const res = await fetchImpl(`http://${addr}/metrics`, { signal: AbortSignal.timeout(3_000) });
      if (!res.ok) return null;
      return parsePrometheus(await res.text());
    } catch {
      return null;
    }
  }

  /** The collector's ClickHouse exporter, from its metrics, and the last catch-up; skipped when off. */
  async function checkClickHouseIngest(): Promise<{ ok: boolean; skipped: boolean; detail: string }> {
    if (!clickhouseOn) return { ok: false, skipped: true, detail: "disabled (clickhouse.enabled is false in config.json)" };
    const samples = await collectorSamples();
    const last =
      lastCatchUp === null
        ? catchUpRun === null
          ? "no catch-up since devstationd started"
          : "catch-up from the archive running"
        : lastCatchUp.error === null
          ? `last catch-up ${lastCatchUp.at}: ${lastCatchUp.objects} objects from ${lastCatchUp.from ?? "the start of the archive"}`
          : `last catch-up ${lastCatchUp.at} failed: ${lastCatchUp.error}`;
    if (samples === null) return { ok: false, skipped: false, detail: `collector metrics not reachable; ${last}` };
    const e = clickhouseExporterState(samples);
    const detail =
      `exporter clickhouse since the collector started: sent ${e.sent.logs} log records and ${e.sent.spans} spans; ` +
      `queue ${e.queue_size} of ${e.queue_capacity} bytes; failed after retries ${e.send_failed}; refused by a full queue ${e.enqueue_failed}; ${last}`;
    const ok = e.send_failed === 0 && e.enqueue_failed === 0 && (lastCatchUp === null || lastCatchUp.error === null);
    return { ok, skipped: false, detail: ok ? detail : `${detail} (the archive has them: devstation up replays them into ClickHouse)` };
  }

  async function collectorStats(): Promise<CollectorStats | null> {
    const samples = await collectorSamples();
    if (samples === null) return null;
    const ours = samples.filter((s) => s.labels.exporter === "awss3");
    const sum = (re: RegExp): number => ours.filter((s) => re.test(s.name)).reduce((a, s) => a + s.value, 0);
    const now = deps.clock.now();
    const hours = [now, new Date(now.getTime() - 3_600_000)];
    const last_record: CollectorStats["last_record"] = [];
    for (const tool of AGENT_TOOLS) {
      let newest: Date | null = null;
      for (const signal of SIGNALS) {
        for (const h of hours) {
          for (const o of await deps.store.list(hourPrefix(agentSignalPrefix(tool, signal), h))) {
            if (newest === null || o.lastModified > newest) newest = o.lastModified;
          }
        }
      }
      last_record.push({ source: tool, at: newest?.toISOString() ?? null });
    }
    return {
      export_failures: sum(/^otelcol_exporter_send_failed_/),
      queue_depth: sum(/^otelcol_exporter_queue_size/),
      last_record,
    };
  }

  async function sweepRetention(): Promise<{ deleted: number }> {
    await clickhouseRetention();
    const trusted = lifecycleTrusted ?? (await lifecycleState()).trusted;
    if (trusted) return { deleted: 0 };
    const deleted = await sweep(deps.store, rules(), deps.clock.now());
    if (deleted > 0) deps.log.info("retention sweep", { deleted });
    return { deleted };
  }

  /**
   * The daily ClickHouse half of retention (docs/plans/clickhouse.md §6): the TTL from the running
   * `retention.agent_days`, and the event days before the cutoff dropped, so deletion does not wait for
   * merges. Best-effort: a down ClickHouse is logged, never thrown.
   */
  async function clickhouseRetention(): Promise<void> {
    const client = existingWriter(120_000);
    if (client === null) return;
    try {
      const ttl = await syncTtl(client, config.retention.agent_days);
      const dropped = await dropPartitionsBefore(client, keepFromDay(config.retention.agent_days, deps.clock.now()));
      if (ttl.changed.length > 0 || dropped.partitions > 0) deps.log.info("clickhouse retention", { ttl, dropped });
    } catch (err) {
      deps.log.warn("clickhouse retention skipped", { error: errorMessage(err) });
    }
  }

  async function applyRetention(): Promise<{ applied: boolean; read_back: boolean; error: string | null }> {
    const r = await applyLifecycle();
    const client = existingWriter();
    if (client !== null) {
      try {
        const ttl = await syncTtl(client, config.retention.agent_days);
        deps.log.info("clickhouse ttl", ttl);
      } catch (err) {
        deps.log.warn("clickhouse ttl not applied; the next devstation up applies it", { error: errorMessage(err) });
      }
    }
    return r;
  }

  async function clickhouseStorage(): Promise<{ bytes: number; rows: number } | null> {
    const client = existingWriter(5_000);
    return client === null ? null : clickhouseSize(client);
  }

  /** The purge's ClickHouse half; null when ClickHouse is off or has no passwords yet. Throws on ClickHouse errors. */
  async function purgeClickHouseRows(input: { keep_from: string; tool?: AgentPurgeInput["tool"] }): Promise<ChPurged | null> {
    const client = existingWriter(120_000);
    return client === null ? null : purgeClickHouse(client, input);
  }

  return {
    up,
    down,
    status,
    health,
    doctor,
    renderCollectorConfig: () => renderCollectorConfig(config),
    renderCompose: () => renderCompose(config, project, clickhouseSecrets()),
    collectorStats,
    sweepRetention,
    applyRetention,
    clickhouseStorage,
    purgeClickHouse: purgeClickHouseRows,
    clickhouseCatchUp: () => catchUpRun ?? Promise.resolve(lastCatchUp),
  };
}
