/**
 * Output parity between two backends of a read tool (docs/plans/clickhouse.md section 3): a deep
 * diff with per-field numeric tolerances, and per-tool verdicts. Shadow mode (`backends.ts`) and the
 * parity harness (read-path/test/parity) both use it, so "equal" means the same thing in both.
 */
import { INSIGHT_PARTS, INSIGHT_SECTION_KEYS, insightPartOf, insightsBackendTool, type BackendTool, type InsightPart } from "@devstation/contracts";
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
 * records before the diff (`parity-get.ts`); telemetry_search its matches (`normalizeSearch`).
 */
/** agent_insights: every USD field (`cost_usd`, `cost_main_usd`, `cost_p50_usd`, …). */
const INSIGHTS_COST: readonly Tolerance[] = [{ path: /(^|[._])cost(_[a-z0-9]+)?_usd$/, rel: 1e-6, abs: 1e-9 }];

/**
 * agent_outcomes: every USD field (rows' and totals' `cost_usd`, `cost_per_merged_pr_usd`, the window's
 * split); `hours_open` of an open PR counts to `now`, which moves between the two calls of a shadow run
 * (rounded to 0.01 h): one step.
 */
const OUTCOMES_TOLERANCES: readonly Tolerance[] = [
  { path: /(^|[._])cost(_[a-z0-9]+)*_usd$/, rel: 1e-6, abs: 1e-9 },
  { path: /(^|\.)hours_open$/, rel: 0, abs: 0.010_000_1 },
];

export const TOLERANCES: Readonly<Record<BackendTool, readonly Tolerance[]>> = {
  token_spend: [{ path: /(^|\.)cost_usd$/, rel: 1e-6, abs: 1e-9 }],
  telemetry_list: [{ path: /(^|\.)cost_usd$/, rel: 1e-6, abs: 1e-9 }],
  telemetry_get: [{ path: /(^|\.|_)cost_usd$/, rel: 1e-6, abs: 1e-9 }],
  telemetry_search: [],
  agent_outcomes: OUTCOMES_TOLERANCES,
  ...(Object.fromEntries(INSIGHT_PARTS.map((p) => [insightsBackendTool(p), INSIGHTS_COST])) as Record<`agent_insights.${InsightPart}`, readonly Tolerance[]>),
};

/** The differences between two answers of `tool`, after its documented normalization (shadow mode and the harness). */
export function diffAnswers(tool: BackendTool, index: unknown, clickhouse: unknown, max = 50): Diff[] {
  const part = insightPartOf(tool);
  const [a, b] =
    part !== null ? [insightsPart(part, index), insightsPart(part, clickhouse)]
    : tool === "telemetry_get" ? comparableGet(index, clickhouse)
    : tool === "telemetry_search" ? [normalizeSearch(index), normalizeSearch(clickhouse)]
    : [index, clickhouse];
  return diffOutputs(a, b, TOLERANCES[tool], max);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------- agent_insights

const withoutKey = (o: Record<string, unknown>, k: string): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
const pickKeys = (o: unknown, keys: readonly string[]): unknown => (isObj(o) ? Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]])) : o);

/**
 * The slice of an agent_insights answer one part owns (shadow compares each part on its own): `core`
 * is the answer without any insights (rows, overall counts, totals, turns, paging); a section is its
 * insights keys, overall and per row (rows by key). An error answer is compared whole.
 */
export function insightsPart(part: InsightPart, o: unknown): unknown {
  if (!isObj(o) || !isObj(o.overall) || !Array.isArray(o.rows)) return o;
  const rows: unknown[] = o.rows;
  if (part === "core") return { ...o, overall: withoutKey(o.overall, "insights"), rows: rows.map((r) => (isObj(r) ? withoutKey(r, "insights") : r)) };
  const keys = INSIGHT_SECTION_KEYS[part];
  return {
    overall: pickKeys(o.overall.insights, keys),
    rows: rows.map((r) => (isObj(r) ? { key: r.key, ...(isObj(r.insights) ? { insights: pickKeys(r.insights, keys) } : {}) } : r)),
  };
}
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

// ---------------------------------------------------------------- telemetry_search

/** A match's attribute value as text, the form ClickHouse stores (search-match.ts attrText), deep. */
function asText(v: unknown): unknown {
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(asText);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, asText(x)]));
  return v;
}

/** `agent/<tool>/<signal>/`: the part of a `source_key` both backends know (ClickHouse gives the hour prefix, D4). */
const sourceArea = (k: unknown): unknown => (typeof k === "string" ? k.split("/").slice(0, 3).join("/") + "/" : k);

/**
 * A telemetry_search answer in the form both backends agree on (the documented tolerances):
 * - matches as a set: sorted by time, newest first, then by content (the index returns them in raw
 *   object order, ClickHouse by Timestamp and rec_hash; same-nanosecond ties fall either way);
 * - attribute values as text (ClickHouse keeps every attribute value as a string);
 * - `source_key` (verbose) cut to its `agent/<tool>/<signal>/` area;
 * - `scanned_objects` dropped (ClickHouse reads no objects).
 */
export function normalizeSearch(o: unknown): unknown {
  if (!isObj(o) || !Array.isArray(o.matches)) return o;
  const matches = o.matches.map((m: unknown) =>
    isObj(m) ? { ...m, ...("source_key" in m ? { source_key: sourceArea(m.source_key) } : {}), ...("attributes" in m ? { attributes: asText(m.attributes) } : {}) } : m,
  );
  const keyed = matches.map((m) => ({ m, at: isObj(m) && typeof m.at === "string" ? m.at : "", json: JSON.stringify(m) }));
  keyed.sort((a, b) => (a.at > b.at ? -1 : a.at < b.at ? 1 : a.json < b.json ? -1 : a.json > b.json ? 1 : 0));
  const rest = Object.fromEntries(Object.entries(o).filter(([k]) => k !== "scanned_objects"));
  return { ...rest, matches: keyed.map((k) => k.m) };
}

/** Answers that are one page of several: shadow mode does not compare them (see `ToolParity.skipped_paged`). */
export function pagedAnswer(tool: BackendTool, answer: unknown): boolean {
  return tool === "telemetry_search" && isObj(answer) && answer.next_cursor !== null && answer.next_cursor !== undefined;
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
 * - agent_insights (each part): the same; and for core, a difference only in `overall.turns` (a turn
 *   that started in the window is costed whole, and may still be running).
 * - telemetry_get: the session's last record (`latestMs`, from the caller; the summary's own
 *   `last_seen_at` on either side) is within `SETTLE_MS` of now.
 * - telemetry_search: every match found on one side only (after normalizing) is newer than `SETTLE_MS`.
 * - agent_outcomes: the window ends within `SETTLE_MS`, or a session behind the answer (linked, or
 *   overlapping the window: `latestMs`, from the caller) was seen within it (a PR row costs its linked
 *   sessions' whole lives, so an active session moves the costs of any window).
 */
export function verdict(tool: BackendTool, index: unknown, clickhouse: unknown, nowMs: number, latestMs: number | null = null): { verdict: Verdict; diffs: Diff[] } {
  const diffs = diffAnswers(tool, index, clickhouse);
  if (diffs.length === 0) return { verdict: "equal", diffs };
  const horizon = nowMs - SETTLE_MS;
  if (tool === "telemetry_get") {
    const seen = [latestMs, lastSeenOf(index), lastSeenOf(clickhouse)].filter((x): x is number => x !== null && Number.isFinite(x));
    return { verdict: seen.some((x) => x >= horizon) ? "unsettled" : "differed", diffs };
  }
  if (tool === "telemetry_search") return { verdict: searchSettled(index, clickhouse, horizon) ? "differed" : "unsettled", diffs };
  if (insightPartOf(tool) !== null) {
    // Turn costs are whole turns: a turn that started in the window may still be running.
    const to = isObj(index) && typeof index.to === "string" ? Date.parse(index.to) : Number.NaN;
    const turnsOnly = insightPartOf(tool) === "core" && diffs.every((d) => d.path.startsWith("overall.turns."));
    return { verdict: Number.isNaN(to) || to >= horizon || turnsOnly ? "unsettled" : "differed", diffs };
  }
  if (tool === "agent_outcomes") {
    const to = isObj(index) && typeof index.to === "string" ? Date.parse(index.to) : Number.NaN;
    return { verdict: Number.isNaN(to) || to >= horizon || (latestMs !== null && latestMs >= horizon) ? "unsettled" : "differed", diffs };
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

/** A search answer's normalized matches by their JSON, with their time. */
function matchSet(o: unknown): Map<string, string> {
  const n = normalizeSearch(o);
  const ms = isObj(n) && Array.isArray(n.matches) ? n.matches : [];
  return new Map(ms.map((m: unknown) => [JSON.stringify(m), isObj(m) && typeof m.at === "string" ? m.at : ""]));
}

/** Whether the two search answers differ in a match older than the horizon (a settled difference). */
function searchSettled(index: unknown, clickhouse: unknown, horizon: number): boolean {
  const a = matchSet(index);
  const b = matchSet(clickhouse);
  const oneSided = [...[...a].filter(([k]) => !b.has(k)), ...[...b].filter(([k]) => !a.has(k))];
  // Equal match sets that still differ (a flag, the window): settled.
  if (oneSided.length === 0) return true;
  return oneSided.some(([, at]) => !(Date.parse(at) >= horizon));
}
