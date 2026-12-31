/**
 * Agent identity redaction. Claude Code and Codex stamp the signed-in account on every record
 * (email, account and organization ids). Nothing in the read path uses them, and MCP results
 * leave the machine, so agent records lose them on load, before any query, match or output.
 * App records are untouched: their `user.id` is the app's own domain data (canonical lines).
 */
import type { DecodedRecord } from "./decode.ts";

export const AGENT_IDENTITY_ATTRS: readonly string[] = ["user.email", "user.id", "user.account_uuid", "user.account_id", "organization.id"];

const IDENTITY = new Set(AGENT_IDENTITY_ATTRS);

function withoutIdentity<T>(m: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(m).filter(([k]) => !IDENTITY.has(k)));
}

/** OTLP KeyValue list (`[{ key, value }]`) without the identity keys; anything else as is. */
function kvWithoutIdentity(v: unknown): unknown {
  if (!Array.isArray(v)) return v;
  return v.filter((x: unknown) => !(typeof x === "object" && x !== null && "key" in x && typeof x.key === "string" && IDENTITY.has(x.key)));
}

export function redactIdentity(rec: DecodedRecord): DecodedRecord {
  const raw = "attributes" in rec.raw ? { ...rec.raw, attributes: kvWithoutIdentity(rec.raw.attributes) } : rec.raw;
  return { ...rec, attributes: withoutIdentity(rec.attributes), resource: withoutIdentity(rec.resource), raw };
}
