import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { StoragePanel } from "@devstation/contracts";
import { EMPTY_PURGE, agentBytesSince, renderAgentStorage } from "../src/storage-view.ts";

const HOUR = 3_600_000;
const BASE = Date.parse("2026-12-20T00:00:00Z");
const NOW = new Date(BASE + 72 * HOUR + 30 * 60_000);

function panel(byHour: StoragePanel["agent"]["by_hour"]): StoragePanel {
  const bytes = byHour.reduce((n, x) => n + x.bytes, 0);
  return {
    taken_at: NOW.toISOString(),
    total_bytes: bytes,
    agent: { bytes, objects: byHour.length, by_tool: [], oldest_day: null, growth_bytes_per_day: null, by_hour: byHour },
    app: { bytes: 0, objects: 0, by_worktree: [] },
    index: { bytes: 0, objects: 0 },
    trend: [],
    warnings: [],
  };
}

const byHourArb = fc
  .uniqueArray(fc.record({ h: fc.integer({ min: 0, max: 72 }), bytes: fc.integer({ min: 0, max: 10_000 }) }), { selector: (x) => x.h, maxLength: 20 })
  .map((xs) => xs.toSorted((a, b) => a.h - b.h).map(({ h, bytes }) => ({ hour: new Date(BASE + h * HOUR).toISOString(), bytes })));

describe("agent storage written in the window", () => {
  it("property: counts exactly the hour partitions that overlap [from, now], and never more than the total", async () => {
    await fc.assert(
      fc.property(byHourArb, fc.integer({ min: 0, max: 80 * 60 }), (byHour, minutesAgo) => {
        const from = NOW.getTime() - minutesAgo * 60_000;
        const want = byHour.filter((x) => Date.parse(x.hour) + HOUR > from).reduce((n, x) => n + x.bytes, 0);
        const got = agentBytesSince(panel(byHour), from);
        expect(got).toBe(want);
        expect(got).toBeLessThanOrEqual(panel(byHour).agent.bytes);
      }),
    );
  });

  it("shows the total and the window's share, labelled with the window", () => {
    const p = panel([
      { hour: new Date(BASE).toISOString(), bytes: 5_000 },
      { hour: new Date(BASE + 70 * HOUR).toISOString(), bytes: 2_000 },
    ]);
    const out = String(renderAgentStorage(p, EMPTY_PURGE, 1, NOW));
    expect(out).toMatch(/data-figure="agent" data-bytes="7000"/);
    expect(out).toMatch(/data-figure="agent:window" data-bytes="2000"/);
    expect(out).toContain("written in the last 24 hours");
    expect(String(renderAgentStorage(p, EMPTY_PURGE, 7, NOW))).toMatch(/data-figure="agent:window" data-bytes="7000"[^]*written in the last 7 days/);
  });

  it("says the window figure is unknown until a snapshot has hours", () => {
    const p = { ...panel([]), agent: { ...panel([]).agent, bytes: 10 } };
    const out = String(renderAgentStorage(p, EMPTY_PURGE, 30, NOW));
    expect(out).not.toContain("agent:window");
  });
});
