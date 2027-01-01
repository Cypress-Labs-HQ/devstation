/**
 * `telemetry_search`: whether a record matches, and the match as returned. Shared by the index backend
 * (decoded archive records) and the ClickHouse backend (rows adapted to `DecodedRecord`), so both
 * backends match and shape alike (docs/plans/clickhouse.md M7).
 *
 * The rules are stated on an attribute's text, the form ClickHouse stores every value in (the
 * exporter's `Value.AsString()`): strings as they are, numbers and booleans as JS prints them (the
 * exporter's float format is ES6's), arrays and maps as JSON. So:
 * - `query` is a case-insensitive substring of the body, the span name, or any record attribute's text,
 *   tried in that order with attributes in sorted key order; the first hit makes the snippet.
 * - `attributes` match when each named attribute's text (record first, else resource) equals the
 *   value's text.
 * Attributes are returned in sorted key order. Not covered (the index reads typed values, ClickHouse
 * text): a map-valued attribute's or a structured log body's keys are in sent order here and sorted in
 * ClickHouse; -0 prints "0" here and "-0" there; U+2028/U+2029 inside array strings are escaped there
 * only; an empty attribute value (no AnyValue field) is absent here and "" there. Agents send none of
 * these today (STATUS.md M7).
 */
import { RESOURCE_ATTRS, type AgentTool, type JsValue, type SearchMatch } from "@devstation/contracts";
import { strAttr, type DecodedRecord } from "./decode.ts";
import { eventNameOf, sessionIdOf } from "./normalize.ts";
import { matchAttributes, snippetOf, type SearchHit } from "./search-attrs.ts";

/** An attribute value's text (see the module comment); null for an empty value. */
export function attrText(v: JsValue | undefined): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The record's attributes in sorted key order. */
export function sortedAttributes(attrs: Record<string, JsValue>): Record<string, JsValue> {
  return Object.fromEntries(Object.keys(attrs).toSorted(byKey).map((k) => [k, attrs[k] ?? null]));
}

/** The matched text (for the snippet) and the attribute it is in, or null when the record does not match. `needle` is lowercased. */
export function matchRecord(rec: DecodedRecord, needle: string | undefined, attrs: Readonly<Record<string, string | number | boolean>> | undefined): SearchHit | null {
  if (attrs !== undefined) {
    for (const [k, v] of Object.entries(attrs)) {
      const actual = attrText(rec.attributes[k] ?? rec.resource[k]);
      if (actual === null || actual !== String(v)) return null;
    }
  }
  const candidates: { text: string | null; key: string | null }[] = [
    { text: rec.body, key: null },
    { text: rec.signal === "traces" ? rec.name : null, key: null },
    ...Object.keys(rec.attributes)
      .toSorted(byKey)
      .map((key) => ({ text: attrText(rec.attributes[key]), key })),
  ];
  if (needle === undefined) {
    return { text: candidates.find((c) => c.text !== null)?.text ?? rec.name ?? "", index: 0, length: 0, key: null };
  }
  for (const c of candidates) {
    if (c.text === null) continue;
    const i = c.text.toLowerCase().indexOf(needle);
    if (i >= 0) return { text: c.text, index: i, length: needle.length, key: c.key };
  }
  return null;
}

/** Where a matched record is from: an agent tool (kind agent), or an app worktree and service. */
export type MatchOrigin = { kind: "agent"; tool: AgentTool; sourceKey: string } | { kind: "app"; worktree: string; service: string; sourceKey: string };

/** A trace or span id as returned: null for none or all zeros. */
const idOrNull = (id: string | null): string | null => (id === null || /^0*$/.test(id) ? null : id);

/** The match as `telemetry_search` returns it. */
export function searchMatch(rec: DecodedRecord, at: number, m: SearchHit, origin: MatchOrigin, input: { fields?: string[] | undefined; verbose: boolean }): SearchMatch {
  const tool = origin.kind === "agent" ? origin.tool : null;
  const attributes = matchAttributes(sortedAttributes(rec.attributes), { agent: origin.kind === "agent", fields: input.fields, verbose: input.verbose, matchedKey: m.key });
  return {
    ...(input.verbose ? { source_key: origin.sourceKey } : {}),
    signal: rec.signal,
    at: new Date(at).toISOString(),
    kind: origin.kind,
    worktree: strAttr(rec, RESOURCE_ATTRS.worktree) ?? (origin.kind === "app" ? origin.worktree : null),
    service: strAttr({ attributes: {}, resource: rec.resource }, RESOURCE_ATTRS.serviceName) ?? (origin.kind === "app" ? origin.service : null),
    tool,
    trace_id: idOrNull(rec.traceId),
    session_id: tool === null ? null : sessionIdOf(tool, rec),
    name: tool === null ? (strAttr(rec, "event.name") ?? rec.name) : eventNameOf(tool, rec),
    // verbose keeps the previous snippet too.
    snippet: snippetOf(m, input.verbose ? {} : attributes),
    attributes,
  };
}
