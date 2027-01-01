/**
 * M5 parity (docs/plans/clickhouse.md): on generated archives (archive.ts), the ClickHouse backends of
 * `token_spend` and `telemetry_list` (kind agent) answer exactly as the index does, for generated
 * windows, filters, limits, caps and cursors, under the documented tolerances (read-path parity.ts).
 * Also: the prototype's Codex gap (its totals query found no Codex requests: "off by 4") as a
 * regression, and migration 005's views against the index (v_requests per session, v_codex_turns per
 * turn). A throwaway ClickHouse on a free port, removed afterwards.
 */
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { MIN_RESPONSE_CAP_BYTES, hourPartition, sessionDetailKey, SessionDetailSchema, type AgentTool, type TelemetryListInput, type TokenSpendInput } from "@devstation/contracts";
import { CODEX_PRICES } from "@devstation/read-path";
import { turnTokens } from "../../../read-path/src/agg.ts";
import { DAY, HOUR, MIN, NOW, REPOS, SERVICES, SPAN_DAYS, T0, WORKTREES, archiveArb, type Archive } from "./archive.ts";
import { ParityHarness } from "./harness.ts";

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
