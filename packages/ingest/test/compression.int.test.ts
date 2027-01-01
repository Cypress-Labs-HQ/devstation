/**
 * Archive compression against a real stack (collector 0.167.0 + RustFS, throwaway Compose project on
 * free ports): objects the collector writes are real gzip, not gzip framing around stored deflate
 * blocks, and RustFS hands back the bytes as stored.
 */
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { LogsDataSchema, flattenLogs, type IngestModule } from "@devstation/contracts";
import { loadFixture } from "@devstation/contracts/fixtures";
import { isGzip } from "@devstation/store";
import { createIngestModule } from "../src/module.ts";
import { postOtlp, readObjectText } from "../src/otlp-client.ts";
import { storedLogs, testStack, waitFor, type TestStack } from "./helpers.ts";

let s: TestStack;
let ingest: IngestModule;

beforeAll(async () => {
  s = await testStack();
  ingest = createIngestModule(s.deps, { project: s.project, home: s.home });
}, 300_000);

afterAll(async () => {
  await s.cleanup();
}, 120_000);

/** BTYPE of the first deflate block after the gzip header (0 stored, 1 fixed, 2 dynamic Huffman). */
function firstBlockType(b: Uint8Array): number {
  const flg = b[3] ?? 0;
  let p = 10;
  if ((flg & 4) !== 0) p += 2 + (b[10] ?? 0) + 256 * (b[11] ?? 0);
  if ((flg & 8) !== 0) while (b[p++] !== 0 && p < b.length);
  if ((flg & 16) !== 0) while (b[p++] !== 0 && p < b.length);
  if ((flg & 2) !== 0) p += 2;
  return ((b[p] ?? 0) >> 1) & 3;
}

describe("archive compression", () => {
  it("the collector writes agent telemetry as real gzip; every reader gets it back", async () => {
    const status = await ingest.up();
    expect(status.running, JSON.stringify(status)).toBe(true);

    const requests = [...loadFixture("claude-code", "logs"), ...loadFixture("codex", "logs")];
    let sent = 0;
    for (const req of requests) {
      await postOtlp(`http://127.0.0.1:${s.config.ports.otlp_http}`, "logs", req);
      sent += [...flattenLogs(LogsDataSchema.parse(req))].length;
    }
    await waitFor("every posted record stored", async () => ((await storedLogs(s.store, "agent/")).length >= sent ? true : null), 60_000);

    let stored = 0;
    let inflated = 0;
    const objects = await s.store.list("agent/");
    expect(objects.length).toBeGreaterThan(0);
    for (const o of objects) {
      const body = await s.store.get(o.key);
      expect(body).not.toBeNull();
      const bytes = body ?? new Uint8Array();
      expect(o.key).toMatch(/\.json\.gz$/);
      expect(isGzip(bytes), o.key).toBe(true);
      expect(firstBlockType(bytes), o.key).not.toBe(0);
      expect(o.size).toBe(bytes.byteLength); // listing (storage accounting, purge) counts stored bytes
      const head = await s.store.client.send(new HeadObjectCommand({ Bucket: s.store.bucket, Key: o.key }));
      expect(head.ContentEncoding).toBe("gzip");
      expect(head.ContentLength).toBe(bytes.byteLength);
      const text = await readObjectText(s.store, o.key);
      expect(text).toBe(zlib.gunzipSync(bytes).toString("utf8"));
      stored += bytes.byteLength;
      inflated += Buffer.byteLength(text ?? "");
    }
    const ratio = inflated / stored;
    console.log(`archive compression: ${objects.length.toString()} objects, ${inflated.toString()} B JSON stored as ${stored.toString()} B (ratio ${ratio.toFixed(2)})`);
    expect(ratio).toBeGreaterThan(3);
  }, 300_000);
});
