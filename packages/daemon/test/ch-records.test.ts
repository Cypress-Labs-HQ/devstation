/**
 * The ClickHouse row adapter (read-path ch-records.ts) against the index's decoding, with the rows the
 * exporter writes for the same OTLP records (ingest ch-rows.ts, checked against the real exporter in
 * clickhouse-m2.int.test.ts): the record reads the same to every normalize function the views and the
 * fold use, its time and duration are the index's, and its rebuilt raw record compares equal under the
 * raw-view projection (parity-get.ts). No ClickHouse needed: this is the mapping, not the SQL.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { AgentTool } from "@devstation/contracts";
import { logRows, spanRows } from "@devstation/ingest";

type LogRow = ReturnType<typeof logRows>[number];
type SpanRow = ReturnType<typeof spanRows>[number];
import { rowToDecodedRecord, sessionRow, type SessionRow } from "../../read-path/src/ch-records.ts";
import { decodeObject, type DecodedRecord } from "../../read-path/src/decode.ts";
import { classify, eventNameOf, factsOf, FOLD_ATTRIBUTE_KEYS, sessionIdOf, tokenRow, userPromptOf } from "../../read-path/src/normalize.ts";
import { projectRawRecord, valueText } from "../../read-path/src/parity-get.ts";
import { redactIdentity } from "../../read-path/src/redact.ts";

const T0 = Date.parse("2026-11-02T00:00:00.000Z");
type Attr = string | number | boolean;

/** Keys the read path reads (and a few it does not), so values of every type reach normalize. */
const keyArb = fc.oneof(fc.constantFrom(...FOLD_ATTRIBUTE_KEYS, "prompt", "response", "tool_input", "output", "error.message", "user.email"), fc.constantFrom("x.other", "noise"));
const valueArb: fc.Arbitrary<Attr> = fc.oneof(
  fc.constantFrom("claude_code.api_request", "api_request", "user_prompt", "tool_result", "codex.sse_event", "response.completed", "codex.user_prompt", "Bash", "true", "false", "12", "s-1"),
  fc.string({ maxLength: 8 }),
  fc.integer({ min: -5, max: 100_000 }),
  fc.double({ min: -10, max: 1e6, noNaN: true }),
  fc.boolean(),
);
const attrsArb = fc.dictionary(keyArb, valueArb, { maxKeys: 10 });

function anyValue(v: Attr): Record<string, unknown> {
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: v };
}
const kv = (a: Record<string, Attr>) => Object.entries(a).map(([key, v]) => ({ key, value: anyValue(v) }));
const ns = (ms: number, sub: number): string => `${BigInt(ms) * 1_000_000n + BigInt(sub)}`;

const logArb = fc.record({
  ms: fc.integer({ min: T0, max: T0 + 86_400_000 }),
  sub: fc.integer({ min: 0, max: 999_999 }),
  /** No `timeUnixNano`: the time fix takes a valid `event.timestamp`, else the observed time. */
  timeless: fc.boolean(),
  body: fc.option(fc.constantFrom("claude_code.api_request", "codex.sse_event", "hello"), { nil: null }),
  attrs: attrsArb,
  trace: fc.option(fc.constantFrom("0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210"), { nil: null }),
  severity: fc.integer({ min: 0, max: 24 }),
});

const spanArb = fc.record({
  ms: fc.integer({ min: T0, max: T0 + 86_400_000 }),
  sub: fc.integer({ min: 0, max: 999_999 }),
  /** End offset in ns: usually after the start, sometimes before it, sometimes no end. */
  end: fc.oneof(fc.integer({ min: 0, max: 7_200_000_000 }), fc.integer({ min: -5_000_000, max: -1 }), fc.constant(null)),
  name: fc.constantFrom("session_task.turn", "claude_code.llm_request", "claude_code.interaction", "handle_responses", "run_turn"),
  attrs: attrsArb,
  status: fc.constantFrom(0, 1, 2),
  event: fc.option(fc.record({ name: fc.string({ maxLength: 5 }), attrs: attrsArb }), { nil: null }),
});

const resource = (tool: AgentTool) => ({ attributes: kv({ "service.name": tool === "codex" ? "codex_exec" : "claude-code", "devstation.tool": tool, "devstation.worktree": "wt-1", "user.email": "someone@example.invalid" }) });

/** A row as ClickHouse returns it to the session query (JSONEachRow of the columns `ch-session.ts` selects). */
function logAsRow(r: LogRow): SessionRow {
  return sessionRow({ sig: 0, ns: r.Timestamp.toString(), hash: "1", trace: r.TraceId, span: r.SpanId, name: r.Body, scope: r.ScopeName, scope_version: r.ScopeVersion, sev_text: r.SeverityText, sev_num: r.SeverityNumber, flags: r.TraceFlags, attrs: Object.fromEntries(r.LogAttributes), res: Object.fromEntries(r.ResourceAttributes) });
}
function spanAsRow(r: SpanRow): SessionRow {
  return sessionRow({
    sig: 1,
    ns: r.Timestamp.toString(),
    hash: "1",
    trace: r.TraceId,
    span: r.SpanId,
    parent: r.ParentSpanId,
    state: r.TraceState,
    name: r.SpanName,
    kind: r.SpanKind,
    scope: r.ScopeName,
    scope_version: r.ScopeVersion,
    dur: r.Duration.toString(),
    status: r.StatusCode,
    status_msg: r.StatusMessage,
    attrs: Object.fromEntries(r.SpanAttributes),
    res: Object.fromEntries(r.ResourceAttributes),
    events: r.Events.map((e) => [e.Timestamp.toString(), e.Name, Object.fromEntries(e.Attributes)]),
    links: r.Links.map((l) => [l.TraceId, l.SpanId, l.TraceState, Object.fromEntries(l.Attributes)]),
  });
}

/** Everything the views and the fold read of a record. */
function reading(tool: AgentTool, r: DecodedRecord): unknown {
  return {
    signal: r.signal,
    at: r.at,
    durationMs: r.durationMs,
    traceId: r.traceId,
    spanId: r.spanId,
    parentSpanId: r.parentSpanId,
    session: sessionIdOf(tool, r),
    event: eventNameOf(tool, r),
    classify: classify(tool, r),
    facts: factsOf(tool, r),
    token: tokenRow(tool, r, "k"),
    prompt: userPromptOf(tool, r),
    resource: Object.fromEntries(Object.entries(r.resource).map(([k, v]) => [k, valueText(v)])),
  };
}

describe("ClickHouse rows read as the index's records", () => {
  it("property: logs (with and without their own time) read the same to every normalize function, and their raw records project equal", async () => {
    await fc.assert(
      fc.property(fc.constantFrom<AgentTool>("claude-code", "codex"), fc.array(logArb, { minLength: 1, maxLength: 5 }), (tool, logs) => {
        const logRecords = logs.map((l) => {
          const attrs = l.timeless ? { ...l.attrs, "event.timestamp": new Date(l.ms).toISOString() } : l.attrs;
          return {
            ...(l.timeless ? { observedTimeUnixNano: ns(l.ms + 5, 0) } : { timeUnixNano: ns(l.ms, l.sub) }),
            ...(l.severity === 0 ? {} : { severityNumber: l.severity }),
            ...(l.body === null ? {} : { body: { stringValue: l.body } }),
            attributes: kv(attrs),
            ...(l.trace === null ? {} : { traceId: l.trace }),
          };
        });
        const json = { resourceLogs: [{ resource: resource(tool), scopeLogs: [{ scope: { name: "s" }, logRecords }] }] };
        const decoded = decodeObject(new TextEncoder().encode(JSON.stringify(json))).records.map(redactIdentity);
        const rows = logRows(json).map(logAsRow);
        expect(rows).toHaveLength(decoded.length);
        decoded.forEach((d, i) => {
          const row = rows[i];
          if (row === undefined) throw new Error("row");
          const c = rowToDecodedRecord(row, true);
          expect(reading(tool, c)).toEqual(reading(tool, d));
          expect(projectRawRecord("logs", c.raw)).toEqual(projectRawRecord("logs", d.raw));
        });
      }),
    );
  });

  it("property: spans (ends before the start or missing included) read the same, and their raw records project equal", async () => {
    await fc.assert(
      fc.property(fc.constantFrom<AgentTool>("claude-code", "codex"), fc.array(spanArb, { minLength: 1, maxLength: 5 }), (tool, spans) => {
        const list = spans.map((s, i) => ({
          traceId: "0123456789abcdef0123456789abcdef",
          spanId: (i + 1).toString(16).padStart(16, "0"),
          name: s.name,
          kind: 1,
          startTimeUnixNano: ns(s.ms, s.sub),
          ...(s.end === null ? {} : { endTimeUnixNano: (BigInt(ns(s.ms, s.sub)) + BigInt(s.end)).toString() }),
          attributes: kv(s.attrs),
          ...(s.event === null ? {} : { events: [{ timeUnixNano: ns(s.ms, 0), name: s.event.name, attributes: kv(s.event.attrs) }] }),
          status: { code: s.status },
        }));
        const json = { resourceSpans: [{ resource: resource(tool), scopeSpans: [{ scope: { name: "s" }, spans: list }] }] };
        const decoded = decodeObject(new TextEncoder().encode(JSON.stringify(json))).records.map(redactIdentity);
        const rows = spanRows(json).map(spanAsRow);
        expect(rows).toHaveLength(decoded.length);
        decoded.forEach((d, i) => {
          const row = rows[i];
          if (row === undefined) throw new Error("row");
          const c = rowToDecodedRecord(row, true);
          expect(reading(tool, c)).toEqual(reading(tool, d));
          expect(c.statusCode).toBe(d.statusCode);
          expect(projectRawRecord("traces", c.raw)).toEqual(projectRawRecord("traces", d.raw));
        });
      }),
    );
  });
});
