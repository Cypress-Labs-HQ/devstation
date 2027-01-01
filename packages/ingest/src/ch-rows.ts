/**
 * Archive records to ClickHouse rows (docs/plans/clickhouse.md M2): the rows the OpenTelemetry
 * ClickHouse exporter (collector-contrib v0.167.0, `exporter_logs.go` / `exporter_traces.go`) inserts
 * for the same OTLP records, after the ClickHouse branch's identity redaction and time fix.
 *
 * The tables have no exporter "feature" columns (`EventName` on logs, `ScopeAttributes` on spans,
 * dropped by migration 003): the exporter checks for them once at start and leaves them out when
 * ClickHouse did not answer then, so with them its rows would depend on start order.
 *
 * The rebuild maps in TypeScript instead of replaying through a collector: it needs no extra
 * container, batches and resumes on its own terms, and counts without writing on a dry run. The rows
 * equal the exporter's: `test/clickhouse-m2.int.test.ts` runs the real exporter (the live branch's
 * route, redact, export) on a fixture of edge cases and compares every column.
 *
 * Exporter semantics mirrored here:
 * - attribute values become strings with pdata's `Value.AsString()` (ints in decimal, doubles as Go
 *   formats them, bytes base64, arrays and maps as JSON without HTML escaping);
 * - Map columns are sorted by key with Go's (unstable) sort, and keep a repeated key (`attrs`);
 * - a log without `timeUnixNano` takes its `event.timestamp` attribute when that is an ISO time with
 *   milliseconds (the ClickHouse branch's time fix, `clickhouseTimeProcessor`, M3), else
 *   `observedTimeUnixNano`; ids are lowercase hex, all-zero ids are empty; a span's `Duration` is
 *   end minus start in unsigned 64-bit arithmetic;
 * - `SpanKind` and `StatusCode` are Go's enum names ("Internal", "Error").
 */
import { AGENT_IDENTITY_ATTRS } from "@devstation/contracts";
import { goSortFunc } from "./go-sort.ts";

/** An attribute map as ordered key/value pairs: order and duplicates are part of the row. */
export type Pairs = (readonly [string, string])[];

export interface LogRow {
  /** Unix nanoseconds. */
  Timestamp: bigint;
  TraceId: string;
  SpanId: string;
  TraceFlags: number;
  SeverityText: string;
  SeverityNumber: number;
  ServiceName: string;
  Body: string;
  ResourceSchemaUrl: string;
  ResourceAttributes: Pairs;
  ScopeSchemaUrl: string;
  ScopeName: string;
  ScopeVersion: string;
  ScopeAttributes: Pairs;
  LogAttributes: Pairs;
}

export interface SpanEventRow {
  Timestamp: bigint;
  Name: string;
  Attributes: Pairs;
}

export interface SpanLinkRow {
  TraceId: string;
  SpanId: string;
  TraceState: string;
  Attributes: Pairs;
}

export interface SpanRow {
  Timestamp: bigint;
  TraceId: string;
  SpanId: string;
  ParentSpanId: string;
  TraceState: string;
  SpanName: string;
  SpanKind: string;
  ServiceName: string;
  ResourceAttributes: Pairs;
  ScopeName: string;
  ScopeVersion: string;
  SpanAttributes: Pairs;
  Duration: bigint;
  StatusCode: string;
  StatusMessage: string;
  Events: SpanEventRow[];
  Links: SpanLinkRow[];
}

/** The exporter's INSERT columns for logs, in its order (without the `EventName` feature column). */
export const LOG_COLUMNS = [
  "Timestamp",
  "TraceId",
  "SpanId",
  "TraceFlags",
  "SeverityText",
  "SeverityNumber",
  "ServiceName",
  "Body",
  "ResourceSchemaUrl",
  "ResourceAttributes",
  "ScopeSchemaUrl",
  "ScopeName",
  "ScopeVersion",
  "ScopeAttributes",
  "LogAttributes",
] as const;

/** The exporter's INSERT columns for traces, in its order (without the `ScopeAttributes` feature column). */
export const SPAN_COLUMNS = [
  "Timestamp",
  "TraceId",
  "SpanId",
  "ParentSpanId",
  "TraceState",
  "SpanName",
  "SpanKind",
  "ServiceName",
  "ResourceAttributes",
  "ScopeName",
  "ScopeVersion",
  "SpanAttributes",
  "Duration",
  "StatusCode",
  "StatusMessage",
  "Events.Timestamp",
  "Events.Name",
  "Events.Attributes",
  "Links.TraceId",
  "Links.SpanId",
  "Links.TraceState",
  "Links.Attributes",
] as const;

/**
 * The record hash (`rec_hash`, migrations 002 and 003): `cityHash64` over every column the exporter inserts.
 * Two rows collapse only when all of them are equal, i.e. they are the same record sent twice (an
 * exporter retry, or a replay over live data). The ORDER BY it ends also holds tool, session and
 * timestamp, so a 64-bit collision matters only between records of one session at one nanosecond.
 */
export const recHashSql = (columns: readonly string[]): string => `cityHash64(${columns.join(", ")})`;

/**
 * Identity keys the ClickHouse branch deletes (the read path's list, `redact.ts`), from resource,
 * scope, log, span and span-event attributes: the contexts OTTL's `delete_matching_keys` reaches.
 */
export const CH_REDACTED_KEYS: readonly string[] = AGENT_IDENTITY_ATTRS;
const REDACTED = new Set(CH_REDACTED_KEYS);

const redactPattern = (): string => `^(${CH_REDACTED_KEYS.map((k) => k.replace(/[.]/g, "\\.")).join("|")})$`;

/** An OTTL `delete_matching_keys` on a path; the pattern is an OTTL string literal (backslashes escaped). */
const deleteIdentity = (path: string): string => `delete_matching_keys(${path}, "${redactPattern().replace(/\\/g, "\\\\")}")`;

/**
 * The collector processor that redacts like `logRows`/`spanRows` (M3 renders it into the ClickHouse
 * branch; the parity test runs it). `error_mode: ignore` as the routing processors.
 */
export function clickhouseRedactProcessor(): Record<string, unknown> {
  return {
    error_mode: "ignore",
    log_statements: [
      { context: "resource", statements: [deleteIdentity("resource.attributes")] },
      { context: "scope", statements: [deleteIdentity("scope.attributes")] },
      { context: "log", statements: [deleteIdentity("log.attributes")] },
    ],
    trace_statements: [
      { context: "resource", statements: [deleteIdentity("resource.attributes")] },
      { context: "scope", statements: [deleteIdentity("scope.attributes")] },
      { context: "span", statements: [deleteIdentity("span.attributes")] },
      { context: "spanevent", statements: [deleteIdentity("spanevent.attributes")] },
    ],
  };
}

/**
 * The time fix (docs/plans/clickhouse.md `fix_ts`, M3). Codex sends logs without `timeUnixNano`; the
 * exporter would then write the observed time, while the read path (`decode.ts` `logTime`) uses the
 * record's `event.timestamp` attribute. The ClickHouse branch sets the record time from that attribute
 * when the record has none and the attribute is exactly `YYYY-MM-DDTHH:MM:SS.mmmZ` (years 2000-2099,
 * as Codex writes it), so both stores put the record at the same millisecond. The pattern is the guard
 * on both sides: OTTL's `Time` and `Date.parse` agree on every string it admits that is a real
 * calendar time, and both refuse the rest (day 31 of a short month, hour 24, second 60), which then
 * keep the observed time.
 */
export const EVENT_TIMESTAMP_ATTR = "event.timestamp";
const EVENT_TIMESTAMP = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

/** Unix nanoseconds of an `event.timestamp` value the time fix accepts, else null. */
export function eventTimestampNanos(value: string): bigint | null {
  if (!EVENT_TIMESTAMP.test(value)) return null;
  const ms = Date.parse(value);
  // Date.parse rolls some invalid times over (hour 24 is the next midnight); Go's parser refuses them.
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== value) return null;
  return BigInt(ms) * 1_000_000n;
}

/** The collector processor for the time fix (logs only; spans always carry their start time). */
export function clickhouseTimeProcessor(): Record<string, unknown> {
  const attr = `log.attributes["${EVENT_TIMESTAMP_ATTR}"]`;
  // The OTTL string literal escapes the regex's backslash.
  const pattern = EVENT_TIMESTAMP.source.replace(/\\/g, "\\\\");
  return {
    error_mode: "ignore",
    log_statements: [
      {
        context: "log",
        statements: [`set(log.time, Time(${attr}, "%Y-%m-%dT%H:%M:%S.%LZ", "UTC")) where log.time_unix_nano == 0 and IsMatch(${attr}, "${pattern}")`],
      },
    ],
  };
}

// ---------------------------------------------------------------- JSON access

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? (v as unknown[]) : []);
/** A field by its proto3 JSON name or its proto name (pdata accepts both). */
const field = (o: Obj, camel: string, snake: string): unknown => o[camel] ?? o[snake];
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** A uint64 / int64 field (proto3 JSON writes 64-bit integers as strings). 0 when absent or malformed. */
function u64(v: unknown): bigint {
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isInteger(v)) return BigInt(v);
  return 0n;
}

/** An enum given as its number or its proto name. */
function enumValue(v: unknown, names: readonly string[]): number {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string") {
    const i = names.indexOf(v);
    if (i >= 0) return i;
    if (/^\d+$/.test(v)) return Number(v);
  }
  return 0;
}

const SEVERITY_NAMES = [
  "SEVERITY_NUMBER_UNSPECIFIED",
  ...["TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"].flatMap((l) => ["", "2", "3", "4"].map((n) => `SEVERITY_NUMBER_${l}${n}`)),
] as const;
const SPAN_KIND_NAMES = ["SPAN_KIND_UNSPECIFIED", "SPAN_KIND_INTERNAL", "SPAN_KIND_SERVER", "SPAN_KIND_CLIENT", "SPAN_KIND_PRODUCER", "SPAN_KIND_CONSUMER"] as const;
const SPAN_KIND_GO = ["Unspecified", "Internal", "Server", "Client", "Producer", "Consumer"] as const;
const STATUS_NAMES = ["STATUS_CODE_UNSET", "STATUS_CODE_OK", "STATUS_CODE_ERROR"] as const;
const STATUS_GO = ["Unset", "Ok", "Error"] as const;

/** `TraceIDToHexOrEmptyString` / `SpanIDToHexOrEmptyString`: lowercase hex, "" for an empty or all-zero id. */
function hexId(v: unknown): string {
  const s = str(v).toLowerCase();
  return /^0*$/.test(s) ? "" : s;
}

// ---------------------------------------------------------------- pdata Value.AsString

/**
 * A JSON string as pdata writes it inside AsString's arrays and maps: Go's encoder without HTML
 * escaping, so only U+2028/U+2029 differ from JS (checked against the exporter).
 */
function goJsonString(s: string): string {
  return JSON.stringify(s).replace(/[\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
}

class Unsupported extends Error {}

/** Go's float formatting (`encoding/json` and pdata `float64AsString`): ES6 shortest form, with "-0". */
function goFloat(f: number): string {
  if (!Number.isFinite(f)) throw new Unsupported(Number.isNaN(f) ? "NaN" : f > 0 ? "+Inf" : "-Inf");
  return f === 0 && 1 / f < 0 ? "-0" : String(f);
}

function doubleOf(v: unknown): number {
  if (typeof v === "number") return v;
  if (v === "NaN") return Number.NaN;
  if (v === "Infinity") return Number.POSITIVE_INFINITY;
  if (v === "-Infinity") return Number.NEGATIVE_INFINITY;
  return typeof v === "string" ? Number(v) : 0;
}

type Kind = "str" | "bool" | "int" | "double" | "bytes" | "array" | "kvlist" | "empty";

/** pdata's value type: the first AnyValue field present (an empty `{}` is the empty value). */
function kindOf(v: Obj): Kind {
  if ("stringValue" in v || "string_value" in v) return "str";
  if ("boolValue" in v || "bool_value" in v) return "bool";
  if ("intValue" in v || "int_value" in v) return "int";
  if ("doubleValue" in v || "double_value" in v) return "double";
  if ("bytesValue" in v || "bytes_value" in v) return "bytes";
  if ("arrayValue" in v || "array_value" in v) return "array";
  if ("kvlistValue" in v || "kvlist_value" in v) return "kvlist";
  return "empty";
}

const bytesBase64 = (v: unknown): string => Buffer.from(str(v), "base64").toString("base64");
const values = (v: Obj, camel: string, snake: string): unknown[] => arr(obj(field(v, camel, snake)).values);

/** UTF-8 byte order, as Go sorts map keys. */
const byUtf8 = (a: string, b: string): number => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

/** `json.Marshal(value.AsRaw())`; throws `Unsupported` where Go's marshal fails (NaN, Inf). */
function goJson(value: unknown): string {
  const v = obj(value);
  switch (kindOf(v)) {
    case "str":
      return goJsonString(str(field(v, "stringValue", "string_value")));
    case "bool":
      return field(v, "boolValue", "bool_value") === true ? "true" : "false";
    case "int":
      return u64(field(v, "intValue", "int_value")).toString();
    case "double":
      return goFloat(doubleOf(field(v, "doubleValue", "double_value")));
    case "bytes":
      return goJsonString(bytesBase64(field(v, "bytesValue", "bytes_value")));
    case "array":
      return `[${values(v, "arrayValue", "array_value").map(goJson).join(",")}]`;
    case "kvlist": {
      // AsRaw builds a Go map: a repeated key keeps its last value; Marshal sorts the keys.
      const m = new Map<string, unknown>();
      for (const kv of values(v, "kvlistValue", "kvlist_value")) m.set(str(obj(kv).key), obj(kv).value);
      return `{${[...m.keys()].toSorted(byUtf8).map((k) => `${goJsonString(k)}:${goJson(m.get(k))}`).join(",")}}`;
    }
    case "empty":
      return "null";
  }
}

/** pdata `Value.AsString()`. */
export function asString(value: unknown): string {
  const v = obj(value);
  switch (kindOf(v)) {
    case "str":
      return str(field(v, "stringValue", "string_value"));
    case "bool":
      return field(v, "boolValue", "bool_value") === true ? "true" : "false";
    case "int":
      return u64(field(v, "intValue", "int_value")).toString();
    case "double":
      try {
        return goFloat(doubleOf(field(v, "doubleValue", "double_value")));
      } catch (err) {
        if (err instanceof Unsupported) return `json: unsupported value: ${err.message}`;
        throw err;
      }
    case "bytes":
      return bytesBase64(field(v, "bytesValue", "bytes_value"));
    case "array":
    case "kvlist":
      // `jsonStr, _ := json.Marshal(…)`: a failed marshal is the empty string.
      try {
        return goJson(v);
      } catch (err) {
        if (err instanceof Unsupported) return "";
        throw err;
      }
    case "empty":
      return "";
  }
}

/**
 * `AttributesToMap`, after the ClickHouse branch's redaction when `redact` is set. The exporter sorts
 * the map by key (clickhouse-go `orderedmap.CollectN`: Go's `slices.SortFunc`, which is not stable),
 * so the rows hold the keys in byte order whatever their order on the wire, and a repeated key's
 * values in the order Go's sort leaves them (checked against collector-contrib 0.167.0 in
 * clickhouse-m2.int.test.ts).
 */
function attrs(list: unknown, redact: boolean): Pairs {
  const out: Pairs = [];
  for (const kv of arr(list)) {
    const key = str(obj(kv).key);
    if (redact && REDACTED.has(key)) continue;
    out.push([key, asString(obj(kv).value)]);
  }
  return goSortFunc(out, ([a], [b]) => byUtf8(a, b));
}

/**
 * The time fix's value for a log without `timeUnixNano`: pcommon's `Map.Get` finds the first
 * `event.timestamp`; only a string value can match the pattern (OTTL's `IsMatch` renders an int, bool
 * or double with strconv, none of which can).
 */
function fixedTime(list: unknown): bigint | null {
  const kv = arr(list).find((x) => str(obj(x).key) === EVENT_TIMESTAMP_ATTR);
  if (kv === undefined) return null;
  const v = obj(obj(kv).value);
  return kindOf(v) === "str" ? eventTimestampNanos(str(field(v, "stringValue", "string_value"))) : null;
}

/** `GetServiceName`: the first `service.name`, as a string. */
function serviceName(resourceAttrs: unknown): string {
  const kv = arr(resourceAttrs).find((x) => str(obj(x).key) === "service.name");
  return kv === undefined ? "" : asString(obj(kv).value);
}

// ---------------------------------------------------------------- mapping

/** The log rows the exporter inserts for one `ExportLogsServiceRequest` (archive object JSON). */
export function logRows(request: unknown): LogRow[] {
  const rows: LogRow[] = [];
  for (const rl of arr(field(obj(request), "resourceLogs", "resource_logs"))) {
    const r = obj(rl);
    const resAttrs = obj(r.resource).attributes;
    const resource = attrs(resAttrs, true);
    const service = serviceName(resAttrs);
    const resUrl = str(field(r, "schemaUrl", "schema_url"));
    for (const sl of arr(field(r, "scopeLogs", "scope_logs"))) {
      const s = obj(sl);
      const scope = obj(s.scope);
      const scopeAttrs = attrs(scope.attributes, true);
      for (const lr of arr(field(s, "logRecords", "log_records"))) {
        const l = obj(lr);
        const time = u64(field(l, "timeUnixNano", "time_unix_nano"));
        rows.push({
          Timestamp: time !== 0n ? time : (fixedTime(l.attributes) ?? u64(field(l, "observedTimeUnixNano", "observed_time_unix_nano"))),
          TraceId: hexId(field(l, "traceId", "trace_id")),
          SpanId: hexId(field(l, "spanId", "span_id")),
          TraceFlags: Number(u64(l.flags) & 0xffn),
          SeverityText: str(field(l, "severityText", "severity_text")),
          SeverityNumber: enumValue(field(l, "severityNumber", "severity_number"), SEVERITY_NAMES) & 0xff,
          ServiceName: service,
          Body: asString(l.body),
          ResourceSchemaUrl: resUrl,
          ResourceAttributes: resource,
          ScopeSchemaUrl: str(field(s, "schemaUrl", "schema_url")),
          ScopeName: str(scope.name),
          ScopeVersion: str(scope.version),
          ScopeAttributes: scopeAttrs,
          LogAttributes: attrs(l.attributes, true),
        });
      }
    }
  }
  return rows;
}

const U64 = 1n << 64n;

/** The span rows the exporter inserts for one `ExportTraceServiceRequest` (archive object JSON). */
export function spanRows(request: unknown): SpanRow[] {
  const rows: SpanRow[] = [];
  for (const rs of arr(field(obj(request), "resourceSpans", "resource_spans"))) {
    const r = obj(rs);
    const resAttrs = obj(r.resource).attributes;
    const resource = attrs(resAttrs, true);
    const service = serviceName(resAttrs);
    for (const ss of arr(field(r, "scopeSpans", "scope_spans"))) {
      const s = obj(ss);
      const scope = obj(s.scope);
      for (const sp of arr(s.spans)) {
        const p = obj(sp);
        const start = u64(field(p, "startTimeUnixNano", "start_time_unix_nano"));
        const end = u64(field(p, "endTimeUnixNano", "end_time_unix_nano"));
        const status = obj(p.status);
        rows.push({
          Timestamp: start,
          TraceId: hexId(field(p, "traceId", "trace_id")),
          SpanId: hexId(field(p, "spanId", "span_id")),
          ParentSpanId: hexId(field(p, "parentSpanId", "parent_span_id")),
          TraceState: str(field(p, "traceState", "trace_state")),
          SpanName: str(p.name),
          SpanKind: SPAN_KIND_GO[enumValue(p.kind, SPAN_KIND_NAMES)] ?? "",
          ServiceName: service,
          ResourceAttributes: resource,
          ScopeName: str(scope.name),
          ScopeVersion: str(scope.version),
          SpanAttributes: attrs(p.attributes, true),
          Duration: (((end - start) % U64) + U64) % U64,
          StatusCode: STATUS_GO[enumValue(status.code, STATUS_NAMES)] ?? "",
          StatusMessage: str(status.message),
          Events: arr(p.events).map((e) => ({
            Timestamp: u64(field(obj(e), "timeUnixNano", "time_unix_nano")),
            Name: str(obj(e).name),
            Attributes: attrs(obj(e).attributes, true),
          })),
          Links: arr(p.links).map((k) => ({
            TraceId: hexId(field(obj(k), "traceId", "trace_id")),
            SpanId: hexId(field(obj(k), "spanId", "span_id")),
            TraceState: str(field(obj(k), "traceState", "trace_state")),
            // OTTL has no span-link context, so the branch cannot redact links; neither does this.
            Attributes: attrs(obj(k).attributes, false),
          })),
        });
      }
    }
  }
  return rows;
}

// ---------------------------------------------------------------- JSONEachRow

const j = JSON.stringify;

/** `2026-12-21T18:50:09.300000001Z`, read with `date_time_input_format = 'best_effort'` (time-zone independent). */
export function isoNanos(ns: bigint): string {
  const sec = ns / 1_000_000_000n;
  const frac = (ns % 1_000_000_000n).toString().padStart(9, "0");
  return `${new Date(Number(sec) * 1000).toISOString().slice(0, 19)}.${frac}Z`;
}

/** A Map column as a JSON object in pair order, duplicates kept (ClickHouse reads them as written). */
const mapJson = (p: Pairs): string => `{${p.map(([k, v]) => `${j(k)}:${j(v)}`).join(",")}}`;
const list = (xs: readonly string[]): string => `[${xs.join(",")}]`;

/** One JSONEachRow line for `otel_logs`. A pure function of the row: equal rows give equal lines. */
export function logLine(r: LogRow): string {
  return (
    `{"Timestamp":${j(isoNanos(r.Timestamp))},"TraceId":${j(r.TraceId)},"SpanId":${j(r.SpanId)},"TraceFlags":${r.TraceFlags},` +
    `"SeverityText":${j(r.SeverityText)},"SeverityNumber":${r.SeverityNumber},"ServiceName":${j(r.ServiceName)},"Body":${j(r.Body)},` +
    `"ResourceSchemaUrl":${j(r.ResourceSchemaUrl)},"ResourceAttributes":${mapJson(r.ResourceAttributes)},"ScopeSchemaUrl":${j(r.ScopeSchemaUrl)},` +
    `"ScopeName":${j(r.ScopeName)},"ScopeVersion":${j(r.ScopeVersion)},"ScopeAttributes":${mapJson(r.ScopeAttributes)},` +
    `"LogAttributes":${mapJson(r.LogAttributes)}}`
  );
}

/** One JSONEachRow line for `otel_traces`. A pure function of the row. */
export function spanLine(r: SpanRow): string {
  return (
    `{"Timestamp":${j(isoNanos(r.Timestamp))},"TraceId":${j(r.TraceId)},"SpanId":${j(r.SpanId)},"ParentSpanId":${j(r.ParentSpanId)},` +
    `"TraceState":${j(r.TraceState)},"SpanName":${j(r.SpanName)},"SpanKind":${j(r.SpanKind)},"ServiceName":${j(r.ServiceName)},` +
    `"ResourceAttributes":${mapJson(r.ResourceAttributes)},"ScopeName":${j(r.ScopeName)},"ScopeVersion":${j(r.ScopeVersion)},` +
    `"SpanAttributes":${mapJson(r.SpanAttributes)},"Duration":${r.Duration.toString()},"StatusCode":${j(r.StatusCode)},` +
    `"StatusMessage":${j(r.StatusMessage)},` +
    `"Events.Timestamp":${list(r.Events.map((e) => j(isoNanos(e.Timestamp))))},"Events.Name":${list(r.Events.map((e) => j(e.Name)))},` +
    `"Events.Attributes":${list(r.Events.map((e) => mapJson(e.Attributes)))},` +
    `"Links.TraceId":${list(r.Links.map((l) => j(l.TraceId)))},"Links.SpanId":${list(r.Links.map((l) => j(l.SpanId)))},` +
    `"Links.TraceState":${list(r.Links.map((l) => j(l.TraceState)))},"Links.Attributes":${list(r.Links.map((l) => mapJson(l.Attributes)))}}`
  );
}

/** The INSERT for a batch of lines; timestamps are ISO with `Z`, so the server's time zone does not matter. */
export const insertSql = (table: string, lines: readonly string[]): string =>
  `INSERT INTO ${table} SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow\n${lines.join("\n")}`;
