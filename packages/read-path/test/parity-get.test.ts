/** telemetry_get tolerances (parity-get.ts): what may differ between the index's and ClickHouse's answers, and nothing else. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { LOCATOR_SLACK_MS, comparableGet, projectRawRecord, sameLocator, valueText } from "../src/parity-get.ts";
import { diffAnswers } from "../src/parity.ts";
import { otlpOfRow, sessionRow } from "../src/ch-records.ts";

const HOUR = 3_600_000;
const T = Date.parse("2026-11-02T10:00:00Z");
const hourPath = (ms: number): string => new Date(ms).toISOString().slice(0, 13).replace(/[-T]/g, "/");
const indexKey = (ms: number, signal = "logs", tool = "claude-code") => `agent/${tool}/${signal}/${hourPath(ms)}/logs_0194_0001.json.gz`;
const locator = (ms: number, signal = "logs", tool = "claude-code") => `agent/${tool}/${signal}/${hourPath(ms)}/`;

describe("keys", () => {
  it("property: an index key and a locator match when tool and signal agree and their hours are at most an hour apart", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: -5, max: 5 }), fc.constantFrom("logs", "traces"), fc.constantFrom("logs", "traces"), (dh, s1, s2) => {
        expect(sameLocator(indexKey(T + dh * HOUR, s1), locator(T, s2))).toBe(s1 === s2 && Math.abs(dh) * HOUR <= LOCATOR_SLACK_MS);
      }),
    );
    expect(sameLocator(indexKey(T, "logs", "codex"), locator(T))).toBe(false);
    expect(sameLocator("index/agent/x.json", locator(T))).toBe(false);
  });
});

const entry = (at: number, name: string, key: string) => ({ at: new Date(at).toISOString(), type: "other", name, source_key: key });
const timeline = (entries: unknown[], next: string | null = null) => ({ view: "timeline", kind: "agent", id: "s", entries, next_cursor: next });

describe("timeline and raw pages", () => {
  it("records of one millisecond may come in any order; anything else in the page must agree", () => {
    const a = timeline([entry(T, "a", indexKey(T)), entry(T, "b", indexKey(T)), entry(T + 1, "c", indexKey(T + HOUR))]);
    const b = timeline([entry(T, "b", locator(T)), entry(T, "a", locator(T)), entry(T + 1, "c", locator(T))]);
    expect(diffAnswers("telemetry_get", a, b)).toEqual([]);
    // Across milliseconds the order is exact.
    const swapped = timeline([entry(T + 1, "c", locator(T)), entry(T, "b", locator(T)), entry(T, "a", locator(T))]);
    expect(diffAnswers("telemetry_get", a, swapped)).not.toEqual([]);
    expect(diffAnswers("telemetry_get", a, timeline([entry(T, "b", locator(T)), entry(T, "x", locator(T)), entry(T + 1, "c", locator(T))]))).not.toEqual([]);
    // A key two hours off is another record's.
    expect(diffAnswers("telemetry_get", a, timeline([entry(T, "a", locator(T)), entry(T, "b", locator(T)), entry(T + 1, "c", locator(T + 3 * HOUR))]))).not.toEqual([]);
  });

  it("the cap may cut the pages after different records; the shorter page must say there is more, and the last millisecond run is not compared", () => {
    const all = [entry(T, "a", indexKey(T)), entry(T + 1, "b", indexKey(T)), entry(T + 2, "c", indexKey(T)), entry(T + 2, "d", indexKey(T))];
    const ch = all.map((e) => ({ ...e, source_key: locator(T) }));
    expect(diffAnswers("telemetry_get", timeline(all.slice(0, 2), "i"), timeline(ch.slice(0, 3), "c"))).toEqual([]);
    expect(diffAnswers("telemetry_get", timeline(all.slice(0, 3), "i"), timeline(ch.slice(0, 4), null))).toEqual([]);
    // The index says it is done with fewer records than ClickHouse has.
    expect(diffAnswers("telemetry_get", timeline(all.slice(0, 2), null), timeline(ch.slice(0, 3), "c")).map((d) => d.path)).toEqual(["page"]);
    // Both done: the same records.
    expect(diffAnswers("telemetry_get", timeline(all, null), timeline(ch.slice(0, 3), null)).map((d) => d.path)).toContain("page");
    // The same length, one says there is more.
    expect(diffAnswers("telemetry_get", timeline(all, null), timeline(ch, "c")).map((d) => d.path)).toContain("page");
  });

  it("cursors are each backend's own and are not compared; ids and views are", () => {
    expect(diffAnswers("telemetry_get", timeline([], "x"), timeline([], "y"))).toEqual([]);
    expect(diffAnswers("telemetry_get", { ...timeline([]), id: "a" }, { ...timeline([]), id: "b" })).not.toEqual([]);
  });
});

const view = (over: Record<string, unknown> = {}) => ({
  raw_keys: [indexKey(T), indexKey(T, "traces")],
  raw_keys_total: 2,
  raw_keys_truncated: false,
  turns: { count: 1, top: [{ turn_id: "t1" }] },
  by_model: { m: { requests: 1 } },
  totals: { requests: 1 },
  insights: { tools: [{ name: "Bash" }] },
  last_seen_at: new Date(T).toISOString(),
  ...over,
});
const summary = (session: unknown) => ({ view: "summary", kind: "agent", session, canonical: [], spans: [], source_keys: ["k"] });

describe("summary", () => {
  it("raw keys are hour locators: matched within an hour; their totals (objects vs hours) are not compared", () => {
    const ch = view({ raw_keys: [locator(T), locator(T - HOUR, "traces")], raw_keys_total: 5 });
    expect(diffAnswers("telemetry_get", summary(view()), summary(ch))).toEqual([]);
    expect(diffAnswers("telemetry_get", summary(view()), summary(view({ raw_keys: [locator(T)] })))).not.toEqual([]);
    expect(diffAnswers("telemetry_get", summary(view()), summary(view({ raw_keys: [locator(T), locator(T + 3 * HOUR, "traces")] })))).not.toEqual([]);
    // Truncated lists: the first keys.
    const many = view({ raw_keys: [indexKey(T)], raw_keys_total: 30, raw_keys_truncated: true });
    expect(diffAnswers("telemetry_get", summary(many), summary(view({ raw_keys: [locator(T), locator(T + 5 * HOUR)], raw_keys_total: 21, raw_keys_truncated: true })))).toEqual([]);
  });

  it("a fuller stage on one side (shorter keys fit) is compared at the other side's stage; the rest stays exact", () => {
    const full = view({ raw_keys: [locator(T), locator(T, "traces")] });
    const lean = view({ raw_keys: [], raw_keys_truncated: true });
    const leaner = view({ raw_keys: [], raw_keys_truncated: true, turns: { count: 1, top: [] } });
    const leanest = view({ raw_keys: [], raw_keys_truncated: true, turns: { count: 1, top: [] }, by_model: {}, insights: { tools: [] } });
    for (const s of [lean, leaner, leanest]) expect(diffAnswers("telemetry_get", summary(s), summary(full))).toEqual([]);
    expect(diffAnswers("telemetry_get", summary(leaner), summary(view({ raw_keys: [locator(T)], turns: { count: 2, top: [{ turn_id: "t1" }] } })))).not.toEqual([]);
    expect(comparableGet(summary(lean), summary(full))).toEqual(comparableGet(summary(lean), summary(lean)));
  });
});

const rec = (attrs: [string, string][]) => ({ startTimeUnixNano: "1", endTimeUnixNano: "2", name: "n", attributes: attrs.map(([key, v]) => ({ key, value: { stringValue: v } })) });

describe("raw records", () => {
  const typed = {
    timeUnixNano: "1762077600123456789",
    observedTimeUnixNano: "1762077600200000000",
    body: { stringValue: "claude_code.api_request" },
    attributes: [
      { key: "session.id", value: { stringValue: "s" } },
      { key: "input_tokens", value: { intValue: "12" } },
      { key: "cost_usd", value: { doubleValue: 0.0001234 } },
      { key: "ok", value: { boolValue: true } },
      { key: "list", value: { arrayValue: { values: [{ stringValue: "a" }, { intValue: "1" }] } } },
      { key: "user.email", value: { stringValue: "someone@example.invalid" } },
    ],
    traceId: "ABCDEF0123456789ABCDEF0123456789",
    spanId: "0000000000000000",
    eventName: "api_request",
  };

  it("a record compares as what the exporter keeps: values as text, lowercase ids, no zero ids, no observed time, event name or identity", () => {
    const row = sessionRow({
      sig: 0,
      ns: "1762077600123456789",
      hash: "1",
      trace: "abcdef0123456789abcdef0123456789",
      span: "",
      name: "claude_code.api_request",
      attrs: { "session.id": "s", input_tokens: "12", cost_usd: "0.0001234", ok: "true", list: '["a",1]' },
    });
    expect(projectRawRecord("logs", otlpOfRow(row))).toEqual(projectRawRecord("logs", typed));
    expect(projectRawRecord("logs", otlpOfRow({ ...row, attrs: { ...row.attrs, ok: "false" } }))).not.toEqual(projectRawRecord("logs", typed));
  });

  it("a key repeated in the attribute list compares as one entry with its last value (a ClickHouse map holds one)", () => {
    expect(projectRawRecord("traces", rec([["thread.id", "1"], ["a", "x"], ["thread.id", "2"]]))).toEqual(projectRawRecord("traces", rec([["a", "x"], ["thread.id", "2"]])));
    expect(projectRawRecord("traces", rec([["thread.id", "1"], ["thread.id", "2"]]))).not.toEqual(projectRawRecord("traces", rec([["thread.id", "1"]])));
  });

  it("a repeated key keeps its last value in the exporter's order: Go's unstable sort by key, which can reorder the repeats above 12 entries (live: Codex thread.id)", () => {
    // 14 entries, `d` three times: Go's pdqsort leaves "first" last among the d's.
    const keys = ["d", "a", "b", "c", "d", "e", "d", "f", "g", "h", "i", "j", "k", "l"];
    const values = ["first", "a", "b", "c", "middle", "e", "second", "f", "g", "h", "i", "j", "k", "l"];
    const wire = rec(keys.map((k, i): [string, string] => [k, values[i] ?? ""]));
    const exported = rec(keys.map((k, i): [string, string] => [k, values[i] ?? ""]).filter(([k]) => k !== "d").concat([["d", "first"]]));
    expect(projectRawRecord("traces", wire)).toEqual(projectRawRecord("traces", exported));
    // Up to 12 entries the sort keeps the wire order: the last on the wire.
    expect(projectRawRecord("traces", rec([["d", "first"], ["a", "a"], ["d", "second"]]))).toEqual(projectRawRecord("traces", rec([["a", "a"], ["d", "second"]])));
  });

  it("a log without its own time compares at its event.timestamp when valid (the time fix), else its observed time", () => {
    const base = { attributes: [{ key: "event.timestamp", value: { stringValue: "2026-11-02T10:00:00.123Z" } }], observedTimeUnixNano: "9" };
    expect(projectRawRecord("logs", base).time).toBe(`${Date.parse("2026-11-02T10:00:00.123Z")}000000`);
    expect(projectRawRecord("logs", { ...base, attributes: [{ key: "event.timestamp", value: { stringValue: "2026-11-02T10:00:00Z" } }] }).time).toBe("9");
  });

  it("property: scalar values read as the exporter's text", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.integer(), fc.double({ noNaN: true, noDefaultInfinity: true }), fc.boolean()), (v) => {
        const text = valueText(v);
        if (typeof v === "string") expect(text).toBe(v);
        else if (typeof v === "boolean") expect(text).toBe(String(v));
        else expect(Number(text)).toBe(v);
      }),
    );
  });
});
