/** The parity diff and verdicts (parity.ts), shared by shadow mode and the parity harness. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { INSIGHT_PARTS, INSIGHT_SECTIONS, INSIGHT_SECTION_KEYS } from "@devstation/contracts";
import { SETTLE_MS, TOLERANCES, diffOutputs, insightsPart, verdict } from "../src/parity.ts";
import { HIST_BOUNDS, bucketFromBounds, bucketOf } from "../src/agg.ts";

describe("diffOutputs", () => {
  it("property: a value never differs from its JSON copy", async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(diffOutputs(v, JSON.parse(JSON.stringify(v)) as unknown)).toEqual([]);
      }),
    );
  });

  it("names the path of every difference: values, lengths, key sets and key order", () => {
    expect(diffOutputs({ a: [1, { b: 2 }], c: "x" }, { a: [1, { b: 3 }, 4], c: "x" })).toEqual([
      { path: "a.length", index: 2, clickhouse: 3 },
      { path: "a[1].b", index: 2, clickhouse: 3 },
    ]);
    expect(diffOutputs({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([{ path: "{keys}", index: ["a", "b"], clickhouse: ["b", "a"] }]);
    expect(diffOutputs({ a: null }, { a: 0 })).toEqual([{ path: "a", index: null, clickhouse: 0 }]);
  });

  it("cost_usd is compared within the documented tolerance, every other number exactly", () => {
    const t = TOLERANCES.token_spend;
    expect(diffOutputs({ rows: [{ cost_usd: 100 }] }, { rows: [{ cost_usd: 100 + 5e-5 }] }, t)).toEqual([]);
    expect(diffOutputs({ rows: [{ cost_usd: 100 }] }, { rows: [{ cost_usd: 100.001 }] }, t)).toHaveLength(1);
    expect(diffOutputs({ totals: { cost_usd: 0 } }, { totals: { cost_usd: 1e-9 } }, t)).toEqual([]);
    expect(diffOutputs({ rows: [{ requests: 1 }] }, { rows: [{ requests: 1 + 1e-12 }] }, t)).toHaveLength(1);
  });
});

const iso = (ms: number): string => new Date(ms).toISOString();
const at = (to: number) => ({ to: iso(to), rows: [1] });
const item = (id: string, lastMs: number, requests = 1) => ({ tool: "claude-code", session_id: id, last_seen_at: iso(lastMs), totals: { requests } });

describe("verdict", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");

  it("token_spend: a window ending within SETTLE_MS of now is unsettled, an older one differed", () => {
    expect(verdict("token_spend", at(now - 1000), { ...at(now - 1000), rows: [2] }, now).verdict).toBe("unsettled");
    expect(verdict("token_spend", at(now - SETTLE_MS - 1), { ...at(now - SETTLE_MS - 1), rows: [2] }, now).verdict).toBe("differed");
    expect(verdict("token_spend", at(now), at(now), now).verdict).toBe("equal");
  });

  it("telemetry_list: differences confined to recent sessions are unsettled, a settled session that differs is not", () => {
    const old = now - 2 * SETTLE_MS;
    const live = now - 1000;
    const a = { items: [item("live", live, 5), item("old", old)] };
    expect(verdict("telemetry_list", a, { items: [item("live", live, 6), item("old", old)] }, now).verdict).toBe("unsettled");
    // A recent session that only one side has yet, pushing a settled one off the page.
    expect(verdict("telemetry_list", { items: [item("old", old)] }, { items: [item("live", live)] }, now).verdict).toBe("unsettled");
    expect(verdict("telemetry_list", a, { items: [item("live", live, 5), item("old", old, 2)] }, now).verdict).toBe("differed");
    expect(verdict("telemetry_list", { items: [item("old", old)] }, { items: [] }, now).verdict).toBe("differed");
    expect(verdict("telemetry_list", { items: [item("a", old), item("b", old)] }, { items: [item("b", old), item("a", old)] }, now).verdict).toBe("differed");
  });
});

const outcomesOut = (to: number, cost: number, hours: number) => ({
  from: new Date(to - 7 * 86_400_000).toISOString(),
  to: new Date(to).toISOString(),
  rows: [{ repo: "acme/alpha", number: 1, cost_usd: cost, hours_open: hours }],
  totals: { cost_usd: cost, cost_per_merged_pr_usd: cost },
  window: { cost_usd: cost, pr_cost_usd: cost, no_pr_cost_usd: 0, unshipped_cost_usd: 0 },
});

describe("agent_outcomes (M9)", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  const out = outcomesOut;
  const old = now - 2 * SETTLE_MS;

  it("every cost within 1e-6 relative; hours_open one 0.01 step (now moves between the calls); anything else exact", () => {
    expect(diffOutputs(out(old, 1, 5), out(old, 1 + 1e-9, 5.01), TOLERANCES.agent_outcomes)).toEqual([]);
    expect(diffOutputs(out(old, 1, 5), out(old, 1.01, 5), TOLERANCES.agent_outcomes).map((d) => d.path)).toEqual(["rows[0].cost_usd", "totals.cost_usd", "totals.cost_per_merged_pr_usd", "window.cost_usd", "window.pr_cost_usd"]);
    expect(diffOutputs(out(old, 1, 5), out(old, 1, 5.02), TOLERANCES.agent_outcomes).map((d) => d.path)).toEqual(["rows[0].hours_open"]);
  });

  it("unsettled when the window ends, or a session behind the answer was seen, within SETTLE_MS; else differed", () => {
    expect(verdict("agent_outcomes", out(old, 1, 5), out(old, 2, 5), now).verdict).toBe("differed");
    expect(verdict("agent_outcomes", out(old, 1, 5), out(old, 2, 5), now, now - 1000).verdict).toBe("unsettled");
    expect(verdict("agent_outcomes", out(old, 1, 5), out(old, 2, 5), now, old).verdict).toBe("differed");
    expect(verdict("agent_outcomes", out(now - 1000, 1, 5), out(now - 1000, 2, 5), now).verdict).toBe("unsettled");
    expect(verdict("agent_outcomes", out(old, 1, 5), out(old, 1, 5), now).verdict).toBe("equal");
  });
});

describe("agent_insights parts (M8)", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  const old = iso(now - 2 * SETTLE_MS);
  const answer = (o: { cost?: number; p50?: number; requests?: number; turns?: number; rowCost?: number }) => ({
    from: old,
    to: old,
    rows: [{ key: "k", records: o.requests ?? 1, insights: { cost_split: { cost_main_usd: o.rowCost ?? 1 }, latency: { p50: o.p50 ?? 5 } } }],
    overall: { records: o.requests ?? 1, turns: { count: o.turns ?? 1 }, insights: { cost_split: { cost_main_usd: o.cost ?? 1 }, latency: { p50: o.p50 ?? 5 } } },
    next_cursor: null,
  });

  it("each section compares its own keys, overall and per row; core compares everything but the insights", () => {
    const a = answer({});
    expect(insightsPart("cost", a)).toEqual({ overall: { cost_split: { cost_main_usd: 1 } }, rows: [{ key: "k", insights: { cost_split: { cost_main_usd: 1 } } }] });
    expect(insightsPart("core", a)).toEqual({ from: old, to: old, rows: [{ key: "k", records: 1 }], overall: { records: 1, turns: { count: 1 } }, next_cursor: null });
    expect(verdict("agent_insights.latency", a, answer({ p50: 6 }), now).verdict).toBe("differed");
    expect(verdict("agent_insights.cost", a, answer({ p50: 6 }), now).verdict).toBe("equal");
    expect(verdict("agent_insights.core", a, answer({ p50: 6 }), now).verdict).toBe("equal");
    expect(verdict("agent_insights.core", a, answer({ requests: 2 }), now).verdict).toBe("differed");
    expect(verdict("agent_insights.cost", a, answer({ rowCost: 2 }), now).verdict).toBe("differed");
    // an error answer is compared whole
    expect(verdict("agent_insights.cost", { error: "x" }, { error: "x" }, now).verdict).toBe("equal");
  });

  it("costs within 1e-6 relative; a window at the live edge, or core's turns alone, are unsettled", () => {
    expect(verdict("agent_insights.cost", answer({ cost: 100 }), answer({ cost: 100 + 5e-5 }), now).verdict).toBe("equal");
    expect(verdict("agent_insights.cost", answer({ cost: 100 }), answer({ cost: 100.001 }), now).verdict).toBe("differed");
    expect(verdict("agent_insights.core", answer({}), answer({ turns: 2 }), now).verdict).toBe("unsettled");
    const live = { ...answer({}), to: iso(now - 1000) };
    expect(verdict("agent_insights.latency", live, { ...live, overall: { ...live.overall, insights: { latency: { p50: 9 } } } }, now).verdict).toBe("unsettled");
  });

  it("the parts are core, then the insights sections; every section key belongs to one section", () => {
    expect(INSIGHT_PARTS).toEqual(["core", ...INSIGHT_SECTIONS]);
    const keys = INSIGHT_SECTIONS.flatMap((s) => INSIGHT_SECTION_KEYS[s]);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("histogram bounds (ClickHouse buckets, agg.ts)", () => {
  it("HIST_BOUNDS[k] is the largest integer of bucket k: increasing, in bucket k, the next integer beyond", () => {
    HIST_BOUNDS.forEach((b, k) => {
      expect(bucketOf(b), String(k)).toBeLessThanOrEqual(k);
      // (the last is 2^53, where b + 1 is b)
      if (k < HIST_BOUNDS.length - 1) expect(bucketOf(b + 1), String(k)).toBeGreaterThan(k);
      if (k > 0) expect(b).toBeGreaterThanOrEqual(HIST_BOUNDS[k - 1] ?? 0);
    });
    expect(HIST_BOUNDS.at(-1)).toBeGreaterThanOrEqual(2 ** 53);
  });

  it("property: bucketFromBounds finds bucketOf from any estimate at most 2 off", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.integer({ min: 0, max: 5_000_000 }), fc.double({ min: 0, max: 2 ** 53, noNaN: true }).map(Math.floor), fc.constantFrom(...HIST_BOUNDS)), fc.integer({ min: -2, max: 2 }), fc.boolean(), (v0, off, above) => {
        const v = above ? v0 + 1 : v0;
        const k = bucketOf(v);
        expect(bucketFromBounds(v, Math.max(0, k + off))).toBe(k);
      }),
      { numRuns: 2000 },
    );
  });
});
