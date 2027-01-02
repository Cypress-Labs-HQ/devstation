/**
 * M9 parity (docs/plans/clickhouse.md): on generated archives (archive.ts) and outcome checker objects
 * (outcome-arbs.ts), the ClickHouse backend of `agent_outcomes` answers as the index does, to the cent
 * (the shadow tolerances: cost within 1e-6 relative, everything else exact), for generated windows,
 * tools, repo filters (GitHub names, renamed and case spellings, bare names, lists), states, fields,
 * limits, caps and every page.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { MIN_RESPONSE_CAP_BYTES, OutcomeFieldSchema, type AgentOutcomesInput, type AgentOutcomesOutput, type AgentTool, type OutcomeField } from "@devstation/contracts";
import { DAY, HOUR, NOW, SPAN_DAYS, T0, archiveArb, type Archive } from "./archive.ts";
import { ParityHarness, type Loaded } from "./harness.ts";
import { outcomeObjectsArb } from "./outcome-arbs.ts";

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
  fc.integer({ min: T0 - DAY, max: T0 + (SPAN_DAYS + 5) * DAY }),
  fc.tuple(fc.integer({ min: -1, max: SPAN_DAYS + 5 }), fc.constantFrom(0, -1, 1, HOUR, -HOUR)).map(([d, off]) => T0 + d * DAY + off),
);
const windowArb = fc.oneof(
  fc.tuple(timeArb, timeArb).map(([a, b]) => ({ from: iso(Math.min(a, b)), to: iso(Math.max(a, b)) })),
  timeArb.map((a) => ({ from: iso(a) })),
  fc.constant({ from: iso(T0 - DAY), to: iso(NOW) }),
  fc.constant({}),
);
const some = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> => fc.oneof({ weight: 2, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: a });
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const REPO_FILTERS = ["acme/alpha", "alpha", "Acme/Alpha", "old-org/alpha", "acme/beta", "beta", "gamma", "nope"] as const;

const outcomesInputArb: fc.Arbitrary<AgentOutcomesInput> = fc
  .record({
    w: windowArb,
    tool: some(fc.constantFrom<AgentTool>("claude-code", "codex")),
    repo: some(fc.oneof(fc.constantFrom<string>(...REPO_FILTERS), fc.uniqueArray(fc.constantFrom<string>(...REPO_FILTERS), { minLength: 1, maxLength: 2 }))),
    state: some(fc.constantFrom<"open" | "closed" | "merged">("open", "closed", "merged")),
    fields: some(fc.uniqueArray(fc.constantFrom<OutcomeField>(...OutcomeFieldSchema.options), { minLength: 1, maxLength: 6 })),
    limit: fc.oneof(fc.integer({ min: 1, max: 3 }), fc.constant(50)),
  })
  .map(({ w, ...r }) => defined({ ...r, ...w }));
const capArb = fc.constantFrom(MIN_RESPONSE_CAP_BYTES, 16 * 1024, 64 * 1024);

interface Reached {
  answers: number;
  rows: number;
  costedRows: number;
  pages: number;
  /** Answers with a next page. */
  paged: number;
  prCost: number;
  noPrCost: number;
  unshipped: number;
}

/** Both backends' answer to `input`, every page (offset cursors, shared), compared. */
async function compare(l: Loaded, input: AgentOutcomesInput, cap: number, r: Reached): Promise<void> {
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    const i = cursor === undefined ? input : { ...input, cursor };
    const a: AgentOutcomesOutput = await l.index.outcomes(i, cap);
    const b = await l.clickhouse.outcomes(i, cap);
    expect(l.diff("agent_outcomes", a, b), JSON.stringify(i)).toEqual([]);
    r.answers += 1;
    r.pages += 1;
    r.rows += a.rows.length;
    r.costedRows += a.rows.filter((x) => (x.cost_usd ?? 0) > 0).length;
    r.prCost += a.window.pr_cost_usd;
    r.noPrCost += a.window.no_pr_cost_usd;
    r.unshipped += a.window.unshipped_cost_usd;
    if (a.next_cursor === null) break;
    r.paged += 1;
    cursor = a.next_cursor;
  }
}

const withOutcomes = archiveArb(6).chain((archive: Archive) => outcomeObjectsArb(archive.refs ?? []).map((outcomes) => ({ archive, outcomes })));

describe("parity: agent_outcomes on ClickHouse answers as the index does", () => {
  it("property: every page, for generated archives, links, PR checks, windows, filters and caps", async () => {
    const r: Reached = { answers: 0, rows: 0, costedRows: 0, pages: 0, paged: 0, prCost: 0, noPrCost: 0, unshipped: 0 };
    await fc.assert(
      fc.property(withOutcomes, fc.array(outcomesInputArb, { minLength: 3, maxLength: 6 }), capArb, async ({ archive, outcomes }, inputs, cap) => {
        const l = await h.load(archive, NOW, undefined, outcomes);
        for (const input of inputs) await compare(l, input, cap, r);
      }),
      { numRuns: RUNS },
    );
    // The generated data reaches rows with attributed cost and every part of the window split.
    expect(r.rows).toBeGreaterThan(RUNS);
    expect(r.costedRows).toBeGreaterThan(0);
    expect(r.paged).toBeGreaterThan(0);
    expect(r.prCost).toBeGreaterThan(0);
    expect(r.noPrCost).toBeGreaterThan(0);
    expect(r.unshipped).toBeGreaterThan(0);
  }, 1_200_000);
});
