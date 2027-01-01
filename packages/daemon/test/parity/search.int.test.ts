/**
 * M7 parity (docs/plans/clickhouse.md): on generated archives (archive.ts, with prompts, commands in
 * JSON tool parameters and error text), the ClickHouse backend of `telemetry_search` (kind agent) finds
 * the same matches as the index over windows of up to 7 days, for generated queries, exact attributes,
 * tools, worktrees, services, limits and caps, every page followed, under the documented tolerances
 * (read-path parity.ts `normalizeSearch`: match order, attribute value types, source_key's hour,
 * scanned_objects), and one more, applied here from the archive (`lateSpans`): a span that started in the
 * window but reached the archive more than an hour after `to` is found by ClickHouse only. And: ClickHouse
 * paging returns each match exactly once, the same set as one big page. A throwaway ClickHouse on a free
 * port, removed afterwards.
 */
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { MIN_RESPONSE_CAP_BYTES, hourPartition, parseRawKey, type SearchMatch, type TelemetrySearchInput, type TelemetrySearchOutput } from "@devstation/contracts";
import { HOUR, NOW, archiveArb, type Archive } from "./archive.ts";
import { searchArb } from "./search-arbs.ts";
import { ParityHarness, type Loaded } from "./harness.ts";

const RUNS = Number(process.env.PARITY_RUNS ?? "25");

let h: ParityHarness;
beforeAll(async () => {
  h = await ParityHarness.start();
}, 300_000);
afterAll(async () => {
  await h.stop();
}, 120_000);

const capArb = fc.constantFrom(MIN_RESPONSE_CAP_BYTES, 16 * 1024, 50 * 1024);

/** Every page of a search, following next_cursor. */
async function pages(run: (i: TelemetrySearchInput) => Promise<TelemetrySearchOutput>, input: TelemetrySearchInput): Promise<TelemetrySearchOutput[]> {
  const out: TelemetrySearchOutput[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 500; i++) {
    const page = await run(cursor === undefined ? input : { ...input, cursor });
    out.push(page);
    if (page.next_cursor === null) return out;
    if (page.next_cursor === cursor) throw new Error("the cursor repeats itself");
    cursor = page.next_cursor;
  }
  throw new Error("more than 500 pages");
}

/** The pages as one answer: all matches, the first page's window. */
function whole(ps: readonly TelemetrySearchOutput[]): { matches: SearchMatch[]; window_capped: unknown; from: unknown; to: unknown } {
  const first = ps[0];
  return { matches: ps.flatMap((p) => p.matches), window_capped: first?.window_capped, from: first?.from, to: first?.to };
}

/** A match's identity (a page cut by the cap may shrink its strings). */
const id = (m: SearchMatch): string => `${m.at}/${m.signal}/${m.trace_id}/${m.session_id}/${m.name}/${m.source_key}`;

interface SpanFile {
  resourceSpans: { scopeSpans: { spans: { traceId: string; name: string; startTimeUnixNano: string }[] }[] }[];
}
/** A span match's identity in `lateSpans`. */
const spanId = (at: string | null, traceId: string | null, name: string | null): string => `${at}/${traceId}/${name}`;

/**
 * The spans the index cannot see in a window ending at `to`: it reads objects up to the hour after `to`
 * (queries.ts `keysInWindow`), and the SDK sends a span when it ends, so a span that started in the window
 * and ended later sits in a later object (live: 6 of 82k spans last over an hour). ClickHouse finds it by
 * its start time.
 */
function lateSpans(archive: Archive, to: unknown): Set<string> {
  const out = new Set<string>();
  if (typeof to !== "string") return out;
  const last = hourPartition(new Date(Date.parse(to) + HOUR));
  for (const o of archive.objects) {
    const k = parseRawKey(o.key);
    if (k === null || k.signal !== "traces" || k.hour <= last) continue;
    const file = JSON.parse(gunzipSync(o.body).toString("utf8")) as SpanFile;
    for (const sp of file.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((x) => x.spans))) {
      const at = new Date(Number(BigInt(sp.startTimeUnixNano) / 1_000_000n)).toISOString();
      out.add(spanId(at, /^0+$/.test(sp.traceId) ? null : sp.traceId, sp.name));
    }
  }
  return out;
}

const ch = (l: Loaded) => (i: TelemetrySearchInput, cap: number) => l.clickhouse.search(i, cap, undefined, { days: 7 });

describe("parity: telemetry_search on ClickHouse finds what the index finds", () => {
  it("property: the same matches over every page, for generated archives, queries, attributes, filters, windows, limits and caps", async () => {
    let compared = 0;
    let found = 0;
    let paged = 0;
    let lateOnly = 0;
    await fc.assert(
      fc.property(archiveArb(6), fc.array(searchArb, { minLength: 3, maxLength: 6 }), capArb, async (archive, inputs, cap) => {
        const l = await h.load(archive, NOW);
        for (const input of inputs) {
          const a = whole(await pages((i) => l.index.search(i, cap), input));
          const bs = await pages((i) => ch(l)(i, cap), input);
          const late = lateSpans(archive, a.to);
          const all = whole(bs);
          const b = { ...all, matches: all.matches.filter((m) => m.signal !== "traces" || !late.has(spanId(m.at, m.trace_id, m.name))) };
          lateOnly += all.matches.length - b.matches.length;
          expect(l.diff("telemetry_search", a, b), JSON.stringify(input)).toEqual([]);
          compared += 1;
          found += a.matches.length;
          if (bs.length > 1) paged += 1;
        }
      }),
      { numRuns: RUNS },
    );
    console.log("search parity", JSON.stringify({ runs: RUNS, compared, found, paged, lateOnly }));
    // The inputs reach matches, and paging.
    expect(found).toBeGreaterThan(compared);
    expect(paged).toBeGreaterThan(0);
  }, 900_000);

  it("property: ClickHouse pages return each match exactly once: the same list as one page of 200", async () => {
    let multi = 0;
    await fc.assert(
      fc.property(archiveArb(6), searchArb, fc.integer({ min: 1, max: 5 }), capArb, async (archive, input, limit, cap) => {
        const l = await h.load(archive, NOW);
        const one = await ch(l)({ ...input, limit: 200, verbose: true }, 4 * 1024 * 1024);
        if (one.next_cursor !== null) return;
        const ps = await pages((i) => ch(l)(i, cap), { ...input, limit, verbose: true });
        // In order, none missing, none twice.
        expect(ps.flatMap((p) => p.matches.map(id))).toEqual(one.matches.map(id));
        if (ps.length > 1) multi += 1;
      }),
      { numRuns: RUNS },
    );
    console.log("search paging", JSON.stringify({ runs: RUNS, multi }));
    expect(multi).toBeGreaterThan(0);
  }, 900_000);
});
