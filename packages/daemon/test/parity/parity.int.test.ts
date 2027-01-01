/**
 * M5 parity (docs/plans/clickhouse.md): on generated archives (archive.ts), the ClickHouse backends of
 * `token_spend` and `telemetry_list` (kind agent) answer exactly as the index does, for generated
 * windows, filters, limits, caps and cursors, under the documented tolerances (read-path parity.ts).
 * M6: `telemetry_get` kind agent, every view of every session (summary with sections, turns, timeline
 * and raw, every page), paging that returns each record once, pages under the cap.
 * Also: the prototype's Codex gap (its totals query found no Codex requests: "off by 4") as a
 * regression, and migration 005's views against the index (v_requests per session, v_codex_turns per
 * turn). A throwaway ClickHouse on a free port, removed afterwards.
 */
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  BadRequestError,
  ConfigSchema,
  INSIGHT_SECTIONS,
  MIN_RESPONSE_CAP_BYTES,
  NotFoundError,
  hourPartition,
  sessionDetailKey,
  SessionDetailSchema,
  type AgentTool,
  type InsightSection,
  type TelemetryGetInput,
  type TelemetryGetOutput,
  type TelemetryListInput,
  type TokenSpendInput,
} from "@devstation/contracts";
import { CODEX_PRICES, Queries, ReadBackends } from "@devstation/read-path";
import { turnTokens } from "../../../read-path/src/agg.ts";
import { SHRINK_STEPS, jsonBytes, shrinkStrings } from "../../../read-path/src/cap.ts";
import { DAY, HOUR, MIN, NOW, REPOS, SERVICES, SPAN_DAYS, T0, WORKTREES, archiveArb, type Archive } from "./archive.ts";
import { ParityHarness, type Loaded } from "./harness.ts";

/** fast-check runs per property (each loads a fresh archive into both stores). */
const RUNS = Number(process.env.PARITY_RUNS ?? "25");

let h: ParityHarness;
beforeAll(async () => {
  h = await ParityHarness.start();
}, 300_000);
afterAll(async () => {
  await h.stop();
}, 120_000);

const iso = (ms: number): string => new Date(ms).toISOString();
const timeArb = fc.oneof(
  fc.integer({ min: T0 - DAY, max: T0 + (SPAN_DAYS + 4) * DAY }),
  // Day and hour boundaries, where the index switches between rollups and details.
  fc.tuple(fc.integer({ min: -1, max: SPAN_DAYS + 4 }), fc.constantFrom(0, -1, 1, HOUR, -HOUR)).map(([d, off]) => T0 + d * DAY + off),
);
const windowArb = fc.oneof(
  fc.tuple(timeArb, timeArb).map(([a, b]) => ({ from: iso(Math.min(a, b)), to: iso(Math.max(a, b)) })),
  timeArb.map((a) => ({ from: iso(a) })),
  timeArb.map((b) => ({ to: iso(b) })),
  // Everything, and the default window (the 24 hours before now: empty).
  fc.constant({ from: iso(T0 - DAY), to: iso(NOW) }),
  fc.constant({}),
);
/** Absent 3 times in 4, so combined filters still match sessions. */
const some = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> => fc.oneof({ weight: 3, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: a });
const toolArb = some(fc.constantFrom<AgentTool>("claude-code", "codex"));
const repoArb = some(fc.oneof(fc.constantFrom<string>(...REPOS, "nope"), fc.uniqueArray(fc.constantFrom<string>(...REPOS, "nope"), { minLength: 1, maxLength: 2 })));
const worktreeArb = some(fc.constantFrom<string>(...WORKTREES, "nope"));
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const spendArb: fc.Arbitrary<TokenSpendInput> = fc
  .record({ group_by: fc.constantFrom("session", "tool", "model", "worktree", "repo", "day"), w: windowArb, tool: toolArb, repo: repoArb, worktree: worktreeArb })
  .map(({ w, ...r }) => defined({ ...r, ...w }));
const listArb: fc.Arbitrary<TelemetryListInput> = fc
  .record({
    w: windowArb,
    tool: toolArb,
    repo: repoArb,
    worktree: worktreeArb,
    service: some(fc.constantFrom<string>(...SERVICES["claude-code"], ...SERVICES.codex, "other")),
    status: some(fc.constantFrom<"ok" | "error">("ok", "error")),
    limit: fc.oneof(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 12 })),
  })
  .map(({ w, ...r }) => defined({ kind: "agent" as const, ...r, ...w }));
const capArb = fc.constantFrom(MIN_RESPONSE_CAP_BYTES, 16 * 1024, 50 * 1024);

describe("parity: the ClickHouse backends answer as the index does", () => {
  it("property: token_spend, for generated archives, windows, filters and groupings", async () => {
    let compared = 0;
    let nonEmpty = 0;
    await fc.assert(
      fc.property(archiveArb(), fc.array(spendArb, { minLength: 4, maxLength: 8 }), capArb, async (archive, inputs, cap) => {
        const l = await h.load(archive, NOW);
        for (const input of inputs) {
          const a = await l.index.spend(input, cap);
          const b = await l.clickhouse.spend(input, cap);
          expect(l.diff("token_spend", a, b), JSON.stringify(input)).toEqual([]);
          compared += 1;
          if (a.rows.length > 0) nonEmpty += 1;
        }
      }),
      { numRuns: RUNS },
    );
    // The generated inputs reach data, not only empty windows.
    expect(nonEmpty).toBeGreaterThan(compared / 5);
  }, 600_000);

  it("property: telemetry_list (kind agent), every page of it, for generated archives, windows, filters, limits and caps", async () => {
    let pages = 0;
    let followed = 0;
    await fc.assert(
      fc.property(archiveArb(8), fc.array(listArb, { minLength: 2, maxLength: 4 }), capArb, async (archive, inputs, cap) => {
        const l = await h.load(archive, NOW);
        for (const input of inputs) {
          let cursor: string | undefined;
          for (let page = 0; page < 3; page++) {
            const i = cursor === undefined ? input : { ...input, cursor };
            const a = await l.index.list(i, cap);
            const b = await l.clickhouse.list(i, cap);
            expect(l.diff("telemetry_list", a, b), JSON.stringify(i)).toEqual([]);
            pages += 1;
            if (a.next_cursor === null) break;
            cursor = a.next_cursor;
            followed += 1;
          }
        }
      }),
      { numRuns: RUNS },
    );
    expect(followed).toBeGreaterThan(0);
    expect(pages).toBeGreaterThan(followed);
  }, 600_000);
});

// ---------------------------------------------------------------- the prototype's Codex gap

/** The prototype's `a1_totals_by_tool` (docs/plans/clickhouse.md section 2), as it ran. */
const PROTOTYPE_TOTALS = "SELECT tool, count() AS requests FROM otel.otel_logs FINAL WHERE event_name = 'api_request' GROUP BY tool ORDER BY tool";

const kv = (a: Record<string, string | number | undefined>) => Object.entries(a).flatMap(([key, v]) => (v === undefined ? [] : [{ key, value: typeof v === "number" ? { intValue: String(v) } : { stringValue: v } }]));

/** Four Codex model calls in three sessions, one of them on a session named by thread_id only, and Codex noise. */
function codexArchive(): Archive {
  const base = T0 + 2 * DAY;
  const sessions = ["019b0000-0000-7000-8000-0000000000a1", "019b0000-0000-7000-8000-0000000000a2", "019b0000-0000-7000-8000-0000000000a3"];
  const recs = [
    { s: 0, at: base, attrs: { "conversation.id": sessions[0], model: "gpt-6.3-astra", input_token_count: 1200, cached_token_count: 200, output_token_count: 50 } },
    { s: 0, at: base + MIN, attrs: { "conversation.id": sessions[0], model: "gpt-6.3-astra", input_token_count: 300_000, cached_token_count: 0, output_token_count: 10 } },
    { s: 1, at: base + 2 * MIN, attrs: { "conversation.id": sessions[1], model: "gpt-6.2-sol", input_token_count: 900, cached_token_count: 100, output_token_count: 40 } },
    { s: 2, at: base + 3 * MIN, attrs: { thread_id: sessions[2], model: "gpt-unlisted", input_token_count: 10, cached_token_count: 0, output_token_count: 1 } },
  ];
  const logRecords = [
    ...recs.map((r) => ({ timeUnixNano: `${BigInt(r.at) * 1_000_000n}`, traceId: `${"a".repeat(31)}${r.s}`, body: { stringValue: "codex.sse_event" }, attributes: kv({ "event.name": "codex.sse_event", "event.kind": "response.completed", ...r.attrs }) })),
    // Not model calls: an orphan codex.api_request (no session id), a response.created event.
    { timeUnixNano: `${BigInt(base + 4 * MIN) * 1_000_000n}`, traceId: `${"a".repeat(31)}0`, body: { stringValue: "codex.api_request" }, attributes: kv({ "event.name": "codex.api_request", success: "true" }) },
    { timeUnixNano: `${BigInt(base + 5 * MIN) * 1_000_000n}`, body: { stringValue: "codex.sse_event" }, attributes: kv({ "event.name": "codex.sse_event", "event.kind": "response.created", "conversation.id": sessions[1] }) },
  ];
  const json = { resourceLogs: [{ resource: { attributes: kv({ "service.name": "codex_exec", "devstation.tool": "codex", "devstation.kind": "agent" }) }, scopeLogs: [{ scope: { name: "synthetic" }, logRecords }] }] };
  return { objects: [{ key: `agent/codex/logs/${hourPartition(new Date(base + MIN))}/logs_a.json.gz`, body: zlib.gzipSync(JSON.stringify(json)) }], locations: {}, sessions: 3 };
}


describe("the Codex off-by-4 (regression)", () => {
  it("the prototype's totals found no Codex request; token_spend on ClickHouse and v_requests count the index's four, at its cost", async () => {
    const l = await h.load(codexArchive(), NOW);
    const window = { from: iso(T0), to: iso(T0 + 5 * DAY) };
    const index = await l.index.spend({ group_by: "tool", ...window });
    const codex = index.rows.find((r) => r.key === "codex");
    expect(codex).toMatchObject({ requests: 4, sessions: 3 });
    expect(await l.writer.query(PROTOTYPE_TOTALS)).toEqual([]);
    expect(l.diff("token_spend", index, await l.clickhouse.spend({ group_by: "tool", ...window }))).toEqual([]);
    const view = await l.writer.query("SELECT count() AS requests, uniqExact(session_id) AS sessions, toInt64(round(sum(cost_usd) * 1e9)) AS nanos FROM otel.v_requests WHERE tool = 'codex'");
    expect(view).toEqual([{ requests: 4, sessions: 3, nanos: Math.round((codex?.cost_usd ?? Number.NaN) * 1e9) }]);
    expect(Object.keys(CODEX_PRICES)).toContain("gpt-6.3-astra");
  });
});

// ---------------------------------------------------------------- migration 005's views against the index

describe("migration 005 views", () => {
  it("property: v_requests per session equals the index's lifetime requests and tokens, and v_codex_turns its per-turn tokens", async () => {
    let turnRows = 0;
    let spanTurns = 0;
    await fc.assert(
      fc.property(archiveArb(5), async (archive) => {
        const l = await h.load(archive, NOW);
        const all = await l.index.list({ kind: "agent", from: iso(T0 - 2 * DAY), to: iso(NOW), limit: 200 }, 1024 * 1024);
        if (all.kind !== "agent") throw new Error("kind agent expected");
        const rows = await l.writer.query(
          "SELECT tool, session_id, count() AS requests, sum(input_tokens) AS i, sum(output_tokens) AS o, sum(cache_read_tokens) AS cr, sum(cache_write_tokens) AS cw, " +
            "toInt64(sum(toInt64(round(cost_usd * 1e9)))) AS nanos FROM otel.v_requests GROUP BY tool, session_id ORDER BY tool, session_id",
        );
        const want = all.items
          .filter((s) => s.totals.requests > 0)
          .map((s) => ({ tool: s.tool, session_id: s.session_id, requests: s.totals.requests, i: s.totals.input_tokens, o: s.totals.output_tokens, cr: s.totals.cache_read_tokens, cw: s.totals.cache_write_tokens, nanos: Math.round(s.totals.cost_usd * 1e9) }))
          .toSorted((a, b) => (a.tool + a.session_id < b.tool + b.session_id ? -1 : 1));
        expect(rows).toEqual(want);

        const turns = await l.writer.query(
          "SELECT session_id, turn_id, toUnixTimestamp64Milli(started_at) AS started, requests, input_tokens AS i, output_tokens AS o, cache_read_tokens AS cr, cache_write_tokens AS cw, reasoning_tokens AS rs, " +
            "toInt64(round(cost_usd * 1e9)) AS nanos, tokens_from, effort FROM otel.v_codex_turns ORDER BY session_id, turn_id",
        );
        const expected: Record<string, unknown>[] = [];
        for (const s of all.items.filter((x) => x.tool === "codex")) {
          const bytes = await l.store.get(sessionDetailKey("codex", s.session_id));
          const detail = SessionDetailSchema.parse(JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array())));
          const tokens = turnTokens(detail.turns);
          for (const [turn_id, t] of Object.entries(detail.turns)) {
            const tok = tokens.get(turn_id);
            if (tok === undefined) continue;
            const x = tok.totals;
            expected.push({ session_id: s.session_id, turn_id, started: t.first_at, requests: x.requests, i: x.input_tokens, o: x.output_tokens, cr: x.cache_read_tokens, cw: x.cache_write_tokens, rs: x.reasoning_tokens, nanos: Math.round(x.cost_usd * 1e9), tokens_from: tok.from, effort: t.effort ?? "" });
          }
        }
        turnRows += turns.length;
        spanTurns += turns.filter((t) => t.tokens_from === "turn_span").length;
        expect(turns).toEqual(expected.toSorted((a, b) => (`${String(a.session_id)}/${String(a.turn_id)}` < `${String(b.session_id)}/${String(b.turn_id)}` ? -1 : 1)));
      }),
      { numRuns: RUNS },
    );
    // The archives reach Codex turns, some of them with a turn span's usage.
    expect(turnRows).toBeGreaterThan(RUNS);
    expect(spanTurns).toBeGreaterThan(0);
  }, 600_000);
});

// ---------------------------------------------------------------- M6: telemetry_get

type Paged = Extract<TelemetryGetOutput, { view: "timeline" | "raw" }>;
const itemsOf = (p: Paged): unknown[] => (p.view === "timeline" ? p.entries : p.records);

/** Every page of a timeline or raw view, following the backend's own cursors; each page under the cap (checked). */
async function allPages(get: (i: TelemetryGetInput, cap: number) => Promise<TelemetryGetOutput>, input: TelemetryGetInput, cap: number): Promise<Paged[]> {
  const pages: Paged[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 2_000; i++) {
    const out = await get(cursor === undefined ? input : { ...input, cursor }, cap);
    if (out.view !== "timeline" && out.view !== "raw") throw new Error(`view ${out.view}`);
    expect(jsonBytes(out), "a page fits the cap").toBeLessThanOrEqual(cap);
    pages.push(out);
    if (out.next_cursor === null) return pages;
    cursor = out.next_cursor;
  }
  throw new Error("paging did not end");
}

/** The pages as one answer: every record once, in order, no cursor. */
function joined(pages: readonly Paged[]): Paged {
  const first = pages[0];
  if (first === undefined) throw new Error("no pages");
  const items = pages.flatMap(itemsOf);
  return first.view === "timeline"
    ? { ...first, entries: items as Extract<Paged, { view: "timeline" }>["entries"], next_cursor: null }
    : { ...first, records: items as Extract<Paged, { view: "raw" }>["records"], next_cursor: null };
}

/**
 * What a paged stream shows: its unbounded stream, except where `fitHead` (cap.ts) met a record that does
 * not fit the cap alone: it shows it with its strings truncated (a page of that one record), or, when even
 * that does not fit, consumes it unshown (a page with no item but a cursor). Only caps below the smallest
 * setting (8 KiB) reach either with the generated records. `cut`: how many records were truncated or skipped.
 */
function shownOf(big: Paged, pages: readonly Paged[]): { shown: Paged; cut: number } {
  const all = itemsOf(big);
  const keep: unknown[] = [];
  let i = 0;
  let cut = 0;
  for (const p of pages) {
    const items = itemsOf(p);
    if (items.length === 0 && p.next_cursor !== null) {
      i += 1;
      cut += 1;
      continue;
    }
    const whole = all.slice(i, i + items.length);
    const lone = items.length === 1 && JSON.stringify(items[0]) !== JSON.stringify(whole[0]) ? SHRINK_STEPS.map((m) => shrinkStrings(whole[0], m)).find((t) => JSON.stringify(t) === JSON.stringify(items[0])) : undefined;
    if (lone !== undefined) cut += 1;
    keep.push(...(lone === undefined ? whole : [lone]));
    i += items.length;
  }
  const shown =
    big.view === "timeline"
      ? { ...big, entries: keep as Extract<Paged, { view: "timeline" }>["entries"] }
      : { ...big, records: keep as Extract<Paged, { view: "raw" }>["records"] };
  return { shown, cut };
}

const sectionsArb = fc.option(fc.uniqueArray(fc.constantFrom<InsightSection>(...INSIGHT_SECTIONS), { minLength: 1, maxLength: INSIGHT_SECTIONS.length }), { nil: undefined });
/** Small caps split a session's records over many pages (and cut single entries). */
const getCapArb = fc.constantFrom(1_500, 3_000, MIN_RESPONSE_CAP_BYTES, 50 * 1024);
const BIG_CAP = 64 * 1024 * 1024;

async function sessionIds(l: Loaded): Promise<string[]> {
  const all = await l.index.list({ kind: "agent", from: iso(T0 - 2 * DAY), to: iso(NOW), limit: 200 }, BIG_CAP);
  if (all.kind !== "agent") throw new Error("kind agent expected");
  return all.items.map((s) => s.session_id);
}

/**
 * Every view of one session on both backends: summary, turns (every page, shared cursors), timeline
 * and raw (every page on each backend's own cursors: the first pages and the whole streams compare,
 * each record comes once, every page fits the cap).
 */
async function checkSession(l: Loaded, id: string, cap: number, sections?: InsightSection[]): Promise<{ pages: number; prompts: number; ties: number; skipped: number }> {
  const index = (i: TelemetryGetInput, c: number) => l.index.get(i, c);
  const clickhouse = (i: TelemetryGetInput, c: number) => l.clickhouse.get(i, c);
  let pagesFollowed = 0;
  let prompts = 0;
  let ties = 0;
  let skipped = 0;
  const summary: TelemetryGetInput = { kind: "agent", id, view: "summary", ...(sections === undefined ? {} : { sections }) };
  expect(l.diff("telemetry_get", await index(summary, cap), await clickhouse(summary, cap)), JSON.stringify(summary)).toEqual([]);

  // Turns: offsets are shared cursors, so every page compares as is.
  let cursor: string | undefined;
  for (let p = 0; p < 200; p++) {
    const i: TelemetryGetInput = { kind: "agent", id, view: "turns", ...(cursor === undefined ? {} : { cursor }) };
    const a = await index(i, cap);
    const b = await clickhouse(i, cap);
    expect(l.diff("telemetry_get", a, b), JSON.stringify(i)).toEqual([]);
    if (a.view !== "turns") throw new Error("turns expected");
    prompts += a.turns.filter((t) => t.prompt !== null).length;
    if (a.next_cursor === null) break;
    cursor = a.next_cursor;
  }

  for (const view of ["timeline", "raw"] as const) {
    const input: TelemetryGetInput = { kind: "agent", id, view };
    const [a, b] = [await allPages(index, input, cap), await allPages(clickhouse, input, cap)];
    pagesFollowed += a.length + b.length;
    // The first pages, then the whole stream.
    expect(l.diff("telemetry_get", a[0], b[0]), `${view} first page`).toEqual([]);
    const [bigA, bigB] = [joined(await allPages(index, input, BIG_CAP)), joined(await allPages(clickhouse, input, BIG_CAP))];
    const [sa, sb] = [shownOf(bigA, a), shownOf(bigB, b)];
    // Each record once: the pages, put together, are the pages an unbounded cap gives (a record too big alone
    // truncated or skipped).
    expect(joined(a)).toEqual(sa.shown);
    expect(joined(b)).toEqual(sb.shown);
    if (sa.cut + sb.cut === 0) expect(l.diff("telemetry_get", joined(a), joined(b)), `${view} all pages`).toEqual([]);
    else {
      // The backends' pages differ in size (object key or hour prefix, cursor), so at a cap this small one may
      // cut a record the other still fits whole: the streams compare unbounded.
      skipped += sa.cut + sb.cut;
      expect(l.diff("telemetry_get", bigA, bigB), `${view} all pages, unbounded`).toEqual([]);
    }
    if (view === "timeline") {
      const at = itemsOf(joined(a)).map((e) => (e as { at: string }).at);
      ties += at.length - new Set(at).size;
    }
  }
  return { pages: pagesFollowed, prompts, ties, skipped };
}

describe("parity: telemetry_get (kind agent) on ClickHouse answers as the index does", () => {
  it("property: summary (with sections), turns (every page), timeline and raw (every page, each record once) of every session", async () => {
    let sessions = 0;
    let pagesFollowed = 0;
    let prompts = 0;
    let ties = 0;
    await fc.assert(
      fc.property(archiveArb(5), sectionsArb, getCapArb, async (archive, sections, cap) => {
        const l = await h.load(archive, NOW);
        const index = (i: TelemetryGetInput, c: number) => l.index.get(i, c);
        const clickhouse = (i: TelemetryGetInput, c: number) => l.clickhouse.get(i, c);
        for (const id of await sessionIds(l)) {
          const c = await checkSession(l, id, cap, sections);
          sessions += 1;
          pagesFollowed += c.pages;
          prompts += c.prompts;
          ties += c.ties;
        }
        // An unknown session is not found on either side.
        const unknown: TelemetryGetInput = { kind: "agent", id: "no-such-session", view: "summary" };
        await expect(index(unknown, cap)).rejects.toBeInstanceOf(NotFoundError);
        await expect(clickhouse(unknown, cap)).rejects.toBeInstanceOf(NotFoundError);
      }),
      { numRuns: RUNS },
    );
    // The archives reach sessions with several pages, prompts on turns and same-millisecond records.
    expect(sessions).toBeGreaterThan(RUNS);
    expect(pagesFollowed).toBeGreaterThan(4 * sessions);
    expect(prompts).toBeGreaterThan(0);
    expect(ties).toBeGreaterThan(0);
  }, 900_000);
});

// ---------------------------------------------------------------- M6: a long session, and cursors across backends

const CLAUDE_LONG = "c0ffee00-0000-4000-8000-00000000aaaa";
const CODEX_LONG = "019b0000-0000-7000-8000-00000000bbbb";

/**
 * Two long sessions: Claude, 900 records over 3 hours (ten turns, every fifth record sharing the
 * previous one's millisecond) and 120 spans; Codex, 400 records, most of them orphans on its traces.
 * Pages end on the 300- and 100-record gathers, not only on the cap.
 */
const res = (tool: string, service: string) => ({ attributes: kv({ "service.name": service, "devstation.tool": tool, "devstation.kind": "agent" }) });

function longArchive(): Archive {
  const base = T0 + DAY;
  const objects: Archive["objects"] = [];
  const claude: { at: number; sub: number; attrs: Record<string, string | number | undefined> }[] = [];
  for (let i = 0; i < 900; i++) {
    const at = base + Math.floor(i / 5) * 60_000 + (i % 5 === 4 ? 3 : (i % 5) * 7);
    const kind = ["user_prompt", "api_request", "tool_result", "tool_decision", "api_request"][i % 5] ?? "api_request";
    claude.push({
      at,
      sub: (i * 7919) % 1_000_000,
      attrs: {
        "session.id": CLAUDE_LONG,
        "event.name": kind,
        "event.sequence": i,
        "prompt.id": `turn-${Math.floor(i / 90)}`,
        ...(kind === "user_prompt" ? { prompt: `long prompt ${i}` } : {}),
        ...(kind === "api_request" ? { model: "claude-opus-5-5", input_tokens: i, output_tokens: 3, cost_usd: "0.001" } : {}),
        ...(kind === "tool_result" ? { tool_name: "Bash", success: "true", tool_input: `{"command":"echo ${i}"}` } : {}),
        ...(kind === "tool_decision" ? { tool_name: "Bash", decision: "accept" } : {}),
      },
    });
  }
  const byHour = new Map<string, typeof claude>();
  for (const r of claude) byHour.set(hourPartition(new Date(r.at)), [...(byHour.get(hourPartition(new Date(r.at))) ?? []), r]);
  let n = 0;
  for (const [hour, recs] of byHour) {
    const logRecords = recs.map((r) => ({ timeUnixNano: `${BigInt(r.at) * 1_000_000n + BigInt(r.sub)}`, traceId: `${"c".repeat(31)}${Math.floor((r.at - base) / HOUR)}`, body: { stringValue: `claude_code.${String(r.attrs["event.name"])}` }, attributes: kv(r.attrs) }));
    const json = { resourceLogs: [{ resource: res("claude-code", "claude-code"), scopeLogs: [{ scope: { name: "synthetic" }, logRecords }] }] };
    objects.push({ key: `agent/claude-code/logs/${hour}/logs_${String(n++).padStart(4, "0")}.json.gz`, body: zlib.gzipSync(JSON.stringify(json)) });
  }
  const spans = Array.from({ length: 120 }, (_, i) => ({
    traceId: `${"c".repeat(31)}${Math.floor(i / 40)}`,
    spanId: (i + 1).toString(16).padStart(16, "0"),
    name: i % 2 === 0 ? "claude_code.llm_request" : "claude_code.interaction",
    kind: 1,
    startTimeUnixNano: `${BigInt(base + i * 90_000) * 1_000_000n}`,
    endTimeUnixNano: `${BigInt(base + i * 90_000 + 1500) * 1_000_000n}`,
    attributes: kv({ "session.id": CLAUDE_LONG, "prompt.id": `turn-${Math.floor(i / 12)}` }),
  }));
  // One object per hour the spans end in, as the exporter writes them.
  for (const hour of new Set(spans.map((sp) => hourPartition(new Date(Number(BigInt(sp.endTimeUnixNano) / 1_000_000n)))))) {
    const these = spans.filter((sp) => hourPartition(new Date(Number(BigInt(sp.endTimeUnixNano) / 1_000_000n))) === hour);
    objects.push({ key: `agent/claude-code/traces/${hour}/traces_${hour.replace(/\//g, "")}.json.gz`, body: zlib.gzipSync(JSON.stringify({ resourceSpans: [{ resource: res("claude-code", "claude-code"), scopeSpans: [{ scope: { name: "synthetic" }, spans: these }] }] })) });
  }
  const codexBase = base + 5 * HOUR;
  const codexLogs = Array.from({ length: 400 }, (_, i) => {
    const named = i % 8 === 0;
    return {
      timeUnixNano: `${BigInt(codexBase + i * 1000) * 1_000_000n}`,
      traceId: `${"d".repeat(31)}${Math.floor(i / 100)}`,
      body: { stringValue: named ? "codex.sse_event" : "codex.api_request" },
      attributes: kv(named ? { "conversation.id": CODEX_LONG, "event.name": "codex.sse_event", "event.kind": "response.completed", model: "gpt-6.2-sol", input_token_count: 100, cached_token_count: 10, output_token_count: 5, "turn.id": `t${Math.floor(i / 50)}`, "event.sequence": i } : { "event.name": "codex.api_request", success: "true", duration_ms: 20, "event.sequence": i }),
    };
  });
  objects.push({ key: `agent/codex/logs/${hourPartition(new Date(codexBase + MIN))}/logs_b.json.gz`, body: zlib.gzipSync(JSON.stringify({ resourceLogs: [{ resource: res("codex", "codex_exec"), scopeLogs: [{ scope: { name: "synthetic" }, logRecords: codexLogs }] }] })) });
  return { objects: objects.toSorted((a, b) => a.key.localeCompare(b.key)), locations: { [`claude-code/${CLAUDE_LONG}`]: { repo: "alpha", worktree: "wt-1", branch: "main" } }, sessions: 2 };
}

/** The index's and ClickHouse's backends behind one router, as the daemon runs them (queries.ts). */
function routed(l: Loaded, backend: "index" | "clickhouse" | "shadow") {
  const config = ConfigSchema.parse({ clickhouse: { enabled: true }, read_path: { backend: { telemetry_get: backend } } });
  const router = new ReadBackends({ config, log: l.log, available: true, parityLog: null });
  const q = new Queries({ store: l.store, clock: l.clock, config, log: l.log, backends: { router, clickhouse: l.clickhouse } });
  const status = () => router.status().tools.find((t) => t.tool === "telemetry_get");
  return { config, router, q, status };
}

describe("telemetry_get: long sessions and cursors across backends", () => {
  let l: Loaded;
  beforeAll(async () => {
    l = await h.load(longArchive(), NOW);
  }, 120_000);

  it("a long session with same-millisecond records and orphans: every view equal, every page under the cap, each record once", async () => {
    for (const cap of [2_000, MIN_RESPONSE_CAP_BYTES, 50 * 1024]) {
      for (const id of [CLAUDE_LONG, CODEX_LONG]) {
        const c = await checkSession(l, id, cap, ["cost", "tools", "bash_commands"]);
        expect(c.pages).toBeGreaterThan(4);
      }
    }
    const all = await allPages((i, c) => l.clickhouse.get(i, c), { kind: "agent", id: CLAUDE_LONG, view: "timeline" }, BIG_CAP);
    expect(all.length).toBe(4);
    expect(itemsOf(joined(all))).toHaveLength(1020);
  }, 300_000);

  it("a flag flipped mid-paging: each cursor is answered by the backend that issued it, so the pages join to that backend's whole answer", async () => {
    for (const [first, then] of [["index", "clickhouse"], ["clickhouse", "index"], ["shadow", "clickhouse"], ["clickhouse", "shadow"]] as const) {
      const r = routed(l, first);
      for (const view of ["timeline", "raw"] as const) {
        const input: TelemetryGetInput = { kind: "agent", id: CLAUDE_LONG, view };
        const pages: Paged[] = [];
        let cursor: string | undefined;
        for (let p = 0; p < 100; p++) {
          if (p === 2) r.config.read_path.backend.telemetry_get = then;
          const out = await r.q.get(cursor === undefined ? input : { ...input, cursor }, MIN_RESPONSE_CAP_BYTES);
          if (out.view !== view) throw new Error("view");
          pages.push(out);
          if (out.next_cursor === null) break;
          cursor = out.next_cursor;
        }
        r.config.read_path.backend.telemetry_get = first;
        const issuer = first === "clickhouse" ? l.clickhouse : l.index;
        expect(joined(pages)).toEqual(joined(await allPages((i, c) => issuer.get(i, c), input, MIN_RESPONSE_CAP_BYTES)));
      }
      await r.router.settled();
      expect(r.status()?.skipped_cursor).toBeGreaterThan(0);
    }
  }, 300_000);

  it("shadow compares first pages and turns pages (shared cursors), skips timeline and raw cursors; ClickHouse off: its cursor is refused with what to do", async () => {
    const r = routed(l, "shadow");
    const first = await r.q.get({ kind: "agent", id: CLAUDE_LONG, view: "timeline" }, MIN_RESPONSE_CAP_BYTES);
    await r.router.settled();
    if (first.view !== "timeline" || first.next_cursor === null) throw new Error("paged timeline expected");
    await r.q.get({ kind: "agent", id: CLAUDE_LONG, view: "timeline", cursor: first.next_cursor }, MIN_RESPONSE_CAP_BYTES);
    await r.router.settled();
    const turns = await r.q.get({ kind: "agent", id: CLAUDE_LONG, view: "turns" }, 2_000);
    await r.router.settled();
    if (turns.view !== "turns" || turns.next_cursor === null) throw new Error("paged turns expected");
    await r.q.get({ kind: "agent", id: CLAUDE_LONG, view: "turns", cursor: turns.next_cursor }, 2_000);
    await r.router.settled();
    expect(r.status()).toMatchObject({ compared: 3, equal: 3, differed: 0, unsettled: 0, skipped_cursor: 1, failed: 0 });

    const ch = routed(l, "clickhouse");
    const page = await ch.q.get({ kind: "agent", id: CLAUDE_LONG, view: "raw" }, MIN_RESPONSE_CAP_BYTES);
    if (page.view !== "raw" || page.next_cursor === null) throw new Error("paged raw expected");
    ch.config.clickhouse.enabled = false;
    await expect(ch.q.get({ kind: "agent", id: CLAUDE_LONG, view: "raw", cursor: page.next_cursor }, MIN_RESPONSE_CAP_BYTES)).rejects.toThrow(BadRequestError);
    await expect(ch.q.get({ kind: "agent", id: CLAUDE_LONG, view: "raw", cursor: page.next_cursor }, MIN_RESPONSE_CAP_BYTES)).rejects.toThrow(/clickhouse.enabled is false.*start again without a cursor/);
    // Without a cursor the index answers, as for every tool while ClickHouse is off.
    expect((await ch.q.get({ kind: "agent", id: CLAUDE_LONG, view: "raw" }, MIN_RESPONSE_CAP_BYTES)).view).toBe("raw");
  }, 120_000);
});
