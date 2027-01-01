/**
 * `telemetry_get` timeline and raw cursors of the two backends (docs/plans/clickhouse.md M6). Each
 * names a position in its own backend's order, and neither order can be read in the other's:
 * - index: `{p: {t, k, i}}`, event ms, raw object key, index in the object (`session-read.ts`);
 * - ClickHouse: `{c: {n, h, s}}`, the row's `Timestamp` in ns, its `rec_hash` (both decimal strings)
 *   and its table (0 logs, 1 spans): the order `(Timestamp, rec_hash, table)`, total over the
 *   deduplicated rows, so paging returns each row once.
 * A cursor is therefore answered by the backend that issued it, whatever `read_path.backend` says now
 * (queries.ts); one that backend cannot read is refused with a `BadRequestError` saying what to do.
 * Turns cursors are offsets into the same turn list on both backends, so either reads the other's.
 */
import { BadRequestError } from "@devstation/contracts";
import { z } from "zod";
import { decodePosCursor, type Pos } from "./session-read.ts";

export interface ChPos {
  /** `Timestamp` in unix ns. */
  n: bigint;
  /** `rec_hash` (UInt64). */
  h: bigint;
  /** 0: otel_logs, 1: otel_traces. */
  s: 0 | 1;
}

const decimal = z.string().regex(/^\d{1,20}$/);
const ChCursorBody = z.object({ c: z.object({ n: decimal, h: decimal, s: z.union([z.literal(0), z.literal(1)]) }).strict() }).strict();

export function encodeChCursor(p: ChPos): string {
  return Buffer.from(JSON.stringify({ c: { n: p.n.toString(), h: p.h.toString(), s: p.s } }), "utf8").toString("base64url");
}

function body(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

/** The position in a ClickHouse cursor; null for any other string. */
export function parseChCursor(cursor: string): ChPos | null {
  const r = ChCursorBody.safeParse(body(cursor));
  if (!r.success) return null;
  return { n: BigInt(r.data.c.n), h: BigInt(r.data.c.h), s: r.data.c.s };
}

/** Which backend issued a timeline / raw cursor; null when it is neither's (malformed). */
export function cursorOrigin(cursor: string): "index" | "clickhouse" | null {
  if (parseChCursor(cursor) !== null) return "clickhouse";
  try {
    decodePosCursor(cursor);
    return "index";
  } catch {
    return null;
  }
}

const RESTART = "start again without a cursor to page this session from its first record";

/** The ClickHouse cursor's position; a `BadRequestError` for the index's (or a ZodError when malformed). */
export function decodeChCursor(cursor: string | undefined): ChPos | null {
  if (cursor === undefined) return null;
  const p = parseChCursor(cursor);
  if (p !== null) return p;
  if (cursorOrigin(cursor) === "index") throw new BadRequestError(`this cursor was issued by the index backend and ClickHouse cannot continue it; ${RESTART}`);
  // Malformed: the same ZodError ("invalid cursor", HTTP 400) the index gives.
  decodePosCursor(cursor);
  throw new BadRequestError("invalid cursor");
}

/** The index cursor's position; a `BadRequestError` for ClickHouse's (or a ZodError when malformed). */
export function decodeIndexPosCursor(cursor: string | undefined): Pos | null {
  if (cursor !== undefined && parseChCursor(cursor) !== null) {
    throw new BadRequestError(`this cursor was issued by the ClickHouse backend (read_path.backend.telemetry_get) and the index cannot continue it; ${RESTART}, or set the backend back and keep paging`);
  }
  return decodePosCursor(cursor);
}

/** The error for a ClickHouse cursor when ClickHouse cannot answer (off, not set up, or failing). */
export function chCursorUnavailable(why: string): BadRequestError {
  return new BadRequestError(`this cursor was issued by the ClickHouse backend, which cannot answer now (${why}); retry later, or ${RESTART} (the index answers then)`);
}
