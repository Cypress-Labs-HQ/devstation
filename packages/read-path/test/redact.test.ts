/**
 * Agent telemetry carries the account's identity on every record (Claude Code: user.email,
 * user.id, user.account_uuid, user.account_id, organization.id; Codex: user.email,
 * user.account_id). None of it helps analysis and all of it would leave the machine in MCP
 * results, so the read path drops it from agent records before any query sees them.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { fixtureObjects } from "@devstation/contracts/fixtures";
import type { DecodedRecord } from "../src/decode.ts";
import { createReadPathModule } from "../src/module.ts";
import { AGENT_IDENTITY_ATTRS, redactIdentity } from "../src/redact.ts";
import { FixedClock, makeDeps, memStore, putAll } from "./helpers.ts";

const WRITE_AT = new Date("2026-12-18T04:00:00Z");
const NOW = "2026-12-18T05:00:00Z";
const CLAUDE_SESSION = "e6a551c0-feac-4778-9ffa-e98f64eec6c2";
const CODEX_SESSION = "01a2875c-bfa6-7751-859e-61812950c835";
const IDENTITY_VALUES = ["dev@example.com", "00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "user_fixture", "fixture-user-id"];

const kv = (key: string, v: string) => ({ key, value: { stringValue: v } });

/** Identity keys or fixture identity values that appear in an output. */
function leaks(out: unknown): string[] {
  const s = JSON.stringify(out);
  return [...AGENT_IDENTITY_ATTRS, ...IDENTITY_VALUES].filter((x) => s.includes(`"${x}"`));
}

describe("redactIdentity", () => {
  it("property: drops exactly the identity keys from attributes, resource and the raw OTLP record", async () => {
    const other = fc.dictionary(fc.stringMatching(/^[a-z]{1,8}\.[a-z]{1,8}$/), fc.string({ maxLength: 8 }), { maxKeys: 5 });
    await fc.assert(
      fc.property(fc.subarray([...AGENT_IDENTITY_ATTRS]), other, (ids, rest) => {
        const attrs: Record<string, string> = { ...rest, ...Object.fromEntries(ids.map((k) => [k, "secret"])) };
        const rec: DecodedRecord = {
          signal: "logs",
          resource: { ...attrs },
          scope: null,
          raw: { body: { stringValue: "x" }, attributes: Object.entries(attrs).map(([k, v]) => kv(k, v)) },
          attributes: { ...attrs },
          at: 0,
          durationMs: null,
          name: null,
          body: "x",
          traceId: null,
          spanId: null,
          parentSpanId: null,
          statusCode: null,
          statusMessage: null,
        };
        const out = redactIdentity(rec);
        const kept = Object.keys(rest).filter((k) => !AGENT_IDENTITY_ATTRS.includes(k));
        expect(Object.keys(out.attributes).toSorted()).toEqual(kept.toSorted());
        expect(Object.keys(out.resource).toSorted()).toEqual(kept.toSorted());
        expect(JSON.stringify(out.raw)).not.toContain("secret");
        expect((out.raw.attributes as { key: string }[]).map((a) => a.key).toSorted()).toEqual(kept.toSorted());
        expect(out.raw.body).toEqual({ stringValue: "x" });
      }),
    );
  });
});

describe("MCP queries never return or match agent identity", () => {
  async function setup() {
    const clock = new FixedClock(NOW);
    const store = memStore(clock);
    await putAll(store, fixtureObjects({ at: WRITE_AT }));
    const rp = createReadPathModule(makeDeps(store, clock), { indexer: { settleMs: 0 } });
    await rp.indexOnce();
    return rp;
  }
  const w = { from: "2026-12-18T00:00:00Z", to: NOW };

  it("telemetry_get raw and timeline for a Claude and a Codex session carry no identity", async () => {
    const rp = await setup();
    for (const id of [CLAUDE_SESSION, CODEX_SESSION]) {
      for (const view of ["raw", "timeline", "summary"] as const) {
        const out = await rp.get({ kind: "agent", id, view });
        expect(leaks(out), `${id} ${view}`).toEqual([]);
      }
    }
  });

  it("telemetry_search results carry no identity, and identity can't be searched for", async () => {
    const rp = await setup();
    const all = await rp.search({ kind: "agent", ...w, query: "api_request", limit: 200 });
    expect(all.matches.length).toBeGreaterThan(0);
    expect(leaks(all)).toEqual([]);
    expect((await rp.search({ kind: "agent", ...w, query: "dev@example.com" })).matches).toEqual([]);
    expect((await rp.search({ kind: "agent", ...w, attributes: { "user.email": "dev@example.com" } })).matches).toEqual([]);
  });
});
