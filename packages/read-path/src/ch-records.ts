/**
 * ClickHouse rows of one agent session as the index's `DecodedRecord`s (docs/plans/clickhouse.md
 * section 3, "rowToDecodedRecord"), so `classify`, `factsOf`, the fold (`index-core.ts`), the turns and
 * the timeline code read them unchanged.
 *
 * What a row cannot give back, because the exporter does not keep it:
 * - attribute values are text (pdata `AsString`): ints and doubles in decimal, bools `true`/`false`,
 *   arrays and maps as JSON. The read path's accessors read text and numbers alike (normalize.ts), so
 *   counts, totals and names are the same; an array- or map-valued attribute reads as its JSON text.
 * - the OTLP record itself: `raw` is rebuilt from the columns in OTLP JSON shape (every attribute a
 *   `stringValue`; no `observedTimeUnixNano`, `eventName`, dropped counts or span flags);
 * - the object key: `key` is the hour locator `agent/<tool>/<signal>/YYYY/MM/DD/HH/` of the event
 *   hour (plan decision D4).
 * A log's name is its body (the index falls back to the OTLP `eventName` for an empty or structured
 * body; Claude and Codex send their event name as a string body).
 */
import { hourPartition, type AgentTool, type JsValue } from "@devstation/contracts";
import type { DecodedRecord } from "./decode.ts";

/** One row of `ch-session.ts`'s session query (JSONEachRow; 64-bit numbers arrive as strings). */
export interface SessionRow {
  /** 0: otel_logs, 1: otel_traces. */
  sig: 0 | 1;
  /** `Timestamp` in unix ns, decimal. */
  ns: string;
  /** `rec_hash`, decimal. */
  hash: string;
  trace: string;
  span: string;
  parent: string;
  state: string;
  /** Logs: `Body`; spans: `SpanName`. */
  name: string;
  /** Spans: `SpanKind` (Go's enum name). */
  kind: string;
  scope: string;
  scope_version: string;
  sev_text: string;
  sev_num: number;
  flags: number;
  /** Spans: `Duration` in ns (UInt64, decimal). */
  dur: string;
  status: string;
  status_msg: string;
  attrs: Record<string, string>;
  res: Record<string, string>;
  /** Spans: (time ns, name, attributes). */
  events: [string, string, Record<string, string>][];
  /** Spans: (trace id, span id, trace state, attributes). */
  links: [string, string, string, Record<string, string>][];
}

const U64 = 1n << 64n;
const SPAN_KINDS = ["Unspecified", "Internal", "Server", "Client", "Producer", "Consumer"];
const STATUS_CODES = ["Unset", "Ok", "Error"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" || typeof v === "bigint" ? String(v) : "");
const int = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(text(v));
  return Number.isInteger(n) ? n : 0;
};
const strMap = (v: unknown): Record<string, string> => (isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, text(x)])) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);

/** A JSONEachRow object as a `SessionRow`; a missing column reads as empty. */
export function sessionRow(r: Record<string, unknown>): SessionRow {
  return {
    sig: int(r.sig) === 1 ? 1 : 0,
    ns: text(r.ns),
    hash: text(r.hash),
    trace: text(r.trace),
    span: text(r.span),
    parent: text(r.parent),
    state: text(r.state),
    name: text(r.name),
    kind: text(r.kind),
    scope: text(r.scope),
    scope_version: text(r.scope_version),
    sev_text: text(r.sev_text),
    sev_num: int(r.sev_num),
    flags: int(r.flags),
    dur: text(r.dur) === "" ? "0" : text(r.dur),
    status: text(r.status),
    status_msg: text(r.status_msg),
    attrs: strMap(r.attrs),
    res: strMap(r.res),
    events: list(r.events).map((e) => {
      const [t, n, a] = list(e);
      return [text(t), text(n), strMap(a)];
    }),
    links: list(r.links).map((l) => {
      const [t, s, st, a] = list(l);
      return [text(t), text(s), text(st), strMap(a)];
    }),
  };
}

/**
 * When a record reached the archive, near enough to find its object: a log at its time, a span at its
 * end (the SDKs export a span when it ends; a turn span can start hours before). The index's object key
 * is within about an hour of it (the exporter's batching; parity-get.ts allows an hour).
 */
export const locatorMs = (r: DecodedRecord): number => (r.at ?? 0) + (r.signal === "traces" ? (r.durationMs ?? 0) : 0);

/** The hour locator of a record: `agent/<tool>/<signal>/YYYY/MM/DD/HH/` of the hour at `atMs` (`locatorMs`). */
export function hourLocator(tool: AgentTool, signal: "logs" | "traces", atMs: number): string {
  return `agent/${tool}/${signal}/${hourPartition(new Date(atMs))}/`;
}

/**
 * The fold's object key for the records of one hour and signal: the hour locator plus a file name, so
 * the index's key parsing (`parseRawKey`) reads its signal and hour. Outputs show the locator.
 */
export function foldKey(tool: AgentTool, signal: "logs" | "traces", atMs: number): string {
  return `${hourLocator(tool, signal, atMs)}${FOLD_FILE}`;
}
const FOLD_FILE = "clickhouse.json";

/** A fold key's hour locator (any other key as it is). */
export const locatorOf = (key: string): string => (key.endsWith(`/${FOLD_FILE}`) ? key.slice(0, -FOLD_FILE.length) : key);

const kvs = (m: Record<string, string>): { key: string; value: { stringValue: string } }[] => Object.entries(m).map(([key, v]) => ({ key, value: { stringValue: v } }));

/** The row in OTLP JSON shape (proto3 JSON: default values left out, ids as lowercase hex, times as ns strings). */
export function otlpOfRow(r: SessionRow): Record<string, unknown> {
  if (r.sig === 0) {
    return {
      timeUnixNano: r.ns,
      ...(r.sev_num === 0 ? {} : { severityNumber: r.sev_num }),
      ...(r.sev_text === "" ? {} : { severityText: r.sev_text }),
      ...(r.name === "" ? {} : { body: { stringValue: r.name } }),
      attributes: kvs(r.attrs),
      ...(r.flags === 0 ? {} : { flags: r.flags }),
      ...(r.trace === "" ? {} : { traceId: r.trace }),
      ...(r.span === "" ? {} : { spanId: r.span }),
    };
  }
  const start = BigInt(r.ns);
  const end = (start + BigInt(r.dur)) % U64;
  const kind = SPAN_KINDS.indexOf(r.kind);
  const code = STATUS_CODES.indexOf(r.status);
  return {
    traceId: r.trace,
    spanId: r.span,
    ...(r.state === "" ? {} : { traceState: r.state }),
    ...(r.parent === "" ? {} : { parentSpanId: r.parent }),
    name: r.name,
    kind: Math.max(0, kind),
    startTimeUnixNano: r.ns,
    endTimeUnixNano: end.toString(),
    attributes: kvs(r.attrs),
    ...(r.events.length === 0 ? {} : { events: r.events.map(([t, name, a]) => ({ timeUnixNano: t, name, attributes: kvs(a) })) }),
    ...(r.links.length === 0 ? {} : { links: r.links.map(([traceId, spanId, traceState, a]) => ({ traceId, spanId, ...(traceState === "" ? {} : { traceState }), attributes: kvs(a) })) }),
    status: { ...(code > 0 ? { code } : {}), ...(r.status_msg === "" ? {} : { message: r.status_msg }) },
  };
}

const msOf = (ns: bigint): number => Number(ns / 1_000_000n);

/**
 * The row as the index decodes the same record (`decode.ts`). `raw`: the rebuilt OTLP record when
 * `withRaw`, else `{}` (the fold never reads it).
 */
export function rowToDecodedRecord(r: SessionRow, withRaw: boolean): DecodedRecord {
  const start = BigInt(r.ns);
  const resource: Record<string, JsValue> = r.res;
  const attributes: Record<string, JsValue> = r.attrs;
  const raw = withRaw ? otlpOfRow(r) : {};
  if (r.sig === 0) {
    return {
      signal: "logs",
      resource,
      scope: r.scope === "" ? null : r.scope,
      raw,
      attributes,
      at: msOf(start),
      durationMs: null,
      name: r.name === "" ? null : r.name,
      body: r.name === "" ? null : r.name,
      traceId: r.trace === "" ? null : r.trace,
      spanId: r.span === "" ? null : r.span,
      parentSpanId: null,
      statusCode: null,
      statusMessage: null,
    };
  }
  // The exporter stores end - start modulo 2^64: an end before the start (or none, 0) wraps around.
  const end = (start + BigInt(r.dur)) % U64;
  return {
    signal: "traces",
    resource,
    scope: r.scope === "" ? null : r.scope,
    raw,
    attributes,
    at: msOf(start),
    // As decode.ts: end ms minus start ms, at least 0; none without an end time.
    durationMs: end === 0n ? null : Math.max(0, msOf(end) - msOf(start)),
    name: r.name,
    body: null,
    traceId: r.trace === "" ? null : r.trace,
    spanId: r.span === "" ? null : r.span,
    parentSpanId: r.parent === "" ? null : r.parent,
    statusCode: Math.max(0, STATUS_CODES.indexOf(r.status)),
    statusMessage: r.status_msg === "" ? null : r.status_msg,
  };
}
