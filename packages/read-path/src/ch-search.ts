/**
 * `telemetry_search` kind agent on ClickHouse (docs/plans/clickhouse.md section 3, M7): the log records
 * and spans of the window that match, newest first, in the total order (Timestamp, rec_hash, signal)
 * descending; the cursor is the last returned row's place in it (search-cursor.ts).
 *
 * The SQL selects candidates: the query, lowercased, in the body or span name and the attribute
 * values joined by NUL and lowercased (`LIKE`, on migration 006's ngram index expression), the exact
 * attribute matches on the value text (record, else resource), the worktree and service tags. Each
 * candidate row is then adapted to a `DecodedRecord` and matched and shaped by the index's own code
 * (search-match.ts), which has the last word (a match across the NUL joins is refused there). ClickHouse
 * `lowerUTF8` and JS `toLowerCase` differ for a few non-ASCII characters (e.g. final sigma, the Kelvin
 * sign): the documented tolerance (STATUS.md M7).
 *
 * Time chunks: the window is read newest first in chunks of 1, 2, 4, … days, each `ORDER BY … LIMIT`
 * the matches still missing, so a common query stops in the first chunk instead of sorting the whole
 * window; a rare one reads every chunk (measured in STATUS.md M7). No FINAL: a duplicate (an exporter
 * retry not yet merged) has the same rec_hash and Timestamp, so it is adjacent in the order and skipped.
 */
import { AGENT_TOOLS, TelemetrySearchInputSchema, hourPartition, searchWindowDays, type AgentTool, type DevstationConfig, type JsValue, type TelemetrySearchInput, type TelemetrySearchOutput } from "@devstation/contracts";
import { fitHead } from "./cap.ts";
import type { ChParams, ChReader } from "./ch-read.ts";
import { CLICKHOUSE_DATABASE } from "./ch-sql.ts";
import type { DecodedRecord } from "./decode.ts";
import { decodeSearchCursor, encodeChCursor, foreignCursor, type ChSearchPos } from "./search-cursor.ts";
import { matchRecord, searchMatch } from "./search-match.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Signal = "logs" | "traces";
type Row = Record<string, unknown>;

interface Filters {
  needle: boolean;
  /** Exact values, as parameters x0, x1, …: each must be in the indexed text. */
  exact: number;
  attributes: boolean;
  worktree: boolean;
  service: boolean;
  after: boolean;
}

/** `%text%` of string parameter `p`, lowercased as the index expression is, with LIKE's `%`, `_` and `\\` escaped. */
const likeOf = (p: string): string => `concat('%', replaceRegexpAll(lowerUTF8({${p}:String}), '[%_\\\\\\\\]', '\\\\\\\\\\\\0'), '%')`;

/**
 * Migration 006's ngram index expression: the text (body or span name), the attribute values and the
 * resource values, joined by NUL, lowercased. Every text a search matches on is in it, so `LIKE
 * %text%` on it is implied by the match and lets the index skip granules.
 */
const indexed = (text: string, attrs: string): string =>
  `lowerUTF8(concat(${text}, '\\0', arrayStringConcat(mapValues(${attrs}), '\\0'), '\\0', arrayStringConcat(mapValues(ResourceAttributes), '\\0')))`;

/** The record's text, else its resource's (the index's `attributes[k] ?? resource[k]`). */
const attrOr = (attrs: string, key: string): string => `if(mapContains(${attrs}, ${key}), ${attrs}[${key}], ResourceAttributes[${key}])`;

function branch(signal: Signal, f: Filters): string {
  const table = signal === "logs" ? "otel_logs" : "otel_traces";
  const attrs = signal === "logs" ? "LogAttributes" : "SpanAttributes";
  const text = signal === "logs" ? "Body" : "SpanName";
  const where = [
    "tool IN {tools:Array(String)}",
    // Floored to the millisecond, as the index reads a record's time.
    "Timestamp >= fromUnixTimestamp64Milli({lo:Int64}) AND Timestamp < fromUnixTimestamp64Milli({hi:Int64} + 1)",
  ];
  if (f.after) where.push(`(toUnixTimestamp64Nano(Timestamp), rec_hash, '${signal}') < ({an:Int64}, {ah:UInt64}, {as:String})`);
  if (f.worktree) where.push(`{wt:String} != '' AND ${attrOr(attrs, "'devstation.worktree'")} = {wt:String}`);
  if (f.service) where.push(`{svc:String} != '' AND ${attrOr(attrs, "'service.name'")} = {svc:String}`);
  if (f.attributes) where.push(`arrayAll((k, v) -> ${attrOr(attrs, "k")} = v, {ak:Array(String)}, {av:Array(String)})`);
  if (f.needle) where.push(`${indexed(text, attrs)} LIKE ${likeOf("q")}`);
  // The exact values (attributes, worktree, service) are each in the indexed text too: prefilters.
  for (let i = 0; i < f.exact; i++) where.push(`${indexed(text, attrs)} LIKE ${likeOf(`x${i}`)}`);
  return `SELECT '${signal}' AS signal, toUnixTimestamp64Nano(Timestamp) AS ns, rec_hash AS h, tool, TraceId AS trace, SpanId AS span, ${text} AS text,
    ${attrs} AS attrs, ResourceAttributes AS res
  FROM ${CLICKHOUSE_DATABASE}.${table}
  WHERE ${where.join("\n    AND ")}`;
}

/**
 * One chunk: the candidates of both tables in [lo, hi] (epoch ms, inclusive), strictly after the
 * position (an, ah, as) when `after`, newest first, at most {n:UInt32}.
 */
export function searchSql(f: Filters): string {
  // The server sends 64-bit integers as JSON numbers, which JSON.parse rounds to a double: the
  // position goes out as text too (a rounded rec_hash made a cursor repeat its own row).
  return `SELECT *, toString(ns) AS ns_text, toString(h) AS h_text FROM (
  ${branch("logs", f)}
  UNION ALL
  ${branch("traces", f)}
) ORDER BY ns DESC, h DESC, signal DESC LIMIT {n:UInt32}`;
}

const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "bigint" ? String(v) : "");
const strMap = (v: unknown): Record<string, JsValue> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, str(x)]));
};
const emptyNull = (s: string): string | null => (s === "" ? null : s);

/** A candidate row as the decoded record the index would have read (the fields search uses). */
export function rowRecord(r: Row): { rec: DecodedRecord; at: number; pos: Omit<ChSearchPos, "f" | "t" | "w">; tool: AgentTool | null } {
  const signal: Signal = r.signal === "traces" ? "traces" : "logs";
  const n = str(r.ns_text);
  const text = str(r.text);
  const rec: DecodedRecord = {
    signal,
    resource: strMap(r.res),
    scope: null,
    raw: {},
    attributes: strMap(r.attrs),
    at: Number(BigInt(n === "" ? "0" : n) / 1_000_000n),
    durationMs: null,
    name: emptyNull(text),
    body: signal === "logs" ? emptyNull(text) : null,
    traceId: emptyNull(str(r.trace)),
    spanId: emptyNull(str(r.span)),
    parentSpanId: null,
    statusCode: null,
    statusMessage: null,
  };
  return { rec, at: rec.at ?? 0, pos: { n, h: str(r.h_text), s: signal }, tool: AGENT_TOOLS.find((t) => t === r.tool) ?? null };
}

export interface ChSearchOptions {
  /** The caller already cut the window (Queries.search pins it before dispatch). */
  capped?: boolean;
  /** The window bound in days; default `searchWindowDays(config, true)`. */
  days?: number;
}

export interface ChSearchDeps {
  reader: ChReader;
  now: () => number;
  config: DevstationConfig;
}

/** `telemetry_search` kind agent from ClickHouse (see the module comment). */
export async function chSearch(d: ChSearchDeps, raw: TelemetrySearchInput, capBytes: number, signal?: AbortSignal, opts: ChSearchOptions = {}): Promise<TelemetrySearchOutput> {
  const input = TelemetrySearchInputSchema.parse(raw);
  if (input.kind !== "agent") throw new Error("the ClickHouse backend of telemetry_search serves kind agent only");
  const cursor = input.cursor === undefined ? null : decodeSearchCursor(input.cursor);
  if (cursor?.backend === "index") throw foreignCursor("index", "ClickHouse cannot resume");
  const resume = cursor?.pos ?? null;
  let w: { from: number; to: number };
  let capped: boolean;
  if (resume !== null) {
    w = { from: resume.f, to: resume.t };
    capped = resume.w;
  } else {
    const to = input.to === undefined ? d.now() : Date.parse(input.to);
    const from = input.from === undefined ? to - d.config.mcp.default_window_hours * HOUR : Date.parse(input.from);
    const maxSpan = (opts.days ?? searchWindowDays(d.config, true)) * DAY;
    capped = (opts.capped ?? false) || to - from > maxSpan;
    w = { from: to - from > maxSpan ? to - maxSpan : from, to };
  }

  const tools = input.tool === undefined ? [...AGENT_TOOLS] : [input.tool];
  const keys = Object.keys(input.attributes ?? {});
  const exact = [...keys.map((k) => String(input.attributes?.[k])), ...(input.worktree === undefined ? [] : [input.worktree]), ...(input.service === undefined ? [] : [input.service])];
  const filters: Omit<Filters, "after"> = { needle: input.query !== undefined, exact: exact.length, attributes: keys.length > 0, worktree: input.worktree !== undefined, service: input.service !== undefined };
  const base: Record<string, ChParams[string]> = { tools };
  for (const [i, x] of exact.entries()) base[`x${i}`] = x;
  if (input.query !== undefined) base.q = input.query;
  if (input.worktree !== undefined) base.wt = input.worktree;
  if (input.service !== undefined) base.svc = input.service;
  if (filters.attributes) {
    base.ak = keys;
    base.av = keys.map((k) => String(input.attributes?.[k]));
  }
  const needle = input.query?.toLowerCase();
  const want = input.limit + 1;
  const found: { match: ReturnType<typeof searchMatch>; pos: ChSearchPos }[] = [];
  let pos = resume === null ? null : { n: resume.n, h: resume.h, s: resume.s };
  let hi = resume === null ? w.to : Math.min(w.to, Number(BigInt(resume.n) / 1_000_000n));
  let span = DAY;
  let last: string | null = null;
  while (found.length < want && hi >= w.from) {
    const lo = Math.max(w.from, hi - span + 1);
    const n = want - found.length;
    const params: Record<string, ChParams[string]> = { ...base, lo, hi, n };
    if (pos !== null) Object.assign(params, { an: pos.n, ah: pos.h, as: pos.s });
    const rows = await d.reader.query(searchSql({ ...filters, after: pos !== null }), params, signal);
    const before = pos === null ? null : `${pos.n}/${pos.h}/${pos.s}`;
    for (const r of rows) {
      const { rec, at, pos: p, tool } = rowRecord(r);
      pos = p;
      const key = `${p.n}/${p.h}/${p.s}`;
      // A duplicate not yet merged away sits next to its twin.
      if (key === last) continue;
      last = key;
      if (tool === null) continue;
      const m = matchRecord(rec, needle, input.attributes);
      if (m === null) continue;
      const sourceKey = `agent/${tool}/${rec.signal}/${hourPartition(new Date(at))}/`;
      found.push({ match: searchMatch(rec, at, m, { kind: "agent", tool, sourceKey }, input), pos: { f: w.from, t: w.to, w: capped, ...p } });
    }
    // A full chunk may hold more after `pos`; a short one is done, so the next chunk is older and twice as long.
    if (rows.length === n) {
      // Rows are strictly after `pos`, so it moves; if it did not, stop rather than spin.
      if (pos !== null && `${pos.n}/${pos.h}/${pos.s}` === before) throw new Error("telemetry_search on ClickHouse: the position did not advance");
      continue;
    }
    hi = lo - 1;
    span *= 2;
  }
  const head = found.slice(0, input.limit);
  return fitHead(head, capBytes, (page, consumed) => {
    const lastKept = head[consumed - 1];
    const next = consumed < found.length && lastKept !== undefined ? encodeChCursor(lastKept.pos) : null;
    return {
      matches: page.map((x) => x.match),
      scanned_objects: 0,
      next_cursor: next,
      scan_capped: false,
      window_capped: capped,
      from: new Date(w.from).toISOString(),
      to: new Date(w.to).toISOString(),
      truncated: next !== null || capped,
    };
  });
}
