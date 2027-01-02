/**
 * Per-tool backend routing (docs/plans/clickhouse.md section 3, `read_path.backend.<tool>`, read live):
 * - `index`: the index answers. Also what every tool does while `clickhouse.enabled` is off.
 * - `clickhouse`: ClickHouse answers. When it fails or times out, the index answers instead (counted
 *   as a fallback), and ClickHouse is skipped for `UNHEALTHY_MS`.
 * - `shadow`: the index answers, unchanged and unslowed: the ClickHouse query starts only after the
 *   answer is ready, runs in the background, at most one per tool at a time (busy: skipped), time-boxed,
 *   never while ClickHouse is marked unhealthy, and every error it raises is caught and counted. The
 *   two answers are compared (`parity.ts`); a difference goes to `parity.log`.
 *
 * An input's own error (unknown session, bad cursor: `NotFoundError`, `BadRequestError`, `ZodError`)
 * is the backend's answer, not a failure: rethrown as it is when ClickHouse serves, and compared
 * (as an error) in shadow mode.
 *
 * `runOn` answers a call from the backend a cursor names, whatever the flag (telemetry_get's timeline
 * and raw cursors and telemetry_search's cursors can be read only by the backend that issued them): no
 * shadow run, counted as `skipped_cursor` unless the flag already picks that backend. A shadow run
 * skips a telemetry_search first page with more to follow (`skipped_paged`): the backends cut pages
 * at different places, so only whole answers compare.
 *
 * `runClickHouse` serves a call only ClickHouse can answer (M9), whatever the flags, with no fallback.
 *
 * `runParts` routes a call whose answer is cut into parts with a flag each (agent_insights: core and
 * its sections, `read_path.backend.agent_insights.<part>`, M8): ClickHouse serves only when every part
 * the call needs is on `clickhouse`; otherwise the index answers and, when any part is on `shadow` or
 * `clickhouse`, one background ClickHouse run is compared part by part (each part counted on its own).
 *
 * `status()` is what `doctor` shows: per tool (and per part), the backend and the shadow counters and timings.
 */
import fs from "node:fs";
import path from "node:path";
import { BACKEND_TOOLS, BadRequestError, NotFoundError, configuredBackend, type BackendTool, type DevstationConfig, type Logger, type ParityStatus, type ReadBackend, type Timing, type ToolParity } from "@devstation/contracts";
import { z } from "zod";
import { pagedAnswer, verdict, type Diff, type Verdict } from "./parity.ts";

/** A shadow query is abandoned after this long. */
export const SHADOW_TIMEOUT_MS = 5_000;
/** A ClickHouse answer (backend `clickhouse`) is abandoned for the index's after this long. */
export const SERVE_TIMEOUT_MS = 15_000;
/** After a ClickHouse failure, neither shadow nor serve asks it again for this long. */
export const UNHEALTHY_MS = 60_000;
/** `parity.log` rolls over to `parity.log.1` at this size, so both stay under 10 MB together. */
export const PARITY_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Diffs written per parity.log entry. */
const LOG_DIFFS = 20;
/** Timing samples kept per tool and side. */
const SAMPLES = 200;

export interface BackendsDeps {
  config: DevstationConfig;
  log: Logger;
  /** Null: no ClickHouse backend (tests of the index alone, the stdio server). */
  available: boolean;
  /** `<state dir>/parity.log`; null: no log file. */
  parityLog: string | null;
  now?: () => number;
  shadowTimeoutMs?: number;
  serveTimeoutMs?: number;
  parityLogMaxBytes?: number;
}

class Samples {
  private readonly xs: number[] = [];
  add(ms: number): void {
    this.xs.push(ms);
    if (this.xs.length > SAMPLES) this.xs.shift();
  }
  timing(): Timing {
    if (this.xs.length === 0) return { n: 0, p50_ms: null, max_ms: null };
    const s = this.xs.toSorted((a, b) => a - b);
    return { n: s.length, p50_ms: s[Math.floor((s.length - 1) / 2)] ?? null, max_ms: s.at(-1) ?? null };
  }
}

interface Counters {
  compared: number;
  equal: number;
  differed: number;
  unsettled: number;
  failed: number;
  timed_out: number;
  skipped_busy: number;
  skipped_unhealthy: number;
  skipped_cursor: number;
  skipped_paged: number;
  fallbacks: number;
  last_differed_at: string | null;
  last_differed_paths: string[];
  last_error: string | null;
  index: Samples;
  clickhouse: Samples;
  busy: boolean;
}

const fresh = (): Counters => ({
  compared: 0,
  equal: 0,
  differed: 0,
  unsettled: 0,
  failed: 0,
  timed_out: 0,
  skipped_busy: 0,
  skipped_unhealthy: 0,
  skipped_cursor: 0,
  skipped_paged: 0,
  fallbacks: 0,
  last_differed_at: null,
  last_differed_paths: [],
  last_error: null,
  index: new Samples(),
  clickhouse: new Samples(),
  busy: false,
});

class Timeout extends Error {}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

export type ChRun<I, O> = (input: I, signal: AbortSignal) => Promise<O>;

/** An error that answers the input (unknown id, bad cursor), not a failure of the backend. */
export function inputError(err: unknown): boolean {
  return err instanceof NotFoundError || err instanceof BadRequestError || err instanceof z.ZodError;
}

export interface RunOptions<I> {
  /**
   * Shadow verdicts: the time (epoch ms) of the newest record behind the answer (telemetry_get: the
   * session's last record), read only when the answers differ; a difference is unsettled when it is
   * within SETTLE_MS of now.
   */
  latest?: (input: I) => Promise<number | null>;
}

export class ReadBackends {
  private readonly d: BackendsDeps;
  private readonly now: () => number;
  private readonly counters = new Map<BackendTool, Counters>(BACKEND_TOOLS.map((t) => [t, fresh()]));
  private unhealthyUntil = 0;
  /** Background shadow runs (tests await them). */
  private readonly pending = new Set<Promise<void>>();

  constructor(d: BackendsDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
  }

  /** The backend in effect for `tool`. */
  backendOf(tool: BackendTool): ReadBackend {
    if (!this.d.available || !this.d.config.clickhouse.enabled) return "index";
    return configuredBackend(this.d.config, tool);
  }

  private c(tool: BackendTool): Counters {
    const c = this.counters.get(tool);
    if (c === undefined) throw new Error(`unknown backend tool ${tool}`);
    return c;
  }

  /** `index(input)` or `clickhouse(input)` as the tool's backend says (see the module comment). */
  async run<I, O>(tool: BackendTool, input: I, index: (input: I) => Promise<O>, clickhouse: ChRun<I, O>, opts: RunOptions<I> = {}): Promise<O> {
    const backend = this.backendOf(tool);
    if (backend === "index") return index(input);
    const c = this.c(tool);
    if (backend === "clickhouse") {
      if (this.now() < this.unhealthyUntil) {
        c.fallbacks += 1;
        return index(input);
      }
      try {
        return await this.timed([c], (signal) => clickhouse(input, signal), this.d.serveTimeoutMs ?? SERVE_TIMEOUT_MS);
      } catch (err) {
        if (inputError(err)) throw err;
        this.failure([c], tool, err);
        c.fallbacks += 1;
        return index(input);
      }
    }
    const started = this.now();
    const answer = await index(input);
    c.index.add(this.now() - started);
    this.shadow(tool, c, input, answer, clickhouse, opts);
    return answer;
  }

  /**
   * A tool cut over by part (`agent_insights`: core and each section, `INSIGHT_PARTS`); `parts` are
   * the ones this call needs. ClickHouse serves the call only when every part is on `clickhouse`
   * (falling back to the index as `run` does). Otherwise the index answers, and when some part is on
   * `shadow` or `clickhouse`, ClickHouse runs in the background as in shadow mode and each such part
   * is compared on its own slice of the answer (`diffAnswers(part, …)`), counted under that part.
   * Failures, timeouts, skips, fallbacks and timings are counted under every part involved.
   */
  async runParts<I, O>(parts: readonly BackendTool[], input: I, index: (input: I) => Promise<O>, clickhouse: ChRun<I, O>): Promise<O> {
    const involved = parts.filter((p) => this.backendOf(p) !== "index");
    if (involved.length === 0) return index(input);
    const cs = involved.map((p) => this.c(p));
    if (involved.length === parts.length && involved.every((p) => this.backendOf(p) === "clickhouse")) {
      const fallback = (): Promise<O> => {
        for (const c of cs) c.fallbacks += 1;
        return index(input);
      };
      if (this.now() < this.unhealthyUntil) return fallback();
      try {
        return await this.timed(cs, (signal) => clickhouse(input, signal), this.d.serveTimeoutMs ?? SERVE_TIMEOUT_MS);
      } catch (err) {
        if (inputError(err)) throw err;
        this.failure(cs, involved.join(", "), err);
        return fallback();
      }
    }
    const started = this.now();
    const answer = await index(input);
    for (const c of cs) c.index.add(this.now() - started);
    this.shadowParts(involved, cs, input, answer, clickhouse);
    return answer;
  }

  /** `shadow` for a call compared part by part (see `runParts`). */
  private shadowParts<I, O>(parts: readonly BackendTool[], cs: readonly Counters[], input: I, answer: O, clickhouse: ChRun<I, O>): void {
    const skip = (k: "skipped_busy" | "skipped_unhealthy"): void => {
      for (const c of cs) c[k] += 1;
    };
    if (cs.some((c) => c.busy)) {
      skip("skipped_busy");
      return;
    }
    if (this.now() < this.unhealthyUntil) {
      skip("skipped_unhealthy");
      return;
    }
    for (const c of cs) c.busy = true;
    const run = (async () => {
      try {
        const other = await this.timed(cs, (signal) => clickhouse(input, signal), this.d.shadowTimeoutMs ?? SHADOW_TIMEOUT_MS).catch((err: unknown) => {
          if (inputError(err)) return { error: errorText(err) };
          throw err;
        });
        parts.forEach((part, i) => {
          const c = cs[i];
          if (c === undefined) return;
          const v = verdict(part, answer, other, this.now());
          c.compared += 1;
          if (v.verdict === "equal") c.equal += 1;
          else this.record(part, c, v.verdict, input, v.diffs);
        });
      } catch (err) {
        this.failure(cs, parts.join(", "), err);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        for (const c of cs) c.busy = false;
        this.pending.delete(run);
      });
    this.pending.add(run);
  }

  /**
   * The answer of `serve`, the backend that issued the input's cursor, whatever the flag. ClickHouse
   * off, failing or timing out: `unavailable(why)` is thrown (the index cannot continue its cursor).
   */
  async runOn<I, O>(tool: BackendTool, serve: "index" | "clickhouse", input: I, index: (input: I) => Promise<O>, clickhouse: ChRun<I, O>, unavailable: (why: string) => Error): Promise<O> {
    const c = this.c(tool);
    const flag = this.backendOf(tool);
    if (serve === "index") {
      if (flag !== "index") c.skipped_cursor += 1;
      return index(input);
    }
    if (flag !== "clickhouse") c.skipped_cursor += 1;
    if (!this.d.available || !this.d.config.clickhouse.enabled) throw unavailable(this.d.available ? "clickhouse.enabled is false in config.json" : "no ClickHouse backend in this server");
    try {
      return await this.timed([c], (signal) => clickhouse(input, signal), this.d.serveTimeoutMs ?? SERVE_TIMEOUT_MS);
    } catch (err) {
      if (inputError(err)) throw err;
      this.failure([c], tool, err);
      throw unavailable(c.last_error ?? "failed");
    }
  }

  /**
   * A call only ClickHouse can answer (M9: agent_insights' ClickHouse-only sections, telemetry_get
   * view=subagents), whatever the flags: timed and counted under `parts` (failures too), no shadow
   * run, no index fallback. ClickHouse off, failing or timing out: `unavailable(why)` is thrown.
   */
  async runClickHouse<I, O>(parts: readonly BackendTool[], input: I, clickhouse: ChRun<I, O>, unavailable: (why: string) => Error): Promise<O> {
    if (!this.d.available || !this.d.config.clickhouse.enabled) throw unavailable(this.d.available ? "clickhouse.enabled is false in config.json" : "no ClickHouse backend in this server");
    const cs = parts.map((p) => this.c(p));
    try {
      return await this.timed(cs, (signal) => clickhouse(input, signal), this.d.serveTimeoutMs ?? SERVE_TIMEOUT_MS);
    } catch (err) {
      if (inputError(err)) throw err;
      this.failure(cs, parts.join(", "), err);
      throw unavailable(cs[0]?.last_error ?? errorText(err));
    }
  }

  /** Starts the background comparison; never throws, never awaited by the caller. */
  private shadow<I, O>(tool: BackendTool, c: Counters, input: I, answer: O, clickhouse: ChRun<I, O>, opts: RunOptions<I>): void {
    // A first page with more to follow: the other backend cuts its pages elsewhere (telemetry_search).
    if (pagedAnswer(tool, answer)) {
      c.skipped_paged += 1;
      return;
    }
    if (c.busy) {
      c.skipped_busy += 1;
      return;
    }
    if (this.now() < this.unhealthyUntil) {
      c.skipped_unhealthy += 1;
      return;
    }
    c.busy = true;
    const run = (async () => {
      try {
        // An input error is ClickHouse's answer: compared, it differs from the index's.
        const other = await this.timed([c], (signal) => clickhouse(input, signal), this.d.shadowTimeoutMs ?? SHADOW_TIMEOUT_MS).catch((err: unknown) => {
          if (inputError(err)) return { error: errorText(err) };
          throw err;
        });
        let v = verdict(tool, answer, other, this.now());
        if (v.verdict !== "equal" && opts.latest !== undefined) v = verdict(tool, answer, other, this.now(), await opts.latest(input).catch(() => null));
        c.compared += 1;
        if (v.verdict === "equal") c.equal += 1;
        else this.record(tool, c, v.verdict, input, v.diffs);
      } catch (err) {
        this.failure([c], tool, err);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        c.busy = false;
        this.pending.delete(run);
      });
    this.pending.add(run);
  }

  private async timed<O>(cs: readonly Counters[], f: (signal: AbortSignal) => Promise<O>, ms: number): Promise<O> {
    const ac = new AbortController();
    const started = this.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort(new Timeout(`ClickHouse did not answer within ${ms} ms`));
        reject(new Timeout(`ClickHouse did not answer within ${ms} ms`));
      }, ms);
    });
    try {
      const out = await Promise.race([f(ac.signal), timeout]);
      for (const c of cs) c.clickhouse.add(this.now() - started);
      return out;
    } finally {
      clearTimeout(timer);
    }
  }

  private failure(cs: readonly Counters[], tool: string, err: unknown): void {
    for (const c of cs) {
      if (err instanceof Timeout) c.timed_out += 1;
      else c.failed += 1;
      c.last_error = errorText(err);
    }
    this.unhealthyUntil = this.now() + UNHEALTHY_MS;
    this.d.log.warn("read path: ClickHouse backend failed", { tool, error: errorText(err) });
  }

  private record(tool: BackendTool, c: Counters, v: Exclude<Verdict, "equal">, input: unknown, diffs: readonly Diff[]): void {
    const at = new Date(this.now()).toISOString();
    if (v === "differed") {
      c.differed += 1;
      c.last_differed_at = at;
      c.last_differed_paths = [...new Set(diffs.map((x) => x.path.replaceAll(/\[\d+\]/g, "")))].slice(0, 5);
      this.d.log.warn("read path: shadow answers differ", { tool, diffs: diffs.length, paths: c.last_differed_paths });
    } else c.unsettled += 1;
    this.appendLog({ at, tool, verdict: v, input, diffs: diffs.slice(0, LOG_DIFFS), diff_count: diffs.length });
  }

  private appendLog(entry: Record<string, unknown>): void {
    const file = this.d.parityLog;
    if (file === null) return;
    try {
      const line = `${JSON.stringify(entry)}\n`;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (size > 0 && size + Buffer.byteLength(line) > (this.d.parityLogMaxBytes ?? PARITY_LOG_MAX_BYTES)) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, line);
    } catch (err) {
      this.d.log.warn("read path: cannot write parity.log", { error: errorText(err) });
    }
  }

  /** Resolves when every background shadow run started so far has finished (tests). */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all(this.pending);
  }

  status(): ParityStatus {
    return {
      clickhouse_enabled: this.d.config.clickhouse.enabled,
      parity_log: this.d.parityLog,
      tools: BACKEND_TOOLS.map((tool) => {
        const c = this.c(tool);
        return {
          tool,
          backend: this.backendOf(tool),
          configured: configuredBackend(this.d.config, tool),
          compared: c.compared,
          equal: c.equal,
          differed: c.differed,
          unsettled: c.unsettled,
          failed: c.failed,
          timed_out: c.timed_out,
          skipped_busy: c.skipped_busy,
          skipped_unhealthy: c.skipped_unhealthy,
          skipped_cursor: c.skipped_cursor,
          skipped_paged: c.skipped_paged,
          fallbacks: c.fallbacks,
          last_differed_at: c.last_differed_at,
          last_differed_paths: c.last_differed_paths,
          last_error: c.last_error,
          index: c.index.timing(),
          clickhouse: c.clickhouse.timing(),
        };
      }),
    };
  }
}

export interface BackendsCheck {
  name: string;
  ok: boolean;
  skipped: boolean;
  detail: string;
  fix: string | null;
}

const ms = (t: Timing): string => (t.p50_ms === null ? "-" : `${t.p50_ms} ms`);

const line = (t: ToolParity): string =>
  `${t.tool} ${t.backend}: ${t.compared} compared, ${t.equal} equal, ${t.unsettled} unsettled, ${t.differed} differed` +
  `${t.failed + t.timed_out > 0 ? `, ${t.failed} failed, ${t.timed_out} timed out` : ""}${t.fallbacks > 0 ? `, ${t.fallbacks} index fallbacks` : ""}` +
  (t.skipped_cursor > 0 ? `, ${t.skipped_cursor} cursor calls not compared` : "") +
  (t.skipped_paged > 0 ? `, ${t.skipped_paged} paged (not compared)` : "") +
  `; p50 index ${ms(t.index)}, clickhouse ${ms(t.clickhouse)}${t.last_differed_paths.length > 0 ? `; last difference ${t.last_differed_at ?? ""} at ${t.last_differed_paths.join(", ")}` : ""}` +
  (t.last_error === null ? "" : `; last error: ${t.last_error}`);

/**
 * `doctor`'s `read_backends` check: skipped while every tool reads the index; otherwise one line per
 * tool (backend, compared/equal/unsettled/differed, failures, p50 of each side). Fails on a settled
 * difference or a ClickHouse failure (the index answered instead).
 */
export function backendsCheck(s: ParityStatus): BackendsCheck {
  const active = s.tools.filter((t) => t.backend !== "index");
  if (active.length === 0) {
    const why = s.clickhouse_enabled ? "every tool reads the index (read_path.backend)" : "every tool reads the index (clickhouse.enabled is false in config.json)";
    return { name: "read_backends", ok: true, skipped: true, detail: why, fix: null };
  }
  const differed = active.filter((t) => t.differed > 0);
  const failing = active.filter((t) => t.failed + t.timed_out + t.fallbacks > 0);
  const fix =
    differed.length > 0 ? `see ${s.parity_log ?? "parity.log"}; until it is explained, keep ${differed.map((t) => `read_path.backend.${t.tool}`).join(" and ")} on index or shadow`
    : failing.length > 0 ? "check the clickhouse checks above (the index answered meanwhile)"
    : null;
  return { name: "read_backends", ok: differed.length === 0 && failing.length === 0, skipped: false, detail: active.map(line).join(" | "), fix };
}
