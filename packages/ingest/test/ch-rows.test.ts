/**
 * Archive records to exporter rows (ch-rows.ts): pdata's AsString, the exporter's column semantics,
 * redaction, and the record hash's inputs. The real exporter is compared in ch-parity.int.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { AGENT_IDENTITY_ATTRS } from "@devstation/contracts";
import { MIGRATIONS_DIR, loadMigrations } from "../src/ch-migrate.ts";
import { logRequest, spanRequest } from "./otlp-arb.ts";
import { LOG_COLUMNS, SPAN_COLUMNS, asString, clickhouseRedactProcessor, clickhouseTimeProcessor, eventTimestampNanos, isoNanos, logLine, logRows, recHashSql, spanLine, spanRows, type LogRow, type SpanRow } from "../src/ch-rows.ts";

const sv = (s: string): { stringValue: string } => ({ stringValue: s });
const kv = (key: string, value: unknown): { key: string; value: unknown } => ({ key, value });

describe("asString (pdata Value.AsString)", () => {
  it("strings, bools, ints, bytes and the empty value", () => {
    expect(asString(sv("a"))).toBe("a");
    expect(asString({ boolValue: true })).toBe("true");
    expect(asString({ boolValue: false })).toBe("false");
    expect(asString({ intValue: "9007199254740993" })).toBe("9007199254740993");
    expect(asString({ intValue: -5 })).toBe("-5");
    expect(asString({ bytesValue: "aGk=" })).toBe("aGk=");
    expect(asString({})).toBe("");
    expect(asString(undefined)).toBe("");
  });

  it("doubles as Go formats them (ES6 shortest form, exponent below 1e-6 and from 1e21, -0 kept)", () => {
    expect(asString({ doubleValue: 0.1 })).toBe("0.1");
    expect(asString({ doubleValue: 3 })).toBe("3");
    expect(asString({ doubleValue: 1e21 })).toBe("1e+21");
    expect(asString({ doubleValue: 123456789012345680000 })).toBe("123456789012345680000");
    expect(asString({ doubleValue: 1.5e-7 })).toBe("1.5e-7");
    expect(asString({ doubleValue: 0.000001 })).toBe("0.000001");
    expect(asString({ doubleValue: -0 })).toBe("-0");
    expect(asString({ doubleValue: "NaN" })).toBe("json: unsupported value: NaN");
    expect(asString({ doubleValue: "-Infinity" })).toBe("json: unsupported value: -Inf");
  });

  it("arrays and maps as the exporter writes them: no HTML escapes, map keys sorted, a repeated key's last value", () => {
    expect(asString({ arrayValue: { values: [sv("<a&b>"), { intValue: "1" }, { doubleValue: 2.5 }, { boolValue: true }, {}, { bytesValue: "AA==" }] } })).toBe(String.raw`["<a&b>",1,2.5,true,null,"AA=="]`);
    expect(asString({ arrayValue: {} })).toBe("[]");
    expect(asString({ kvlistValue: { values: [kv("b", sv("1")), kv("a", { arrayValue: { values: [sv("x")] } }), kv("b", sv("2"))] } })).toBe('{"a":["x"],"b":"2"}');
    expect(asString({ arrayValue: { values: [sv("\u2028\n\t\u0001\"")] } })).toBe(String.raw`["\u2028\n\t\u0001\""]`);
    // A NaN inside makes Go's marshal fail: AsString is then the empty string.
    expect(asString({ arrayValue: { values: [{ doubleValue: "NaN" }] } })).toBe("");
  });
});

const LOG_REQUEST = {
  resourceLogs: [
    {
      schemaUrl: "https://opentelemetry.io/schemas/1.0",
      resource: { attributes: [kv("service.name", sv("claude-code")), kv("devstation.tool", sv("claude-code")), kv("user.email", sv("someone@example.com"))] },
      scopeLogs: [
        {
          schemaUrl: "s",
          scope: { name: "com.anthropic.claude_code.events", version: "2.1", attributes: [kv("organization.id", sv("o"))] },
          logRecords: [
            {
              timeUnixNano: "1797879009300000001",
              observedTimeUnixNano: "1797879009400000000",
              severityNumber: 9,
              severityText: "INFO",
              body: sv("claude_code.api_request"),
              attributes: [kv("event.name", sv("api_request")), kv("user.id", sv("u")), kv("cost_usd", { doubleValue: 0.25 }), kv("7", { intValue: "3" })],
              flags: 257,
              traceId: "0AF7651916CD43DD8448EB211C80319C",
              spanId: "00f067aa0ba902b7",
              eventName: "",
            },
            // No time: the exporter takes the observed time. No ids, no body.
            { observedTimeUnixNano: "1797879010000000000", severityNumber: "SEVERITY_NUMBER_WARN", eventName: "codex.x", traceId: "00000000000000000000000000000000" },
          ],
        },
      ],
    },
  ],
};

describe("logRows", () => {
  it("maps each record to the exporter's columns, redacted", () => {
    const [a, b] = logRows(LOG_REQUEST);
    expect(a).toEqual({
      Timestamp: 1797879009300000001n,
      TraceId: "0af7651916cd43dd8448eb211c80319c",
      SpanId: "00f067aa0ba902b7",
      TraceFlags: 1,
      SeverityText: "INFO",
      SeverityNumber: 9,
      ServiceName: "claude-code",
      Body: "claude_code.api_request",
      ResourceSchemaUrl: "https://opentelemetry.io/schemas/1.0",
      ResourceAttributes: [
        ["devstation.tool", "claude-code"],
        ["service.name", "claude-code"],
      ],
      ScopeSchemaUrl: "s",
      ScopeName: "com.anthropic.claude_code.events",
      ScopeVersion: "2.1",
      ScopeAttributes: [],
      LogAttributes: [
        ["7", "3"],
        ["cost_usd", "0.25"],
        ["event.name", "api_request"],
      ],
    } satisfies LogRow);
    // eventName is not a column (migration 003): the exporter inserts it only if its start-up check saw the column.
    expect(b).toEqual({ ...b, Timestamp: 1797879010000000000n, TraceId: "", SpanId: "", SeverityNumber: 13, Body: "", LogAttributes: [] });
    expect(b === undefined ? "" : logLine(b)).not.toContain("EventName");
  });

  it("maps hold their keys in byte order, as the exporter's rows do; the line keeps that order and a repeated key", () => {
    const [a] = logRows(LOG_REQUEST);
    const line = a === undefined ? "" : logLine(a);
    expect(line).toContain('"LogAttributes":{"7":"3","cost_usd":"0.25","event.name":"api_request"}');
    const [dup] = logRows({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: [kv("b", sv("1")), kv("Z", sv("2")), kv("b", sv("3")), kv("é", sv("4")), kv("z", sv("5"))] }] }] }] });
    expect(dup === undefined ? "" : logLine(dup)).toContain('"LogAttributes":{"Z":"2","b":"1","b":"3","z":"5","é":"4"}');
    expect(line).toContain('"Timestamp":"2026-12-21T18:50:09.300000001Z"');
  });
});

const SPAN_REQUEST = {
  resourceSpans: [
    {
      resource: { attributes: [kv("service.name", sv("codex")), kv("user.account_uuid", sv("x"))] },
      scopeSpans: [
        {
          scope: { name: "codex_otel", version: "0.179" },
          spans: [
            {
              traceId: "5b8efff798038103d269b633813fc60c",
              spanId: "eee19b7ec3c1b174",
              parentSpanId: "eee19b7ec3c1b173",
              traceState: "k=v",
              name: "session_task.turn",
              kind: 1,
              startTimeUnixNano: "1000",
              endTimeUnixNano: "4000",
              attributes: [kv("turn.id", sv("t1")), kv("turn.id", sv("t1-dup")), kv("user.email", sv("e"))],
              events: [{ timeUnixNano: "2000", name: "ev", attributes: [kv("n", { intValue: "1" }), kv("user.id", sv("u"))] }],
              links: [{ traceId: "5b8efff798038103d269b633813fc60d", spanId: "eee19b7ec3c1b175", traceState: "", attributes: [kv("user.id", sv("kept"))] }],
              status: { code: 2, message: "boom" },
            },
            { traceId: "5b8efff798038103d269b633813fc60c", spanId: "aaa19b7ec3c1b174", name: "x", kind: "SPAN_KIND_SERVER", startTimeUnixNano: "10", endTimeUnixNano: "5", status: {} },
          ],
        },
      ],
    },
  ],
};

describe("spanRows", () => {
  it("maps each span to the exporter's columns, redacted (links are not: OTTL cannot reach them)", () => {
    const [a, b] = spanRows(SPAN_REQUEST);
    expect(a).toEqual({
      Timestamp: 1000n,
      TraceId: "5b8efff798038103d269b633813fc60c",
      SpanId: "eee19b7ec3c1b174",
      ParentSpanId: "eee19b7ec3c1b173",
      TraceState: "k=v",
      SpanName: "session_task.turn",
      SpanKind: "Internal",
      ServiceName: "codex",
      ResourceAttributes: [["service.name", "codex"]],
      ScopeName: "codex_otel",
      ScopeVersion: "0.179",
      SpanAttributes: [
        ["turn.id", "t1"],
        ["turn.id", "t1-dup"],
      ],
      Duration: 3000n,
      StatusCode: "Error",
      StatusMessage: "boom",
      Events: [{ Timestamp: 2000n, Name: "ev", Attributes: [["n", "1"]] }],
      Links: [{ TraceId: "5b8efff798038103d269b633813fc60d", SpanId: "eee19b7ec3c1b175", TraceState: "", Attributes: [["user.id", "kept"]] }],
    } satisfies SpanRow);
    // End before start wraps like Go's uint64 subtraction.
    expect(b).toMatchObject({ SpanKind: "Server", StatusCode: "Unset", ParentSpanId: "", Duration: 2n ** 64n - 5n });
  });

  it("the line keeps duplicate keys and writes the Nested columns as arrays", () => {
    const [a] = spanRows(SPAN_REQUEST);
    const line = a === undefined ? "" : spanLine(a);
    expect(line).toContain('"SpanAttributes":{"turn.id":"t1","turn.id":"t1-dup"}');
    expect(line).toContain('"Events.Timestamp":["1970-01-01T00:00:00.000002000Z"],"Events.Name":["ev"],"Events.Attributes":[{"n":"1"}]');
  });
});

describe("isoNanos", () => {
  it("writes nanoseconds in UTC", () => {
    expect(isoNanos(0n)).toBe("1970-01-01T00:00:00.000000000Z");
    expect(isoNanos(1797879009300000001n)).toBe("2026-12-21T18:50:09.300000001Z");
  });
});

// ---------------------------------------------------------------- properties

const IDENTITY = new Set(AGENT_IDENTITY_ATTRS);
const logMaps = (r: LogRow): (readonly [string, string])[][] => [r.ResourceAttributes, r.ScopeAttributes, r.LogAttributes];
const spanMaps = (r: SpanRow): (readonly [string, string])[][] => [r.ResourceAttributes, r.SpanAttributes, ...r.Events.map((e) => e.Attributes)];

describe("properties", () => {
  it("the mapping is a pure function of the record: same input, same rows and lines; the input is not changed", async () => {
    await fc.assert(
      fc.property(logRequest, spanRequest, (logs, spans) => {
        const l0 = structuredClone(logs);
        const s0 = structuredClone(spans);
        expect(logRows(logs)).toEqual(logRows(structuredClone(logs)));
        expect(spanRows(spans)).toEqual(spanRows(structuredClone(spans)));
        expect(logRows(logs).map(logLine)).toEqual(logRows(l0).map(logLine));
        expect(spanRows(spans).map(spanLine)).toEqual(spanRows(s0).map(spanLine));
        expect(logs).toEqual(l0);
        expect(spans).toEqual(s0);
      }),
    );
  });

  it("the record key (every exporter column, the rec_hash inputs) is collision-free: equal lines exactly when the rows are equal", async () => {
    await fc.assert(
      fc.property(logRequest, logRequest, (a, b) => {
        for (const x of logRows(a)) for (const y of logRows(b)) expect(logLine(x) === logLine(y)).toBe(JSON.stringify(x, big) === JSON.stringify(y, big));
      }),
    );
    await fc.assert(
      fc.property(spanRequest, spanRequest, (a, b) => {
        for (const x of spanRows(a)) for (const y of spanRows(b)) expect(spanLine(x) === spanLine(y)).toBe(JSON.stringify(x, big) === JSON.stringify(y, big));
      }),
    );
  });

  it("a record that differs in any one field gives a different line", () => {
    const base = LOG_REQUEST.resourceLogs[0]?.scopeLogs[0]?.logRecords[0] ?? {};
    const variants: Record<string, unknown>[] = [
      { ...base, timeUnixNano: "1797879009300000002" },
      { ...base, traceId: "1af7651916cd43dd8448eb211c80319c" },
      { ...base, spanId: "10f067aa0ba902b7" },
      { ...base, flags: 2 },
      { ...base, severityText: "WARN" },
      { ...base, severityNumber: 10 },
      { ...base, body: sv("other") },
      { ...base, attributes: [kv("event.name", sv("api_request"))] },
    ];
    const lineOf = (rec: Record<string, unknown>): string => {
      const req = structuredClone(LOG_REQUEST) as { resourceLogs: { scopeLogs: { logRecords: unknown[] }[] }[] };
      const sl = req.resourceLogs[0]?.scopeLogs[0];
      if (sl !== undefined) sl.logRecords = [rec];
      return logRows(req).map(logLine)[0] ?? "";
    };
    const lines = [lineOf(base), ...variants.map(lineOf)];
    expect(new Set(lines).size).toBe(lines.length);
    // eventName is no column since migration 003: records that differ only there are one row.
    expect(lineOf({ ...base, eventName: "e" })).toBe(lineOf(base));
  });

  it("no identity key reaches a redacted map", async () => {
    await fc.assert(
      fc.property(logRequest, spanRequest, (logs, spans) => {
        for (const m of [...logRows(logs).flatMap(logMaps), ...spanRows(spans).flatMap(spanMaps)]) for (const [k] of m) expect(IDENTITY.has(k)).toBe(false);
      }),
    );
  });
});

function big(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? `${v.toString()}n` : v;
}

// ---------------------------------------------------------------- the migration agrees

/** Columns an INSERT writes: those without MATERIALIZED; a Nested column's subcolumns as the exporter names them. */
const inserted = (stmt: string): string[] =>
  stmt
    .split("\n")
    .map((l) => /^\s*`([A-Za-z_]+)` (.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null && !/\bMATERIALIZED\b/.test(m[2] ?? ""))
    .flatMap((m) => {
      const nested = /^Nested\((.*)\) CODEC/.exec(m[2] ?? "");
      if (nested === null) return [m[1] ?? ""];
      return [...(nested[1] ?? "").matchAll(/(?:^|, )([A-Za-z]+) (?=[A-Z])/g)].map((sub) => `${m[1] ?? ""}.${sub[1] ?? ""}`);
    });

describe("migration 002 agrees with the mapping", () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, "002_dedupe_dimensions.sql"), "utf8");
  const v2 = loadMigrations(MIGRATIONS_DIR).find((m) => m.version === 2);
  it("is a rebuild migration", () => {
    expect(v2?.apply).toBe("rebuild");
    expect(sql.startsWith("-- apply: rebuild\n")).toBe(true);
  });
});

describe("the raw tables as the latest migration creates them agree with the mapping", () => {
  const latest = loadMigrations(MIGRATIONS_DIR).toReversed();
  const create = (table: string): string => latest.flatMap((m) => m.statements).find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS otel.${table}`)) ?? "";

  it("migration 003 recreates both raw tables empty and asks for the whole archive to be replayed", () => {
    const v3 = latest.find((m) => m.version === 3);
    expect(v3?.sql.startsWith("-- apply: alter\n-- replay: all\n")).toBe(true);
    expect(v3?.statements.map((st) => /^(DROP TABLE IF EXISTS|CREATE TABLE IF NOT EXISTS) (\S+)/.exec(st)?.slice(1).join(" "))).toEqual([
      "DROP TABLE IF EXISTS otel.otel_logs",
      "CREATE TABLE IF NOT EXISTS otel.otel_logs",
      "DROP TABLE IF EXISTS otel.otel_traces",
      "CREATE TABLE IF NOT EXISTS otel.otel_traces",
    ]);
  });

  it("no exporter feature column: EventName (logs) and ScopeAttributes (spans) are gone", () => {
    expect(inserted(create("otel_logs"))).not.toContain("EventName");
    expect(inserted(create("otel_traces"))).not.toContain("ScopeAttributes");
  });

  it("rec_hash hashes exactly the columns the exporter inserts", () => {
    expect(create("otel_logs")).toContain(`\`rec_hash\` UInt64 MATERIALIZED ${recHashSql(LOG_COLUMNS)},`);
    expect(create("otel_traces")).toContain(`\`rec_hash\` UInt64 MATERIALIZED ${recHashSql(SPAN_COLUMNS)},`);
    expect(inserted(create("otel_logs")).toSorted()).toEqual([...LOG_COLUMNS].toSorted());
    expect(inserted(create("otel_traces")).toSorted()).toEqual([...SPAN_COLUMNS].toSorted());
  });

  it("both raw tables are ReplacingMergeTree ending their ORDER BY in rec_hash", () => {
    for (const t of ["otel_logs", "otel_traces"]) {
      expect(create(t)).toMatch(/ENGINE = ReplacingMergeTree\nPARTITION BY toDate\(Timestamp\)\nORDER BY \(tool, session_id, Timestamp, rec_hash\)/);
    }
  });

  it("the Codex session fallback (thread_id) is in both tables", () => {
    expect(create("otel_logs")).toContain("LogAttributes['thread_id']");
    expect(create("otel_traces")).toContain("SpanAttributes['thread_id']");
  });
});

describe("clickhouseRedactProcessor", () => {
  it("deletes the identity keys in every context OTTL reaches", () => {
    const p = clickhouseRedactProcessor() as { log_statements: { context: string; statements: string[] }[]; trace_statements: { context: string; statements: string[] }[] };
    expect(p.log_statements.map((s) => s.context)).toEqual(["resource", "scope", "log"]);
    expect(p.trace_statements.map((s) => s.context)).toEqual(["resource", "scope", "span", "spanevent"]);
    const re = /"(.*)"\)$/.exec(p.log_statements[0]?.statements[0] ?? "")?.[1]?.replace(/\\\\/g, "\\") ?? "";
    for (const k of AGENT_IDENTITY_ATTRS) expect(new RegExp(re).test(k)).toBe(true);
    expect(new RegExp(re).test("user.emailx")).toBe(false);
    expect(new RegExp(re).test("userXemail")).toBe(false);
  });
});

const OBSERVED = "1797567332277483000";
const ets = (v: unknown): Record<string, unknown> => ({ observedTimeUnixNano: OBSERVED, attributes: [kv("event.timestamp", v)] });
const one = (record: Record<string, unknown>): bigint => logRows({ resourceLogs: [{ resource: {}, scopeLogs: [{ logRecords: [record] }] }] })[0]?.Timestamp ?? -1n;

describe("the log time fix (M3, clickhouseTimeProcessor)", () => {

  it("a log without timeUnixNano takes its event.timestamp (to the millisecond), as the read path does", () => {
    expect(one(ets(sv("2026-12-18T04:15:32.277Z")))).toBe(1797567332277000000n);
  });

  it("keeps the observed time when event.timestamp is missing, not a string, or not a real ISO millisecond time", () => {
    expect(one({ observedTimeUnixNano: OBSERVED })).toBe(BigInt(OBSERVED));
    // Each refused by the pattern or by Go's time parser (checked against collector-contrib 0.167.0).
    for (const v of [{ intValue: "5" }, sv("2026-12-18T04:15:32.27Z"), sv("2026-02-31T00:00:00.000Z"), sv("2026-12-18T24:00:00.000Z"), sv("2026-12-18T23:59:60.000Z"), sv("1999-12-31T23:59:59.999Z"), sv("2026-12-18 04:15:32.277Z")]) {
      expect(one(ets(v))).toBe(BigInt(OBSERVED));
    }
  });

  it("never overrides a record's own time", () => {
    expect(one({ timeUnixNano: "1797567332000000001", ...ets(sv("2026-12-18T04:15:32.277Z")) })).toBe(1797567332000000001n);
  });

  it("the first event.timestamp counts (pcommon Map.Get)", () => {
    expect(one({ observedTimeUnixNano: OBSERVED, attributes: [kv("event.timestamp", sv("2026-12-18T04:15:32.277Z")), kv("event.timestamp", sv("2026-12-19T00:00:00.000Z"))] })).toBe(1797567332277000000n);
  });

  it("property: every millisecond of 2000-2099 round-trips; any other string is refused", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: Date.parse("2000-01-01T00:00:00.000Z"), max: Date.parse("2099-12-31T23:59:59.999Z") }), (ms) => {
        expect(eventTimestampNanos(new Date(ms).toISOString())).toBe(BigInt(ms) * 1_000_000n);
      }),
    );
    await fc.assert(
      fc.property(fc.string(), (s) => {
        const n = eventTimestampNanos(s);
        if (n !== null) expect(new Date(Number(n / 1_000_000n)).toISOString()).toBe(s);
      }),
    );
  });

  it("the OTTL statement: only for a record without time, with the same pattern", () => {
    const p = clickhouseTimeProcessor() as { log_statements: { context: string; statements: string[] }[] };
    expect(p.log_statements).toHaveLength(1);
    const [stmt = ""] = p.log_statements[0]?.statements ?? [];
    expect(stmt).toMatch(/^set\(log\.time, Time\(log\.attributes\["event\.timestamp"\], "%Y-%m-%dT%H:%M:%S\.%LZ", "UTC"\)\) where log\.time_unix_nano == 0 and IsMatch\(/);
    const pattern = /IsMatch\(log\.attributes\["event\.timestamp"\], "(.*)"\)$/.exec(stmt)?.[1]?.replace(/\\\\/g, "\\") ?? "";
    expect(new RegExp(pattern).test("2026-12-18T04:15:32.277Z")).toBe(true);
    expect(new RegExp(pattern).test("2026-12-18T04:15:32.27Z")).toBe(false);
  });
});
