/**
 * M7 acceptance (docs/plans/clickhouse.md section 8): a 90-day `telemetry_search` on ClickHouse answers
 * in under 1 s on a realistic volume. The fixture (synthetic.ts) is 90 days at the live rate of
 * 2027-01-01 (live: 123,679 logs and 80,579 spans over 14 days, ≈ 8,800 and 5,800 a day, ≈ 890 and
 * 950 bytes of attribute map text a record): 792,000 logs and 522,000 spans, 6.4 times the live
 * tables then. A throwaway ClickHouse under the stack's own server config (768 MiB server cap,
 * 512 MiB a query), removed afterwards.
 *
 * Timed through `ChQueries.search` over HTTP with `readonly=1`, as the daemon reads, median of 5, each
 * run with its own value (the query condition cache answers a repeated filter): a planted needle
 * (3 records on days 2, 45 and 89: every chunk is read), a query matching nothing (the whole window
 * read, pruned by migration 006's ngram index), a common word (the first chunk fills the page), and
 * an exact attribute alone (a rare value: the whole window read, no index).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigSchema } from "@devstation/contracts";
import { CLICKHOUSE } from "@devstation/ingest";
import { ChQueries, httpChReader } from "@devstation/read-path";
import { startClickHouse, type ThrowawayClickHouse } from "./clickhouse.ts";
import { insertSynthetic, plant } from "./synthetic.ts";

const DAY = 86_400_000;
const END = Date.parse("2027-01-01T00:00:00.000Z");
const WINDOW = { from: new Date(END - 90 * DAY).toISOString(), to: new Date(END).toISOString() };
/** One planted needle per timed run: ClickHouse's query condition cache would answer a repeated filter. */
const NEEDLES = Array.from({ length: 5 }, (_, i) => `zqv-planted-${7781 + i}`);

let ch: ThrowawayClickHouse;
let q: ChQueries;
beforeAll(async () => {
  ch = await startClickHouse("m7perf");
  const n = await insertSynthetic(ch.writer, { endMs: END, days: 90, logsPerDay: 8800, spansPerDay: 5800 });
  expect(n).toEqual({ logs: 792_000, spans: 522_000 });
  for (const needle of NEEDLES) await plant(ch.writer, needle, [END - 2 * DAY, END - 45 * DAY, END - 89 * DAY]);
  const target = { url: ch.url, user: CLICKHOUSE.users.writer, password: ch.secrets.writer_password };
  const config = ConfigSchema.parse({ clickhouse: { enabled: true } });
  q = new ChQueries({ reader: httpChReader(() => target, { timeoutMs: 15_000 }), clock: { now: () => new Date(END) }, config });
}, 600_000);
afterAll(async () => {
  await ch.stop();
}, 120_000);

async function median(run: (i: number) => Promise<unknown>): Promise<{ median: number; all: number[] }> {
  const all: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    await run(i);
    all.push(Math.round(performance.now() - t));
  }
  return { median: all.toSorted((a, b) => a - b)[2] ?? Number.NaN, all };
}

describe("a 90-day search on ClickHouse is under 1 s at 6.4x the live volume", () => {
  it("the fixture is shaped like the live tables", async () => {
    const [logs] = await ch.writer.query("SELECT count() AS n, avg(length(toString(LogAttributes))) AS attr_bytes FROM otel.otel_logs");
    const [spans] = await ch.writer.query("SELECT count() AS n, avg(length(toString(SpanAttributes))) AS attr_bytes FROM otel.otel_traces");
    console.log("fixture", JSON.stringify({ logs, spans }));
    // Live: 892 and 948 (length of the attribute map's text); the fixture: 883 and 923.
    expect(Number(logs?.attr_bytes)).toBeGreaterThan(870);
    expect(Number(spans?.attr_bytes)).toBeGreaterThan(900);
  });

  it("a planted needle, matching nothing, a common word, an exact attribute: each median under 1 s, right answers", async () => {
    const planted = await median(async (i) => {
      const needle = NEEDLES[i] ?? "";
      const out = await q.search({ kind: "agent", query: needle.toUpperCase(), ...WINDOW });
      expect(out.matches.map((m) => m.session_id)).toEqual([0, 1, 2].map((k) => `${needle}-${k}`));
      expect(out.window_capped).toBe(false);
    });
    const nothing = await median(async (i) => {
      // A new needle each time, so ClickHouse's query condition cache cannot answer from a previous run.
      const out = await q.search({ kind: "agent", query: `absent-${i}-${Date.now()}`, ...WINDOW });
      expect(out.matches).toEqual([]);
    });
    const common = await median(async (i) => {
      const out = await q.search({ kind: "agent", query: ["vorka", "tunmi", "kaol", "sepri", "brita"][i] ?? "", ...WINDOW });
      // A full page (the default limit, cut by the default response cap) and more to come.
      expect(out.matches.length).toBeGreaterThan(10);
      expect(out.next_cursor).not.toBeNull();
    });
    const attribute = await median(async (i) => {
      const out = await q.search({ kind: "agent", attributes: { "session.id": `${NEEDLES[i] ?? ""}-1` }, ...WINDOW });
      expect(out.matches).toHaveLength(1);
    });
    const timings = { planted, nothing, common, attribute };
    console.log("90-day search ms", JSON.stringify(timings));
    for (const t of Object.values(timings)) expect(t.median).toBeLessThan(1000);
  }, 300_000);
});
