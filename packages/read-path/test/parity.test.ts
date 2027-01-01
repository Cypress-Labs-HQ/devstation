/** The parity diff and verdicts (parity.ts), shared by shadow mode and the parity harness. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { SETTLE_MS, TOLERANCES, diffOutputs, verdict } from "../src/parity.ts";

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
