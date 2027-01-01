/**
 * telemetry_get on two backends (M6): the cursors each backend issues and how a call is routed by
 * them (get-cursors.ts, ReadBackends.runOn), input errors as answers rather than failures, and the
 * shadow verdict's settle rule for a session.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { z } from "zod";
import { BACKEND_TOOLS, BadRequestError, ConfigSchema, NotFoundError, type DevstationConfig, type ReadBackend } from "@devstation/contracts";
import { ReadBackends, backendsCheck, inputError } from "../src/backends.ts";
import { chCursorUnavailable, cursorOrigin, decodeChCursor, decodeIndexPosCursor, encodeChCursor, parseChCursor } from "../src/get-cursors.ts";
import { SETTLE_MS, verdict } from "../src/parity.ts";
import { encodePosCursor } from "../src/session-read.ts";
import { quietLog } from "./helpers.ts";

const u64 = fc.bigInt({ min: 0n, max: (1n << 64n) - 1n });
const chPos = fc.record({ n: fc.bigInt({ min: 0n, max: (1n << 63n) - 1n }), h: u64, s: fc.constantFrom<0 | 1>(0, 1) });
const indexPos = fc.record({ t: fc.integer({ min: 0, max: 2 ** 45 }), k: fc.string(), i: fc.nat() });

describe("cursors", () => {
  it("property: a ClickHouse cursor reads back as its position and as ClickHouse's; an index cursor as the index's", async () => {
    await fc.assert(
      fc.property(chPos, indexPos, (c, p) => {
        const ch = encodeChCursor(c);
        expect(parseChCursor(ch)).toEqual(c);
        expect(decodeChCursor(ch)).toEqual(c);
        expect(cursorOrigin(ch)).toBe("clickhouse");
        const ix = encodePosCursor(p);
        expect(cursorOrigin(ix)).toBe("index");
        expect(parseChCursor(ix)).toBeNull();
        expect(decodeIndexPosCursor(ix)).toEqual(p);
      }),
    );
  });

  it("each backend refuses the other's cursor with a BadRequestError that says what to do; a malformed one is the usual ZodError", () => {
    const ch = encodeChCursor({ n: 1n, h: 2n, s: 0 });
    const ix = encodePosCursor({ t: 1, k: "agent/codex/logs/2026/01/01/00/a.json.gz", i: 0 });
    expect(() => decodeIndexPosCursor(ch)).toThrow(BadRequestError);
    expect(() => decodeIndexPosCursor(ch)).toThrow(/issued by the ClickHouse backend.*start again without a cursor/);
    expect(() => decodeChCursor(ix)).toThrow(BadRequestError);
    expect(() => decodeChCursor(ix)).toThrow(/issued by the index backend.*start again without a cursor/);
    for (const bad of ["x", Buffer.from('{"c":{"n":"-1","h":"2","s":0}}').toString("base64url"), Buffer.from('{"c":{"n":"1","h":"2","s":2}}').toString("base64url")]) {
      expect(cursorOrigin(bad)).toBeNull();
      expect(() => decodeChCursor(bad)).toThrow(z.ZodError);
      expect(() => decodeIndexPosCursor(bad)).toThrow(z.ZodError);
    }
    expect(chCursorUnavailable("down").message).toMatch(/ClickHouse backend, which cannot answer now \(down\)/);
  });

  it("input errors (unknown id, bad cursor) are answers, not backend failures", () => {
    expect(inputError(new NotFoundError("x"))).toBe(true);
    expect(inputError(new BadRequestError("x"))).toBe(true);
    expect(inputError(new z.ZodError([]))).toBe(true);
    expect(inputError(new Error("HTTP 500"))).toBe(false);
  });
});

const cfg = (backend: ReadBackend, enabled = true): DevstationConfig => ConfigSchema.parse({ clickhouse: { enabled }, read_path: { backend: { telemetry_get: backend } } });

function router(backend: ReadBackend, o: { enabled?: boolean; available?: boolean; now?: () => number } = {}): ReadBackends {
  return new ReadBackends({ config: cfg(backend, o.enabled ?? true), log: quietLog, available: o.available ?? true, parityLog: null, shadowTimeoutMs: 50, serveTimeoutMs: 50, ...(o.now === undefined ? {} : { now: o.now }) });
}

const stat = (r: ReadBackends) => {
  const t = r.status().tools.find((x) => x.tool === "telemetry_get");
  if (t === undefined) throw new Error("no tool");
  return t;
};

const unavailable = (why: string): Error => chCursorUnavailable(why);
const indexPage = (): Promise<string> => Promise.resolve("index page");

describe("runOn: the backend that issued the cursor answers", () => {
  it("an index cursor is answered by the index whatever the flag; ClickHouse is not asked and shadow does not compare", async () => {
    for (const backend of ["index", "shadow", "clickhouse"] as const) {
      const r = router(backend);
      let ch = 0;
      const out = await r.runOn("telemetry_get", "index", 1, () => Promise.resolve("index page"), () => {
        ch += 1;
        return Promise.resolve("ch page");
      }, unavailable);
      await r.settled();
      expect(out).toBe("index page");
      expect(ch).toBe(0);
      expect(stat(r)).toMatchObject({ compared: 0, skipped_cursor: backend === "index" ? 0 : 1 });
    }
  });

  it("a ClickHouse cursor is answered by ClickHouse whatever the flag, while it is enabled; off, failing or hanging: a BadRequestError, never the index's page", async () => {
    for (const backend of ["index", "shadow", "clickhouse"] as const) {
      const r = router(backend);
      let idx = 0;
      const out = await r.runOn("telemetry_get", "clickhouse", 1, () => {
        idx += 1;
        return Promise.resolve("index page");
      }, () => Promise.resolve("ch page"), unavailable);
      expect(out).toBe("ch page");
      expect(idx).toBe(0);
      expect(stat(r).skipped_cursor).toBe(backend === "clickhouse" ? 0 : 1);
    }
    const index = indexPage;
    await expect(router("clickhouse", { enabled: false }).runOn("telemetry_get", "clickhouse", 1, index, () => Promise.resolve("x"), unavailable)).rejects.toThrow(/clickhouse.enabled is false/);
    await expect(router("clickhouse", { available: false }).runOn("telemetry_get", "clickhouse", 1, index, () => Promise.resolve("x"), unavailable)).rejects.toThrow(BadRequestError);
    const failing = router("clickhouse");
    await expect(failing.runOn("telemetry_get", "clickhouse", 1, index, () => Promise.reject(new Error("HTTP 500")), unavailable)).rejects.toThrow(/cannot answer now \(HTTP 500\)/);
    expect(stat(failing)).toMatchObject({ failed: 1, fallbacks: 0 });
    const hanging = router("clickhouse");
    await expect(hanging.runOn("telemetry_get", "clickhouse", 1, index, () => new Promise<string>(() => undefined), unavailable)).rejects.toThrow(BadRequestError);
    expect(stat(hanging).timed_out).toBe(1);
    // The backend's own answer to the input passes through as it is.
    const notFound = router("clickhouse");
    await expect(notFound.runOn("telemetry_get", "clickhouse", 1, index, () => Promise.reject(new NotFoundError("no agent session x")), unavailable)).rejects.toThrow(NotFoundError);
    expect(stat(notFound).failed).toBe(0);
  });
});

describe("run: input errors", () => {
  it("clickhouse: ClickHouse's NotFoundError is the answer (no index fallback, no failure, ClickHouse stays healthy)", async () => {
    const r = router("clickhouse");
    let idx = 0;
    const index = () => {
      idx += 1;
      return Promise.resolve("index");
    };
    await expect(r.run("telemetry_get", 1, index, () => Promise.reject(new NotFoundError("no agent session x")))).rejects.toThrow(NotFoundError);
    expect(await r.run("telemetry_get", 1, index, () => Promise.resolve("ch"))).toBe("ch");
    expect(idx).toBe(0);
    expect(stat(r)).toMatchObject({ failed: 0, fallbacks: 0 });
  });

  it("shadow: an input error from ClickHouse where the index answered is a difference, settled or not by the session's last record", async () => {
    const now = Date.parse("2026-06-01T12:00:00Z");
    for (const [latest, want] of [[now - 2 * SETTLE_MS, "differed"], [now - 1000, "unsettled"]] as const) {
      const r = router("shadow", { now: () => now });
      let asked = 0;
      const out = await r.run("telemetry_get", 1, () => Promise.resolve({ view: "turns", turns: [1] }), () => Promise.reject(new NotFoundError("no agent session x")), {
        latest: () => {
          asked += 1;
          return Promise.resolve(latest);
        },
      });
      await r.settled();
      expect(out).toEqual({ view: "turns", turns: [1] });
      expect(asked).toBe(1);
      expect(stat(r)).toMatchObject({ compared: 1, failed: 0, [want]: 1 });
    }
  });

  it("shadow: the session's last record is read only when the answers differ", async () => {
    const r = router("shadow");
    let asked = 0;
    await r.run("telemetry_get", 1, () => Promise.resolve({ a: 1 }), () => Promise.resolve({ a: 1 }), {
      latest: () => {
        asked += 1;
        return Promise.resolve(0);
      },
    });
    await r.settled();
    expect(asked).toBe(0);
    expect(stat(r).equal).toBe(1);
  });
});

const summaryAt = (lastSeen: number, n: number) => ({ view: "summary", kind: "agent", session: { last_seen_at: new Date(lastSeen).toISOString(), prompt_count: n } });

describe("verdict: telemetry_get", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  const summary = summaryAt;

  it("a difference is unsettled when the session's last record (given, or the summary's) is within SETTLE_MS, else differed", () => {
    const old = now - 2 * SETTLE_MS;
    expect(verdict("telemetry_get", summary(old, 1), summary(old, 1), now).verdict).toBe("equal");
    expect(verdict("telemetry_get", summary(old, 1), summary(old, 2), now).verdict).toBe("differed");
    expect(verdict("telemetry_get", summary(now - 1000, 1), summary(now - 1000, 2), now).verdict).toBe("unsettled");
    expect(verdict("telemetry_get", { view: "turns", n: 1 }, { view: "turns", n: 2 }, now, old).verdict).toBe("differed");
    expect(verdict("telemetry_get", { view: "turns", n: 1 }, { view: "turns", n: 2 }, now, now - 1000).verdict).toBe("unsettled");
    expect(verdict("telemetry_get", { view: "turns", n: 1 }, { view: "turns", n: 2 }, now, null).verdict).toBe("differed");
  });
});

describe("doctor read_backends", () => {
  it("covers telemetry_get (BACKEND_TOOLS): its counts, the cursor calls shadow skipped, and its differences", async () => {
    expect(BACKEND_TOOLS).toContain("telemetry_get");
    const r = router("shadow", { now: () => Date.parse("2026-06-01T12:00:00Z") });
    await r.run("telemetry_get", 1, () => Promise.resolve({ view: "turns", n: 1 }), () => Promise.resolve({ view: "turns", n: 1 }));
    await r.runOn("telemetry_get", "index", 1, indexPage, indexPage, unavailable);
    await r.settled();
    const ok = backendsCheck(r.status());
    expect(ok).toMatchObject({ name: "read_backends", ok: true, skipped: false });
    expect(ok.detail).toMatch(/telemetry_get shadow: 1 compared, 1 equal.*1 cursor calls not compared/);
    await r.run("telemetry_get", 1, () => Promise.resolve({ view: "turns", n: 1 }), () => Promise.resolve({ view: "turns", n: 2 }));
    await r.settled();
    const bad = backendsCheck(r.status());
    expect(bad.ok).toBe(false);
    expect(bad.fix).toContain("read_path.backend.telemetry_get");
  });
});
