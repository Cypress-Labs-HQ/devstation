/**
 * `telemetry_get` answers of the index and ClickHouse made comparable (docs/plans/clickhouse.md section
 * 3, tolerance table; M6). What may differ, and how each is normalized before the exact diff:
 *
 * - Object keys (summary `raw_keys`, timeline `source_key`, raw `key`): ClickHouse never sees the S3
 *   key and gives the hour locator `agent/<tool>/<signal>/YYYY/MM/DD/HH/` of the record's hour (a span's
 *   end, when it was exported; ch-records.ts `locatorMs`); the index's key carries the collector's write hour. Two keys match when tool and signal agree and their hours
 *   are at most `LOCATOR_SLACK_MS` apart. `raw_keys_total` and `raw_keys_truncated` count objects on
 *   one side and hours on the other, so they are not compared; a truncated list is compared by its
 *   first key.
 * - Summary stages: the summary drops raw keys, then turns, then lists to fit the cap, and ClickHouse's
 *   shorter keys can fit a fuller stage. Both sides are compared at the leaner of the two stages.
 * - Order: records of the same millisecond may come in another order (the index orders them by object
 *   key and position, ClickHouse by nanosecond time and record hash), so each run of equal times is
 *   compared as a set.
 * - Pages: the cap cuts a page after a different record when the entries differ in size (keys), so a
 *   page is compared on the records both sides returned, less the last millisecond run when either
 *   side has more; the shorter page must say there is more. Cursors are each backend's own and are
 *   not compared (timeline, raw).
 * - Raw records: ClickHouse keeps what the exporter stores (`ch-records.ts`), so both records are
 *   compared as that projection: attribute values as text, the record time after the time fix, ids in
 *   lowercase hex without all-zero ids, a repeated attribute key once with its last value in the exporter's (Go-sorted) order; `observedTimeUnixNano`, `eventName`, dropped counts and span
 *   flags left out. Resource attributes are compared as text too.
 * - Turns: exact (both backends run the same turn and prompt code over the same records, so the Codex
 *   prompt is found within `PROMPT_SLACK_MS` of the turn start on both); offsets are shared cursors.
 * - Subagent fields (M9): ClickHouse's turns carry `subagent_cost_usd` and `subagent_runs` (summary
 *   top turns, turns view), the index's do not; they are left out, and since they take bytes, a turns
 *   page is compared on the turns both sides returned when ClickHouse's is the shorter and says there
 *   is more (the summary's stages already compare at the leaner one).
 */
import { AGENT_IDENTITY_ATTRS, anyValueToJs, eventTimestampNanos, EVENT_TIMESTAMP_ATTR, goSortFunc, type PartialInsights } from "@devstation/contracts";
import { leanInsights } from "./session-views.ts";

/** How far apart the hours of two keys of the same record may be (the collector's write hour is ±1 h off the record's hour). */
export const LOCATOR_SLACK_MS = 3_600_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

const LOCATOR = /^agent\/(claude-code|codex)\/(logs|traces|metrics)\/(\d{4})\/(\d{2})\/(\d{2})\/(\d{2})\//;

/** A key's tool, signal and hour (epoch ms); null when it is no agent key or locator. */
export function locatorOf(key: string): { kind: string; hour: number } | null {
  const m = LOCATOR.exec(key);
  if (m === null) return null;
  const [, tool, signal, y, mo, d, h] = m;
  return { kind: `${tool ?? ""}/${signal ?? ""}`, hour: Date.parse(`${y ?? ""}-${mo ?? ""}-${d ?? ""}T${h ?? ""}:00:00Z`) };
}

/** Whether two keys name the same tool and signal within `LOCATOR_SLACK_MS`. */
export function sameLocator(a: unknown, b: unknown): boolean {
  const x = typeof a === "string" ? locatorOf(a) : null;
  const y = typeof b === "string" ? locatorOf(b) : null;
  return x !== null && y !== null && x.kind === y.kind && Math.abs(x.hour - y.hour) <= LOCATOR_SLACK_MS;
}

/** A key without its hour and file: what both backends' keys of one record share exactly. */
const keyClass = (key: unknown): string => (typeof key === "string" ? (locatorOf(key)?.kind ?? key) : "");

// ---------------------------------------------------------------- summary

interface SessionLike extends Obj {
  raw_keys: unknown[];
  raw_keys_total: number;
  raw_keys_truncated: boolean;
  turns: Obj & { top: unknown[] };
  by_model: Obj;
  insights: PartialInsights;
}

function sessionLike(v: unknown): SessionLike | null {
  if (!isObj(v) || !Array.isArray(v.raw_keys) || typeof v.raw_keys_total !== "number" || !isObj(v.turns) || !Array.isArray(v.turns.top) || !isObj(v.by_model) || !isObj(v.insights)) return null;
  return v as SessionLike;
}

/** The summary stage an answer is at (0 full ... 3 leanest), read from what it left out. */
function stageOf(s: SessionLike): number {
  if (!(s.raw_keys.length === 0 && s.raw_keys_total > 0)) return 0;
  if (s.turns.top.length > 0) return 1;
  return Object.keys(s.by_model).length > 0 ? 2 : 3;
}

function atStage(s: SessionLike, stage: number): SessionLike {
  let out: SessionLike = s;
  if (stage >= 1) out = { ...out, raw_keys: [], raw_keys_truncated: out.raw_keys_total > 0 };
  if (stage >= 2) out = { ...out, turns: { ...out.turns, top: [] } };
  if (stage >= 3) out = { ...out, by_model: {}, insights: leanInsights(out.insights) };
  return out;
}

function keysMatch(a: readonly unknown[], b: readonly unknown[], truncated: boolean): boolean {
  if (truncated) return sameLocator(a[0], b[0]);
  return a.every((x) => b.some((y) => sameLocator(x, y))) && b.every((y) => a.some((x) => sameLocator(x, y)));
}

const SUBAGENT_FIELDS = new Set(["subagent_cost_usd", "subagent_runs"]);
const withoutSubagents = (v: unknown): unknown => (isObj(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => !SUBAGENT_FIELDS.has(k))) : v);

/** A turns page without the subagent fields, the index's cut to ClickHouse's shorter page (see the module comment). */
function comparableTurns(a: Obj, b: Obj): [Obj, Obj] {
  const x = arr(a.turns);
  const y = arr(b.turns).map(withoutSubagents);
  if (y.length < x.length && b.next_cursor !== null) return [{ ...a, turns: x.slice(0, y.length), next_cursor: b.next_cursor }, { ...b, turns: y }];
  return [a, { ...b, turns: y }];
}

function comparableSummary(a: Obj, b0: Obj): [Obj, Obj] {
  const b = isObj(b0.session) && isObj(b0.session.turns) ? { ...b0, session: { ...b0.session, turns: { ...b0.session.turns, top: arr(b0.session.turns.top).map(withoutSubagents) } } } : b0;
  const sa = sessionLike(a.session);
  const sb = sessionLike(b.session);
  if (sa === null || sb === null) return [a, b];
  const stage = Math.max(stageOf(sa), stageOf(sb));
  let x = atStage(sa, stage);
  const y = atStage(sb, stage);
  if (keysMatch(x.raw_keys, y.raw_keys, x.raw_keys_truncated || y.raw_keys_truncated)) x = { ...x, raw_keys: y.raw_keys };
  x = { ...x, raw_keys_total: y.raw_keys_total, raw_keys_truncated: y.raw_keys_truncated };
  return [{ ...a, session: x }, { ...b, session: y }];
}

// ---------------------------------------------------------------- raw record projection

/** An attribute value as the exporter's text (pdata `AsString`) for the values agents send. */
export function valueText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Object.is(v, -0) ? "-0" : String(v);
  return jsonText(v);
}

/** JSON as Go marshals a decoded value: object keys sorted. */
function jsonText(v: unknown): string {
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return `[${v.map(jsonText).join(",")}]`;
  if (!isObj(v)) return "null";
  return `{${Object.keys(v)
    .toSorted()
    .map((k) => `${JSON.stringify(k)}:${jsonText(v[k])}`)
    .join(",")}}`;
}

const IDENTITY = new Set(AGENT_IDENTITY_ATTRS);
const sortPairs = (p: [string, string][]): [string, string][] => p.toSorted(([ka, va], [kb, vb]) => (ka === kb ? (va < vb ? -1 : va > vb ? 1 : 0) : ka < kb ? -1 : 1));
/** UTF-8 byte order, as Go sorts map keys (ingest ch-rows.ts `byUtf8`). */
const byUtf8 = (a: string, b: string): number => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

/**
 * An OTLP KeyValue list as sorted (key, text) pairs, identity keys left out. A key repeated in the list
 * (Codex sends `thread.id` and `outcome` twice on some spans) reads back from ClickHouse as one entry,
 * the last in the order the exporter wrote the map: sorted by key with Go's unstable sort (after the
 * identity keys are dropped), which keeps the wire order up to 12 entries and can reorder the repeats
 * above (live: 3 Codex spans with more than 12 attributes).
 */
function pairs(kvs: unknown): [string, string][] {
  const list: [string, string][] = [];
  for (const kv of arr(kvs)) if (isObj(kv) && typeof kv.key === "string" && !IDENTITY.has(kv.key)) list.push([kv.key, valueText(anyValueToJs(isObj(kv.value) ? kv.value : undefined))]);
  return sortPairs([...new Map(goSortFunc(list, ([a], [b]) => byUtf8(a, b)))]);
}
const hexId = (v: unknown): string => (/^0*$/.test(str(v)) ? "" : str(v).toLowerCase());
const num = (v: unknown, names: readonly string[] = []): number => {
  if (typeof v === "number") return v;
  const i = names.indexOf(str(v));
  return i >= 0 ? i : Number.isInteger(Number(str(v))) ? Number(str(v)) : 0;
};
const SEVERITY_UNSPECIFIED = ["SEVERITY_NUMBER_UNSPECIFIED"];
const SPAN_KINDS = ["SPAN_KIND_UNSPECIFIED", "SPAN_KIND_INTERNAL", "SPAN_KIND_SERVER", "SPAN_KIND_CLIENT", "SPAN_KIND_PRODUCER", "SPAN_KIND_CONSUMER"];
const STATUS = ["STATUS_CODE_UNSET", "STATUS_CODE_OK", "STATUS_CODE_ERROR"];
const nanos = (v: unknown): string => (str(v) === "" ? "0" : str(v));

/** A log's time as ClickHouse stores it: its own, else a valid `event.timestamp` (the time fix), else the observed time. */
function logTimeNs(r: Obj): string {
  if (nanos(r.timeUnixNano) !== "0") return nanos(r.timeUnixNano);
  const ts = arr(r.attributes).find((kv) => isObj(kv) && kv.key === EVENT_TIMESTAMP_ATTR);
  const v = isObj(ts) && isObj(ts.value) ? ts.value.stringValue : undefined;
  const fixed = typeof v === "string" ? eventTimestampNanos(v) : null;
  return fixed === null ? nanos(r.observedTimeUnixNano) : fixed.toString();
}

/** What ClickHouse keeps of a raw record (log or span), comparable across the two backends. */
export function projectRawRecord(signal: unknown, record: unknown): Obj {
  const r = isObj(record) ? record : {};
  if (signal === "logs") {
    return {
      time: logTimeNs(r),
      severity_number: num(r.severityNumber, SEVERITY_UNSPECIFIED) & 0xff,
      severity_text: str(r.severityText),
      body: valueText(anyValueToJs(isObj(r.body) ? r.body : undefined)),
      attributes: pairs(r.attributes),
      flags: num(r.flags) & 0xff,
      trace_id: hexId(r.traceId),
      span_id: hexId(r.spanId),
    };
  }
  const status = isObj(r.status) ? r.status : {};
  return {
    trace_id: hexId(r.traceId),
    span_id: hexId(r.spanId),
    parent_span_id: hexId(r.parentSpanId),
    trace_state: str(r.traceState),
    name: str(r.name),
    kind: num(r.kind, SPAN_KINDS),
    start: nanos(r.startTimeUnixNano),
    end: nanos(r.endTimeUnixNano),
    attributes: pairs(r.attributes),
    events: arr(r.events).map((e) => (isObj(e) ? { time: nanos(e.timeUnixNano), name: str(e.name), attributes: pairs(e.attributes) } : {})),
    links: arr(r.links).map((l) => (isObj(l) ? { trace_id: hexId(l.traceId), span_id: hexId(l.spanId), trace_state: str(l.traceState), attributes: pairs(l.attributes) } : {})),
    status: { code: num(status.code, STATUS), message: str(status.message) },
  };
}

const resourceText = (v: unknown): [string, string][] => sortPairs(isObj(v) ? Object.entries(v).map(([k, x]): [string, string] => [k, valueText(x)]) : []);

// ---------------------------------------------------------------- timeline and raw pages

interface Item {
  /** Event ms (the order's first key). */
  t: number;
  /** The item with its key reduced to tool and signal, as JSON: what must be equal. */
  canon: string;
  key: unknown;
  value: Obj;
}

function timelineItem(e: unknown): Item {
  const v = isObj(e) ? e : {};
  return { t: Date.parse(str(v.at)), canon: JSON.stringify({ ...v, source_key: keyClass(v.source_key) }), key: v.source_key, value: v };
}

function rawItem(e: unknown): Item {
  const v = isObj(e) ? e : {};
  const record = projectRawRecord(v.signal, v.record);
  const ns = str(v.signal === "logs" ? record.time : record.start);
  const value = { source_key: v.source_key, signal: v.signal, resource: resourceText(v.resource), record };
  return { t: /^\d+$/.test(ns) ? Number(BigInt(ns) / 1_000_000n) : Number.NaN, canon: JSON.stringify({ ...value, source_key: keyClass(v.source_key) }), key: v.source_key, value };
}

/** Items with every run of equal times in a fixed (canonical) order. */
function canonicalRuns(items: readonly Item[]): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < items.length; ) {
    let j = i;
    while (j < items.length && items[j]?.t === items[i]?.t) j++;
    out.push(...items.slice(i, j).toSorted((a, b) => (a.canon < b.canon ? -1 : a.canon > b.canon ? 1 : 0)));
    i = j;
  }
  return out;
}

const pageText = (n: number, more: boolean): string => `${n}${more ? " and more" : ""}`;

function comparablePage(a: Obj, b: Obj, field: "entries" | "records"): [Obj, Obj] {
  const of = field === "entries" ? timelineItem : rawItem;
  const xs = arr(a[field]).map(of);
  const ys = arr(b[field]).map(of);
  const moreA = a.next_cursor !== null;
  const moreB = b.next_cursor !== null;
  const consistent = (xs.length === ys.length && moreA === moreB) || (xs.length < ys.length && moreA) || (ys.length < xs.length && moreB);
  let cut = Math.min(xs.length, ys.length);
  // The last millisecond run of a page can be cut after another record on each side.
  if (moreA || moreB || xs.length !== ys.length) {
    const last = xs[cut - 1]?.t;
    while (cut > 0 && xs[cut - 1]?.t === last) cut--;
  }
  const x = canonicalRuns(xs.slice(0, cut));
  const y = canonicalRuns(ys.slice(0, cut));
  const shape = (o: Obj, items: Obj[], ok: string) => ({ view: o.view, kind: o.kind, id: o.id, [field]: items, page: ok });
  const xv = x.map((it, i) => (sameLocator(it.key, y[i]?.key) ? { ...it.value, source_key: y[i]?.key } : it.value));
  return [shape(a, xv, "consistent"), shape(b, y.map((it) => it.value), consistent ? "consistent" : `index ${pageText(xs.length, moreA)}, clickhouse ${pageText(ys.length, moreB)}`)];
}

/** The two answers under the telemetry_get tolerances (see the module comment); anything else as it is. */
export function comparableGet(index: unknown, clickhouse: unknown): [unknown, unknown] {
  if (!isObj(index) || !isObj(clickhouse) || index.view !== clickhouse.view || index.kind !== "agent") return [index, clickhouse];
  if (index.view === "summary") return comparableSummary(index, clickhouse);
  if (index.view === "timeline") return comparablePage(index, clickhouse, "entries");
  if (index.view === "raw") return comparablePage(index, clickhouse, "records");
  if (index.view === "turns") return comparableTurns(index, clickhouse);
  return [index, clickhouse];
}
