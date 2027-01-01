/**
 * The archive holds old objects (plain JSON, or gzip with uncompressed deflate blocks) next to new
 * gzip ones, all keyed `.json.gz`. Ingest's readers detect the encoding by magic bytes, and the purge
 * counts stored bytes whatever the encoding.
 */
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@devstation/store";
import { purgeAgent, readObjectText } from "../src/index.ts";

const NOW = new Date("2026-12-21T12:00:00Z");
const doc = JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "claude-code" } }] }, scopeLogs: [] }] });
const encodings = {
  plain: Buffer.from(doc),
  stored: zlib.gzipSync(doc, { level: 0 }),
  gzip: zlib.gzipSync(doc, { level: 6 }),
};

describe("readObjectText", () => {
  it("reads every encoding under any suffix: detection is by magic bytes, not by `.gz`", async () => {
    const store = new MemoryStore("b", () => NOW);
    for (const [name, body] of Object.entries(encodings)) {
      await store.put(`x/${name}.json.gz`, body);
      await store.put(`x/${name}.json`, body);
    }
    for (const o of await store.list("x/")) expect(await readObjectText(store, o.key)).toBe(doc);
    expect(await readObjectText(store, "x/missing.json.gz")).toBeNull();
  });
});

describe("purge over a mixed archive", () => {
  it("counts the bytes as stored, so compressed objects count their compressed size", async () => {
    const store = new MemoryStore("b", () => NOW);
    const keys = Object.entries(encodings).map(([name, body]) => ({ key: `agent/claude-code/logs/2026/10/01/10/${name}.json.gz`, body }));
    for (const k of keys) await store.put(k.key, k.body);
    const deleted = await purgeAgent(store, { older_than_days: 30 }, NOW);
    const stored = keys.reduce((n, k) => n + k.body.byteLength, 0);
    expect(deleted.total).toEqual({ objects: 3, bytes: stored });
    expect(encodings.gzip.byteLength).toBeLessThan(encodings.stored.byteLength);
  });
});
