/**
 * `read_path.backend` routing and shadow mode (backends.ts) with fakes: the served answer in shadow
 * mode is always the index's and never waits for ClickHouse; shadow failures are swallowed and
 * counted; busy and unhealthy runs are skipped; differences go to parity.log, which rolls over.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { BadRequestError, ConfigSchema, type BackendTool, type DevstationConfig, type ReadBackend } from "@devstation/contracts";
import { ReadBackends, UNHEALTHY_MS, backendsCheck } from "../src/backends.ts";
import { quietLog } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "ds-backends-"));
  dirs.push(d);
  return d;
};

const cfg = (backend: ReadBackend, enabled = true): DevstationConfig =>
  ConfigSchema.parse({ clickhouse: { enabled }, read_path: { backend: { telemetry_list: backend, token_spend: backend } } });

interface Answer {
  from: string;
  to: string;
  rows: number[];
}
const OLD = { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" };
const answer = (rows: number[], w = OLD): Answer => ({ ...w, rows });

function setup(backend: ReadBackend, o: { enabled?: boolean; now?: () => number; log?: string | null; shadowTimeoutMs?: number; maxBytes?: number } = {}) {
  const config = cfg(backend, o.enabled ?? true);
  const r = new ReadBackends({
    config,
    log: quietLog,
    available: true,
    parityLog: o.log ?? null,
    ...(o.now === undefined ? {} : { now: o.now }),
    shadowTimeoutMs: o.shadowTimeoutMs ?? 50,
    serveTimeoutMs: 50,
    ...(o.maxBytes === undefined ? {} : { parityLogMaxBytes: o.maxBytes }),
  });
  return { r, config };
}

const stat = (r: ReadBackends, tool: BackendTool = "token_spend") => {
  const t = r.status().tools.find((x) => x.tool === tool);
  if (t === undefined) throw new Error("no tool");
  return t;
};

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
const seven = (): Promise<Answer> => Promise.resolve(answer([7]));
const thrower = (): Promise<Answer> => {
  throw new Error("sync");
};

describe("routing", () => {
  it("index: only the index runs; clickhouse.enabled off or no backend: index whatever the setting", async () => {
    for (const [backend, enabled] of [["index", true], ["clickhouse", false], ["shadow", false]] as const) {
      const { r } = setup(backend, { enabled });
      let ch = 0;
      const out = await r.run("token_spend", 1, () => Promise.resolve(answer([1])), () => {
        ch += 1;
        return Promise.resolve(answer([2]));
      });
      expect(out.rows).toEqual([1]);
      expect(ch).toBe(0);
      expect(r.backendOf("token_spend")).toBe("index");
    }
    const none = new ReadBackends({ config: cfg("clickhouse"), log: quietLog, available: false, parityLog: null });
    expect(none.backendOf("telemetry_list")).toBe("index");
  });

  it("clickhouse: ClickHouse answers; a failure or timeout serves the index's answer and skips ClickHouse for a minute", async () => {
    let now = 1_000_000;
    const { r } = setup("clickhouse", { now: () => now });
    expect((await r.run("token_spend", 1, () => Promise.resolve(answer([1])), () => Promise.resolve(answer([2])))).rows).toEqual([2]);
    expect((await r.run("token_spend", 1, () => Promise.resolve(answer([1])), () => Promise.reject(new Error("down")))).rows).toEqual([1]);
    let asked = 0;
    const out = await r.run("token_spend", 1, () => Promise.resolve(answer([1])), () => {
      asked += 1;
      return Promise.resolve(answer([2]));
    });
    expect(out.rows).toEqual([1]);
    expect(asked).toBe(0);
    now += UNHEALTHY_MS + 1;
    expect((await r.run("token_spend", 1, () => Promise.resolve(answer([1])), () => never<Answer>())).rows).toEqual([1]);
    expect(stat(r)).toMatchObject({ backend: "clickhouse", failed: 1, timed_out: 1, fallbacks: 3 });
    expect(stat(r).last_error).toContain("within 50 ms");
  });

  it("the setting is read live", () => {
    const { r, config } = setup("index");
    expect(r.backendOf("telemetry_list")).toBe("index");
    config.read_path.backend.telemetry_list = "clickhouse";
    expect(r.backendOf("telemetry_list")).toBe("clickhouse");
    expect(r.backendOf("token_spend")).toBe("index");
  });
});

describe("shadow", () => {
  it("serves the index's answer (the same object) before ClickHouse answers, then compares", async () => {
    const { r } = setup("shadow", { shadowTimeoutMs: 1_000 });
    const served = answer([1]);
    const ch = Promise.withResolvers<Answer>();
    const out = await r.run("token_spend", 1, () => Promise.resolve(served), () => ch.promise);
    expect(out).toBe(served);
    expect(stat(r).compared).toBe(0);
    ch.resolve(answer([1]));
    await r.settled();
    expect(stat(r)).toMatchObject({ compared: 1, equal: 1, differed: 0 });
  });

  it("a ClickHouse failure, a hang or a bad answer never reaches the caller; failures are counted, then runs are skipped while unhealthy", async () => {
    let now = 5_000_000;
    const { r } = setup("shadow", { now: () => now });
    expect((await r.run("token_spend", 1, seven, () => Promise.reject(new Error("boom")))).rows).toEqual([7]);
    await r.settled();
    expect(stat(r)).toMatchObject({ failed: 1, last_error: "boom" });
    expect((await r.run("token_spend", 1, seven, () => Promise.resolve(answer([8])))).rows).toEqual([7]);
    await r.settled();
    expect(stat(r)).toMatchObject({ skipped_unhealthy: 1, compared: 0 });
    now += UNHEALTHY_MS + 1;
    expect((await r.run("token_spend", 1, seven, () => never<Answer>())).rows).toEqual([7]);
    await r.settled();
    expect(stat(r)).toMatchObject({ timed_out: 1 });
    now += UNHEALTHY_MS + 1;
    // A throwing function (not a rejected promise) is swallowed too.
    expect((await r.run("token_spend", 1, seven, thrower)).rows).toEqual([7]);
    await r.settled();
    expect(stat(r)).toMatchObject({ failed: 2 });
  });

  it("one run per tool at a time: a second call while one runs is skipped, another tool is not", async () => {
    const { r } = setup("shadow", { shadowTimeoutMs: 1_000 });
    const gate = Promise.withResolvers<undefined>();
    const slow = async (): Promise<Answer> => {
      await gate.promise;
      return answer([1]);
    };
    await r.run("token_spend", 1, () => Promise.resolve(answer([1])), slow);
    await r.run("token_spend", 1, () => Promise.resolve(answer([1])), slow);
    await r.run("telemetry_list", 1, () => Promise.resolve({ items: [] }), () => Promise.resolve({ items: [] }));
    gate.resolve(undefined);
    await r.settled();
    expect(stat(r)).toMatchObject({ compared: 1, skipped_busy: 1 });
    expect(stat(r, "telemetry_list")).toMatchObject({ compared: 1, equal: 1 });
  });

  it("differences: settled ones fail doctor and are logged; ones at the live edge are unsettled", async () => {
    const dir = tmp();
    const log = path.join(dir, "parity.log");
    const now = Date.parse("2026-06-01T00:00:00Z");
    const { r } = setup("shadow", { now: () => now, log });
    await r.run("token_spend", { group_by: "tool" }, () => Promise.resolve(answer([1])), () => Promise.resolve(answer([2])));
    await r.settled();
    const recent = { from: "2026-05-31T00:00:00.000Z", to: "2026-06-01T00:00:00.000Z" };
    await r.run("token_spend", 2, () => Promise.resolve(answer([1], recent)), () => Promise.resolve(answer([2], recent)));
    await r.settled();
    expect(stat(r)).toMatchObject({ compared: 2, differed: 1, unsettled: 1, last_differed_paths: ["rows"] });
    const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verdict: string; input: unknown; diffs: unknown[] });
    expect(lines.map((l) => l.verdict)).toEqual(["differed", "unsettled"]);
    expect(lines[0]?.input).toEqual({ group_by: "tool" });
    expect(lines[0]?.diffs).toEqual([{ path: "rows[0]", index: 1, clickhouse: 2 }]);
    const check = backendsCheck(r.status());
    expect(check).toMatchObject({ name: "read_backends", ok: false, skipped: false });
    expect(check.detail).toContain("token_spend shadow: 2 compared, 0 equal, 1 unsettled, 1 differed");
    expect(check.fix).toContain("parity.log");
  });

  it("parity.log rolls over to parity.log.1 at its cap, so the two stay under twice the cap", async () => {
    const dir = tmp();
    const log = path.join(dir, "parity.log");
    const { r } = setup("shadow", { log, maxBytes: 2_000 });
    for (let i = 0; i < 40; i++) {
      await r.run("token_spend", { i }, () => Promise.resolve(answer([i])), () => Promise.resolve(answer([i + 1])));
      await r.settled();
    }
    expect(fs.statSync(log).size).toBeLessThanOrEqual(2_000);
    expect(fs.statSync(`${log}.1`).size).toBeLessThanOrEqual(2_000);
    expect(stat(r).differed).toBe(40);
  });

  it("property: whatever ClickHouse does, shadow serves exactly the index's answer, and every call is counted once", async () => {
    const behaviour = fc.constantFrom("equal", "differ", "reject", "hang", "throw");
    await fc.assert(
      fc.property(fc.array(fc.record({ b: behaviour, rows: fc.array(fc.integer(), { maxLength: 3 }), advance: fc.boolean() }), { minLength: 1, maxLength: 12 }), async (calls) => {
        let now = 10_000_000;
        const { r } = setup("shadow", { now: () => now, shadowTimeoutMs: 5 });
        for (const c of calls) {
          const served = answer(c.rows);
          const ch = (): Promise<Answer> => {
            if (c.b === "throw") throw new Error("x");
            if (c.b === "reject") return Promise.reject(new Error("x"));
            if (c.b === "hang") return never<Answer>();
            return Promise.resolve(answer(c.b === "equal" ? c.rows : [...c.rows, 1]));
          };
          expect(await r.run("token_spend", 1, () => Promise.resolve(served), ch)).toBe(served);
          await r.settled();
          if (c.advance) now += UNHEALTHY_MS + 1;
        }
        const s = stat(r);
        expect(s.compared + s.failed + s.timed_out + s.skipped_busy + s.skipped_unhealthy).toBe(calls.length);
        expect(s.equal + s.differed + s.unsettled).toBe(s.compared);
      }),
      { numRuns: 60 },
    );
  });
});

const CORE = "agent_insights.core" as const;
const COST = "agent_insights.cost" as const;
const LAT = "agent_insights.latency" as const;
interface Ins {
  from: string;
  to: string;
  rows: { key: string; records: number }[];
  overall: { insights: { cost?: number; latency?: number } };
}
const ins = (records: number[], cost: number, latency: number): Ins => ({ ...OLD, rows: records.map((n) => ({ key: "k", records: n })), overall: { insights: { cost, latency } } });
const parts = (set: Partial<Record<"core" | "cost" | "latency", ReadBackend>>, enabled = true) => {
  const config = ConfigSchema.parse({ clickhouse: { enabled }, read_path: { backend: { agent_insights: set } } });
  return new ReadBackends({ config, log: quietLog, available: true, parityLog: null, shadowTimeoutMs: 50, serveTimeoutMs: 50 });
};
const stat2 = (r: ReadBackends, t: BackendTool) => {
  const s = r.status().tools.find((x) => x.tool === t);
  if (s === undefined) throw new Error(t);
  return s;
};

describe("parts (agent_insights: core and its sections, one flag each)", () => {
  it("every part the call needs on clickhouse: ClickHouse serves; any other mix: the index serves", async () => {
    const idx = ins([1], 1, 1);
    const ch = ins([2], 2, 2);
    const call = (r: ReadBackends) => r.runParts([CORE, COST], 1, () => Promise.resolve(idx), () => Promise.resolve(ch));
    expect(await call(parts({ core: "clickhouse", cost: "clickhouse" }))).toBe(ch);
    // latency is not asked: its flag does not matter
    expect(await call(parts({ core: "clickhouse", cost: "clickhouse", latency: "index" }))).toBe(ch);
    expect(await call(parts({ core: "clickhouse", cost: "index" }))).toBe(idx);
    expect(await call(parts({ core: "clickhouse", cost: "shadow" }))).toBe(idx);
    expect(await call(parts({ core: "clickhouse", cost: "clickhouse" }, false))).toBe(idx);
    let asked = 0;
    const r = parts({});
    expect(await r.runParts([CORE, COST], 1, () => Promise.resolve(idx), () => Promise.resolve((asked++, ch)))).toBe(idx);
    await r.settled();
    expect(asked).toBe(0);
  });

  it("a ClickHouse failure while serving falls back to the index, counted on every part", async () => {
    const r = parts({ core: "clickhouse", cost: "clickhouse" });
    const idx = ins([1], 1, 1);
    expect(await r.runParts([CORE, COST], 1, () => Promise.resolve(idx), () => Promise.reject(new Error("down")))).toBe(idx);
    for (const t of [CORE, COST]) expect(stat2(r, t)).toMatchObject({ fallbacks: 1, failed: 1 });
    expect(stat2(r, LAT)).toMatchObject({ fallbacks: 0, failed: 0 });
  });

  it("shadow compares each involved part on its own: a difference in one section fails that section only", async () => {
    const r = parts({ core: "shadow", cost: "shadow", latency: "clickhouse" });
    await r.runParts([CORE, COST, LAT], 1, () => Promise.resolve(ins([1], 1, 1)), () => Promise.resolve(ins([1], 1, 9)));
    await r.settled();
    expect(stat2(r, CORE)).toMatchObject({ compared: 1, equal: 1, differed: 0 });
    expect(stat2(r, COST)).toMatchObject({ compared: 1, equal: 1, differed: 0 });
    expect(stat2(r, LAT)).toMatchObject({ compared: 1, equal: 0, differed: 1 });
    // a core difference (a row's counts) is core's, not a section's
    const r2 = parts({ core: "shadow", cost: "shadow" });
    await r2.runParts([CORE, COST], 1, () => Promise.resolve(ins([1], 1, 1)), () => Promise.resolve(ins([2], 1, 1)));
    await r2.settled();
    expect(stat2(r2, CORE)).toMatchObject({ differed: 1 });
    expect(stat2(r2, COST)).toMatchObject({ equal: 1 });
  });

  it("property: whatever the flags and ClickHouse do, the answer is ClickHouse's only when every asked part is on clickhouse", async () => {
    const backend = fc.constantFrom<ReadBackend>("index", "clickhouse", "shadow");
    await fc.assert(
      fc.property(backend, backend, backend, fc.boolean(), fc.constantFrom("ok", "fail", "hang"), async (core, cost, latency, askLatency, ch) => {
        const r = parts({ core, cost, latency });
        const idx = ins([1], 1, 1);
        const other = ins([2], 2, 2);
        const asked = askLatency ? [CORE, COST, LAT] : [CORE, COST];
        const out = await r.runParts(asked, 1, () => Promise.resolve(idx), () => (ch === "ok" ? Promise.resolve(other) : ch === "fail" ? Promise.reject(new Error("x")) : never<Ins>()));
        await r.settled();
        const serve = [core, cost, ...(askLatency ? [latency] : [])].every((b) => b === "clickhouse");
        expect(out).toBe(serve && ch === "ok" ? other : idx);
        if (!askLatency) expect(stat2(r, LAT)).toMatchObject({ compared: 0, fallbacks: 0, failed: 0, timed_out: 0 });
      }),
      { numRuns: 100 },
    );
  });
});

describe("doctor check", () => {
  it("skipped while every tool reads the index; ok when shadow agrees", async () => {
    expect(backendsCheck(setup("index").r.status())).toMatchObject({ ok: true, skipped: true, detail: "every tool reads the index (read_path.backend)" });
    expect(backendsCheck(setup("shadow", { enabled: false }).r.status()).detail).toContain("clickhouse.enabled is false");
    const { r } = setup("shadow");
    await r.run("token_spend", 1, () => Promise.resolve(answer([1])), () => Promise.resolve(answer([1])));
    await r.settled();
    const c = backendsCheck(r.status());
    expect(c).toMatchObject({ ok: true, skipped: false, fix: null });
    expect(c.detail).toMatch(/token_spend shadow: 1 compared, 1 equal, 0 unsettled, 0 differed; p50 index \d+ ms, clickhouse \d+ ms/);
  });
});

const unavailable = (why: string): Error => new Error(`only ClickHouse: ${why}`);

describe("runClickHouse (M9: answers only ClickHouse has)", () => {
  it("served by ClickHouse whatever the flags, timed under every part named; off or missing: refused with why", async () => {
    const r = parts({});
    const ch = ins([2], 2, 2);
    expect(await r.runClickHouse([CORE, COST], 1, () => Promise.resolve(ch), unavailable)).toBe(ch);
    for (const t of [CORE, COST]) expect(stat2(r, t).clickhouse.n).toBe(1);
    expect(stat2(r, LAT).clickhouse.n).toBe(0);
    await expect(parts({}, false).runClickHouse([CORE], 1, () => Promise.resolve(ch), unavailable)).rejects.toThrow("only ClickHouse: clickhouse.enabled is false in config.json");
    const none = new ReadBackends({ config: cfg("index"), log: quietLog, available: false, parityLog: null });
    await expect(none.runClickHouse(["telemetry_get"], 1, () => Promise.resolve(ch), unavailable)).rejects.toThrow("only ClickHouse: no ClickHouse backend in this server");
  });

  it("a failure or timeout is refused (no index to fall back to) and counted; an input error passes through", async () => {
    const r = parts({});
    await expect(r.runClickHouse([CORE, COST], 1, () => Promise.reject(new Error("down")), unavailable)).rejects.toThrow("only ClickHouse: down");
    for (const t of [CORE, COST]) expect(stat2(r, t)).toMatchObject({ failed: 1, fallbacks: 0 });
    await expect(r.runClickHouse([CORE], 1, () => never<Ins>(), unavailable)).rejects.toThrow(/only ClickHouse/);
    expect(stat2(r, CORE)).toMatchObject({ timed_out: 1 });
    const bad = new BadRequestError("invalid cursor");
    await expect(r.runClickHouse([CORE], 1, () => Promise.reject(bad), unavailable)).rejects.toBe(bad);
  });
});
