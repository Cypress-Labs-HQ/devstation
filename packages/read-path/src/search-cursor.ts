/**
 * `telemetry_search` cursors of the two backends. Both pin the window they were issued for (`f`, `t`,
 * epoch ms), so a later page cannot shift when `to` defaults to now.
 * - Index (`{ s }`): the raw object key and record index to resume at (`k`, `i`).
 * - ClickHouse (`{ c }`): the last returned row's position in the order (Timestamp ns, rec_hash,
 *   signal), newest first; the next page is every row strictly after it. `w`: the window was capped.
 *
 * A cursor names its backend, and a call carrying one is served by that backend whatever
 * `read_path.backend.telemetry_search` says now (a flag flip mid-paging continues the pages it
 * started; neither backend can resume the other's position). When that backend cannot answer, the
 * call fails with a message that says to search again without the cursor.
 */
import { BadRequestError } from "@devstation/contracts";
import { z } from "zod";

const IndexPos = z.object({ f: z.number(), t: z.number(), k: z.string(), i: z.number().int().nonnegative() }).strict();
const ChPos = z
  .object({ f: z.number(), t: z.number(), w: z.boolean(), n: z.string().regex(/^\d{1,20}$/), h: z.string().regex(/^\d{1,20}$/), s: z.enum(["logs", "traces"]) })
  .strict();
const Body = z.union([z.object({ s: IndexPos }).strict(), z.object({ c: ChPos }).strict()]);

export type IndexSearchPos = z.infer<typeof IndexPos>;
export type ChSearchPos = z.infer<typeof ChPos>;
export type SearchCursor = { backend: "index"; pos: IndexSearchPos } | { backend: "clickhouse"; pos: ChSearchPos };

const encode = (body: unknown): string => Buffer.from(JSON.stringify(body), "utf8").toString("base64url");

export const encodeIndexCursor = (pos: IndexSearchPos): string => encode({ s: pos });
export const encodeChCursor = (pos: ChSearchPos): string => encode({ c: pos });

/** The cursor's backend and position; a BadRequestError for anything else. */
export function decodeSearchCursor(cursor: string): SearchCursor {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new BadRequestError("invalid cursor: repeat the search without cursor");
  }
  const p = Body.safeParse(json);
  if (!p.success) throw new BadRequestError("invalid cursor: repeat the search without cursor");
  return "s" in p.data ? { backend: "index", pos: p.data.s } : { backend: "clickhouse", pos: p.data.c };
}

/** The message for a cursor handed to the backend that did not issue it. */
export function foreignCursor(issuedBy: "index" | "clickhouse", why: string): BadRequestError {
  return new BadRequestError(`this telemetry_search cursor was issued by the ${issuedBy} backend, which ${why}; repeat the search without cursor`);
}

/** A ClickHouse cursor ClickHouse cannot answer now (off, failing, too slow): `runOn`'s `unavailable`. */
export const chSearchUnavailable = (why: string): BadRequestError => foreignCursor("clickhouse", `cannot answer now (${why})`);
