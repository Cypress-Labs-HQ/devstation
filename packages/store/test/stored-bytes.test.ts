/**
 * Raw objects in the archive come in three encodings: plain JSON, gzip with stored (uncompressed)
 * deflate blocks (what collector 0.167.0 writes for `compression: gzip` without a level) and real
 * gzip. Readers tell them apart by the gzip magic bytes, never by the key suffix.
 */
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { inflateStored, isGzip } from "../src/index.ts";

const levels = [zlib.constants.Z_NO_COMPRESSION, 1, 6, 9];

describe("inflateStored", () => {
  it("returns plain bytes unchanged and inflates gzip at any level", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 2000 }), fc.constantFrom(...levels), (s, level) => {
        const plain = Buffer.from(s, "utf8");
        expect(inflateStored(plain).toString("utf8")).toBe(s);
        expect(inflateStored(zlib.gzipSync(plain, { level })).toString("utf8")).toBe(s);
      }),
    );
  });

  it("inflates concatenated gzip members", () => {
    const two = Buffer.concat([zlib.gzipSync("{\"a\":"), zlib.gzipSync("1}", { level: 0 })]);
    expect(inflateStored(two).toString("utf8")).toBe("{\"a\":1}");
  });

  it("detects by magic bytes: JSON text is not gzip, gzip at level 0 is", () => {
    expect(isGzip(Buffer.from("{\"resourceLogs\":[]}"))).toBe(false);
    expect(isGzip(new Uint8Array())).toBe(false);
    expect(isGzip(Uint8Array.of(0x1f))).toBe(false);
    expect(isGzip(zlib.gzipSync("x", { level: 0 }))).toBe(true);
  });
});
