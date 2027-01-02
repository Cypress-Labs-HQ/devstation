/**
 * M8 parity (docs/plans/clickhouse.md): on generated archives (archive.ts), the ClickHouse backend of
 * `agent_insights` answers exactly as the index does, part by part (core and each section, the units
 * `read_path.backend.agent_insights.<part>` cuts over), percentiles included, for generated windows,
 * filters, groupings, sections, row insights, limits, caps and every page; and the whole answer too.
 * Also the SQL's building blocks against their TypeScript definitions on the real server: histogram
 * buckets (exhaustive to 2,000,000 and sampled beyond), JavaScript's number reading, `Math.round`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  INSIGHT_PARTS,
  INSIGHT_SECTIONS,
  MIN_RESPONSE_CAP_BYTES,
  insightsBackendTool,
  type AgentInsightsInput,
  type AgentInsightsOutput,
  type AgentTool,
  type InsightSection,
} from "@devstation/contracts";
import { TOLERANCES, diffOutputs } from "@devstation/read-path";
import { HIST_BOUNDS, bucketOf } from "../../../read-path/src/agg.ts";
import { bucketSql, countSql, jsRound, jsonStr, numSql } from "../../../read-path/src/ch-insights.ts";
import { DAY, HOUR, NOW, REPOS, SPAN_DAYS, T0, WORKTREES, archiveArb } from "./archive.ts";
import { ParityHarness, type Loaded } from "./harness.ts";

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
  fc.tuple(fc.integer({ min: -1, max: SPAN_DAYS + 4 }), fc.constantFrom(0, -1, 1, HOUR, -HOUR)).map(([d, off]) => T0 + d * DAY + off),
);
const windowArb = fc.oneof(
  fc.tuple(timeArb, timeArb).map(([a, b]) => ({ from: iso(Math.min(a, b)), to: iso(Math.max(a, b)) })),
  timeArb.map((a) => ({ from: iso(a) })),
  fc.constant({ from: iso(T0 - DAY), to: iso(NOW) }),
  fc.constant({ from: iso(T0 - DAY), to: iso(NOW) }),
  fc.constant({}),
);
const some = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> => fc.oneof({ weight: 3, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: a });
/** The generator's session ids (archive.ts render), a few of each tool. */
const sessionIds = [1, 2, 3].flatMap((i) => [`c0ffee00-0000-4000-8000-${i.toString(16).padStart(12, "0")}`, `019b0000-0000-7000-8000-${i.toString(16).padStart(12, "0")}`]);
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

const insightsArb: fc.Arbitrary<AgentInsightsInput> = fc
  .record({
    group_by: fc.constantFrom("session", "tool", "day", "worktree", "repo"),
    w: windowArb,
    tool: some(fc.constantFrom<AgentTool>("claude-code", "codex")),
    repo: some(fc.oneof(fc.constantFrom<string>(...REPOS, "nope"), fc.uniqueArray(fc.constantFrom<string>(...REPOS, "nope"), { minLength: 1, maxLength: 2 }))),
    worktree: some(fc.constantFrom<string>(...WORKTREES, "nope")),
    session: some(fc.constantFrom(...sessionIds, "nope")),
    sections: fc.oneof(fc.constant(undefined), fc.constant<InsightSection[]>([...INSIGHT_SECTIONS]), fc.uniqueArray(fc.constantFrom<InsightSection>(...INSIGHT_SECTIONS), { minLength: 1, maxLength: 4 })),
    row_insights: fc.boolean(),
    limit: fc.oneof(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 50 })),
  })
  .map(({ w, ...r }) => defined({ ...r, ...w }));
const capArb = fc.constantFrom(MIN_RESPONSE_CAP_BYTES, 16 * 1024, 64 * 1024, 512 * 1024);

/** Every part the answer holds: core and its sections. */
const partsOf = (input: AgentInsightsInput): string[] => ["core", ...(input.sections ?? ["cost", "cache", "latency", "quality"])];

interface Reached {
  answers: number;
  rows: number;
  pages: number;
  turns: number;
  tools: number;
  skills: number;
  bash: number;
  subagents: number;
  ttft: number;
  outcomes: number;
  timeBlocked: number;
  retries: number;
  compactions: number;
}

function reach(r: Reached, a: AgentInsightsOutput): void {
  const i = a.overall.insights;
  r.answers += 1;
  r.rows += a.rows.length;
  r.turns += a.overall.turns.count;
  r.tools += i.tools?.length ?? 0;
  r.skills += i.skills?.length ?? 0;
  r.bash += i.bash_commands?.length ?? 0;
  r.subagents += i.subagents?.by_type.length ?? 0;
  r.ttft += i.latency?.ttft_ms.count ?? 0;
  r.outcomes += Object.keys(i.cache?.outcomes ?? {}).length;
  r.timeBlocked += i.latency?.time_ms.blocked_on_user ?? 0;
  r.retries += i.quality?.retries_exhausted_attempts ?? 0;
  r.compactions += i.quality?.compactions.count ?? 0;
}

/** Both backends' answer to `input`, every page, compared part by part and whole. */
async function compare(l: Loaded, input: AgentInsightsInput, cap: number, r: Reached): Promise<void> {
  let cursor: string | undefined;
  for (let page = 0; page < 6; page++) {
    const i = cursor === undefined ? input : { ...input, cursor };
    const a = await l.index.insights(i, cap);
    const b = await l.clickhouse.insights(i, cap);
    for (const p of partsOf(input)) expect(l.diff(insightsBackendTool(p as (typeof INSIGHT_PARTS)[number]), a, b), `${p} ${JSON.stringify(i)}`).toEqual([]);
    expect(diffOutputs(a, b, TOLERANCES["agent_insights.core"]), JSON.stringify(i)).toEqual([]);
    reach(r, a);
    r.pages += 1;
    if (a.next_cursor === null) break;
    cursor = a.next_cursor;
  }
}

describe("parity: agent_insights on ClickHouse answers as the index does", () => {
  /**
   * What the generated data reached, over both properties. Random windows and filters alone miss a
   * rare part now and then (skills or bash at 0 in 2 of 3 runs on 2027-01-01), so coverage is asserted
   * once both have run: the second asks every section over everything, grouped each way.
   */
  const reached: Reached = { answers: 0, rows: 0, pages: 0, turns: 0, tools: 0, skills: 0, bash: 0, subagents: 0, ttft: 0, outcomes: 0, timeBlocked: 0, retries: 0, compactions: 0 };
  const add = (r: Reached): void => {
    for (const k of Object.keys(reached) as (keyof Reached)[]) reached[k] += r[k];
  };

  it("property: every part, every page, for generated archives, windows, filters, groupings, sections and caps", async () => {
    const r: Reached = { answers: 0, rows: 0, pages: 0, turns: 0, tools: 0, skills: 0, bash: 0, subagents: 0, ttft: 0, outcomes: 0, timeBlocked: 0, retries: 0, compactions: 0 };
    await fc.assert(
      fc.property(archiveArb(8), fc.array(insightsArb, { minLength: 3, maxLength: 6 }), capArb, async (archive, inputs, cap) => {
        const l = await h.load(archive, NOW);
        for (const input of inputs) await compare(l, input, cap, r);
      }),
      { numRuns: RUNS },
    );
    add(r);
    // Most answers page (not only one-page answers).
    expect(r.pages).toBeGreaterThan(r.answers / 2);
  }, 1_200_000);

  it("every section at once, over everything, grouped each way, with row insights", async () => {
    await fc.assert(
      fc.property(archiveArb(10), async (archive) => {
        const l = await h.load(archive, NOW);
        const r: Reached = { answers: 0, rows: 0, pages: 0, turns: 0, tools: 0, skills: 0, bash: 0, subagents: 0, ttft: 0, outcomes: 0, timeBlocked: 0, retries: 0, compactions: 0 };
        for (const group_by of ["session", "tool", "day", "worktree", "repo"] as const) {
          await compare(l, { group_by, from: iso(T0 - DAY), to: iso(NOW), sections: [...INSIGHT_SECTIONS], row_insights: true, limit: 200 }, 512 * 1024, r);
        }
        add(r);
      }),
      { numRuns: Math.max(5, Math.floor(RUNS / 2)) },
    );
  }, 1_200_000);

  it("the generated data reaches every part (not only empty windows), over both properties", () => {
    for (const [k, v] of Object.entries(reached)) expect(v, k).toBeGreaterThan(0);
  });
});

const one = async (sql: string): Promise<Record<string, unknown>[]> => h.writer.query(sql);
/** The array a result column holds ([] when it is not one). */
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? (x as unknown[]) : []);
const jsNum = (t: string): number | null => {
  const n = t.trim() === "" ? Number.NaN : Number(t);
  return Number.isFinite(n) ? n + 0 : null;
};
const jsCount = (t: string): number | null => {
  const n = jsNum(t);
  return n !== null && n >= 0 ? Math.round(n) + 0 : null;
};
const sqlLit = (x: string): string => `'${x.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
const readNum = (v: unknown): number | null => (v === "null" ? null : Number(v) + 0);
/** normalize.ts: a key of tool_parameters as a string, '' when the text is not an object or the value not a string. */
const jsStr = (doc: string, k: string): string => {
  try {
    const v: unknown = JSON.parse(doc);
    if (typeof v !== "object" || v === null || Array.isArray(v)) return "";
    const x = (v as Record<string, unknown>)[k];
    return typeof x === "string" ? x : "";
  } catch {
    return "";
  }
};

describe("the SQL's building blocks on the real server", () => {

  it("histogram buckets: bucketSql equals bucketOf for every integer to 2,000,000, and the bounds themselves", async () => {
    const rows = await one(`WITH CAST([${HIST_BOUNDS.join(", ")}], 'Array(Float64)') AS hb
      SELECT b, min(v) AS lo, max(v) AS hi, count() AS n FROM (SELECT toFloat64(number) AS v, ${bucketSql("v")} AS b FROM numbers(2000001)) GROUP BY b ORDER BY b`);
    const want = new Map<number, { lo: number; hi: number; n: number }>();
    for (let v = 0; v <= 2_000_000; v++) {
      const b = bucketOf(v);
      const w = want.get(b);
      if (w === undefined) want.set(b, { lo: v, hi: v, n: 1 });
      else {
        w.hi = v;
        w.n += 1;
      }
    }
    expect(rows.map((x) => [Number(x.b), Number(x.lo), Number(x.hi), Number(x.n)])).toEqual([...want].map(([b, w]) => [b, w.lo, w.hi, w.n]));
    const bounds = await one(`WITH CAST([${HIST_BOUNDS.join(", ")}], 'Array(Float64)') AS hb
      SELECT groupArray(${bucketSql("v")}) AS at, groupArray(${bucketSql("v + 1")}) AS above FROM (SELECT arrayJoin(hb) AS v ORDER BY v)`);
    expect(arr(bounds[0]?.at).map(Number)).toEqual(HIST_BOUNDS.map((v) => bucketOf(v)));
    expect(arr(bounds[0]?.above).map(Number)).toEqual(HIST_BOUNDS.map((v) => bucketOf(v + 1)));
  }, 120_000);

  it("property: bucketSql equals bucketOf on integers up to 2^53", async () => {
    await fc.assert(
      fc.property(fc.array(fc.oneof(fc.integer({ min: 0, max: 2 ** 31 }), fc.double({ min: 0, max: 2 ** 53, noNaN: true }).map(Math.floor)), { minLength: 1, maxLength: 200 }), async (vs) => {
        const rows = await one(`WITH CAST([${HIST_BOUNDS.join(", ")}], 'Array(Float64)') AS hb SELECT arrayMap(v -> ${bucketSql("v")}, [${vs.map((v) => `toFloat64(${v})`).join(", ")}]) AS b`);
        expect(arr(rows[0]?.b).map(Number)).toEqual(vs.map((v) => bucketOf(v)));
      }),
      { numRuns: 30 },
    );
  }, 120_000);

  it("property: numSql and countSql read text as JavaScript's Number() and count do; jsRound is Math.round", async () => {
    const textArb = fc.oneof(
      fc.double({ noNaN: true, noDefaultInfinity: true }).map(String),
      fc.integer().map((n) => `${n}.5`),
      fc.tuple(fc.constantFrom(" ", "\t", "\n", "\u00a0", "\u3000", ""), fc.double({ min: -1e6, max: 1e6, noNaN: true }), fc.constantFrom(" ", "", "\r")).map(([a, n, b]) => `${a}${n}${b}`),
      fc.constantFrom("", " ", "abc", "1e400", "-1e400", "+7", ".5", "5.", "1.e1", "-.5", "0.49999999999999994", "1e-400", "12ms", "--1", "1_000", "Infinity", "NaN"),
    );
    await fc.assert(
      fc.property(fc.array(textArb, { minLength: 1, maxLength: 100 }), async (texts) => {
        const list = `[${texts.map(sqlLit).join(", ")}]`;
        const rows = await one(`SELECT arrayMap(t -> ifNull(toString(${numSql("t")}), 'null'), ${list}) AS n, arrayMap(t -> ifNull(toString(${countSql("t")}), 'null'), ${list}) AS c`);
        expect(arr(rows[0]?.n).map(readNum), JSON.stringify(texts)).toEqual(texts.map(jsNum));
        expect(arr(rows[0]?.c).map(readNum), JSON.stringify(texts)).toEqual(texts.map(jsCount));
      }),
      { numRuns: 30 },
    );
    const xs = [0.5, 1.5, 2.5, -0.5, -1.5, 0.49999999999999994, 4503599627370495.5, 1e21 + 0.5, 123456.49999];
    const rows = await one(`SELECT arrayMap(x -> ${jsRound("x")}, [${xs.map((x) => `toFloat64(${x})`).join(", ")}]) AS r`);
    expect(arr(rows[0]?.r).map((x) => Number(x) + 0)).toEqual(xs.map((x) => Math.round(x) + 0));
  }, 120_000);

  it("property: jsonStr reads a key of tool_parameters as normalize.ts does (JSON.parse, an object, strings only)", async () => {
    const valueArb = fc.oneof(fc.string({ unit: "grapheme" }), fc.constantFrom("", " ", "\n", "ls && echo 'x'", "a\\b\"c"), fc.integer(), fc.boolean(), fc.constant(null), fc.array(fc.string(), { maxLength: 2 }), fc.dictionary(fc.constantFrom("k", "k2"), fc.string(), { maxKeys: 1 }));
    const keyArb = fc.constantFrom("k", "k2", "other");
    /** Objects as JSON text, spaced and ordered as JSON.stringify does not (keys unique, as it writes them), plus texts that are not objects. */
    const docArb = fc.oneof(
      { weight: 4, arbitrary: fc.uniqueArray(fc.tuple(keyArb, valueArb), { maxLength: 3, selector: ([k]) => k }).map((kv) => `{${kv.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")}}`) },
      { weight: 1, arbitrary: fc.tuple(fc.constantFrom(" ", "\n", ""), fc.dictionary(keyArb, valueArb)).map(([sp, o]) => `${sp}${JSON.stringify(o)}${sp}`) },
      { weight: 1, arbitrary: fc.constantFrom("", "not json", "[1,2]", '{"k": "x"} trailing', '"k"', "5", "null", '{"k": "x",}', "{'k': 'x'}") },
    );
    await fc.assert(
      fc.property(fc.array(docArb, { minLength: 1, maxLength: 60 }), async (docs) => {
        const list = `[${docs.map(sqlLit).join(", ")}]`;
        const rows = await one(`SELECT arrayMap(d -> ${jsonStr("d", "k")}, ${list}) AS k, arrayMap(d -> ${jsonStr("d", "k2")}, ${list}) AS k2`);
        expect(arr(rows[0]?.k), JSON.stringify(docs)).toEqual(docs.map((d) => jsStr(d, "k")));
        expect(arr(rows[0]?.k2), JSON.stringify(docs)).toEqual(docs.map((d) => jsStr(d, "k2")));
      }),
      { numRuns: 30 },
    );
  }, 120_000);
});
