/** Cost attribution of a session's turns to its link events (src/attribution.ts). */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { attribute, type AttrLink, type AttrTurn } from "../src/attribution.ts";

const turn = (id: string, start: number, cost_usd: number, requests = 1): AttrTurn => ({ id, start, cost_usd, requests });
const sum = (xs: Iterable<number>): number => [...xs].reduce((a, b) => a + b, 0);

describe("attribute", () => {
  it("a turn belongs to the first link event at or after its start; later turns are unshipped", () => {
    const turns = [turn("t1", 0, 1), turn("t2", 10, 2), turn("t3", 20, 4), turn("t4", 30, 8), turn("t5", 45, 16)];
    const links: AttrLink[] = [
      { at: 25, target: "acme/w#1" },
      { at: 10, target: "acme/w#2" },
      { at: 40, target: "acme/w#1" },
    ];
    const a = attribute(turns, links);
    expect(Object.fromEntries(a.targets)).toEqual({
      "acme/w#2": { cost_usd: 3, requests: 2, turns: 2 },
      "acme/w#1": { cost_usd: 12, requests: 2, turns: 2 },
    });
    expect(a.unshipped).toEqual({ cost_usd: 16, requests: 1, turns: 1 });
    expect(a.turnTarget.get("t2")).toBe("acme/w#2");
    expect(a.turnTarget.get("t5")).toBeNull();
  });

  it("the turn holding the push is the push's (event after the turn's start)", () => {
    const a = attribute([turn("t", 100, 5)], [{ at: 160, target: "acme/w@feat" }]);
    expect(a.targets.get("acme/w@feat")?.cost_usd).toBe(5);
  });

  // ---------------------------------------------------------------- properties

  const turnsArb = fc.array(
    fc.record({ start: fc.integer({ min: 0, max: 1000 }), micros: fc.integer({ min: 0, max: 5_000_000 }), requests: fc.integer({ min: 0, max: 20 }) }),
    { maxLength: 30 },
  ).map((xs) => xs.map((x, i) => turn(`t${i}`, x.start, x.micros / 1e6, x.requests)));
  const linksArb = fc.array(fc.record({ at: fc.integer({ min: 0, max: 1100 }), target: fc.constantFrom("a#1", "a#2", "b#7", "a@main") }), { maxLength: 8 });

  it("attributed plus unshipped equals the session total", async () => {
    await fc.assert(
      fc.property(turnsArb, linksArb, (turns, links) => {
        const a = attribute(turns, links);
        const attributed = sum([...a.targets.values()].map((s) => s.cost_usd));
        expect(attributed + a.unshipped.cost_usd).toBeCloseTo(sum(turns.map((t) => t.cost_usd)), 9);
        expect(sum([...a.targets.values()].map((s) => s.turns)) + a.unshipped.turns).toBe(turns.length);
        expect(sum([...a.targets.values()].map((s) => s.requests)) + a.unshipped.requests).toBe(sum(turns.map((t) => t.requests)));
      }),
    );
  });

  it("a session with no links is entirely unshipped", async () => {
    await fc.assert(
      fc.property(turnsArb, (turns) => {
        const a = attribute(turns, []);
        expect(a.targets.size).toBe(0);
        expect(a.unshipped.cost_usd).toBeCloseTo(sum(turns.map((t) => t.cost_usd)), 9);
        expect(a.unshipped.turns).toBe(turns.length);
      }),
    );
  });

  it("moving a link event later (up to the next event) never reduces its target's cost", async () => {
    await fc.assert(
      fc.property(turnsArb, linksArb.filter((l) => l.length > 0), fc.nat(), fc.integer({ min: 0, max: 500 }), (turns, links, pick, delta) => {
        // attribution.ts's order: by time, equal times by target (the first of a tie owns the turns at or before it).
        const sorted = links.toSorted((x, y) => x.at - y.at || (x.target < y.target ? -1 : x.target > y.target ? 1 : 0));
        const i = pick % sorted.length;
        const moved = sorted[i];
        if (moved === undefined) return;
        const next = sorted[i + 1]?.at ?? Infinity;
        const at = Math.min(moved.at + delta, next - 1);
        if (at < moved.at) return; // the next event shares its time: nothing to move
        const later = sorted.map((l, j) => (j === i ? { ...l, at } : l));
        const before = attribute(turns, sorted).targets.get(moved.target)?.cost_usd ?? 0;
        const after = attribute(turns, later).targets.get(moved.target)?.cost_usd ?? 0;
        expect(after).toBeGreaterThanOrEqual(before - 1e-9);
      }),
    );
  });

  it("moving an event past the next one can move cost away (why the property is bounded)", () => {
    const turns = [turn("t", 5, 1)];
    expect(attribute(turns, [{ at: 10, target: "A" }, { at: 20, target: "B" }]).targets.get("A")?.cost_usd).toBe(1);
    expect(attribute(turns, [{ at: 30, target: "A" }, { at: 20, target: "B" }]).targets.get("A")).toBeUndefined();
  });

  it("is independent of the order the links and turns come in", async () => {
    await fc.assert(
      fc.property(turnsArb, linksArb, fc.integer(), (turns, links, seed) => {
        const shuffle = <T>(xs: readonly T[]): T[] => xs.map((x, i) => ({ x, k: (i * 2654435761 + seed) % 1009 })).toSorted((a, b) => a.k - b.k).map((p) => p.x);
        const a = attribute(turns, links);
        const b = attribute(shuffle(turns), shuffle(links));
        expect([...b.targets.keys()].toSorted()).toEqual([...a.targets.keys()].toSorted());
        for (const [k, s] of a.targets) expect(b.targets.get(k)?.cost_usd).toBeCloseTo(s.cost_usd, 9);
      }),
    );
  });
});
