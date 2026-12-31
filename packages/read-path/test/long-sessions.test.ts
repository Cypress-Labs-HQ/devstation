/**
 * Long-running (resumed) sessions: a session's summary is filed under its start day, but
 * `claude --resume` keeps the original session id, so a session can start weeks before the
 * window and still be active in it. Every window must find it, however old its start.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ConfigSchema } from "@devstation/contracts";
import { createReadPathModule } from "../src/module.ts";
import { FixedClock, makeDeps, memStore, putAll, synthObject, type SynthCall } from "./helpers.ts";

const NOW = Date.parse("2026-12-30T23:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (t: number): string => new Date(t).toISOString();
const call = (session: string, at: number): SynthCall => ({ tool: "claude-code", session, model: "m", at, input: 10, output: 1, cached: 0, worktree: "wt" });

async function setup(startDaysAgo: number) {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  const start = NOW - startDaysAgo * DAY;
  await putAll(store, [synthObject([call("s-resumed", start)], start + 1000, "logs_start"), synthObject([call("s-resumed", NOW - HOUR)], NOW - HOUR + 1000, "logs_now")]);
  const rp = createReadPathModule(makeDeps(store, clock, ConfigSchema.parse({})), { indexer: { settleMs: 0 } });
  await rp.indexOnce();
  return { rp, store, clock };
}

describe("sessions that started long before the window", () => {
  it("telemetry_list and agent_insights over the last day find a session whatever its start day", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 120 }), async (daysAgo) => {
        const { rp } = await setup(daysAgo);
        const w = { from: iso(NOW - DAY), to: iso(NOW) };
        const list = await rp.list({ kind: "agent", ...w });
        expect(list.kind === "agent" ? list.items.map((i) => i.session_id) : []).toEqual(["s-resumed"]);
        const ins = await rp.insights(w);
        expect(ins.overall.sessions).toBe(1);
        // Only calls inside the window count; `from` is inclusive, so a start exactly one day ago counts too.
        expect(ins.overall.totals.requests).toBe(daysAgo <= 1 ? 2 : 1);
      }),
      { numRuns: 25 },
    );
  });

  it("a window that ends before the session started finds nothing", async () => {
    const { rp } = await setup(10);
    expect((await rp.list({ kind: "agent", from: iso(NOW - 20 * DAY), to: iso(NOW - 11 * DAY) })).items).toEqual([]);
  });

  it("sees a summary rewritten by the next index pass (no stale cached summary)", async () => {
    const { rp, store, clock } = await setup(15);
    const lastSeen = async (): Promise<string | undefined> => {
      const out = await rp.list({ kind: "agent", from: iso(clock.now().getTime() - DAY), to: iso(clock.now().getTime()) });
      return out.kind === "agent" ? out.items[0]?.last_seen_at : undefined;
    };
    expect(await lastSeen()).toBe(iso(NOW - HOUR));
    clock.advance(30 * 60_000);
    await putAll(store, [synthObject([call("s-resumed", NOW + 10 * 60_000)], NOW + 11 * 60_000, "logs_later")]);
    await rp.indexOnce();
    expect(await lastSeen()).toBe(iso(NOW + 10 * 60_000));
  });
});
