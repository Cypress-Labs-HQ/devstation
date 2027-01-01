/** The port of Go's `slices.SortFunc` the record mapping (ingest ch-rows.ts) sorts attribute maps with. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { goSortFunc } from "../src/go-sort.ts";

const byKey = (a: { k: string }, b: { k: string }): number => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0);
const order = (keys: readonly string[]): number[] => goSortFunc(keys.map((k, i) => ({ k, i })), byKey).map((x) => x.i);

describe("goSortFunc", () => {
  it("matches Go 1.26 slices.SortFunc where it is not stable (vectors printed by Go)", () => {
    const k = ["k3", "k1", "k2", "k1", "k0", "k2", "k3", "k1", "k0", "k2", "k1", "k3", "k0", "k2", "k1", "k3", "k2", "k0", "k1", "k2"];
    expect(order(k)).toEqual([4, 17, 8, 12, 10, 1, 18, 3, 14, 7, 5, 9, 13, 16, 2, 19, 11, 6, 15, 0]);
    const ab = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? "b" : "a"));
    expect(order(ab)).toEqual([
      47, 41, 59, 3, 57, 5, 55, 7, 53, 9, 51, 11, 49, 13, 1, 31, 39, 17, 43, 19, 15, 21, 45, 23, 37, 25, 35, 27, 33, 29, 14, 30, 32, 28, 34, 26, 36, 24, 38, 22, 40, 20, 42, 18, 44, 16, 46, 0, 48, 12,
      50, 10, 52, 8, 54, 6, 56, 4, 58, 2,
    ]);
  });

  it("property: sorts, keeps every element, and is stable up to 12 elements (insertion sort)", async () => {
    await fc.assert(
      fc.property(fc.array(fc.constantFrom("a", "b", "c", "d", "e"), { maxLength: 300 }), (keys) => {
        const got = order(keys);
        expect(got.toSorted((x, y) => x - y)).toEqual(keys.map((_, i) => i));
        const sorted = got.map((i) => keys[i] ?? "");
        expect(sorted).toEqual(keys.toSorted());
        if (keys.length <= 12) expect(got).toEqual(keys.map((k, i) => ({ k, i })).toSorted(byKey).map((x) => x.i));
      }),
    );
  });
});
