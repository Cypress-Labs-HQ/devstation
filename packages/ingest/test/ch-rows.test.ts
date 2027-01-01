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
import { LOG_COLUMNS, SPAN_COLUMNS, asString, clickhouseRedactProcessor, isoNanos, logLine, logRows, recHashSql, spanLine, spanRows, type LogRow, type SpanRow } from "../src/ch-rows.ts";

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
      EventName: "",
    } satisfies LogRow);
    expect(b).toMatchObject({ Timestamp: 1797879010000000000n, TraceId: "", SpanId: "", SeverityNumber: 13, Body: "", EventName: "codex.x", LogAttributes: [] });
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
      ScopeAttributes: [],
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
const spanMaps = (r: SpanRow): (readonly [string, string])[][] => [r.ResourceAttributes, r.ScopeAttributes, r.SpanAttributes, ...r.Events.map((e) => e.Attributes)];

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
      { ...base, eventName: "e" },
    ];
    const lineOf = (rec: Record<string, unknown>): string => {
      const req = structuredClone(LOG_REQUEST) as { resourceLogs: { scopeLogs: { logRecords: unknown[] }[] }[] };
      const sl = req.resourceLogs[0]?.scopeLogs[0];
      if (sl !== undefined) sl.logRecords = [rec];
      return logRows(req).map(logLine)[0] ?? "";
    };
    const lines = [lineOf(base), ...variants.map(lineOf)];
    expect(new Set(lines).size).toBe(lines.length);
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
  const create = (table: string): string => v2?.statements.find((s) => s.startsWith(`CREATE TABLE IF NOT EXISTS otel.${table}`)) ?? "";
  it("is a rebuild migration", () => {
    expect(v2?.apply).toBe("rebuild");
    expect(sql.startsWith("-- apply: rebuild\n")).toBe(true);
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
