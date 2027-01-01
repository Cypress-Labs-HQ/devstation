/**
 * `telemetry_search` match attributes. Default (compact): agent records lose constant and id noise
 * and duplicates of kept keys; JSON-string values are parsed; strings are cut at 200 characters,
 * except commands in the attribute the query matched (up to SEARCH_COMMAND_MAX). `fields` projects to
 * the named attributes, whose strings are kept up to SEARCH_FIELD_MAX. `verbose` is the previous shape:
 * every attribute, strings cut at 200, JSON left as text. Identity is already gone (redact.ts).
 */
import { SEARCH_COMMAND_MAX, SEARCH_FIELD_MAX } from "@devstation/contracts";
import { shrinkStrings, truncate } from "./cap.ts";

export const ATTR_VALUE_MAX = 200;
/** The snippet: matched text with context, at most this long... */
export const SNIPPET_MAX = 500;
/** ...or this long when the returned attributes already show the matched text. */
export const SNIPPET_SHORT_MAX = 160;

/**
 * Agent attributes the compact default drops: the same on every record of a machine (provider, plan,
 * terminal, versions), per-record ids (sequence, request, tool-use, message ids), the session id
 * (the match's `session_id`), the event name and time (the match's `name` and `at`), and Codex
 * tracing internals (source location, thread, busy/idle time).
 */
export const NOISE_ATTRS: readonly string[] = [
  // Claude Code
  "session.id",
  "anthropic.provider",
  "anthropic.custom_base_url",
  "anthropic.plan",
  "terminal.type",
  "event.name",
  "event.timestamp",
  "event.sequence",
  "request_id",
  "client_request_id",
  "tool_use_id",
  "message.uuid",
  "gen_ai.tool.call.id",
  "gen_ai.conversation.id",
  "gen_ai.provider.name",
  "gen_ai.system",
  "gen_ai.operation.name",
  "gen_ai.tool.type",
  "gen_ai.tool.definitions",
  "gen_ai.response.id",
  "gen_ai.request.stream",
  "server.address",
  "server.port",
  // Codex
  "conversation.id",
  "app.version",
  "auth_mode",
  "originator",
  "code.file.path",
  "code.module.name",
  "code.line.number",
  "thread.id",
  "thread.name",
  "busy_ns",
  "idle_ns",
];
const NOISE = new Set(NOISE_ATTRS);

/** Dropped by the compact default when the record's other key holds the same value. */
const DUPLICATE_OF: Readonly<Record<string, string>> = {
  prompt_text: "prompt",
  tool_name_safe: "tool_name",
  "gen_ai.tool.name": "tool_name",
  query_source_safe: "query_source",
  canonical_model: "model",
  "gen_ai.request.model": "model",
  "gen_ai.response.model": "model",
  slug: "model",
};

/** Keys holding a shell command: top level (Claude spans) or inside a parsed JSON attribute. */
const COMMAND_KEYS = new Set(["full_command", "command", "cmd"]);

/** An object or array for a string holding JSON of one; anything else as is. */
export function parseJsonString(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trimStart();
  if (!t.startsWith("{") && !t.startsWith("[")) return v;
  try {
    const parsed: unknown = JSON.parse(v);
    return typeof parsed === "object" && parsed !== null ? parsed : v;
  } catch {
    return v;
  }
}

/** Deep copy with strings cut at `max`, and strings under a command key at `commandMax`. */
function shrink(v: unknown, key: string, max: number, commandMax: number): unknown {
  if (typeof v === "string") return truncate(v, COMMAND_KEYS.has(key) ? commandMax : max);
  if (Array.isArray(v)) return v.map((x) => shrink(x, key, max, commandMax));
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shrink(x, k, max, commandMax)]));
  return v;
}

/** Bash `tool_input` repeats the command `tool_parameters` already carries. */
function duplicateToolInput(attrs: Record<string, unknown>): boolean {
  const input = parseJsonString(attrs["tool_input"]);
  const params = parseJsonString(attrs["tool_parameters"]);
  if (typeof input !== "object" || input === null || typeof params !== "object" || params === null) return false;
  const command = "command" in input ? input.command : undefined;
  return typeof command === "string" && "full_command" in params && params.full_command === command;
}

export interface AttrOptions {
  /** Agent records get the noise and duplicate rules; app attributes are the app's own data. */
  agent: boolean;
  fields?: readonly string[] | undefined;
  verbose: boolean;
  /** The attribute the query matched in, if any. */
  matchedKey: string | null;
}

/** The attributes a search match returns (see the module comment). */
export function matchAttributes(attrs: Record<string, unknown>, o: AttrOptions): Record<string, unknown> {
  if (o.verbose) {
    const kept = o.fields === undefined ? attrs : Object.fromEntries(o.fields.filter((k) => k in attrs).map((k) => [k, attrs[k]]));
    return shrinkStrings(kept, ATTR_VALUE_MAX);
  }
  const keys =
    o.fields !== undefined ? o.fields.filter((k) => k in attrs)
    : !o.agent ? Object.keys(attrs)
    : Object.keys(attrs).filter((k) => {
        if (NOISE.has(k)) return false;
        const other = DUPLICATE_OF[k];
        if (other !== undefined && other in attrs && attrs[other] === attrs[k]) return false;
        return !(k === "tool_input" && duplicateToolInput(attrs));
      });
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const max = o.fields === undefined ? ATTR_VALUE_MAX : SEARCH_FIELD_MAX;
    const commandMax = o.fields !== undefined ? SEARCH_FIELD_MAX : k === o.matchedKey ? SEARCH_COMMAND_MAX : ATTR_VALUE_MAX;
    out[k] = shrink(parseJsonString(attrs[k]), k, max, commandMax);
  }
  return out;
}

/** A search hit: the matched text, where the match starts and its length, and the attribute holding it (null: body or span name). */
export interface SearchHit {
  text: string;
  index: number;
  length: number;
  key: string | null;
}

/**
 * Matched text with context: 150 characters before, at most SNIPPET_MAX in all; only 40 before and
 * SNIPPET_SHORT_MAX in all when `attributes` (as returned) already hold the matched text.
 */
export function snippetOf(hit: SearchHit, attributes: Record<string, unknown>): string {
  const shown = hit.key === null ? undefined : attributes[hit.key];
  const matched = hit.text.slice(hit.index, hit.index + hit.length).toLowerCase();
  const visible = hit.length > 0 && shown !== undefined && (typeof shown === "string" ? shown : JSON.stringify(shown)).toLowerCase().includes(matched);
  const start = Math.max(0, hit.index - (visible ? 40 : 150));
  return truncate(`${start > 0 ? "…" : ""}${hit.text.slice(start)}`, visible ? SNIPPET_SHORT_MAX : SNIPPET_MAX);
}
