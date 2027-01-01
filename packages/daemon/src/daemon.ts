/**
 * Daemon assembly: config, store, the three track modules, scheduler, HTTP server. `startDaemon`
 * is what `devstationd` runs and what tests call with a temporary state dir and port 0.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  STATE_FILES,
  errorMessage,
  UNASSIGNED_WORKTREE,
  type DevstationConfig,
  type Logger,
  type ModuleDeps,
  type Modules,
  type Orphans,
  type Overview,
  type ReapRun,
  type ServiceCheck,
  type StackStatus,
  type StoragePanel,
  type StoreClient,
  type WorktreeActivity,
  type WorktreeDetail,
} from "@devstation/contracts";
import {
  CLICKHOUSE,
  DEFAULT_COMPOSE_PROJECT_ENV,
  DEFAULT_PROJECT,
  archiveServices,
  createIngestModule,
  execFileRunner,
  httpChClient,
  isPortFree,
  readAgentRoPassword,
  readWriterPassword,
  type ChClient,
  type IngestOptions,
} from "@devstation/ingest";
import { CODEX_PRICES, LONG_CONTEXT_THRESHOLD, createReadPathModule, homeLocator, type ReadPathOptions, type SessionLocator, type SqlTarget } from "@devstation/read-path";
import { S3Store } from "@devstation/store";
import { createWorktreesModule, type WorktreesAdapters } from "@devstation/worktrees";
import { loadConfig } from "./config.ts";
import { EventBus } from "./events.ts";
import { composeOverview, composeWorktreeDetail, emptyActivity, notifiableWarnings, withClickHouse, withDatabaseBytes, type OverviewInputs } from "./overview.ts";
import { ClickHouseDims } from "./clickhouse.ts";
import { Scheduler } from "./scheduler.ts";
import { createServer, type Views } from "./server.ts";
import { AgentPurgeService } from "./purge.ts";
import { manualRestartMessage, SettingsService } from "./settings.ts";
import { StackSupervisor, colimaInstanceDir, readWanted, realHost, routeNotification, supervisorWarning, type Alert, type Host, type SupervisorStatus } from "./supervisor.ts";

export const VERSION = "0.1.0";

export function jsonLogger(stream: NodeJS.WritableStream = process.stderr): Logger {
  const line = (level: string, msg: string, fields?: Record<string, unknown>): void => {
    stream.write(`${JSON.stringify({ at: new Date().toISOString(), level, msg, ...fields })}\n`);
  };
  return {
    info: (m, f) => {
      line("info", m, f);
    },
    warn: (m, f) => {
      line("warn", m, f);
    },
    error: (m, f) => {
      line("error", m, f);
    },
  };
}

/** Per-module options; tests use them for a short indexer settle, a unique Compose project or reap hooks. */
export interface ModuleOptions {
  ingest?: IngestOptions;
  readPath?: ReadPathOptions;
  worktrees?: Partial<WorktreesAdapters>;
}

/**
 * The three track modules, built from the daemon's deps. Session locations come from the agents'
 * logs under the user's home unless `opts.readPath.locator` says otherwise (tests: a temp home or null).
 */
export function realModules(deps: ModuleDeps, opts: ModuleOptions = {}): Modules {
  const readPath: ReadPathOptions = {
    ...opts.readPath,
    locator: opts.readPath?.locator === undefined ? homeLocator(os.homedir(), deps.stateDir) : opts.readPath.locator,
    // The outcome checker asks GitHub through the owner's gh; the backfill reads the agents' logs under home.
    outcomes: { run: execFileRunner, home: os.homedir(), ...opts.readPath?.outcomes },
    // telemetry_sql as agent_ro; clickhouse.json is read per call, so the first devstation up is picked up.
    sql: opts.readPath?.sql ?? { target: () => agentRoTarget(deps) },
    // The ClickHouse read backends as the writer, read-only per request (read_path.backend).
    clickhouse: opts.readPath?.clickhouse ?? { target: () => writerTarget(deps) },
  };
  return {
    ingest: createIngestModule(deps, opts.ingest),
    worktrees: createWorktreesModule(deps, opts.worktrees),
    readPath: createReadPathModule(deps, readPath),
  };
}

/** agent_ro's endpoint and password for telemetry_sql; null before the first `devstation up` with ClickHouse on. */
function agentRoTarget(deps: ModuleDeps): SqlTarget | null {
  const password = readAgentRoPassword(deps.stateDir);
  return password === null ? null : { url: `http://127.0.0.1:${deps.config.ports.clickhouse_http}`, user: CLICKHOUSE.users.reader, password };
}

/** The writer's endpoint and password for the read backends; null before the first `devstation up` with ClickHouse on. */
function writerTarget(deps: ModuleDeps): SqlTarget | null {
  const password = readWriterPassword(deps.stateDir);
  return password === null ? null : { url: `http://127.0.0.1:${deps.config.ports.clickhouse_http}`, user: CLICKHOUSE.users.writer, password };
}

export interface StartOptions {
  stateDir: string;
  /** Overrides config.ports.daemon; 0 picks a free port (tests). */
  port?: number;
  config?: DevstationConfig;
  /** Builds the modules from deps; defaults to `realModules(deps, moduleOptions)`. */
  modules?: (deps: ModuleDeps) => Modules;
  moduleOptions?: ModuleOptions;
  log?: Logger;
  /** Directory with the built web UI; a placeholder page is served if absent. */
  uiDir?: string | null;
  /** Start background jobs (default true). */
  jobs?: boolean;
  /**
   * The stack supervisor (STATUS.md "Stack supervisor"). `run`: its first check right after
   * listening, then every 30 s, as devstationd does (default false). `host` replaces the machine
   * (tests); `colimaDir` is colima's lima instance dir, null to never run colima (default:
   * `$COLIMA_HOME` or `~/.colima`, `/_lima/colima`).
   */
  stack?: { run?: boolean; host?: Host; colimaDir?: string | null };
  /** The object store; default an `S3Store` on `config.store` (tests pass a MemoryStore). */
  store?: StoreClient;
  /**
   * Who restarts the daemon. `supervised` (devstationd under its LaunchAgent, KeepAlive): a clean
   * exit is restarted by launchd, so `restart` exits. Otherwise the daemon never exits on request.
   */
  supervisor?: { supervised: boolean; restart(): void };
}

export interface RunningDaemon {
  port: number;
  url: string;
  server: http.Server;
  scheduler: Scheduler;
  events: EventBus;
  modules: Modules;
  views: Views;
  /** Brings the stack up (`devstation up`); concurrent calls share one run. */
  stackUp(): Promise<StackStatus>;
  stack: StackSupervisor;
  stop(): Promise<void>;
}

/** Resolves true when nothing listens on 127.0.0.1:port. */
export function portFree(port: number, host = "127.0.0.1"): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => {
      resolve(false);
    });
    s.listen(port, host, () => {
      s.close(() => {
        resolve(true);
      });
    });
  });
}

const sec = (n: number): number => n * 1000;
const min = (n: number): number => n * 60_000;


const EMPTY_STORAGE: StoragePanel = {
  taken_at: null,
  total_bytes: 0,
  agent: { bytes: 0, objects: 0, by_tool: [], oldest_day: null, growth_bytes_per_day: null, by_hour: [] },
  app: { bytes: 0, objects: 0, by_worktree: [] },
  index: { bytes: 0, objects: 0 },
  trend: [],
  warnings: [],
};
const NO_ORPHANS: Orphans = { databases: [], build_databases: [], port_blocks: [], prefixes: [], queues: [] };

const checksSignature = (cs: ServiceCheck[] | null): string => JSON.stringify((cs ?? []).map((c) => [c.name, c.ok]));

/**
 * Daemon state behind the composed views: the last health checks, the last reaper run, and the
 * previous observation for trend warnings and notifications.
 */
class Station {
  private checks: ServiceCheck[] | null = null;
  private lastReap: { at: string; ok: boolean } | null = null;
  private prev: { exportFailures: number; queueDepth: number; unassigned: number } | null = null;
  private trends: OverviewInputs["trends"] = { exportFailuresGrew: false, queueGrew: false, unassignedGrew: false };
  private readonly seen = new Set<string>();
  private readonly m: Modules;
  private readonly deps: ModuleDeps;
  private readonly events: EventBus;
  private readonly stackStatus: () => SupervisorStatus;

  constructor(m: Modules, deps: ModuleDeps, events: EventBus, stackStatus: () => SupervisorStatus) {
    this.m = m;
    this.deps = deps;
    this.events = events;
    this.stackStatus = stackStatus;
  }

  /** Health job: runs the checks and announces a change (UI refreshes on `health`). */
  async refreshHealth(): Promise<ServiceCheck[]> {
    const checks = await this.m.ingest.health();
    const changed = checksSignature(checks) !== checksSignature(this.checks);
    this.checks = checks;
    if (changed) {
      const at = this.deps.clock.now().toISOString();
      this.events.emit({ type: "health", at, checks });
      this.events.emit({ type: "overview.updated", at });
    }
    return checks;
  }

  async reap(dryRun: boolean): Promise<ReapRun> {
    try {
      const run = await this.m.worktrees.reap({ dryRun });
      if (!dryRun) this.lastReap = { at: run.finished_at, ok: run.ok };
      return run;
    } catch (err) {
      if (!dryRun) this.lastReap = { at: this.deps.clock.now().toISOString(), ok: false };
      throw err;
    }
  }

  private async gather(): Promise<{ inputs: OverviewInputs; activity: WorktreeActivity[] }> {
    const unavailable: OverviewInputs["unavailable"] = [];
    const safe = async <T>(what: string, p: () => Promise<T>, fallback: T): Promise<T> => {
      try {
        return await p();
      } catch (err) {
        unavailable.push({ what, error: errorMessage(err) });
        return fallback;
      }
    };
    const { ingest, worktrees, readPath } = this.m;
    const [bucket, live, checks, collector, indexer, orphans, clickhouse] = await Promise.all([
      safe("storage", () => readPath.storage(), EMPTY_STORAGE),
      safe("worktrees", () => worktrees.liveStatus(), []),
      this.checks === null ? safe("health", () => this.refreshHealth(), []) : Promise.resolve(this.checks),
      safe("collector stats", () => ingest.collectorStats(), null),
      safe("indexer", () => readPath.indexerLag(), { checkpoint_at: null, lag_seconds: null }),
      safe("orphans", () => worktrees.orphans(), NO_ORPHANS),
      this.clickhouseStorage(),
    ]);
    const storage = withClickHouse(bucket, clickhouse);
    const activity = await safe("activity", () => readPath.activity(live.map((l) => l.entry.id)), []);
    let diskFreeBytes: number | null = null;
    try {
      const st = fs.statfsSync(this.deps.stateDir);
      diskFreeBytes = st.bavail * st.bsize;
    } catch {
      diskFreeBytes = null;
    }
    const inputs: OverviewInputs = {
      now: this.deps.clock.now(),
      config: this.deps.config,
      storage,
      live,
      activity,
      checks,
      collector,
      indexer,
      reaper: { last_run_at: this.lastReap?.at ?? null, last_ok: this.lastReap?.ok ?? null },
      orphans,
      diskFreeBytes,
      trends: this.trends,
      unavailable,
    };
    return { inputs, activity };
  }

  /** The composed overview, plus the stack supervisor's state as a pipeline warning (not notified here: the supervisor notifies). */
  async overview(): Promise<Overview> {
    const o = composeOverview((await this.gather()).inputs);
    const w = supervisorWarning(this.stackStatus());
    if (w !== null) o.pipeline.warnings.push(w);
    return o;
  }

  async storage(): Promise<StoragePanel> {
    const [storage, live, clickhouse] = await Promise.all([this.m.readPath.storage(), this.m.worktrees.liveStatus().catch(() => []), this.clickhouseStorage()]);
    return withClickHouse(withDatabaseBytes(storage, live), clickhouse);
  }

  /** ClickHouse's size for the storage panel; null when off or not answering (the panel never fails for it). */
  private async clickhouseStorage(): Promise<{ bytes: number; rows: number } | null> {
    try {
      return (await this.m.ingest.clickhouseStorage?.()) ?? null;
    } catch {
      return null;
    }
  }

  async worktreeDetail(id: string): Promise<WorktreeDetail> {
    const entry = await this.m.worktrees.get(id);
    const live = (await this.m.worktrees.liveStatus()).find((l) => l.entry.id === id) ?? null;
    const [act] = await this.m.readPath.activity([id]).catch(() => []);
    return composeWorktreeDetail({ now: this.deps.clock.now(), config: this.deps.config }, entry, live, act ?? emptyActivity(id));
  }

  /**
   * Watch job: refreshes trends, feeds telemetry activity to idle detection, raises a notification
   * for each new warning, and tells the UI the overview changed.
   */
  async watch(): Promise<Overview> {
    const { inputs, activity } = await this.gather();
    const unassigned = inputs.storage.app.by_worktree.find((r) => r.worktree === UNASSIGNED_WORKTREE)?.bytes ?? 0;
    const cur = { exportFailures: inputs.collector?.export_failures ?? 0, queueDepth: inputs.collector?.queue_depth ?? 0, unassigned };
    if (this.prev !== null) {
      this.trends = {
        exportFailuresGrew: cur.exportFailures > this.prev.exportFailures,
        queueGrew: cur.queueDepth > this.prev.queueDepth && cur.queueDepth > 0,
        unassignedGrew: cur.unassigned > this.prev.unassigned,
      };
    }
    this.prev = cur;
    const overview = composeOverview({ ...inputs, trends: this.trends });

    for (const a of activity) {
      const times = [a.last_log_at, a.agent.last_seen_at].filter((t): t is string => t !== null).map((t) => Date.parse(t));
      if (times.length > 0) await this.m.worktrees.touch(a.worktree, new Date(Math.max(...times))).catch(() => undefined);
    }
    for (const w of notifiableWarnings(overview, this.seen)) {
      this.deps.notify({ level: w.level, title: w.message.length > 80 ? `${w.message.slice(0, 77)}...` : w.message, body: w.message, link: w.link });
    }
    this.events.emit({ type: "overview.updated", at: overview.generated_at });
    return overview;
  }
}

/** Registers the DESIGN.md background jobs against the modules; with ClickHouse on, its dimension writers. */
export function registerJobs(s: Scheduler, m: Modules, c: DevstationConfig, station?: Station, dims?: ClickHouseDims): void {
  s.add("indexer", sec(c.jobs.indexer_seconds), () => m.readPath.indexOnce(), { runAtStart: true });
  s.add("health", sec(c.jobs.health_seconds), () => (station ? station.refreshHealth() : m.ingest.health()), { runAtStart: true });
  s.add("storage-accounting", min(c.jobs.storage_accounting_minutes), () => m.readPath.accountStorage({ full: false }), { runAtStart: true });
  s.add("storage-accounting-full", min(24 * 60), () => m.readPath.accountStorage({ full: true }));
  s.add("worktree-reconcile", min(c.jobs.reconcile_minutes), () => m.worktrees.reconcile());
  s.add("template-check", min(c.jobs.template_check_minutes), () => m.worktrees.templateCheck());
  s.add(
    "outcomes",
    min(c.jobs.outcomes_minutes),
    async () => {
      const r = await m.readPath.checkOutcomes();
      // After the checker: the outcome dimension tables follow the objects it wrote.
      if (dims !== undefined) await dims.outcomes();
      return r;
    },
    { runAtStart: true },
  );
  if (dims !== undefined) s.add("clickhouse-location", sec(c.jobs.indexer_seconds), () => dims.locate(), { runAtStart: true });
  s.add("reaper", min(c.reaper.interval_minutes), () => (station ? station.reap(false) : m.worktrees.reap({ dryRun: false })));
  s.add("retention-sweep", min(24 * 60), () => m.ingest.sweepRetention());
  if (station) s.add("overview-watch", sec(c.jobs.health_seconds), () => station.watch());
}

/**
 * The ClickHouse dimension writers (M2): the writer from `clickhouse.json` (read per pass, so the
 * first `devstation up` after start is picked up), the session locator the read path uses.
 */
function clickhouseDims(opts: StartOptions, deps: ModuleDeps): ClickHouseDims {
  const configured = opts.moduleOptions?.readPath?.locator;
  const locator: SessionLocator | null = configured === undefined ? homeLocator(os.homedir(), deps.stateDir) : configured;
  let cached: { password: string; client: ChClient } | null = null;
  return new ClickHouseDims({
    client: () => {
      const password = readWriterPassword(deps.stateDir);
      if (password === null) return null;
      if (cached?.password !== password) {
        cached = { password, client: httpChClient({ url: `http://127.0.0.1:${deps.config.ports.clickhouse_http}`, user: CLICKHOUSE.users.writer, password }) };
      }
      return cached.client;
    },
    store: deps.store,
    locate: (tool, id) => (locator === null ? Promise.resolve(null) : locator.locate(tool, id)),
    prices: { table: CODEX_PRICES, longContextThreshold: LONG_CONTEXT_THRESHOLD },
    log: deps.log,
    now: () => deps.clock.now(),
  });
}

export async function startDaemon(opts: StartOptions): Promise<RunningDaemon> {
  const config = opts.config ?? loadConfig(opts.stateDir);
  const log = opts.log ?? jsonLogger();
  fs.mkdirSync(opts.stateDir, { recursive: true });
  const events = new EventBus();
  const send = (n: Alert): void => {
    events.notify(n);
  };
  /** Critical: sent even with notifications off (STATUS.md "Stack supervisor"). */
  const route = (n: Alert, critical: boolean): void => {
    routeNotification(n, { enabled: config.notifications.enabled, wanted: readWanted(opts.stateDir), critical, send, log });
  };
  const deps: ModuleDeps = {
    config,
    stateDir: opts.stateDir,
    store: opts.store ?? new S3Store(config.store),
    clock: { now: () => new Date() },
    log,
    // Notifications (toasts and macOS banners) are a live setting, off by default; warnings stay on the
    // overview. The health check's stack-down notices are critical and go out regardless.
    notify: (n) => {
      route(n, false);
    },
    emit: (e) => {
      events.emit(e);
    },
  };
  const modules = opts.modules ? opts.modules(deps) : realModules(deps, opts.moduleOptions);
  const composeFile = path.join(opts.stateDir, STATE_FILES.compose);
  const stack = new StackSupervisor({
    host: opts.stack?.host ?? realHost(execFileRunner),
    log,
    stateDir: opts.stateDir,
    project: opts.moduleOptions?.ingest?.project ?? (process.env[DEFAULT_COMPOSE_PROJECT_ENV] || DEFAULT_PROJECT),
    // The archive path's services, as `ingest.up` brings them up. ClickHouse (M1) is not supervised: it is
    // best-effort, started by `devstation up`, and its container's own `restart: unless-stopped`.
    services: archiveServices(config),
    nameServices: config.clickhouse.enabled,
    composeFile: () => (fs.existsSync(composeFile) ? composeFile : null),
    colimaDir: opts.stack?.colimaDir === undefined ? colimaInstanceDir(process.env, os.homedir()) : opts.stack.colimaDir,
    fullUp: () => modules.ingest.up(),
    down: () => modules.ingest.down(),
    notify: (n, critical) => {
      route(n, critical);
    },
  });
  const station = new Station(modules, deps, events, () => stack.status());
  const scheduler = new Scheduler(log);
  registerJobs(scheduler, modules, config, station, config.clickhouse.enabled ? clickhouseDims(opts, deps) : undefined);
  const stackUp = (): Promise<StackStatus> => stack.up();

  const views: Views = {
    overview: () => station.overview(),
    worktreeDetail: (id) => station.worktreeDetail(id),
    storage: () => station.storage(),
    reap: (dryRun) => station.reap(dryRun),
    stackUp,
    stackDown: () => stack.down(),
    jobs: () => scheduler.status(),
  };

  const port = opts.port ?? config.ports.daemon;
  if (port !== 0 && !(await portFree(port))) {
    throw new Error(`port ${port} is already in use on 127.0.0.1; set ports.daemon in ${path.join(opts.stateDir, "config.json")}`);
  }
  const supervisor = opts.supervisor ?? { supervised: false, restart: () => undefined };
  const settings = new SettingsService({
    stateDir: opts.stateDir,
    running: config,
    store: deps.store,
    applyRetention: () => modules.ingest.applyRetention(),
    clock: deps.clock,
    isPortFree,
    supervised: supervisor.supervised,
    log,
  });
  const server = createServer({
    config,
    stateDir: opts.stateDir,
    modules,
    views,
    events,
    version: VERSION,
    startedAt: new Date(),
    uiDir: opts.uiDir ?? null,
    token: crypto.randomBytes(32).toString("base64url"),
    settings,
    purge: new AgentPurgeService({ store: deps.store, clock: deps.clock, readPath: modules.readPath, ingest: modules.ingest }),
    restart: () => {
      if (!supervisor.supervised) return { restarting: false, supervised: false, message: manualRestartMessage(process.pid) };
      log.info("devstationd restarting on request; launchd starts it again");
      // After the response is on its way.
      setTimeout(() => {
        supervisor.restart();
      }, 200);
      return { restarting: true, supervised: true, message: "devstationd is exiting; launchd starts it again within about 10 seconds." };
    },
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr !== null ? addr.port : port;
  log.info("devstationd listening", { port: actualPort, state_dir: opts.stateDir });
  if (opts.stack?.run ?? false) {
    // The supervisor's first check replaces the one-shot stack up at start. Jobs start once it is
    // done (the stack started, or the supervisor decided to wait), so the first health check is meaningful.
    void stack.start().finally(() => {
      if (opts.jobs ?? true) scheduler.start();
    });
  } else if (opts.jobs ?? true) scheduler.start();

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    server,
    scheduler,
    events,
    modules,
    views,
    stackUp,
    stack,
    stop: async () => {
      await stack.stop();
      await scheduler.stop();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => {
        resolve();
      }));
    },
  };
}
