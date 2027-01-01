/**
 * Stack supervisor (STATUS.md "Stack supervisor"): brings the Compose stack back after crashes.
 *
 * The wanted state (`stack-wanted.json` in the state dir: up or down, missing = up) is the only
 * goal. While it is up, a check every 30 s asks two cheap questions: is Docker reachable, and are
 * the Devstation project's containers running? The answer picks one row:
 *
 * - Docker up, all running: nothing.
 * - Docker up, a container stopped or missing: `docker compose up -d --no-recreate` (start-only).
 * - Docker unreachable under 60 s: wait (boot, wake from sleep).
 * - Docker unreachable 60 s or more, colima crashed: remove a stale `ha.sock` (only when nothing
 *   holds it) and a stale `ha.pid` (only when its pid is a live process that `ps` shows is not
 *   lima: a pid reused after a reboot), `colima start`, wait for Docker, start the stack.
 * - colima cleanly stopped, or anything ambiguous: notify, never start it.
 *
 * Crashed vs stopped: lima's hostagent removes `ha.pid` (deferred `os.RemoveAll`) and `ha.sock`
 * (Go unlinks a Unix listener's socket on Close) when it exits cleanly, so a clean `colima stop`
 * leaves neither. A crash (power loss, kill -9) leaves both; lima itself later removes a dead
 * pid's `ha.pid` when anything inspects the instance, so a leftover `ha.sock` with no holder is the
 * durable crash signal.
 *
 * Safety: colima is only started when `colima status` says it is not running (checked again right
 * before the start); nothing is ever stopped, restarted, killed, recreated or removed, except a
 * stale `ha.sock` / `ha.pid`; failed actions back off 30 s, 1 min, 2 min, then every 5 min; only one action
 * runs at a time; the wanted state is read before every step, so `devstation down` stops an
 * in-flight recovery at its next step.
 */
import fs from "node:fs";
import path from "node:path";
import { UI_PATHS, errorMessage, type Logger, type Notification, type StackStatus, type Warning } from "@devstation/contracts";
import { parseComposePs, type Exec } from "@devstation/ingest";
import { writeFileAtomic } from "./config.ts";

export type Wanted = "up" | "down";

/** State-dir file holding the wanted state. */
export const WANTED_FILE = "stack-wanted.json";

/** The wanted state; a missing or unreadable file means up (the stack is installed). */
export function readWanted(stateDir: string): Wanted {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(stateDir, WANTED_FILE), "utf8"));
    if (typeof parsed === "object" && parsed !== null && "wanted" in parsed && parsed.wanted === "down") return "down";
    return "up";
  } catch {
    return "up";
  }
}

export function writeWanted(stateDir: string, wanted: Wanted, by: string): void {
  writeFileAtomic(path.join(stateDir, WANTED_FILE), `${JSON.stringify({ wanted, by, at: new Date().toISOString() })}\n`);
}

/** colima's default-profile lima instance dir: `$COLIMA_HOME/_lima/colima`, COLIMA_HOME defaulting to `~/.colima`. */
export function colimaInstanceDir(env: Record<string, string | undefined>, home: string): string {
  const colimaHome = env.COLIMA_HOME !== undefined && env.COLIMA_HOME !== "" ? env.COLIMA_HOME : path.join(home, ".colima");
  return path.join(colimaHome, "_lima", "colima");
}

export const CHECK_MS = 30_000;
/** Docker may be unreachable this long before colima is looked at (boot, wake from sleep). */
export const DOCKER_GRACE_MS = 60_000;
/** Wait before the next action after the 1st, 2nd, 3rd, 4th-and-later action that did not fix things. */
export const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const;
/** A repeated critical notification of the same kind goes out at most this often. */
export const REPEAT_MS = 3_600_000;
/** Docker unreachable this long while lima's hostagent is alive (or the signal is unclear) before notifying. */
export const HELD_ALERT_MS = 300_000;
const DOCKER_BOOT_WAIT_MS = 180_000;
const DOCKER_POLL_MS = 5_000;
const COMPOSE_WAIT_SECONDS = 180;

/** Everything the supervisor touches on the machine; tests pass a fake. */
export interface Host {
  /** docker, colima and lsof, resolved on the daemon's PATH like every other command it runs. */
  exec: Exec;
  exists(file: string): boolean;
  readText(file: string): string | null;
  isSocket(file: string): boolean;
  /** Only ever called with the lima instance's `ha.sock` or `ha.pid`. */
  unlink(file: string): void;
  /** True when a process with this pid exists (EPERM counts as alive). */
  alive(pid: number): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export function realHost(exec: Exec): Host {
  return {
    exec,
    exists: (f) => fs.existsSync(f),
    readText: (f) => {
      try {
        return fs.readFileSync(f, "utf8");
      } catch {
        return null;
      }
    },
    isSocket: (f) => {
      try {
        return fs.lstatSync(f).isSocket();
      } catch {
        return false;
      }
    },
    unlink: (f) => {
      const name = path.basename(f);
      if (name !== "ha.sock" && name !== "ha.pid") throw new Error(`refusing to delete ${f}: only ha.sock and ha.pid`);
      fs.unlinkSync(f);
    },
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return err instanceof Error && "code" in err && err.code === "EPERM";
      }
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

export type SupervisorState =
  /** Before the first check. */
  | "starting"
  /** Wanted state down: the supervisor does nothing. */
  | "idle"
  | "ok"
  /** Docker unreachable for under a minute. */
  | "docker_wait"
  /** A start is running. */
  | "acting"
  /** The last action did not fix things; the next waits for the backoff. */
  | "failed"
  /** Docker unreachable and colima cannot or must not be started (not installed, or running). */
  | "docker_down"
  | "colima_stopped"
  /** A live process holds ha.sock, or the signal is ambiguous. */
  | "colima_held";

export interface SupervisorStatus {
  wanted: Wanted;
  state: SupervisorState;
  detail: string;
  since: string;
  /** Actions since the last healthy check. */
  failures: number;
  next_action_at: string | null;
  last_action: { at: string; what: string; ok: boolean; error: string | null } | null;
}

export type Alert = Omit<Notification, "id" | "at">;

export interface SupervisorOptions {
  host: Host;
  log: Logger;
  stateDir: string;
  /** Compose project name and the services that must be running. */
  project: string;
  services: readonly string[];
  /**
   * Name `services` in the start-only command. Needed when the compose file has a service outside
   * them (ClickHouse): otherwise `--wait` would also wait on, and fail with, that service.
   */
  nameServices?: boolean;
  /** The rendered compose file, or null before the first full bring-up wrote it. */
  composeFile(): string | null;
  /** colima's lima instance dir; null never runs a colima command (no colima, or tests). */
  colimaDir: string | null;
  /** The full bring-up (`ingest.up`): `devstation up`, and the first start when no compose file exists. */
  fullUp(): Promise<StackStatus>;
  /** `ingest.down`, for `devstation down`. */
  down(): Promise<StackStatus>;
  /** `critical`: sent even when notifications are off (the stack is down, data is being lost). */
  notify(n: Alert, critical: boolean): void;
}

/** The message `devstation up` and the colima-stopped notification carry. */
export const COLIMA_STOPPED_BODY = "colima is stopped; Devstation is down. Run `devstation up` to start it.";

/**
 * `crashed.sock`: a stale ha.sock to remove. `crashed.stalePid`: ha.pid names a live process that is
 * verifiably not lima (the pid was reused), so ha.pid is stale too and is removed.
 */
type ColimaVerdict = { kind: "stopped" } | { kind: "crashed"; sock: boolean; stalePid: number | null } | { kind: "held"; detail: string };

/** lima's own processes (the hostagent of any instance, or a `limactl start|stop` in progress): never treated as stale. */
export function isLimaProcess(psLine: string): boolean {
  return /\blimactl\b/.test(psLine);
}
type ColimaStatus = "running" | "not_running" | "absent";
type AlertKind = "restart_failed" | "docker_down" | "colima_held" | "colima_stopped";

class WantedDown extends Error {}

export class StackSupervisor {
  private readonly o: SupervisorOptions;
  private readonly h: Host;
  private lock: Promise<unknown> = Promise.resolve();
  /** Checks and actions queued or running; set synchronously so a concurrent tick sees it. */
  private pending = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private current: SupervisorStatus;
  private unreachableSince: number | null = null;
  private lastCheckAt: number | null = null;
  private attempts = 0;
  private nextActionAt = 0;
  private readonly lastAlert = new Map<AlertKind, number>();
  private upRun: Promise<StackStatus> | null = null;

  constructor(o: SupervisorOptions) {
    this.o = o;
    this.h = o.host;
    this.current = { wanted: readWanted(o.stateDir), state: "starting", detail: "first check not run yet", since: this.iso(), failures: 0, next_action_at: null, last_action: null };
  }

  status(): SupervisorStatus {
    return { ...this.current, wanted: readWanted(this.o.stateDir) };
  }

  /** First check now, then one every 30 s (never overlapping). Resolves after the first check. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.tick();
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => {
        this.schedule();
      });
    }, CHECK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    await this.lock.catch(() => undefined);
  }

  /** One check. Skipped (not queued) while another check or action runs. */
  async tick(): Promise<void> {
    if (this.pending > 0) return;
    await this.exclusive(() => this.check()).catch((err: unknown) => {
      this.o.log.error("supervisor: check failed", { error: errorMessage(err) });
    });
  }

  /**
   * `devstation up`: wanted state up, backoff reset, then (after any running action) start colima
   * if it is not running, wait for Docker, and run the full bring-up.
   */
  up(): Promise<StackStatus> {
    // Concurrent calls share one run.
    this.upRun ??= this.runUp().finally(() => {
      this.upRun = null;
    });
    return this.upRun;
  }

  private async runUp(): Promise<StackStatus> {
    writeWanted(this.o.stateDir, "up", "devstation up");
    this.o.log.info("supervisor: wanted state up", { by: "devstation up" });
    this.attempts = 0;
    this.nextActionAt = 0;
    this.lastAlert.clear();
    return this.exclusive(async () => {
      if (!(await this.dockerReachable())) {
        const colima = await this.colimaStatus();
        if (colima === "absent") throw new Error("Docker is not reachable and it is not colima's (colima not installed, or another Docker context): start your Docker, then run `devstation up`");
        if (colima === "running") throw new Error("colima is running but Docker does not answer; it is left alone (it may host other containers). Check `colima status`, then run `devstation up`");
        const v = await this.classify();
        if (v.kind === "held") throw new Error(`${v.detail}; colima is not started. Check \`colima status\``);
        // ha.pid is only deleted after Docker has been unreachable 60 s, here as in the check loop.
        const now = this.h.now();
        this.unreachableSince ??= now;
        if (v.kind === "crashed" && v.stalePid !== null && now - this.unreachableSince < DOCKER_GRACE_MS) {
          throw new Error(`ha.pid names process ${v.stalePid}, which is not lima (a reused pid); it is removed only after Docker has been unreachable for a minute. Run \`devstation up\` again in a minute (the supervisor also does it on its own)`);
        }
        await this.recoverColima(v, "devstation up");
        this.transition("acting", "Docker is back; running the full bring-up");
      }
      const r = await this.o.fullUp();
      this.transition("ok", "stack up (devstation up)");
      return r;
    });
  }

  /** `devstation down`: wanted state down at once (an in-flight action stops at its next step), then the stack down. */
  async down(): Promise<StackStatus> {
    writeWanted(this.o.stateDir, "down", "devstation down");
    this.o.log.info("supervisor: wanted state down; supervisor stops acting", { by: "devstation down" });
    return this.exclusive(async () => {
      this.transition("idle", "wanted state is down (devstation down)");
      return this.o.down();
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.pending += 1;
    const run = this.lock
      .catch(() => undefined)
      .then(fn)
      .finally(() => {
        this.pending -= 1;
      });
    this.lock = run;
    return run;
  }

  private iso(ms: number = this.h.now()): string {
    return new Date(ms).toISOString();
  }

  private transition(state: SupervisorState, detail: string): void {
    const prev = this.current;
    const next: SupervisorStatus = {
      ...prev,
      wanted: readWanted(this.o.stateDir),
      state,
      detail,
      failures: this.attempts,
      next_action_at: this.attempts > 0 ? this.iso(this.nextActionAt) : null,
      since: prev.state === state ? prev.since : this.iso(),
    };
    this.current = next;
    if (prev.state !== state || prev.detail !== detail) this.o.log.info(`supervisor: ${prev.state} -> ${state}`, { detail, failures: this.attempts });
  }

  private wantedDown(): boolean {
    return readWanted(this.o.stateDir) === "down";
  }

  private guard(): void {
    if (this.wantedDown()) throw new WantedDown("wanted state is down");
  }

  private async check(): Promise<void> {
    if (this.wantedDown()) {
      this.unreachableSince = null;
      this.lastAlert.delete("colima_stopped");
      this.transition("idle", "wanted state is down (devstation down)");
      return;
    }
    const now = this.h.now();
    // A long gap between checks means the Mac slept: Docker gets its grace period again after the wake.
    if (this.lastCheckAt !== null && now - this.lastCheckAt > 3 * CHECK_MS) this.unreachableSince = null;
    this.lastCheckAt = now;
    if (await this.dockerReachable()) {
      this.unreachableSince = null;
      this.lastAlert.delete("colima_stopped");
      const missing = await this.notRunning();
      if (missing.length === 0) {
        if (this.attempts > 0) {
          this.o.notify({ level: "info", title: "Devstation stack is back up", body: "Every Devstation container is running again; queued telemetry replays.", link: UI_PATHS.overview }, false);
        }
        this.attempts = 0;
        this.nextActionAt = 0;
        this.transition("ok", "Docker up, every Devstation container running");
        return;
      }
      const reason = `Devstation containers not running: ${missing.join(", ")}`;
      if (now < this.nextActionAt) {
        this.transition("failed", `${reason}; next start at ${this.iso(this.nextActionAt)}`);
        return;
      }
      if (this.attempts > 0) this.alertFailed("the last start did not keep the stack up", reason);
      await this.act("compose start", reason, () => this.startStack());
      return;
    }

    this.unreachableSince ??= now;
    const downFor = now - this.unreachableSince;
    if (downFor < DOCKER_GRACE_MS) {
      this.transition("docker_wait", `Docker not reachable for ${Math.round(downFor / 1000)} s; waiting (boot or wake from sleep)`);
      return;
    }
    const colima = this.o.colimaDir === null ? "absent" : await this.colimaStatus();
    if (colima === "absent") {
      this.alert("docker_down", "Docker is not reachable; Devstation is down", "Docker has not answered for over a minute and it is not colima's (colima not installed, or another Docker context), so nothing is restarted. Start your Docker, then run `devstation up`.");
      this.transition("docker_down", "Docker unreachable; not colima's Docker (nothing to restart)");
      return;
    }
    if (colima === "running") {
      this.alert("docker_down", "Docker is not reachable; Devstation is down", "colima is running but Docker does not answer. colima is left alone (it may host other containers). Check `colima status`, then run `devstation up`.");
      this.transition("docker_down", "Docker unreachable while colima reports running; colima left alone");
      return;
    }
    const v = await this.classify();
    if (v.kind === "stopped") {
      this.alert("colima_stopped", "colima is stopped; Devstation is down", COLIMA_STOPPED_BODY, Number.POSITIVE_INFINITY);
      this.transition("colima_stopped", COLIMA_STOPPED_BODY);
      return;
    }
    if (v.kind === "held") {
      // A live hostagent is usually colima still booting: alert only once that has taken too long.
      if (downFor >= HELD_ALERT_MS) this.alert("colima_held", "colima is not running and cannot be restarted safely", `${v.detail}. Nothing was removed or started. Check \`colima status\`, then run \`devstation up\`.`);
      this.transition("colima_held", v.detail);
      return;
    }
    if (now < this.nextActionAt) {
      this.transition("failed", `colima crashed; next restart at ${this.iso(this.nextActionAt)}`);
      return;
    }
    if (this.attempts > 0) this.alertFailed("the last colima restart did not bring Docker back", "Docker still unreachable");
    await this.act("colima restart", "Docker unreachable for over a minute; colima crashed (stale ha.sock, no live holder)", () => this.recoverColima(v, "supervisor"));
  }

  /** One action: counted, spaced by the backoff, logged, and its failure notified. */
  private async act(what: string, reason: string, fn: () => Promise<void>): Promise<void> {
    this.attempts += 1;
    const at = this.h.now();
    this.o.log.info("supervisor: action", { action: what, reason, attempt: this.attempts });
    this.transition("acting", `${what}: ${reason}`);
    try {
      await fn();
      this.current = { ...this.current, last_action: { at: this.iso(at), what, ok: true, error: null } };
      this.o.log.info("supervisor: action done", { action: what });
    } catch (err) {
      if (err instanceof WantedDown) {
        this.o.log.info("supervisor: action stopped; wanted state is down", { action: what });
        this.transition("idle", "wanted state is down (devstation down)");
        return;
      }
      const error = errorMessage(err);
      this.current = { ...this.current, last_action: { at: this.iso(at), what, ok: false, error } };
      this.o.log.warn("supervisor: action failed", { action: what, error });
      this.transition("failed", `${what} failed: ${error}`);
      this.alertFailed(`${what} failed`, error);
    } finally {
      this.nextActionAt = this.h.now() + (BACKOFF_MS[Math.min(this.attempts - 1, BACKOFF_MS.length - 1)] ?? CHECK_MS);
      this.current = { ...this.current, failures: this.attempts, next_action_at: this.iso(this.nextActionAt) };
    }
    if (this.current.state === "acting") this.transition("acting", `${what} done; the next check confirms`);
  }

  private alertFailed(what: string, error: string): void {
    this.alert(
      "restart_failed",
      "Devstation stack restart failed",
      `${what}: ${error}. Telemetry sent now is lost once the agents' retry buffers fill. The supervisor keeps retrying (backing off to every 5 minutes); run \`devstation doctor\` or \`devstation up\`.`,
    );
  }

  /** Critical: sent whatever the notifications setting, at most once per `every` per kind. */
  private alert(kind: AlertKind, title: string, body: string, every = REPEAT_MS): void {
    const now = this.h.now();
    const last = this.lastAlert.get(kind);
    if (last !== undefined && (every === Number.POSITIVE_INFINITY || now - last < every)) return;
    this.lastAlert.set(kind, now);
    this.o.log.warn("supervisor: critical notification", { kind, title });
    this.o.notify({ level: "error", title, body, link: UI_PATHS.overview }, true);
  }

  private async dockerReachable(): Promise<boolean> {
    return (await this.h.exec("docker", ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 15_000 })).code === 0;
  }

  /** Expected services whose container is not running (missing counts). */
  private async notRunning(): Promise<string[]> {
    const r = await this.h.exec("docker", ["compose", "-p", this.o.project, "ps", "--all", "--format", "json"], { timeoutMs: 30_000 });
    if (r.code !== 0) return [...this.o.services];
    let running: Set<string>;
    try {
      running = new Set(parseComposePs(r.stdout).filter((s) => s.state === "running").map((s) => s.service));
    } catch {
      return [...this.o.services];
    }
    return this.o.services.filter((s) => !running.has(s));
  }

  /** Start-only: `up -d --no-recreate` creates missing containers and starts stopped ones, and never recreates, stops or removes. */
  private async startStack(): Promise<void> {
    this.guard();
    const file = this.o.composeFile();
    if (file === null) {
      this.o.log.info("supervisor: no compose file yet; running the full bring-up");
      await this.o.fullUp();
      return;
    }
    const args = [
      "compose", "-p", this.o.project, "-f", file, "up", "-d", "--no-recreate", "--wait", "--wait-timeout", String(COMPOSE_WAIT_SECONDS),
      ...(this.o.nameServices === true ? this.o.services : []),
    ];
    this.o.log.info("supervisor: running", { command: `docker ${args.join(" ")}` });
    const r = await this.h.exec("docker", args, { timeoutMs: (COMPOSE_WAIT_SECONDS + 60) * 1000 });
    if (r.code !== 0) throw new Error(`docker compose up failed (${r.code}): ${r.stderr.trim()}`);
  }

  /**
   * colima's state, or `absent` when the Docker this daemon talks to is not colima's: colima not
   * installed (127), or the Docker CLI's context is not `colima` (Docker Desktop, another runtime,
   * or DOCKER_HOST set, which `docker context show` reports as `default`).
   */
  private async colimaStatus(): Promise<ColimaStatus> {
    if (this.o.colimaDir === null) return "absent";
    const ctx = await this.h.exec("docker", ["context", "show"], { timeoutMs: 15_000 });
    if (ctx.code !== 0 || ctx.stdout.trim() !== "colima") return "absent";
    const r = await this.h.exec("colima", ["status"], { timeoutMs: 30_000 });
    if (r.code === 127) return "absent";
    return r.code === 0 ? "running" : "not_running";
  }

  /**
   * Crashed vs cleanly stopped, from lima's own files. `held`: ha.pid names a live lima process (or a
   * live process whose identity `ps` cannot give), or lsof shows any holder of ha.sock. `stopped`: no
   * ha.pid and no ha.sock. `crashed`: leftovers whose pid is dead, or is alive but verifiably not lima
   * (a pid reused after a reboot: 12-28). Anything unclear (unparsable ha.pid, ha.sock not a socket,
   * lsof or ps cannot say) is `held`.
   */
  private async classify(): Promise<ColimaVerdict> {
    const dir = this.o.colimaDir;
    if (dir === null) return { kind: "held", detail: "colima is not managed here" };
    const pidFile = path.join(dir, "ha.pid");
    const sock = path.join(dir, "ha.sock");
    const pidText = this.h.readText(pidFile);
    let stalePid: number | null = null;
    if (pidText !== null) {
      const pid = Number(pidText.trim());
      if (!Number.isInteger(pid) || pid <= 0) return { kind: "held", detail: `${pidFile} does not hold a pid; cannot tell whether lima's hostagent is alive` };
      if (this.h.alive(pid)) {
        const who = await this.processIdentity(pid);
        if (who === null) return { kind: "held", detail: `${pidFile} names live process ${pid}, and ps cannot say what it is` };
        if (isLimaProcess(who)) return { kind: "held", detail: `${pidFile} names process ${pid}, a live lima process (${who.slice(0, 120)})` };
        stalePid = pid;
      }
    }
    if (!this.h.exists(sock)) return pidText === null ? { kind: "stopped" } : { kind: "crashed", sock: false, stalePid };
    if (!this.h.isSocket(sock)) return { kind: "held", detail: `${sock} is not a socket; left alone` };
    const holders = await this.sockHolders(sock);
    if (holders === null) return { kind: "held", detail: `lsof could not say whether a process holds ${sock}` };
    if (holders.length > 0) return { kind: "held", detail: `${sock} is held by process ${holders.join(", ")}` };
    return { kind: "crashed", sock: true, stalePid };
  }

  /** `ps -o comm=,args=` for a pid, or null when ps fails or prints nothing. */
  private async processIdentity(pid: number): Promise<string | null> {
    const r = await this.h.exec("ps", ["-o", "comm=,args=", "-p", String(pid)], { timeoutMs: 15_000 });
    const out = r.stdout.trim();
    return r.code === 0 && out !== "" ? out : null;
  }

  /** Pids lsof says have the socket open, or null when lsof cannot say. */
  private async sockHolders(sock: string): Promise<number[] | null> {
    const r = await this.h.exec("lsof", ["-t", "--", sock], { timeoutMs: 15_000 });
    if (r.code === 0) return r.stdout.split("\n").filter((l) => l.trim() !== "").map(Number);
    // lsof exits 1 with no output when nothing has the file open.
    if (r.code === 1 && r.stdout.trim() === "" && r.stderr.trim() === "") return [];
    return null;
  }

  /**
   * Stale ha.sock removed (only when no live process owns or holds it), `colima start` (only when
   * colima is not running), wait for Docker, start the stack. Reads the wanted state before each step.
   */
  private async recoverColima(v: Exclude<ColimaVerdict, { kind: "held" }>, by: string): Promise<void> {
    const dir = this.o.colimaDir;
    if (dir === null) throw new Error("colima is not managed here");
    const sock = path.join(dir, "ha.sock");
    const pidFile = path.join(dir, "ha.pid");
    if (v.kind === "crashed" && (v.sock || v.stalePid !== null)) {
      this.guard();
      // Checked again right before the removal: ha.pid dead or verifiably not lima, and lsof shows no holder.
      const again = await this.classify();
      if (again.kind !== "crashed" || again.stalePid !== v.stalePid) {
        throw new Error(`${again.kind === "held" ? again.detail : "colima state changed while checking"}; nothing removed`);
      }
      this.guard();
      if (again.sock) {
        this.h.unlink(sock);
        this.o.log.warn("supervisor: removed stale ha.sock (no live holder)", { file: sock, by });
      }
      if (again.stalePid !== null) {
        this.h.unlink(pidFile);
        this.o.log.warn("supervisor: removed stale ha.pid (its pid is a live process that is not lima: reused)", { file: pidFile, pid: again.stalePid, by });
      }
    }
    this.guard();
    // Never start a running colima: asked again right before the start.
    if ((await this.colimaStatus()) !== "not_running") throw new Error("colima is running (or gone) now; not starting it");
    this.guard();
    this.o.log.warn("supervisor: running colima start", { by });
    const r = await this.h.exec("colima", ["start"], { timeoutMs: 600_000 });
    if (r.code !== 0) throw new Error(`colima start failed (${r.code}): ${r.stderr.trim().split("\n").slice(-3).join(" ")}`);
    const deadline = this.h.now() + DOCKER_BOOT_WAIT_MS;
    for (;;) {
      this.guard();
      if (await this.dockerReachable()) break;
      if (this.h.now() >= deadline) throw new Error(`Docker did not answer within ${DOCKER_BOOT_WAIT_MS / 1000} s of colima start`);
      await this.h.sleep(DOCKER_POLL_MS);
    }
    this.o.log.info("supervisor: Docker answers after colima start", { by });
    if (by === "supervisor") await this.startStack();
  }
}

/** The ingest health check's notices for a down collector or store: data is being lost, so they are critical. */
export const STACK_DOWN_TITLES: ReadonlySet<string> = new Set(["Collector is down", "Telemetry store is down"]);

/**
 * Where a notification goes. Critical ones (the supervisor's, and the health check's stack-down
 * notices) go out even with notifications off; the rest honor the setting. A stack-down notice
 * while the wanted state is down is dropped: the stack is down on purpose.
 */
export function routeNotification(n: Alert, o: { enabled: boolean; wanted: Wanted; critical: boolean; send(n: Alert): void; log: Logger }): void {
  const stackDown = STACK_DOWN_TITLES.has(n.title);
  if (stackDown && o.wanted === "down") {
    o.log.info("notification not sent: the stack is down on purpose (devstation down)", { title: n.title });
    return;
  }
  if (o.critical || stackDown) {
    if (!o.enabled) o.log.info("critical notification sent although notifications are off in Settings", { title: n.title });
    o.send(n);
    return;
  }
  if (o.enabled) o.send(n);
  else o.log.info("notification not sent: notifications are off in Settings", { title: n.title, link: n.link });
}

const WARN_STATES: Partial<Record<SupervisorState, Warning["level"]>> = {
  idle: "info",
  failed: "error",
  docker_down: "error",
  colima_stopped: "error",
  colima_held: "error",
};

/** The supervisor's state as an overview pipeline warning, or null when there is nothing to say. */
export function supervisorWarning(s: SupervisorStatus): Warning | null {
  const level = WARN_STATES[s.state];
  if (level === undefined) return null;
  const message = s.state === "idle" ? "Devstation is stopped (devstation down); run `devstation up` to start it" : s.detail;
  return { code: "stack_supervisor", level, message, link: UI_PATHS.overview };
}
