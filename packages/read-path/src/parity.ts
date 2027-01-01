/**
 * Output parity between two backends of a read tool (docs/plans/clickhouse.md section 3): a deep
 * diff with per-field numeric tolerances, and per-tool verdicts. Shadow mode (`backends.ts`) and the
 * parity harness (read-path/test/parity) both use it, so "equal" means the same thing in both.
 */
import type { BackendTool } from "@devstation/contracts";
import { comparableGet } from "./parity-get.ts";

/** A numeric field allowed to differ by `rel` (relative to the larger magnitude) or `abs`. */
export interface Tolerance {
  /** Matched against the path with array indexes dropped: `rows[].cost_usd` → `rows.cost_usd`. */
  path: RegExp;
  rel: number;
  abs: number;
}

export interface Diff {
  /** e.g. `items[3].window.totals.cost_usd`; `` for the root. */
  path: string;
  index: unknown;
  clickhouse: unknown;
}

/**
 * The documented tolerances per tool. Every other field must be equal. Costs: the index keeps cost on
 * a 1e-9 USD grid (Math.round per row, exact integer sums); ClickHouse sums the same nano-dollars, so
 * the measured difference is 0 (STATUS.md M5). The plan's bound, 1e-6 relative, covers the one case
 * where they can part: a row whose cost × 1e9 lands exactly on .5 (floor(x + 0.5) vs Math.round).
 * telemetry_get also normalizes keys, summary stages, same-millisecond order, page cuts and raw
 * records before the diff (`parity-get.ts`).
 */
export const TOLERANCES: Readonly<Record<BackendTool, readonly Tolerance[]>> = {
  token_spend: [{ path: /(^|\.)cost_usd$/, rel: 1e-6, abs: 1e-9 }],
  telemetry_list: [{ path: /(^|\.)cost_usd$/, rel: 1e-6, abs: 1e-9 }],
  telemetry_get: [{ path: /(^|\.|_)cost_usd$/, rel: 1e-6, abs: 1e-9 }],
};

/** The differences between two answers of `tool`, after its documented normalization. */
export function diffAnswers(tool: BackendTool, index: unknown, clickhouse: unknown, max = 50): Diff[] {
  const [a, b] = tool === "telemetry_get" ? comparableGet(index, clickhouse) : [index, clickhouse];
  return diffOutputs(a, b, TOLERANCES[tool], max);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bare = (path: string): string => path.replaceAll(/\[\d+\]/g, "");

function withinTolerance(path: string, a: number, b: number, tolerances: readonly Tolerance[]): boolean {
  const t = tolerances.find((x) => x.path.test(bare(path)));
  if (t === undefined) return false;
  const d = Math.abs(a - b);
  return d <= t.abs || d <= t.rel * Math.max(Math.abs(a), Math.abs(b));
}

/** The differences between `index` and `clickhouse`, at most `max` of them, in document order. */
export function diffOutputs(index: unknown, clickhouse: unknown, tolerances: readonly Tolerance[] = [], max = 50): Diff[] {
  const out: Diff[] = [];
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (out.length >= max) return;
    if (Object.is(a, b)) return;
    if (typeof a === "number" && typeof b === "number") {
      // -0 and 0 are one JSON value.
      if (a === b) return;
      if (!withinTolerance(path, a, b, tolerances)) out.push({ path, index: a, clickhouse: b });
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) out.push({ path: `${path}.length`, index: a.length, clickhouse: b.length });
      for (let i = 0; i < Math.min(a.length, b.length); i++) walk(a[i], b[i], `${path}[${i}]`);
      return;
    }
    if (isObj(a) && isObj(b)) {
      const ka = Object.keys(a);
      const kb = Object.keys(b);
      if (ka.join("\0") !== kb.join("\0")) out.push({ path: `${path}{keys}`, index: ka, clickhouse: kb });
      for (const k of ka) if (k in b) walk(a[k], b[k], path === "" ? k : `${path}.${k}`);
      return;
    }
    out.push({ path, index: a, clickhouse: b });
  };
  walk(index, clickhouse, "");
  return out;
}

export type Verdict = "equal" | "differed" | "unsettled";

/**
 * Records newer than this may be in one store and not yet the other (the indexer runs every 30 s,
 * the collector flushes ClickHouse every 10 s), so a difference they explain is `unsettled`.
 */
export const SETTLE_MS = 10 * 60_000;

interface ListItemLike {
  tool?: unknown;
  session_id?: unknown;
  last_seen_at?: unknown;
}

/** A summary answer's `session.last_seen_at` (ms); null for other answers. */
const lastSeenOf = (o: unknown): number | null => (isObj(o) && isObj(o.session) && typeof o.session.last_seen_at === "string" ? Date.parse(o.session.last_seen_at) : null);

const itemsOf = (o: unknown): ListItemLike[] => (isObj(o) && Array.isArray(o.items) ? o.items.filter(isObj) : []);
const keyOf = (i: ListItemLike): string => `${String(i.tool)}/${String(i.session_id)}`;
const recent = (i: ListItemLike | undefined, horizon: number): boolean => typeof i?.last_seen_at === "string" && Date.parse(i.last_seen_at) >= horizon;

/**
 * Whether two answers agree, and when not, whether the difference is explained by data still arriving:
 * - telemetry_list: every session whose fields differ (matched by tool and id) was seen within
 *   `SETTLE_MS` on either side. A recent session also moves the order and can push a settled one off
 *   the page, so with one, order and presence differences are unsettled too.
 * - token_spend: the window ends within `SETTLE_MS` of now.
 * - telemetry_get: the session's last record (`latestMs`, from the caller; the summary's own
 *   `last_seen_at` on either side) is within `SETTLE_MS` of now.
 */
export function verdict(tool: BackendTool, index: unknown, clickhouse: unknown, nowMs: number, latestMs: number | null = null): { verdict: Verdict; diffs: Diff[] } {
  const diffs = diffAnswers(tool, index, clickhouse);
  if (diffs.length === 0) return { verdict: "equal", diffs };
  const horizon = nowMs - SETTLE_MS;
  if (tool === "telemetry_get") {
    const seen = [latestMs, lastSeenOf(index), lastSeenOf(clickhouse)].filter((x): x is number => x !== null && Number.isFinite(x));
    return { verdict: seen.some((x) => x >= horizon) ? "unsettled" : "differed", diffs };
  }
  if (tool === "token_spend") {
    const to = isObj(index) && typeof index.to === "string" ? Date.parse(index.to) : Number.NaN;
    return { verdict: Number.isNaN(to) || to >= horizon ? "unsettled" : "differed", diffs };
  }
  const a = new Map(itemsOf(index).map((i) => [keyOf(i), i]));
  const b = new Map(itemsOf(clickhouse).map((i) => [keyOf(i), i]));
  let anyRecent = false;
  let onlyOneSide = false;
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(k);
    const y = b.get(k);
    if (x !== undefined && y !== undefined && diffOutputs(x, y, TOLERANCES[tool], 1).length === 0) continue;
    if (recent(x, horizon) || recent(y, horizon)) anyRecent = true;
    // A settled session that differs field by field is a real difference; one on a single page may
    // have been pushed off the other by a recent session.
    else if (x !== undefined && y !== undefined) return { verdict: "differed", diffs };
    else onlyOneSide = true;
  }
  if (onlyOneSide && !anyRecent) return { verdict: "differed", diffs };
  return { verdict: anyRecent ? "unsettled" : "differed", diffs };
}
