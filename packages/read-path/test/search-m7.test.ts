/**
 * M7 (docs/plans/clickhouse.md): `telemetry_search` on ClickHouse, with fakes. The shared match rules
 * (attribute text, sorted attributes), the cursors of both backends, the search parity normalization
 * and verdicts, the router's paged and cursor cases, the ClickHouse backend's chunked paging against a
 * reader that evaluates the same filters in memory (the real SQL runs in the int parity suite), the
 * routing of cursors by the backend that issued them, and the search window per backend.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { BadRequestError, ConfigSchema, TelemetrySearchOutputSchema, type DevstationConfig, type JsValue, type ReadBackend, type TelemetrySearchOutput } from "@devstation/contracts";
import { ReadBackends } from "../src/backends.ts";
import type { ChParams, ChReader } from "../src/ch-read.ts";
import { ChQueries } from "../src/ch-queries.ts";
import type { DecodedRecord } from "../src/decode.ts";
import { diffAnswers, normalizeSearch, pagedAnswer, verdict } from "../src/parity.ts";
import { Queries } from "../src/queries.ts";
import { chSearchUnavailable, decodeSearchCursor, encodeChCursor, encodeIndexCursor } from "../src/search-cursor.ts";
import { attrText, matchRecord } from "../src/search-match.ts";
import { FixedClock, logsObject, memStore, putAll, quietLog } from "./helpers.ts";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const DAY = 86_400_000;

function rec(attributes: Record<string, JsValue>, o: Partial<DecodedRecord> = {}): DecodedRecord {
  return { signal: "logs", resource: {}, scope: null, raw: {}, attributes, at: NOW, durationMs: null, name: null, body: null, traceId: null, spanId: null, parentSpanId: null, statusCode: null, statusMessage: null, ...o };
}

describe("shared match rules (search-match.ts)", () => {
  it("property: an attribute's text is what ClickHouse stores: strings as is, numbers and booleans printed, arrays as JSON", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.string(), fc.double({ noNaN: true, noDefaultInfinity: true }).filter((x) => !Object.is(x, -0)), fc.integer(), fc.boolean(), fc.array(fc.string())), (v) => {
        const t = attrText(v);
        if (typeof v === "string") expect(t).toBe(v);
        else if (Array.isArray(v)) expect(JSON.parse(t ?? "null")).toEqual(v);
        else expect(t).toBe(String(v));
      }),
    );
    expect(attrText(null)).toBeNull();
  });

  it("the query matches number and boolean attributes by their text; the first hit is in sorted key order", () => {
    const r = rec({ z_text: "tokens 535 used", output_tokens: 535, ok: true }, { body: "claude_code.api_request" });
    expect(matchRecord(r, "535", undefined)).toEqual({ text: "535", index: 0, length: 3, key: "output_tokens" });
    expect(matchRecord(r, "true", undefined)?.key).toBe("ok");
    expect(matchRecord(r, "api_request", undefined)?.key).toBeNull();
    expect(matchRecord(r, "nothing", undefined)).toBeNull();
  });

  it("exact attributes compare text, record first, else resource", () => {
    const r = rec({ input_tokens: 12, success: "true", flag: false }, { resource: { "service.name": "claude-code" } });
    expect(matchRecord(r, undefined, { input_tokens: 12, success: true, flag: "false", "service.name": "claude-code" })).not.toBeNull();
    expect(matchRecord(r, undefined, { input_tokens: "12.0" })).toBeNull();
    expect(matchRecord(r, undefined, { missing: "" })).toBeNull();
  });
});

describe("cursors (search-cursor.ts)", () => {
  it("property: each backend's cursor decodes to its own backend and position", async () => {
    await fc.assert(
      fc.property(fc.integer(), fc.integer(), fc.string(), fc.nat(), fc.bigInt({ min: 0n, max: 2n ** 63n - 1n }), fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), fc.boolean(), (f, t, k, i, n, h, w) => {
        expect(decodeSearchCursor(encodeIndexCursor({ f, t, k, i }))).toEqual({ backend: "index", pos: { f, t, k, i } });
        const c = { f, t, w, n: String(n), h: String(h), s: "traces" as const };
        expect(decodeSearchCursor(encodeChCursor(c))).toEqual({ backend: "clickhouse", pos: c });
      }),
    );
  });

  it("anything else is refused with what to do", () => {
    for (const bad of ["x", Buffer.from('{"o":1}').toString("base64url"), Buffer.from('{"c":{"f":1}}').toString("base64url")]) {
      expect(() => decodeSearchCursor(bad)).toThrow(/invalid cursor: repeat the search without cursor/);
    }
  });
});

// ---------------------------------------------------------------- parity

const match = (at: string, attributes: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  signal: "logs", at, kind: "agent", worktree: null, service: "claude-code", tool: "claude-code", trace_id: null, session_id: "s", name: "claude_code.api_request", snippet: "x", attributes, ...extra,
});
const answer = (matches: unknown[], o: Record<string, unknown> = {}) => ({ matches, scanned_objects: 3, next_cursor: null, scan_capped: false, window_capped: false, from: "2026-12-30T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z", truncated: false, ...o });

describe("search parity (parity.ts)", () => {
  it("property: the match order, the value types and scanned_objects do not count; content does", async () => {
    const m = fc.record({ at: fc.integer({ min: NOW - 5 * DAY, max: NOW }).map((x) => new Date(x).toISOString()), n: fc.integer({ min: 0, max: 5 }), b: fc.boolean() });
    await fc.assert(
      fc.property(fc.array(m, { maxLength: 8 }), fc.nat(), (ms, seed) => {
        const typed = ms.map((x) => match(x.at, { input_tokens: x.n, ok: x.b, list: [x.n] }));
        const text = ms.map((x) => match(x.at, { input_tokens: String(x.n), ok: String(x.b), list: [String(x.n)] }));
        const shuffled = text.map((x, i) => ({ x, k: (i * 7919 + seed) % 97 })).toSorted((a, b) => a.k - b.k).map((y) => y.x);
        expect(diffAnswers("telemetry_search", answer(typed), answer(shuffled, { scanned_objects: 0 }))).toEqual([]);
        if (ms.length > 0) expect(diffAnswers("telemetry_search", answer(typed), answer(text.slice(1)))).not.toEqual([]);
      }),
    );
  });

  it("source_key compares by its agent/<tool>/<signal>/ area", () => {
    const a = answer([match("2026-12-31T00:00:00.000Z", {}, { source_key: "agent/claude-code/logs/2026/12/31/01/logs_x.json.gz" })]);
    const b = answer([match("2026-12-31T00:00:00.000Z", {}, { source_key: "agent/claude-code/logs/2026/12/31/00/" })]);
    expect(normalizeSearch(a)).toEqual(normalizeSearch(b));
  });

  it("a difference only in matches newer than 10 minutes is unsettled; an older one differed", () => {
    const old = match(new Date(NOW - DAY).toISOString(), {});
    const recent = match(new Date(NOW - 60_000).toISOString(), {});
    expect(verdict("telemetry_search", answer([old, recent]), answer([old]), NOW).verdict).toBe("unsettled");
    expect(verdict("telemetry_search", answer([old, recent]), answer([recent]), NOW).verdict).toBe("differed");
    expect(verdict("telemetry_search", answer([old]), answer([old], { window_capped: true }), NOW).verdict).toBe("differed");
    expect(verdict("telemetry_search", answer([old]), answer([old], { scanned_objects: 0 }), NOW).verdict).toBe("equal");
  });

  it("only a search answer with a next_cursor is paged", () => {
    expect(pagedAnswer("telemetry_search", answer([], { next_cursor: "c" }))).toBe(true);
    expect(pagedAnswer("telemetry_search", answer([]))).toBe(false);
    expect(pagedAnswer("telemetry_list", { next_cursor: "c" })).toBe(false);
  });
});

// ---------------------------------------------------------------- the router

const cfg = (backend: ReadBackend, o: { enabled?: boolean; window?: number | null; agentDays?: number } = {}): DevstationConfig =>
  ConfigSchema.parse({
    clickhouse: { enabled: o.enabled ?? true },
    read_path: { backend: { telemetry_search: backend } },
    mcp: { max_search_window_days: o.window ?? null },
    retention: { agent_days: o.agentDays ?? 365 },
  });

/** An index answer a ClickHouse cursor call never asks for. */
const noIndex = (): Promise<number> => Promise.resolve(0);

describe("router: paged answers and cursor calls", () => {
  it("shadow does not compare a paged answer (counted), and never asks ClickHouse for it", async () => {
    const r = new ReadBackends({ config: cfg("shadow"), log: quietLog, available: true, parityLog: null });
    let ch = 0;
    const out = await r.run("telemetry_search", 1, () => Promise.resolve(answer([], { next_cursor: "c" })), () => {
      ch += 1;
      return Promise.resolve(answer([]));
    });
    await r.settled();
    expect(out.next_cursor).toBe("c");
    expect(ch).toBe(0);
    expect(r.status().tools.find((t) => t.tool === "telemetry_search")).toMatchObject({ skipped_paged: 1, compared: 0 });
  });

  it("a cursor call goes to its issuer (runOn); ClickHouse off or failing is a BadRequestError that says to search again without the cursor", async () => {
    const off = new ReadBackends({ config: cfg("clickhouse", { enabled: false }), log: quietLog, available: true, parityLog: null });
    await expect(off.runOn("telemetry_search", "clickhouse", 1, noIndex, () => Promise.resolve(1), chSearchUnavailable)).rejects.toThrow(/clickhouse backend, which cannot answer now \(clickhouse.enabled is false.*repeat the search without cursor/);
    const r = new ReadBackends({ config: cfg("index"), log: quietLog, available: true, parityLog: null, serveTimeoutMs: 20 });
    expect(await r.runOn("telemetry_search", "clickhouse", 1, noIndex, () => Promise.resolve(7), chSearchUnavailable)).toBe(7);
    const err = await r.runOn("telemetry_search", "clickhouse", 1, noIndex, () => Promise.reject(new Error("boom")), chSearchUnavailable).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(String(err)).toMatch(/cannot answer now \(boom\); repeat the search without cursor/);
    expect(r.status().tools.find((t) => t.tool === "telemetry_search")).toMatchObject({ failed: 1, skipped_cursor: 2 });
    const hung = await r.runOn("telemetry_search", "clickhouse", 1, noIndex, () => new Promise<number>(() => undefined), chSearchUnavailable).catch((e: unknown) => e);
    expect(String(hung)).toMatch(/did not answer within 20 ms/);
  });
});

// ---------------------------------------------------------------- the ClickHouse backend against an in-memory reader

interface FakeRow {
  signal: "logs" | "traces";
  ns: bigint;
  h: bigint;
  tool: string;
  text: string;
  attrs: Record<string, string>;
  res: Record<string, string>;
}

/** A record attribute's text, else its resource's. */
const or = (r: FakeRow, k: string): string => (k in r.attrs ? (r.attrs[k] ?? "") : (r.res[k] ?? ""));

/** Evaluates ch-search.ts's filters, order and limit over `rows` (the SQL's meaning), counting queries. */
class FakeReader implements ChReader {
  queries = 0;
  private readonly rows: FakeRow[];
  constructor(rows: FakeRow[]) {
    this.rows = rows;
  }
  query(_sql: string, p: ChParams): Promise<Record<string, unknown>[]> {
    this.queries += 1;
    const num = (k: string): bigint => BigInt(String(p[k]));
    const strs = (k: string): string[] => (Array.isArray(p[k]) ? (p[k] as readonly (string | number)[]).map(String) : []);
    const tools = strs("tools");
    const lo = Number(p.lo);
    const hi = Number(p.hi);
    const out = this.rows.filter((r) => {
      const ms = Number(r.ns / 1_000_000n);
      if (!tools.includes(r.tool) || ms < lo || ms > hi) return false;
      if (p.an !== undefined) {
        const an = num("an");
        const ah = num("ah");
        if (!(r.ns < an || (r.ns === an && (r.h < ah || (r.h === ah && r.signal < String(p.as)))))) return false;
      }
      if (p.wt !== undefined && (p.wt === "" || or(r, "devstation.worktree") !== p.wt)) return false;
      const ak = strs("ak");
      const av = strs("av");
      if (ak.some((k, i) => or(r, k) !== av[i])) return false;
      if (p.q !== undefined) {
        const q = String(p.q).toLowerCase();
        if (!r.text.toLowerCase().includes(q) && !Object.values(r.attrs).some((v) => v.toLowerCase().includes(q))) return false;
      }
      return true;
    });
    out.sort((a, b) => (a.ns !== b.ns ? (a.ns > b.ns ? -1 : 1) : a.h !== b.h ? (a.h > b.h ? -1 : 1) : a.signal > b.signal ? -1 : a.signal < b.signal ? 1 : 0));
    // As the server sends them: 64-bit integers as JSON numbers (rounded to a double by JSON.parse), so
    // the exact values come as text (ns_text, h_text).
    return Promise.resolve(
      out
        .slice(0, Number(p.n))
        .map((r) => ({ signal: r.signal, ns: Number(r.ns), h: Number(r.h), ns_text: String(r.ns), h_text: String(r.h), tool: r.tool, trace: "", span: "", text: r.text, attrs: r.attrs, res: r.res })),
    );
  }
}

const rowArb: fc.Arbitrary<RowSpec> = fc.record({
  signal: fc.constantFrom<"logs" | "traces">("logs", "traces"),
  // Few distinct times and hashes, so same-nanosecond ties and duplicates (same time, same hash) occur.
  ms: fc.integer({ min: 0, max: 40 }).map((x) => NOW - x * 3 * 3_600_000),
  sub: fc.integer({ min: 0, max: 2 }),
  h: fc.integer({ min: 0, max: 3 }),
  word: fc.constantFrom("alpha", "Beta", "gamma"),
  n: fc.integer({ min: 0, max: 3 }),
});

interface RowSpec {
  signal: "logs" | "traces";
  ms: number;
  sub: number;
  h: number;
  word: string;
  n: number;
}

/** Rows of the specs; rows with the same (time, hash, signal) are duplicates: the same content (rec_hash covers every column). */
function fakeRows(specs: readonly RowSpec[]): FakeRow[] {
  const first = new Map<string, FakeRow>();
  return specs.map((s) => {
    const r = fakeRow(s);
    const key = `${r.ns}/${r.h}/${r.signal}`;
    const twin = first.get(key) ?? r;
    first.set(key, twin);
    return { ...twin };
  });
}

function fakeRow(s: RowSpec): FakeRow {
  return {
    signal: s.signal,
    ns: BigInt(s.ms) * 1_000_000n + BigInt(s.sub),
    // rec_hash spans UInt64: near 2^64, neighbours differ below a double's precision.
    h: 18_446_744_073_709_551_000n + BigInt(s.h),
    tool: "claude-code",
    text: s.signal === "logs" ? "claude_code.tool_result" : "claude_code.tool",
    attrs: { "session.id": "s1", note: `${s.word} ${s.n}`, n: String(s.n) },
    res: { "service.name": "claude-code" },
  };
}

const chq = (reader: ChReader, config = cfg("clickhouse")): ChQueries => new ChQueries({ reader, clock: new FixedClock(NOW), config });

async function allPages(q: ChQueries, input: Record<string, unknown>, cap: number): Promise<{ pages: TelemetrySearchOutput[]; ats: string[] }> {
  const pages: TelemetrySearchOutput[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 200; i++) {
    const out = TelemetrySearchOutputSchema.parse(await q.search({ kind: "agent", ...input, ...(cursor === undefined ? {} : { cursor }) }, cap));
    pages.push(out);
    if (out.next_cursor === null) break;
    if (out.next_cursor === cursor) throw new Error("the cursor repeats itself");
    cursor = out.next_cursor;
  }
  return { pages, ats: pages.flatMap((p) => p.matches.map((m) => m.at ?? "")) };
}

describe("ClickHouse backend paging (ch-search.ts)", () => {
  it("property: following next_cursor returns each matching record exactly once, newest first, duplicates dropped", async () => {
    await fc.assert(
      fc.property(fc.array(rowArb, { maxLength: 40 }), fc.integer({ min: 1, max: 6 }), fc.constantFrom("alpha", "a", "1", "beta"), fc.constantFrom(8 * 1024, 50 * 1024), async (specs, limit, query, cap) => {
        const rows = fakeRows(specs);
        const q = chq(new FakeReader(rows));
        const { pages } = await allPages(q, { query, limit, from: new Date(NOW - 7 * DAY).toISOString(), to: new Date(NOW).toISOString() }, cap);
        const got = pages.flatMap((p) => p.matches);
        // The expected set: distinct (time, hash, signal) rows whose body or an attribute holds the query.
        const keyOf = (r: FakeRow): string => `${r.ns}/${r.h}/${r.signal}`;
        const want = new Map<string, FakeRow>();
        for (const r of rows) if (r.text.toLowerCase().includes(query) || Object.values(r.attrs).some((v) => v.toLowerCase().includes(query))) want.set(keyOf(r), r);
        expect(got).toHaveLength(want.size);
        const ats = got.map((m) => Date.parse(m.at ?? ""));
        expect(ats).toEqual(ats.toSorted((a, b) => b - a));
        expect(pages.every((p) => p.matches.length <= limit && p.scanned_objects === 0)).toBe(true);
        const sorted = [...want.values()].toSorted((a, b) => (a.ns !== b.ns ? (a.ns > b.ns ? -1 : 1) : a.h !== b.h ? (a.h > b.h ? -1 : 1) : a.signal > b.signal ? -1 : 1));
        expect(got.map((m) => m.signal)).toEqual(sorted.map((r) => r.signal));
        expect(got.map((m) => m.attributes.note)).toEqual(sorted.map((r) => r.attrs.note));
      }),
    );
  });

  it("reads newest first in chunks that double, and stops once the page is full", async () => {
    // One match a day for 90 days.
    const rows: FakeRow[] = Array.from({ length: 90 }, (_, d) => ({ signal: "logs", ns: BigInt(NOW - d * DAY - 1000) * 1_000_000n, h: 1n, tool: "claude-code", text: "claude_code.user_prompt", attrs: { prompt: "needle" }, res: {} }));
    const reader = new FakeReader(rows);
    const out = await chq(reader).search({ kind: "agent", query: "needle", from: new Date(NOW - 90 * DAY).toISOString(), to: new Date(NOW).toISOString(), limit: 2 });
    expect(out.matches).toHaveLength(2);
    expect(out.window_capped).toBe(false);
    // 1 day, then 2: three matches (limit + 1) are in the first three days.
    expect(reader.queries).toBe(2);
    const none = new FakeReader(rows);
    const all = await chq(none).search({ kind: "agent", query: "absent", from: new Date(NOW - 90 * DAY).toISOString(), to: new Date(NOW).toISOString() });
    expect(all.matches).toEqual([]);
    // 1 + 2 + 4 + 8 + 16 + 32 days, then the remaining 27.
    expect(none.queries).toBe(7);
  });

  it("the cursor pins the window; an index cursor is refused with what to do", async () => {
    const rows = fakeRows([1, 2, 3].map((n) => ({ signal: "logs" as const, ms: NOW - n * 3_600_000, sub: 0, h: n, word: "alpha", n })));
    const clock = new FixedClock(NOW);
    const q = new ChQueries({ reader: new FakeReader(rows), clock, config: cfg("clickhouse") });
    const first = await q.search({ kind: "agent", query: "alpha", limit: 1 });
    clock.advance(DAY);
    const second = await q.search({ kind: "agent", query: "alpha", limit: 1, cursor: first.next_cursor ?? "" });
    expect([second.from, second.to]).toEqual([first.from, first.to]);
    expect(second.matches).toHaveLength(1);
    await expect(q.search({ kind: "agent", query: "alpha", cursor: encodeIndexCursor({ f: 0, t: 1, k: "k", i: 0 }) })).rejects.toThrow(/issued by the index backend.*repeat the search without cursor/);
  });
});

// ---------------------------------------------------------------- Queries.search: routing and the window

async function setup(backend: ReadBackend, o: { enabled?: boolean; window?: number | null; agentDays?: number } = {}) {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  const recs = [1, 2, 3].map((n) => ({ at: NOW - n * 3_600_000, attrs: { "session.id": "s1", "event.name": "user_prompt", prompt: `alpha ${n}` } }));
  await putAll(store, [logsObject("claude-code", recs, NOW - 3_600_000, "logs_a")]);
  const config = cfg(backend, o);
  // The same records as ClickHouse holds them (values as text, no body: logsObject sends none).
  const reader = new FakeReader(recs.map((r, i) => ({ signal: "logs", ns: BigInt(r.at) * 1_000_000n, h: BigInt(i), tool: "claude-code", text: "", attrs: r.attrs, res: { "service.name": "claude-code" } })));
  const router = new ReadBackends({ config, log: quietLog, available: true, parityLog: null });
  const queries = new Queries({ store, clock, config, log: quietLog, backends: { router, clickhouse: new ChQueries({ reader, clock, config }) } });
  return { queries, reader, router };
}

describe("Queries.search: cursors go to the backend that issued them; the window follows the backend", () => {
  it("a flag flip mid-paging continues on the backend that issued the cursor, either way", async () => {
    const onIndex = await setup("index");
    const page = await onIndex.queries.search({ kind: "agent", query: "alpha", limit: 1 });
    expect(page.scanned_objects).toBeGreaterThan(0);
    const flipped = await setup("clickhouse");
    const next = await flipped.queries.search({ kind: "agent", query: "alpha", limit: 1, cursor: page.next_cursor ?? "" });
    expect(next.scanned_objects).toBeGreaterThan(0);
    expect(flipped.reader.queries).toBe(0);

    const chPage = await flipped.queries.search({ kind: "agent", query: "alpha", limit: 1 });
    expect(flipped.reader.queries).toBeGreaterThan(0);
    const back = await setup("index");
    const cont = await back.queries.search({ kind: "agent", query: "alpha", limit: 1, cursor: chPage.next_cursor ?? "" });
    expect(cont.scanned_objects).toBe(0);
    expect(back.reader.queries).toBeGreaterThan(0);
  });

  it("a ClickHouse cursor with clickhouse.enabled off, or on kind app, is refused with what to do", async () => {
    const { queries } = await setup("clickhouse");
    const chPage = await queries.search({ kind: "agent", query: "alpha", limit: 1 });
    const off = await setup("clickhouse", { enabled: false });
    await expect(off.queries.search({ kind: "agent", query: "alpha", cursor: chPage.next_cursor ?? "" })).rejects.toThrow(/cannot answer now \(clickhouse.enabled is false.*repeat the search without cursor/);
    await expect(off.queries.search({ kind: "app", query: "alpha", cursor: chPage.next_cursor ?? "" })).rejects.toThrow(/repeat the search without cursor/);
  });

  it("window: 7 days on index and shadow, the agent retention on clickhouse, an explicit setting on all; kind app 7", async () => {
    const from = new Date(NOW - 90 * DAY).toISOString();
    const span = (o: TelemetrySearchOutput): number => (Date.parse(o.to) - Date.parse(o.from)) / DAY;
    for (const backend of ["index", "shadow"] as const) {
      const out = await (await setup(backend)).queries.search({ kind: "agent", query: "alpha", from });
      expect([span(out), out.window_capped, out.truncated]).toEqual([7, true, true]);
    }
    const ch = await (await setup("clickhouse")).queries.search({ kind: "agent", query: "alpha", from });
    expect([span(ch), ch.window_capped, ch.matches.length]).toEqual([90, false, 3]);
    const short = await (await setup("clickhouse", { agentDays: 30 })).queries.search({ kind: "agent", query: "alpha", from });
    expect([span(short), short.window_capped]).toEqual([30, true]);
    const set = await (await setup("clickhouse", { window: 14 })).queries.search({ kind: "agent", query: "alpha", from });
    expect(span(set)).toBe(14);
    const app = await (await setup("clickhouse")).queries.search({ kind: "app", query: "alpha", from });
    expect([span(app), app.window_capped]).toEqual([7, true]);
  });

  it("shadow compares a whole answer and skips a paged one", async () => {
    const { queries, router } = await setup("shadow");
    await queries.search({ kind: "agent", query: "alpha" });
    await router.settled();
    const page = await queries.search({ kind: "agent", query: "alpha", limit: 1 });
    await queries.search({ kind: "agent", query: "alpha", limit: 1, cursor: page.next_cursor ?? "" });
    await router.settled();
    expect(router.status().tools.find((t) => t.tool === "telemetry_search")).toMatchObject({ compared: 1, equal: 1, skipped_paged: 1, skipped_cursor: 1 });
  });
});
