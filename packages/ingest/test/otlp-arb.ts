/** fast-check arbitraries for OTLP/JSON export requests as the archive stores them (ch-rows, ch-replay tests). */
import * as fc from "fast-check";
import { AGENT_IDENTITY_ATTRS } from "@devstation/contracts";

const sv = (s: string): { stringValue: string } => ({ stringValue: s });

const text = fc.string({ maxLength: 12, unit: "grapheme" });
const anyValue: fc.Arbitrary<unknown> = fc.letrec<{ v: unknown }>((tie) => ({
  v: fc.oneof(
    { depthSize: "small" },
    text.map(sv),
    fc.boolean().map((b) => ({ boolValue: b })),
    fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }).map((i) => ({ intValue: i.toString() })),
    fc.double({ noNaN: true, noDefaultInfinity: true }).map((d) => ({ doubleValue: d })),
    fc.constant({}),
    fc.array(tie("v"), { maxLength: 3 }).map((values) => ({ arrayValue: { values } })),
    fc.array(fc.record({ key: text, value: tie("v") }), { maxLength: 3 }).map((values) => ({ kvlistValue: { values } })),
  ),
})).v;
const key = fc.oneof(text, fc.constantFrom(...AGENT_IDENTITY_ATTRS, "service.name", "session.id", "0"));
const attributes = fc.array(fc.record({ key, value: anyValue }), { maxLength: 5 });
const nanos = fc.bigInt({ min: 0n, max: 4_000_000_000_000_000_000n }).map((n) => n.toString());
const hex = (n: number): fc.Arbitrary<string> => fc.stringMatching(new RegExp(`^[0-9a-fA-F]{${n}}$`));

const logRecord = fc.record(
  {
    timeUnixNano: nanos,
    observedTimeUnixNano: nanos,
    severityNumber: fc.integer({ min: 0, max: 24 }),
    severityText: text,
    body: anyValue,
    attributes,
    flags: fc.integer({ min: 0, max: 2 ** 32 - 1 }),
    traceId: hex(32),
    spanId: hex(16),
    eventName: text,
  },
  { requiredKeys: [] },
);
export const logRequest = fc.record({
  resourceLogs: fc.array(
    fc.record({
      schemaUrl: text,
      resource: fc.record({ attributes }),
      scopeLogs: fc.array(fc.record({ schemaUrl: text, scope: fc.record({ name: text, version: text, attributes }), logRecords: fc.array(logRecord, { maxLength: 3 }) }), { maxLength: 2 }),
    }),
    { maxLength: 2 },
  ),
});
const span = fc.record(
  {
    traceId: hex(32),
    spanId: hex(16),
    parentSpanId: hex(16),
    traceState: text,
    name: text,
    kind: fc.integer({ min: 0, max: 5 }),
    startTimeUnixNano: nanos,
    endTimeUnixNano: nanos,
    attributes,
    events: fc.array(fc.record({ timeUnixNano: nanos, name: text, attributes }), { maxLength: 2 }),
    links: fc.array(fc.record({ traceId: hex(32), spanId: hex(16), traceState: text, attributes }), { maxLength: 2 }),
    status: fc.record({ code: fc.integer({ min: 0, max: 2 }), message: text }, { requiredKeys: [] }),
  },
  { requiredKeys: ["startTimeUnixNano"] },
);
export const spanRequest = fc.record({
  resourceSpans: fc.array(
    fc.record({ resource: fc.record({ attributes }), scopeSpans: fc.array(fc.record({ scope: fc.record({ name: text, version: text, attributes }), spans: fc.array(span, { maxLength: 3 }) }), { maxLength: 2 }) }),
    { maxLength: 2 },
  ),
});

