/**
 * Raw objects are read whatever their encoding. The archive written before the collector set a gzip
 * level holds gzip with uncompressed (stored) deflate blocks; objects written since are real gzip;
 * plain JSON is accepted too. All are keyed `.json.gz`: readers detect by magic bytes.
 */
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import type { StoreClient } from "@devstation/contracts";
import { expectedCounts, fixtureObjects } from "@devstation/contracts/fixtures";
import { decodeObject } from "../src/decode.ts";
import { createReadPathModule } from "../src/module.ts";
import { scanBackfill } from "../src/outcome-backfill.ts";
import { FixedClock, indexSnapshot, makeDeps, memStore, putAll } from "./helpers.ts";

type Encoding = "plain" | "stored" | "gzip";
const ENCODINGS: readonly Encoding[] = ["plain", "stored", "gzip"];

function encode(json: unknown, e: Encoding): Uint8Array {
  const text = JSON.stringify(json);
  if (e === "plain") return Buffer.from(text);
  return zlib.gzipSync(text, { level: e === "stored" ? zlib.constants.Z_NO_COMPRESSION : 6 });
}

// ------------------------------------------------------------------ generated OTLP payloads

const nanos = fc.bigInt({ min: 1_700_000_000_000_000_000n, max: 1_900_000_000_000_000_000n }).map(String);
const hex = (n: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${n.toString()}}$`));
const anyValue = fc.oneof(
  fc.string().map((stringValue) => ({ stringValue })),
  fc.boolean().map((boolValue) => ({ boolValue })),
  fc.integer().map((n) => ({ intValue: String(n) })),
  fc.double({ noNaN: true, noDefaultInfinity: true }).map((doubleValue) => ({ doubleValue })),
);
const attributes = fc.array(fc.record({ key: fc.string({ minLength: 1, maxLength: 20 }), value: anyValue }), { maxLength: 6 });
const resource = fc.record({ attributes });
const scope = fc.record({ name: fc.string({ maxLength: 20 }) });

const logs = fc
  .array(
    fc.record({
      resource,
      scopeLogs: fc.array(
        fc.record({
          scope,
          logRecords: fc.array(fc.record({ timeUnixNano: nanos, body: anyValue, attributes, traceId: hex(32), spanId: hex(16) }), { maxLength: 5 }),
        }),
        { maxLength: 3 },
      ),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .map((resourceLogs) => ({ resourceLogs }));

const traces = fc
  .array(
    fc.record({
      resource,
      scopeSpans: fc.array(
        fc.record({
          scope,
          spans: fc.array(
            fc.record({
              traceId: hex(32),
              spanId: hex(16),
              name: fc.string({ maxLength: 30 }),
              startTimeUnixNano: nanos,
              endTimeUnixNano: nanos,
              attributes,
              status: fc.record({ code: fc.constantFrom(0, 1, 2), message: fc.string({ maxLength: 20 }) }),
            }),
            { maxLength: 5 },
          ),
        }),
        { maxLength: 3 },
      ),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .map((resourceSpans) => ({ resourceSpans }));

const metrics = fc
  .array(
    fc.record({
      resource,
      scopeMetrics: fc.array(fc.record({ scope, metrics: fc.array(fc.record({ name: fc.string({ minLength: 1, maxLength: 30 }) }), { maxLength: 5 }) }), { maxLength: 3 }),
    }),
    { minLength: 1, maxLength: 3 },
  )
  .map((resourceMetrics) => ({ resourceMetrics }));

const otlpPayload = fc.oneof(logs, traces, metrics);

describe("decodeObject over encodings (property)", () => {
  it("decode(gzip(x)) == decode(x) at every gzip level, including level 0 (stored blocks)", async () => {
    await fc.assert(
      fc.property(otlpPayload, fc.constantFrom(0, 1, 6, 9), (payload, level) => {
        const plain = decodeObject(Buffer.from(JSON.stringify(payload)));
        expect(decodeObject(zlib.gzipSync(JSON.stringify(payload), { level }))).toEqual(plain);
      }),
    );
  });

  it("decodes every record of the payload (the property is not vacuous)", async () => {
    await fc.assert(
      fc.property(logs, (payload) => {
        const n = payload.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)).length;
        expect(decodeObject(encode(payload, "gzip")).records).toHaveLength(n);
      }),
    );
  });
});

// ------------------------------------------------------------------ mixed store

const WRITE_AT = new Date("2026-12-18T04:00:00Z");
const NOW = "2026-12-18T05:00:00Z";
const CLAUDE_SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const WORKTREE = "fixture-main-e205";
const expected = expectedCounts() as unknown as { app: { requests: { trace_id: string; outcome: string }[] } };
const TRACE = expected.app.requests.find((r) => r.outcome === "error")?.trace_id ?? "";

/** The fixtures, each object encoded by `pick` (index -> encoding). */
async function storeWith(pick: (i: number) => Encoding) {
  const clock = new FixedClock(NOW);
  const store = memStore(clock);
  await putAll(
    store,
    fixtureObjects({ at: WRITE_AT }).map((o, i) => ({ key: o.key, body: encode(o.json, pick(i)) })),
  );
  const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 } });
  return { store, rp };
}

async function everyRead(store: StoreClient, rp: Awaited<ReturnType<typeof storeWith>>["rp"]) {
  const index = await rp.indexOnce();
  const window = { from: "2026-12-17T00:00:00Z", to: NOW };
  const backfill = await scanBackfill({ store, git: () => null, cwdOf: () => Promise.resolve(null), worktrees: () => Promise.resolve([]) });
  return {
    index,
    snapshot: await indexSnapshot(store),
    agents: await rp.list({ kind: "agent", ...window }),
    apps: await rp.list({ kind: "app", ...window }),
    search: await rp.search({ kind: "agent", attributes: { "event.name": "api_request" }, ...window }),
    appSearch: await rp.search({ kind: "app", query: "fixture failure requested", ...window }),
    summary: await rp.get({ kind: "agent", id: CLAUDE_SESSION }),
    timeline: await rp.get({ kind: "agent", id: CLAUDE_SESSION, view: "timeline" }),
    raw: await rp.get({ kind: "agent", id: CLAUDE_SESSION, view: "raw" }),
    trace: await rp.get({ kind: "app", id: TRACE }),
    spend: await rp.spend({ group_by: "tool" }),
    activity: await rp.activity([WORKTREE]),
    backfill: backfill.report,
  };
}

function storedBytes(store: ReturnType<typeof memStore>, prefix: string): number {
  let n = 0;
  for (const [k, v] of store.objects) if (k.startsWith(prefix)) n += v.body.byteLength;
  return n;
}

describe("a store mixing old and new objects", () => {
  it("every reader (index, list, search, get incl. raw, spend, activity, outcomes backfill) gives the same answers as an all-gzip store", async () => {
    const reference = await storeWith(() => "gzip");
    const mixed = await storeWith((i) => ENCODINGS[i % ENCODINGS.length] ?? "gzip");
    // Both plain JSON and gzip bodies, all under `.json.gz` keys.
    const bodies = [...mixed.store.objects].filter(([k]) => k.endsWith(".json.gz")).map(([, o]) => o.body);
    expect(new Set(bodies.map((b) => b[0] === 0x1f))).toEqual(new Set([true, false]));

    const want = await everyRead(reference.store, reference.rp);
    const got = await everyRead(mixed.store, mixed.rp);
    expect(got.index.objects_read).toBeGreaterThan(0);
    expect(got.agents.items.length).toBeGreaterThan(0);
    expect(got.apps.items.length).toBeGreaterThan(0);
    expect(got.backfill.objects_scanned).toBeGreaterThan(0);
    expect(got).toEqual(want);
  });

  it("storage accounting reports stored bytes, so the same data takes less once compressed", async () => {
    const old = await storeWith((i) => (i % 2 === 0 ? "plain" : "stored"));
    const mixed = await storeWith((i) => ENCODINGS[i % ENCODINGS.length] ?? "gzip");
    const fresh = await storeWith(() => "gzip");
    const agentBytes = async (s: Awaited<ReturnType<typeof storeWith>>) => {
      const panel = await s.rp.accountStorage({ full: true });
      expect(panel.agent.bytes).toBe(storedBytes(s.store, "agent/"));
      expect(panel.app.bytes).toBe(storedBytes(s.store, "app/"));
      return panel.agent.bytes;
    };
    const [o, m, f] = [await agentBytes(old), await agentBytes(mixed), await agentBytes(fresh)];
    expect(f).toBeLessThan(m);
    expect(m).toBeLessThan(o);
  });
});
