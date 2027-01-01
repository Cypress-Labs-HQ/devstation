/**
 * Stack supervisor (STATUS.md "Stack supervisor"). Every test runs against `World`: a fake Docker,
 * Compose, colima, filesystem, process table, lsof and clock. Nothing here runs the real docker or
 * colima, and the only files written are under a temp state dir.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { createIngestModule, type ExecResult } from "@devstation/ingest";
import { MemoryStore } from "@devstation/store";
import { defaultConfig, type Logger, type ModuleDeps, type Modules, type Notification, type ServerEvent, type StackStatus } from "@devstation/contracts";
import { startDaemon, type RunningDaemon } from "../src/daemon.ts";
import { stubModules } from "../src/stubs.ts";
import { runCli, type CliIo } from "../src/cli.ts";
import {
  BACKOFF_MS,
  CHECK_MS,
  COLIMA_STOPPED_BODY,
  DOCKER_GRACE_MS,
  HELD_ALERT_MS,
  REPEAT_MS,
  STACK_DOWN_TITLES,
  StackSupervisor,
  colimaInstanceDir,
  readWanted,
  routeNotification,
  supervisorWarning,
  writeWanted,
  type Host,
} from "../src/supervisor.ts";

const UP: StackStatus = { running: true, services: [] };
const DOWN: StackStatus = { running: false, services: [] };
const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const SERVICES = ["rustfs", "postgres", "elasticmq", "collector"] as const;
const PROJECT = "devstation";
const COLIMA_DIR = "/fake/.colima/_lima/colima";
const SOCK = `${COLIMA_DIR}/ha.sock`;
const PID = `${COLIMA_DIR}/ha.pid`;
/** The pid a successful `colima start` gives lima's hostagent. */
const HOSTAGENT_PID = 9000;
/** `ps -o comm=,args=` for lima's hostagent (comm is cut at 16 characters, as on macOS). */
const LIMA_PS = `/opt/homebrew/bi /opt/homebrew/bin/limactl hostagent --pidfile ${PID} --socket ${SOCK} colima`;
/** A system daemon that got ha.pid's pid after a reboot. */
const OTHER_PS = "/usr/libexec/tru /usr/libexec/trustd --agent";

const tmpDirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "devstation-supervisor-test-"));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** `crashed`: not running, and the hostagent died without its cleanup (power loss, kill -9). */
const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const fail = (code: number, stderr: string): ExecResult => ({ code, stdout: "", stderr });

type ColimaState = "absent" | "running" | "stopped" | "crashed";

interface Sent {
  n: Omit<Notification, "id" | "at">;
  critical: boolean;
  at: number;
}

/** A fake machine. `violations` collects every broken safety rule the fake can see. */
class World {
  now = 0;
  docker = true;
  running = new Set<string>(SERVICES);
  colima: ColimaState = "running";
  /** Files under the fake colima dir: `sock` is a socket, anything else is text content. */
  files = new Map<string, string>();
  alive = new Set<number>();
  /** What `ps -o comm=,args=` prints per live pid. */
  identity = new Map<number, string>([[HOSTAGENT_PID, LIMA_PS]]);
  /** `ps` errors (permission, anything). */
  psFails = false;
  /** Pids lsof reports holding ha.sock; null: lsof fails. */
  lsof: number[] | null = [];
  composeFileExists = true;
  /** What `docker context show` prints: `colima` for colima's default profile. */
  dockerContext = "colima";
  composeUpFails = false;
  /** Containers of the project outside the supervised set (e.g. ClickHouse, best-effort in M1). */
  others: { service: string; state: string }[] = [];
  colimaStartFails = false;
  /** Docker answers this long after a successful `colima start`. */
  dockerBootMs = 20_000;
  private dockerAt: number | null = null;
  /** Simulated duration of `colima start`. */
  colimaStartMs = 0;
  /** Called when `colima start` begins, before it finishes (tests flip wanted state here). */
  onColimaStart: (() => void) | null = null;

  readonly calls: { at: number; argv: string[] }[] = [];
  readonly unlinks: string[] = [];
  readonly violations: string[] = [];
  readonly actions: { at: number; what: string }[] = [];
  readonly sent: Sent[] = [];
  fullUps = 0;
  downs = 0;
  inFlight = 0;
  maxInFlight = 0;

  readonly stateDir: string;

  constructor(stateDir: string) {
    this.stateDir = stateDir;
  }

  advance(ms: number): void {
    this.now += ms;
    if (this.dockerAt !== null && this.now >= this.dockerAt) {
      this.docker = true;
      this.dockerAt = null;
    }
  }

  /** The live process ha.pid names, or null (no file, or the pid is dead). */
  private pidOwner(): number | null {
    const pidText = this.files.get(PID);
    if (pidText === undefined) return null;
    const pid = Number(pidText);
    return this.alive.has(pid) ? pid : null;
  }

  /** No live process owns ha.pid's pid or has ha.sock open: lima can start (it drops a dead pid file itself). */
  holderDead(): boolean {
    return this.pidOwner() === null && this.lsof !== null && this.lsof.length === 0;
  }

  /**
   * Deleting ha.pid / ha.sock is allowed: nothing has ha.sock open (lsof worked), and ha.pid's pid is dead
   * or is a live process that is verifiably not lima (ps works and shows no limactl).
   */
  deletable(): boolean {
    if (this.lsof === null || this.lsof.length > 0) return false;
    const owner = this.pidOwner();
    if (owner === null) return true;
    const who = this.identity.get(owner) ?? "";
    return !this.psFails && who.trim() !== "" && !who.includes("limactl");
  }

  crash(opts: { pid?: number; pidAlive?: boolean; pidIdentity?: "lima" | "other"; psFails?: boolean; lsof?: number[] | null } = {}): void {
    this.docker = false;
    this.running.clear();
    this.colima = "crashed";
    this.alive.delete(HOSTAGENT_PID);
    this.files.delete(PID);
    this.files.set(SOCK, "sock");
    if (opts.pid !== undefined) {
      this.files.set(PID, String(opts.pid));
      if (opts.pidAlive === true) {
        this.alive.add(opts.pid);
        this.identity.set(opts.pid, opts.pidIdentity === "other" ? OTHER_PS : LIMA_PS);
      }
    }
    this.psFails = opts.psFails ?? false;
    this.lsof = opts.lsof === undefined ? [] : opts.lsof;
  }

  cleanStop(): void {
    this.docker = false;
    this.running.clear();
    this.colima = "stopped";
    this.alive.delete(HOSTAGENT_PID);
    this.files.delete(SOCK);
    this.files.delete(PID);
  }

  private run(argv: string[]): ExecResult {
    this.calls.push({ at: this.now, argv });
    if (readWanted(this.stateDir) === "down") this.violations.push(`command while wanted is down: ${argv.join(" ")}`);
    const [cmd, ...args] = argv;
    if (cmd === "docker" && args[0] === "context" && args[1] === "show") return ok(`${this.dockerContext}\n`);
    if (cmd === "docker" && args[0] === "info") return this.docker ? ok("29.5.2\n") : fail(1, "Cannot connect to the Docker daemon");
    if (cmd === "docker" && args[0] === "compose" && args.includes("ps")) {
      if (!this.docker) return fail(1, "Cannot connect to the Docker daemon");
      return ok(
        [
          ...SERVICES.map((s) => JSON.stringify({ Service: s, State: this.running.has(s) ? "running" : "exited", Health: "" })),
          ...this.others.map((o) => JSON.stringify({ Service: o.service, State: o.state, Health: "unhealthy" })),
        ].join("\n"),
      );
    }
    if (cmd === "docker" && args[0] === "compose" && args.includes("up")) {
      this.actions.push({ at: this.now, what: "compose up" });
      if (!this.docker) return fail(1, "Cannot connect to the Docker daemon");
      if (this.composeUpFails) return fail(1, "port is already allocated");
      for (const s of SERVICES) this.running.add(s);
      return ok();
    }
    if (cmd === "colima" && args[0] === "status" && args.length === 1) {
      if (this.colima === "absent") return fail(127, "spawn colima ENOENT");
      return this.colima === "running" ? ok() : fail(1, "colima is not running");
    }
    if (cmd === "colima" && args[0] === "start" && args.length === 1) {
      this.actions.push({ at: this.now, what: "colima start" });
      if (this.colima === "running" || this.colima === "absent") this.violations.push(`colima start while colima is ${this.colima}`);
      if (this.colima === "stopped") this.violations.push("colima start while colima was cleanly stopped");
      this.onColimaStart?.();
      this.advance(this.colimaStartMs);
      if (this.colimaStartFails || !this.holderDead()) return fail(1, "fatal: errors inspecting instance");
      this.colima = "running";
      this.files.set(SOCK, "sock");
      this.files.set(PID, String(HOSTAGENT_PID));
      this.alive.add(HOSTAGENT_PID);
      this.lsof = [HOSTAGENT_PID];
      this.dockerAt = this.now + this.dockerBootMs;
      return ok();
    }
    if (cmd === "ps" && args.join(" ").startsWith("-o comm=,args= -p ")) {
      if (this.psFails) return fail(1, "ps: operation not permitted");
      const pid = Number(args.at(-1));
      return this.alive.has(pid) ? ok(`${this.identity.get(pid) ?? ""}\n`) : { code: 1, stdout: "", stderr: "" };
    }
    if (cmd === "lsof") {
      if (this.lsof === null) return fail(1, "lsof: WARNING: can't stat()");
      return this.lsof.length === 0 ? { code: 1, stdout: "", stderr: "" } : ok(this.lsof.map((p) => `${p}\n`).join(""));
    }
    this.violations.push(`unexpected command: ${argv.join(" ")}`);
    return fail(1, "unexpected");
  }

  host(): Host {
    return {
      exec: async (cmd, args) => {
        this.inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        try {
          await Promise.resolve();
          return this.run([cmd, ...args]);
        } finally {
          this.inFlight -= 1;
        }
      },
      exists: (f) => this.files.has(f),
      readText: (f) => {
        const v = this.files.get(f);
        return v === undefined || v === "sock" ? null : v;
      },
      isSocket: (f) => this.files.get(f) === "sock",
      unlink: (f) => {
        this.unlinks.push(f);
        if (f !== SOCK && f !== PID) this.violations.push(`unlink of ${f}`);
        if (!this.deletable()) this.violations.push(`deletion of ${f} while a live lima process, an unverified process or an lsof holder had it`);
        this.files.delete(f);
      },
      alive: (pid) => this.alive.has(pid),
      now: () => this.now,
      sleep: (ms) => {
        this.advance(ms);
        return Promise.resolve();
      },
    };
  }

  supervisor(opts: { colimaDir?: string | null; nameServices?: boolean } = {}): StackSupervisor {
    return new StackSupervisor({
      host: this.host(),
      log: quiet,
      stateDir: this.stateDir,
      project: PROJECT,
      composeFile: () => (this.composeFileExists ? path.join(this.stateDir, "compose", "compose.yaml") : null),
      services: SERVICES,
      nameServices: opts.nameServices ?? false,
      colimaDir: opts.colimaDir === undefined ? COLIMA_DIR : opts.colimaDir,
      fullUp: () => {
        this.fullUps += 1;
        this.actions.push({ at: this.now, what: "full up" });
        if (!this.docker) return Promise.reject(new Error("Cannot connect to the Docker daemon"));
        for (const s of SERVICES) this.running.add(s);
        this.composeFileExists = true;
        return Promise.resolve(UP);
      },
      down: () => {
        this.downs += 1;
        this.running.clear();
        return Promise.resolve(DOWN);
      },
      notify: (n, critical) => {
        this.sent.push({ n, critical, at: this.now });
      },
    });
  }

  colimaCalls(): string[] {
    return this.calls.filter((c) => c.argv[0] === "colima").map((c) => c.argv.join(" "));
  }

  mutating(): string[] {
    return this.calls.filter((c) => !isReadOnly(c.argv)).map((c) => c.argv.join(" "));
  }
}

function isReadOnly(argv: string[]): boolean {
  const s = argv.join(" ");
  return s.startsWith("docker info") || s === "docker context show" || s.endsWith(" ps --all --format json") || s === "colima status" || argv[0] === "lsof" || argv[0] === "ps";
}

/** Ticks every 30 s for `ms`, as the real timer does. */
async function runFor(w: World, sup: StackSupervisor, ms: number): Promise<void> {
  const end = w.now + ms;
  for (;;) {
    await sup.tick();
    if (w.now + CHECK_MS > end) return;
    w.advance(CHECK_MS);
  }
}

function world(): World {
  return new World(tmp());
}

describe("wanted state file", () => {
  it("defaults to up when missing, and round-trips up and down", () => {
    const dir = tmp();
    expect(readWanted(dir)).toBe("up");
    writeWanted(dir, "down", "test");
    expect(readWanted(dir)).toBe("down");
    writeWanted(dir, "up", "test");
    expect(readWanted(dir)).toBe("up");
  });

  it("an unreadable file counts as up (the stack is installed)", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "stack-wanted.json"), "{not json");
    expect(readWanted(dir)).toBe("up");
  });
});

describe("check loop: one row of the table per test", () => {
  it("Docker up, all running: nothing but read-only checks", async () => {
    const w = world();
    const sup = w.supervisor();
    await runFor(w, sup, 5 * 60_000);
    expect(w.mutating()).toEqual([]);
    expect(w.colimaCalls()).toEqual([]);
    expect(sup.status().state).toBe("ok");
    expect(w.sent).toEqual([]);
  });

  it("Docker up, some containers stopped: `docker compose up -d --no-recreate` for the Devstation project only", async () => {
    const w = world();
    w.running.delete("collector");
    const sup = w.supervisor();
    await sup.tick();
    expect(w.mutating()).toEqual([`docker compose -p ${PROJECT} -f ${path.join(w.stateDir, "compose", "compose.yaml")} up -d --no-recreate --wait --wait-timeout 180`]);
    expect(w.running.has("collector")).toBe(true);
    expect(w.colimaCalls()).toEqual([]);
    w.advance(CHECK_MS);
    await sup.tick();
    expect(sup.status().state).toBe("ok");
    // Recovery notice is informational: it honors the notifications setting.
    expect(w.sent.map((s) => [s.n.title, s.critical])).toEqual([["Devstation stack is back up", false]]);
  });

  it("a down or unhealthy container outside the supervised set (ClickHouse in M1) is never acted on", async () => {
    const w = world();
    w.others.push({ service: "clickhouse", state: "exited" });
    const sup = w.supervisor({ nameServices: true });
    await runFor(w, sup, 5 * 60_000);
    expect(w.mutating()).toEqual([]);
    expect(sup.status().state).toBe("ok");
    expect(w.sent).toEqual([]);
  });

  it("with nameServices, the start-only command names the supervised services, so another service's health wait cannot fail it", async () => {
    const w = world();
    w.running.delete("collector");
    const sup = w.supervisor({ nameServices: true });
    await sup.tick();
    expect(w.mutating()).toEqual([
      `docker compose -p ${PROJECT} -f ${path.join(w.stateDir, "compose", "compose.yaml")} up -d --no-recreate --wait --wait-timeout 180 ${SERVICES.join(" ")}`,
    ]);
  });

  it("Docker up, containers missing and no compose file yet (first install): the full bring-up", async () => {
    const w = world();
    w.running.clear();
    w.composeFileExists = false;
    const sup = w.supervisor();
    await sup.tick();
    expect(w.fullUps).toBe(1);
    expect(w.mutating()).toEqual([]);
  });

  it("Docker unreachable under 60 s: waits, no colima command", async () => {
    const w = world();
    w.crash({ pid: 4242 });
    const sup = w.supervisor();
    await runFor(w, sup, DOCKER_GRACE_MS - 1);
    expect(w.colimaCalls()).toEqual([]);
    expect(w.unlinks).toEqual([]);
    expect(sup.status().state).toBe("docker_wait");
    expect(w.sent).toEqual([]);
  });

  it("wake from sleep: a long gap between checks restarts the 60 s grace, so a resuming VM is not acted on", async () => {
    const w = world();
    w.crash({ pid: 4242 });
    const sup = w.supervisor();
    await sup.tick();
    w.advance(8 * 3_600_000);
    await sup.tick();
    expect(sup.status().state).toBe("docker_wait");
    expect(w.colimaCalls()).toEqual([]);
  });

  it("boot: Docker appears after 20 s, so no colima action at all", async () => {
    const w = world();
    w.docker = false;
    w.running.clear();
    w.colima = "stopped";
    const sup = w.supervisor();
    await sup.tick();
    w.advance(20_000);
    w.docker = true;
    w.colima = "running";
    for (const s of SERVICES) w.running.add(s);
    await runFor(w, sup, 3 * 60_000);
    expect(w.colimaCalls()).toEqual([]);
    expect(w.mutating()).toEqual([]);
    expect(sup.status().state).toBe("ok");
  });

  it("crash with a dead ha.pid: removes ha.sock only (lima drops the dead pid file itself), starts colima, waits for Docker, starts the stack", async () => {
    const w = world();
    w.crash({ pid: 4242, pidAlive: false });
    const sup = w.supervisor();
    await runFor(w, sup, DOCKER_GRACE_MS);
    expect(w.unlinks).toEqual([SOCK]);
    expect(w.files.has(PID)).toBe(true); // never deleted: lima removes its own stale pid file
    expect(w.actions.map((a) => a.what)).toEqual(["colima start", "compose up"]);
    expect(w.colimaCalls()).toEqual(["colima status", "colima status", "colima start"]);
    expect([...w.running].toSorted()).toEqual([...SERVICES].toSorted());
    w.advance(CHECK_MS);
    await sup.tick();
    expect(sup.status().state).toBe("ok");
    expect(w.violations).toEqual([]);
  });

  it("ha.pid names a live lima hostagent: held, nothing deleted or started, a critical notification", async () => {
    const w = world();
    w.crash({ pid: 4242, pidAlive: true, pidIdentity: "lima" });
    const sup = w.supervisor();
    await runFor(w, sup, 10 * 60_000);
    expect(w.unlinks).toEqual([]);
    expect(w.colimaCalls().filter((c) => c !== "colima status")).toEqual([]);
    expect(sup.status().state).toBe("colima_held");
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]?.critical).toBe(true);
    expect(w.sent[0]?.n.body).toContain("4242");
  });

  it("reused pid: ha.pid names a live process that is not lima: both files removed, colima started, stack up", async () => {
    const w = world();
    w.crash({ pid: 312, pidAlive: true, pidIdentity: "other" });
    const sup = w.supervisor();
    await runFor(w, sup, DOCKER_GRACE_MS);
    expect(w.unlinks).toEqual([SOCK, PID]);
    expect(w.calls.map((c) => c.argv.join(" "))).toContain("ps -o comm=,args= -p 312");
    expect(w.actions.map((a) => a.what)).toEqual(["colima start", "compose up"]);
    expect(w.violations).toEqual([]);
  });

  it("reused pid, but under 60 s of Docker being unreachable: nothing deleted yet", async () => {
    const w = world();
    w.crash({ pid: 312, pidAlive: true, pidIdentity: "other" });
    const sup = w.supervisor();
    await runFor(w, sup, DOCKER_GRACE_MS - 1);
    expect(w.unlinks).toEqual([]);
    expect(w.actions).toEqual([]);
  });

  it("reused pid, but lsof shows a live holder of ha.sock: held, nothing deleted", async () => {
    const w = world();
    w.crash({ pid: 312, pidAlive: true, pidIdentity: "other", lsof: [HOSTAGENT_PID] });
    w.alive.add(HOSTAGENT_PID);
    const sup = w.supervisor();
    await runFor(w, sup, 10 * 60_000);
    expect(w.unlinks).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(sup.status().state).toBe("colima_held");
  });

  it("ps fails on ha.pid's live pid (identity unknown): held, nothing deleted, notify", async () => {
    const w = world();
    w.crash({ pid: 312, pidAlive: true, pidIdentity: "other", psFails: true });
    const sup = w.supervisor();
    await runFor(w, sup, 10 * 60_000);
    expect(w.unlinks).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(sup.status().state).toBe("colima_held");
    expect(w.sent.map((x) => x.critical)).toEqual([true]);
    expect(w.sent[0]?.n.body).toContain("312");
  });

  it("ps prints nothing for ha.pid's live pid: held", async () => {
    const w = world();
    w.crash({ pid: 312, pidAlive: true, pidIdentity: "other" });
    w.identity.set(312, "");
    const sup = w.supervisor();
    await runFor(w, sup, 10 * 60_000);
    expect(w.unlinks).toEqual([]);
    expect(sup.status().state).toBe("colima_held");
  });

  it("the 12-28 scenario end to end: login after an unclean shutdown, stale ha.sock, ha.pid's pid reused by a system daemon; the stack is back without anyone acting", async () => {
    const w = world();
    // colima's login start already failed (exit 1, launchd does not retry): Docker is unreachable from the daemon's first check.
    w.crash({ pid: 312, pidAlive: true, pidIdentity: "other" });
    const sup = w.supervisor();
    await runFor(w, sup, 5 * 60_000);
    expect(w.unlinks).toEqual([SOCK, PID]);
    expect(w.colima).toBe("running");
    expect(w.docker).toBe(true);
    expect([...w.running].toSorted()).toEqual([...SERVICES].toSorted());
    expect(sup.status().state).toBe("ok");
    // The unrelated process is never signalled.
    expect(w.alive.has(312)).toBe(true);
    expect(w.calls.some((c) => c.argv[0] === "kill")).toBe(false);
    expect(w.sent.filter((x) => x.critical)).toEqual([]);
    expect(w.sent.map((x) => x.n.title)).toEqual(["Devstation stack is back up"]);
    expect(w.violations).toEqual([]);
  });

  it("lsof shows a holder of ha.sock (no ha.pid): no removal, no start, notify", async () => {
    const w = world();
    w.crash({ lsof: [777] });
    const sup = w.supervisor();
    await runFor(w, sup, 10 * 60_000);
    expect(w.unlinks).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(w.sent.map((s) => s.critical)).toEqual([true]);
    expect(w.sent[0]?.n.body).toContain("777");
  });

  it("lsof cannot say (ambiguous): treated as stopped, nothing removed or started", async () => {
    const w = world();
    w.crash({ lsof: null });
    const sup = w.supervisor();
    await runFor(w, sup, 10 * 60_000);
    expect(w.unlinks).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(w.sent.map((s) => s.critical)).toEqual([true]);
  });

  it("colima cleanly stopped: never started, exactly one notification however long it stays stopped", async () => {
    const w = world();
    w.cleanStop();
    const sup = w.supervisor();
    await runFor(w, sup, 6 * 3_600_000);
    expect(w.colimaCalls().filter((c) => c !== "colima status")).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]).toMatchObject({ critical: true, n: { level: "error", body: COLIMA_STOPPED_BODY } });
    expect(COLIMA_STOPPED_BODY).toBe("colima is stopped; Devstation is down. Run `devstation up` to start it.");
    expect(sup.status().state).toBe("colima_stopped");
  });

  it("colima running but Docker does not answer: never restarts colima, notifies", async () => {
    const w = world();
    w.docker = false;
    w.running.clear();
    w.colima = "running";
    const sup = w.supervisor();
    await runFor(w, sup, 5 * 60_000);
    expect(w.colimaCalls().filter((c) => c !== "colima status")).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(w.sent.map((s) => s.critical)).toEqual([true]);
    expect(sup.status().state).toBe("docker_down");
  });

  it("colima not installed (Docker Desktop or other): never runs a colima command, only notifies", async () => {
    const w = world();
    w.docker = false;
    w.running.clear();
    const sup = w.supervisor({ colimaDir: null });
    await runFor(w, sup, 5 * 60_000);
    expect(w.colimaCalls()).toEqual([]);
    expect(w.actions).toEqual([]);
    expect(w.sent.map((s) => s.critical)).toEqual([true]);
  });

  it("a live hostagent (colima still booting) is not alerted on until Docker has been unreachable 5 minutes", async () => {
    const w = world();
    w.crash({ pid: 4242, pidAlive: true, pidIdentity: "lima" });
    const sup = w.supervisor();
    await runFor(w, sup, HELD_ALERT_MS - 1);
    expect(w.sent).toEqual([]);
    w.advance(CHECK_MS);
    await sup.tick();
    expect(w.sent).toHaveLength(1);
  });

  it("Docker context is not colima's (Docker Desktop, DOCKER_HOST): no colima command, only notifies", async () => {
    const w = world();
    w.docker = false;
    w.running.clear();
    w.colima = "stopped";
    w.dockerContext = "desktop-linux";
    const sup = w.supervisor();
    await runFor(w, sup, 5 * 60_000);
    expect(w.colimaCalls()).toEqual([]);
    expect(w.sent.map((s) => s.critical)).toEqual([true]);
    await expect(sup.up()).rejects.toThrow(/not colima's/);
    expect(w.colimaCalls()).toEqual([]);
  });

  it("colima binary missing (status exits 127): no start, only notifies", async () => {
    const w = world();
    w.docker = false;
    w.running.clear();
    w.colima = "absent";
    const sup = w.supervisor();
    await runFor(w, sup, 5 * 60_000);
    expect(w.colimaCalls().filter((c) => c !== "colima status")).toEqual([]);
    expect(w.sent.map((s) => s.critical)).toEqual([true]);
  });

  it("wanted state down: no command at all, whatever the machine looks like", async () => {
    const w = world();
    writeWanted(w.stateDir, "down", "test");
    w.crash({ pid: 1 });
    const sup = w.supervisor();
    await runFor(w, sup, 3_600_000);
    expect(w.calls).toEqual([]);
    expect(w.sent).toEqual([]);
    expect(sup.status().state).toBe("idle");
  });
});

describe("backoff and notification rate", () => {
  it("failed starts are spaced 30 s, 1 min, 2 min, then every 5 min; notified on the first failure, then at most hourly", async () => {
    const w = world();
    w.running.delete("postgres");
    w.composeUpFails = true;
    const sup = w.supervisor();
    await runFor(w, sup, 3 * 3_600_000);
    const at = w.actions.map((a) => a.at);
    const gaps = at.slice(1).map((t, i) => t - (at[i] ?? 0));
    expect(gaps.slice(0, 4)).toEqual([30_000, 60_000, 120_000, 300_000]);
    for (const g of gaps.slice(3)) expect(g).toBe(300_000);
    const failed = w.sent.filter((s) => s.n.title === "Devstation stack restart failed");
    expect(failed.every((s) => s.critical)).toBe(true);
    expect(failed[0]?.at).toBe(0);
    const spacing = failed.slice(1).map((s, i) => s.at - (failed[i]?.at ?? 0));
    for (const g of spacing) expect(g).toBeGreaterThanOrEqual(REPEAT_MS);
    expect(failed.length).toBeGreaterThanOrEqual(3);
    expect(failed.length).toBeLessThanOrEqual(4);
  });

  it("a start that reports success but leaves services down still backs off (no 30 s restart loop)", async () => {
    const w = world();
    w.running.delete("collector");
    const sup = w.supervisor();
    // The collector exits again right after every start.
    const realAdvance = w.advance.bind(w);
    w.advance = (ms: number) => {
      realAdvance(ms);
      w.running.delete("collector");
    };
    await runFor(w, sup, 30 * 60_000);
    const at = w.actions.map((a) => a.at);
    const gaps = at.slice(1).map((t, i) => t - (at[i] ?? 0));
    expect(gaps.slice(0, 4)).toEqual([30_000, 60_000, 120_000, 300_000]);
  });

  it("devstation up resets the backoff", async () => {
    const w = world();
    w.running.delete("postgres");
    w.composeUpFails = true;
    const sup = w.supervisor();
    await runFor(w, sup, 10 * 60_000);
    w.composeUpFails = false;
    await sup.up();
    expect(w.fullUps).toBe(1);
    expect(sup.status().failures).toBe(0);
  });
});

describe("devstation up and down", () => {
  it("up with colima cleanly stopped starts colima, waits for Docker, then runs the full bring-up", async () => {
    const w = world();
    w.cleanStop();
    const sup = w.supervisor();
    await runFor(w, sup, 2 * 60_000);
    expect(w.actions).toEqual([]);
    await sup.up();
    expect(readWanted(w.stateDir)).toBe("up");
    expect(w.actions.map((a) => a.what)).toEqual(["colima start", "full up"]);
    // `devstation up` is the user asking: starting a cleanly stopped colima is what it is for.
    expect(w.violations.filter((v) => !v.includes("cleanly stopped"))).toEqual([]);
  });

  it("up never starts a running colima", async () => {
    const w = world();
    w.docker = false;
    w.colima = "running";
    const sup = w.supervisor();
    await expect(sup.up()).rejects.toThrow(/colima is running but Docker/);
    expect(w.colimaCalls()).toEqual(["colima status"]);
  });

  it("up with a reused pid waits out the 60 s window, then removes both files and starts colima", async () => {
    const w = world();
    w.crash({ pid: 312, pidAlive: true, pidIdentity: "other" });
    const sup = w.supervisor();
    await expect(sup.up()).rejects.toThrow(/a minute/);
    expect(w.unlinks).toEqual([]);
    w.advance(DOCKER_GRACE_MS);
    await sup.up();
    expect(w.unlinks).toEqual([SOCK, PID]);
    expect(w.actions.map((a) => a.what)).toEqual(["colima start", "full up"]);
  });

  it("up refuses when a live process holds ha.sock", async () => {
    const w = world();
    w.crash({ pid: 99, pidAlive: true, pidIdentity: "lima" });
    const sup = w.supervisor();
    await expect(sup.up()).rejects.toThrow(/99/);
    expect(w.unlinks).toEqual([]);
    expect(w.actions).toEqual([]);
  });

  it("down writes the wanted state first and stops an in-flight recovery before its next step", async () => {
    const w = world();
    w.crash({ pid: 4242 });
    w.colimaStartMs = 10_000;
    const sup = w.supervisor();
    let downDone: Promise<unknown> = Promise.resolve();
    w.onColimaStart = () => {
      downDone = sup.down();
    };
    await runFor(w, sup, DOCKER_GRACE_MS);
    await downDone;
    expect(readWanted(w.stateDir)).toBe("down");
    expect(w.actions.map((a) => a.what)).toEqual(["colima start"]);
    expect(w.downs).toBe(1);
    const after = w.calls.length;
    await runFor(w, sup, 3_600_000);
    expect(w.calls.length).toBe(after);
    expect(sup.status().state).toBe("idle");
  });

  it("overlapping ticks never run two actions at once", async () => {
    const w = world();
    w.running.delete("collector");
    const sup = w.supervisor();
    await Promise.all([sup.tick(), sup.tick(), sup.tick()]);
    expect(w.actions).toHaveLength(1);
    expect(w.maxInFlight).toBe(1);
  });
});

const sink = (): { sent: string[]; logged: string[]; route: (n: Omit<Notification, "id" | "at">, enabled: boolean, wanted: "up" | "down", critical?: boolean) => void } => {
  const sent: string[] = [];
  const logged: string[] = [];
  const log: Logger = { info: (m) => logged.push(m), warn: (m) => logged.push(m), error: (m) => logged.push(m) };
  return {
    sent,
    logged,
    route: (n, enabled, wanted, critical = false) => {
      routeNotification(n, { enabled, wanted, critical, send: (x) => sent.push(x.title), log });
    },
  };
};
const n = (title: string): Omit<Notification, "id" | "at"> => ({ level: "error", title, body: "b", link: null });


describe("notifications: critical ones ignore the setting", () => {
  it("notifications off: stack-down, colima-stopped and restart-failed still go out; others do not", () => {
    const s = sink();
    s.route(n("Collector is down"), false, "up");
    s.route(n("Telemetry store is down"), false, "up");
    s.route(n("colima is stopped; Devstation is down"), false, "up", true);
    s.route(n("Devstation stack restart failed"), false, "up", true);
    s.route(n("Devstation stack is back up"), false, "up", false);
    s.route(n("12 GB free, below 20 GB"), false, "up");
    expect(s.sent).toEqual(["Collector is down", "Telemetry store is down", "colima is stopped; Devstation is down", "Devstation stack restart failed"]);
    expect(s.logged).toContain("notification not sent: notifications are off in Settings");
  });

  it("notifications on: everything goes out", () => {
    const s = sink();
    s.route(n("Devstation stack is back up"), true, "up");
    s.route(n("12 GB free, below 20 GB"), true, "up");
    expect(s.sent).toHaveLength(2);
  });

  it("wanted state down: the health check's down notices are not sent (the stack is down on purpose)", () => {
    const s = sink();
    s.route(n("Collector is down"), true, "down");
    expect(s.sent).toEqual([]);
  });

  it("STACK_DOWN_TITLES are exactly the titles the ingest health check uses", async () => {
    const titles: string[] = [];
    const deps: ModuleDeps = {
      config: defaultConfig(),
      stateDir: tmp(),
      store: new MemoryStore("t"),
      clock: { now: () => new Date() },
      log: quiet,
      notify: (x) => titles.push(x.title),
      emit: () => undefined,
    };
    deps.store.list = () => Promise.reject(new Error("store down"));
    const ingest = createIngestModule(deps, {
      exec: () => Promise.resolve({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" }),
      fetch: () => Promise.reject(new Error("ECONNREFUSED")),
      isPortFree: () => Promise.resolve(true),
    });
    await ingest.health();
    expect(titles.toSorted()).toEqual([...STACK_DOWN_TITLES].toSorted());
  });
});

describe("status channel", () => {
  it("bad states become one overview warning; ok and docker_wait do not", () => {
    const base = { wanted: "up" as const, since: new Date(0).toISOString(), failures: 0, next_action_at: null, last_action: null };
    expect(supervisorWarning({ ...base, state: "ok", detail: "" })).toBeNull();
    expect(supervisorWarning({ ...base, state: "docker_wait", detail: "" })).toBeNull();
    expect(supervisorWarning({ ...base, state: "colima_stopped", detail: COLIMA_STOPPED_BODY })).toMatchObject({ code: "stack_supervisor", level: "error", message: COLIMA_STOPPED_BODY });
    expect(supervisorWarning({ ...base, wanted: "down", state: "idle", detail: "x" })).toMatchObject({ level: "info" });
  });

  it("colima's instance dir follows COLIMA_HOME, else ~/.colima", () => {
    expect(colimaInstanceDir({ COLIMA_HOME: "/c" }, "/h")).toBe("/c/_lima/colima");
    expect(colimaInstanceDir({}, "/h")).toBe("/h/.colima/_lima/colima");
  });
});

// ---------------------------------------------------------------- properties

type Step =
  | { kind: "wait"; ms: number }
  | { kind: "tick2" }
  | { kind: "crash"; pid: number; pidAlive: boolean; pidIdentity: "lima" | "other"; psFails: boolean; lsof: number[] | null }
  | { kind: "cleanStop" }
  | { kind: "dockerBack" }
  | { kind: "containerStops"; service: (typeof SERVICES)[number] }
  | { kind: "wanted"; value: "up" | "down" }
  | { kind: "composeFails"; value: boolean }
  | { kind: "colimaStartFails"; value: boolean };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.integer({ min: 1, max: 12 }).map((k) => k * 10_000) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "tick2" as const }) },
  { weight: 1, arbitrary: fc.record({
      kind: fc.constant("crash" as const),
      pid: fc.integer({ min: 2, max: 5 }),
      pidAlive: fc.boolean(),
      pidIdentity: fc.constantFrom("lima" as const, "other" as const),
      psFails: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, fc.constant(true)),
      lsof: fc.oneof({ weight: 3, arbitrary: fc.constant<number[]>([]) }, fc.subarray([11, 12], { minLength: 1 }), fc.constant(null)) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cleanStop" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "dockerBack" as const }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("containerStops" as const), service: fc.constantFrom(...SERVICES) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("wanted" as const), value: fc.constantFrom("up" as const, "down" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("composeFails" as const), value: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("colimaStartFails" as const), value: fc.boolean() }) },
);

const FORBIDDEN = new Set(["stop", "restart", "kill", "rm", "down", "delete", "prune", "pause", "--force-recreate", "--renew-anon-volumes", "-V", "--remove-orphans", "-f=true", "--force"]);

interface Run {
  w: World;
  sup: StackSupervisor;
  /** One entry per healthy check: how many actions had been taken when it ran (order, not time: model checks can share an instant). */
  okMarks: number[];
}

async function simulate(steps: Step[]): Promise<Run> {
  const w = world();
  const sup = w.supervisor();
  const okMarks: number[] = [];
  const tick = async (): Promise<void> => {
    await sup.tick();
    if (sup.status().state === "ok") okMarks.push(w.actions.length);
  };
  await tick();
  for (const s of steps) {
    switch (s.kind) {
      case "wait": {
        const end = w.now + s.ms;
        while (w.now + CHECK_MS <= end) {
          w.advance(CHECK_MS);
          await tick();
        }
        w.advance(end - w.now);
        break;
      }
      case "tick2":
        await Promise.all([sup.tick(), sup.tick()]);
        if (sup.status().state === "ok") okMarks.push(w.actions.length);
        break;
      case "crash":
        w.crash({ pid: s.pid, pidAlive: s.pidAlive, pidIdentity: s.pidIdentity, psFails: s.psFails, lsof: s.lsof });
        break;
      case "cleanStop":
        w.cleanStop();
        break;
      case "dockerBack":
        if (w.colima === "running") w.docker = true;
        break;
      case "containerStops":
        w.running.delete(s.service);
        break;
      case "wanted":
        writeWanted(w.stateDir, s.value, "test");
        break;
      case "composeFails":
        w.composeUpFails = s.value;
        break;
      case "colimaStartFails":
        w.colimaStartFails = s.value;
        break;
    }
  }
  return { w, sup, okMarks };
}

const stepsArb = fc.array(stepArb, { minLength: 1, maxLength: 40 });

/**
 * The spacing rule. Two consecutive actions with no healthy check between them are at least the
 * backoff apart: 30 s after the 1st action of a streak, 1 min after the 2nd, 2 min after the 3rd,
 * 5 min after every later one. A healthy check (every service running) ends the streak: the next
 * action may come at the next check that sees a failure, with no backoff. Check-to-check spacing
 * is the timer's (30 s, each scheduled after the last finishes), not the backoff's; the model runs
 * checks at the same instant too, so "between" is by order (`okMarks`), not by timestamp.
 */
function expectBackoffSpacing({ w, okMarks }: Run): void {
  // Colima start and the compose start that follows it are one action.
  const starts = w.actions.map((a, i) => ({ ...a, i })).filter((a) => !(a.what !== "colima start" && w.actions[a.i - 1]?.what === "colima start"));
  let streak = 0;
  for (let k = 1; k < starts.length; k++) {
    const prev = starts[k - 1];
    const cur = starts[k];
    if (prev === undefined || cur === undefined) continue;
    // A healthy check ran after action `prev` was taken and before action `cur` was.
    const healthyBetween = okMarks.some((m) => m > prev.i && m <= cur.i);
    streak = healthyBetween ? 0 : streak + 1;
    if (healthyBetween) continue;
    const need = BACKOFF_MS[Math.min(streak - 1, BACKOFF_MS.length - 1)] ?? CHECK_MS;
    expect(cur.at - prev.at).toBeGreaterThanOrEqual(need);
  }
}

describe("properties over random observation and clock sequences", () => {
  it("never issues a stop, restart, kill, rm, down or recreate; colima only `status` and `start`", async () => {
    await fc.assert(
      fc.property(stepsArb, async (steps) => {
        const { w } = await simulate(steps);
        for (const c of w.calls) {
          for (const a of c.argv) expect(FORBIDDEN.has(a)).toBe(false);
          if (c.argv[0] === "colima") expect(["status", "start"]).toContain(c.argv[1]);
          if (c.argv[0] === "colima") expect(c.argv).toHaveLength(2);
        }
        expect(w.violations.filter((v) => v.startsWith("unexpected"))).toEqual([]);
      }),
      { numRuns: 150 },
    );
  });

  it("`colima start` only when colima is not running and not cleanly stopped; ha.pid / ha.sock deleted only when the holder is dead or a verified non-lima process; nothing else ever deleted", async () => {
    await fc.assert(
      fc.property(stepsArb, async (steps) => {
        const { w } = await simulate(steps);
        expect(w.violations.filter((v) => v.startsWith("colima start") || v.startsWith("deletion") || v.startsWith("unlink"))).toEqual([]);
        for (const u of w.unlinks) expect([SOCK, PID]).toContain(u);
      }),
      { numRuns: 150 },
    );
  });

  it("no command at all while the wanted state is down", async () => {
    await fc.assert(
      fc.property(stepsArb, async (steps) => {
        const { w } = await simulate(steps);
        expect(w.violations.filter((v) => v.startsWith("command while wanted is down"))).toEqual([]);
      }),
      { numRuns: 150 },
    );
  });

  it("action spacing respects the backoff (30 s, 1 min, 2 min, 5 min) until a healthy check; at most one command in flight", async () => {
    await fc.assert(
      fc.property(stepsArb, async (steps) => {
        const run = await simulate(steps);
        expectBackoffSpacing(run);
        expect(run.w.maxInFlight).toBeLessThanOrEqual(1);
      }),
      { numRuns: 150 },
    );
  });

  it("counterexample (seed -1593326010): a start, a healthy check, then a new failure acts at once; the backoff resets on the healthy check", async () => {
    // Checks 2 and 3 run at the same instant as check 1 only in the model; the live timer runs them 30 s apart.
    const steps: Step[] = [{ kind: "containerStops", service: "rustfs" }, { kind: "tick2" }, { kind: "tick2" }, { kind: "containerStops", service: "rustfs" }, { kind: "tick2" }, { kind: "wait", ms: 10_000 }];
    const run = await simulate(steps);
    expect(run.w.actions).toEqual([{ at: 0, what: "compose up" }, { at: 0, what: "compose up" }]);
    expect(run.w.sent.map((x) => x.n.title)).toEqual(["Devstation stack is back up"]);
    expect(run.sup.status().failures).toBe(1);
    expect(run.sup.status().next_action_at).toBe(new Date(BACKOFF_MS[0]).toISOString());
    expectBackoffSpacing(run);
    expect(run.w.maxInFlight).toBeLessThanOrEqual(1);
  });

  it("the generator reaches colima restarts, ha.sock removals and failed-start backoff (the properties are not vacuous)", async () => {
    let starts = 0;
    let unlinks = 0;
    let pidRemovals = 0;
    let composeStarts = 0;
    for (const steps of await fc.sample(stepsArb, { numRuns: 200, seed: 1 })) {
      const { w } = await simulate(steps);
      starts += w.actions.filter((a) => a.what === "colima start").length;
      composeStarts += w.actions.filter((a) => a.what === "compose up").length;
      unlinks += w.unlinks.length;
      pidRemovals += w.unlinks.filter((u) => u === PID).length;
    }
    expect(starts).toBeGreaterThan(5);
    expect(unlinks).toBeGreaterThan(5);
    expect(pidRemovals).toBeGreaterThan(0);
    expect(composeStarts).toBeGreaterThan(20);
  });
});

// ---------------------------------------------------------------- daemon and CLI wiring

describe("daemon wiring", () => {
  const daemons: RunningDaemon[] = [];
  afterEach(async () => {
    for (const d of daemons.splice(0)) await d.stop();
  });

  async function daemon(w: World, over: Partial<Modules["ingest"]> = {}): Promise<{ d: RunningDaemon; events: ServerEvent[]; calls: string[] }> {
    const calls: string[] = [];
    const events: ServerEvent[] = [];
    const d = await startDaemon({
      stateDir: w.stateDir,
      port: 0,
      log: quiet,
      jobs: false,
      modules: () => {
        const stubs = stubModules();
        return {
          ...stubs,
          ingest: {
            ...stubs.ingest,
            up: () => {
              calls.push("ingest.up");
              return Promise.resolve(UP);
            },
            down: () => {
              calls.push("ingest.down");
              return Promise.resolve(DOWN);
            },
            ...over,
          },
        };
      },
      stack: { run: true, host: w.host(), colimaDir: COLIMA_DIR },
    });
    daemons.push(d);
    d.events.subscribe((e) => events.push(e));
    return { d, events, calls };
  }

  it("the supervisor's first check runs at start (replacing the one-shot stack up): a stopped container is started", async () => {
    const w = world();
    fs.mkdirSync(path.join(w.stateDir, "compose"), { recursive: true });
    fs.writeFileSync(path.join(w.stateDir, "compose", "compose.yaml"), "services: {}\n");
    w.running.delete("collector");
    await daemon(w);
    await vi.waitFor(() => {
      expect(w.actions.map((a) => a.what)).toEqual(["compose up"]);
    });
  });

  it("POST /api/stack/down writes wanted down and runs ingest.down; the supervisor then does nothing", async () => {
    const w = world();
    const { d, calls } = await daemon(w);
    await vi.waitFor(() => {
      expect(d.stack.status().state).toBe("ok");
    });
    const res = await fetch(`${d.url}/api/stack/down`, { method: "POST", headers: { "content-type": "application/json", "x-devstation-actor": "cli" }, body: "{}" });
    expect(res.status).toBe(200);
    expect(readWanted(w.stateDir)).toBe("down");
    expect(calls).toEqual(["ingest.down"]);
    const before = w.calls.length;
    w.running.clear();
    await d.stack.tick();
    expect(w.calls.length).toBe(before);
    expect(d.stack.status().state).toBe("idle");
  });

  it("POST /api/stack/up writes wanted up and runs the full bring-up", async () => {
    const w = world();
    writeWanted(w.stateDir, "down", "test");
    const { d, calls } = await daemon(w);
    const res = await fetch(`${d.url}/api/stack/up`, { method: "POST", headers: { "content-type": "application/json", "x-devstation-actor": "cli" }, body: "{}" });
    expect(res.status).toBe(200);
    expect(readWanted(w.stateDir)).toBe("up");
    expect(calls).toEqual(["ingest.up"]);
  });

  it("notifications off (the default): the colima-stopped notice still reaches the event stream, and the overview shows it", async () => {
    const w = world();
    w.cleanStop();
    const { d, events } = await daemon(w);
    await vi.waitFor(() => {
      expect(d.stack.status().state).toBe("docker_wait");
    });
    w.advance(DOCKER_GRACE_MS);
    await d.stack.tick();
    const titles = events.flatMap((e) => (e.type === "notification" ? [e.notification.body] : []));
    expect(titles).toEqual([COLIMA_STOPPED_BODY]);
    const o = (await (await fetch(`${d.url}/api/overview`)).json()) as { pipeline: { warnings: { code: string; message: string }[] } };
    expect(o.pipeline.warnings).toContainEqual(expect.objectContaining({ code: "stack_supervisor", message: COLIMA_STOPPED_BODY }));
  });

  it("the health check's Collector-is-down notice goes out with notifications off, but not after devstation down", async () => {
    const w = world();
    let deps: ModuleDeps | null = null;
    const events: ServerEvent[] = [];
    const d = await startDaemon({
      stateDir: w.stateDir,
      port: 0,
      log: quiet,
      jobs: false,
      modules: (x) => {
        deps = x;
        return stubModules();
      },
      stack: { run: false, host: w.host(), colimaDir: COLIMA_DIR },
    });
    daemons.push(d);
    d.events.subscribe((e) => events.push(e));
    const notify = (title: string): void => {
      deps?.notify({ level: "error", title, body: "b", link: null });
    };
    notify("Collector is down");
    notify("Collector's sending queue is growing");
    writeWanted(w.stateDir, "down", "test");
    notify("Telemetry store is down");
    expect(events.flatMap((e) => (e.type === "notification" ? [e.notification.title] : []))).toEqual(["Collector is down"]);
  });
});

function io(stateDir: string, home: string, calls: string[]): CliIo {
  return {
    out: () => undefined,
    err: () => undefined,
    env: { DEVSTATION_HOME: stateDir, HOME: home },
    cwd: stateDir,
    fetch: (input) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      calls.push(url);
      return Promise.resolve(new Response(JSON.stringify(url.endsWith("/api/health") ? { ok: true } : DOWN), { status: 200 }));
    },
    spawnDaemon: () => undefined,
    openUrl: () => undefined,
    exec: (cmd, args) => Promise.resolve({ code: cmd === "launchctl" && args[0] === "print" ? 113 : 0, stdout: cmd === "brew" ? JSON.stringify([{ name: "colima", registered: true }]) : "", stderr: "" }),
  };
}


describe("CLI writes the wanted state", () => {
  it("install sets up (a dry run writes nothing); down sets down before it calls the daemon; up sets up", async () => {
    const state = tmp();
    const home = tmp();
    const calls: string[] = [];
    writeWanted(state, "down", "test");
    expect(await runCli(["install", "--dry-run"], io(state, home, calls))).toBe(0);
    expect(readWanted(state)).toBe("down");
    expect(await runCli(["install"], io(state, home, calls))).toBe(0);
    expect(readWanted(state)).toBe("up");
    expect(await runCli(["down"], io(state, home, calls))).toBe(0);
    expect(readWanted(state)).toBe("down");
    expect(calls.at(-1)).toMatch(/\/api\/stack\/down$/);
    expect(await runCli(["up"], io(state, home, calls))).toBe(0);
    expect(readWanted(state)).toBe("up");
  });
});
