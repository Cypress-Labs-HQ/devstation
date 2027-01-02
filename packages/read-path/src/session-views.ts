/**
 * `telemetry_get` kind agent: the views of one session, built from a `SessionDetail` and its records.
 * Both backends call these (the index over its detail object and raw objects, ClickHouse over a detail
 * folded from the session's rows, `ch-session.ts`), so the two outputs share one definition: the
 * summary's stages under the cap, the turns page, the timeline entry and the raw record.
 */
import {
  DEFAULT_INSIGHT_SECTIONS,
  INSIGHT_SECTION_KEYS,
  type AgentTool,
  type Insights,
  type InsightSection,
  type PartialInsights,
  type SessionDetail,
  type SessionSummary,
  type SessionView,
  type TelemetryGetOutput,
  type TimelineEntry,
  type TokenTotals,
} from "@devstation/contracts";
import { TEXT_MAX } from "./app-records.ts";
import { NONE, toInsights, turnTokens } from "./agg.ts";
import { decodeCursor, encodeCursor, firstFitting, fitHead, truncate } from "./cap.ts";
import type { DecodedRecord } from "./decode.ts";
import { lifetimeAgg } from "./index-core.ts";
import { classify, tokenRow } from "./normalize.ts";
import type { LoadRecords } from "./session-read.ts";
import { totalsOfRow } from "./totals.ts";
import { sessionTurns, turnRows, unattributedCost } from "./turns.ts";

/** Records gathered per timeline / raw page before fitting the cap. */
export const TIMELINE_GATHER = 300;
export const RAW_GATHER = 100;
const SUMMARY_RAW_KEYS = 20;
const SUMMARY_TURNS = 10;
/** Turns per turns-view page before fitting the cap. */
const TURNS_PAGE = 50;

function toTokens(t: TokenTotals): Omit<TokenTotals, "requests"> {
  return {
    input_tokens: t.input_tokens,
    output_tokens: t.output_tokens,
    cache_read_tokens: t.cache_read_tokens,
    cache_write_tokens: t.cache_write_tokens,
    reasoning_tokens: t.reasoning_tokens,
    tool_tokens: t.tool_tokens,
    cost_usd: t.cost_usd,
  };
}

/** Insights without their per-tool, per-source and per-type lists (for tight caps); the same keys. */
export function leanInsights(i: PartialInsights): PartialInsights {
  return {
    ...i,
    ...(i.top_sources === undefined ? {} : { top_sources: [] }),
    ...(i.subagents === undefined ? {} : { subagents: { ...i.subagents, by_type: [], tokens_by_type: [] } }),
    ...(i.cache === undefined ? {} : { cache: { ...i.cache, miss_causes: {} } }),
    ...(i.latency === undefined ? {} : { latency: { ...i.latency, slowest_tools: [] } }),
    ...(i.quality === undefined ? {} : { quality: { ...i.quality, tools: [] } }),
    ...(i.tools === undefined ? {} : { tools: [] }),
    ...(i.skills === undefined ? {} : { skills: [] }),
    ...(i.bash_commands === undefined ? {} : { bash_commands: [] }),
  };
}

function copyKey<K extends keyof Insights>(out: Pick<PartialInsights, K>, from: Pick<Insights, K>, k: K): void {
  out[k] = from[k];
}

/** The insights keys of `sections` (default: DEFAULT_INSIGHT_SECTIONS). */
export function pickSections(i: Insights, sections: readonly InsightSection[] = DEFAULT_INSIGHT_SECTIONS): PartialInsights {
  const out: PartialInsights = {};
  for (const s of sections) for (const k of INSIGHT_SECTION_KEYS[s]) copyKey(out, i, k);
  return out;
}

/**
 * Per turn id: the cost of its subagent records and how many subagents (`agent_id`) it had (M9;
 * only ClickHouse passes it: the index's detail keeps no per-turn subagent split).
 */
export type TurnSubagents = ReadonlyMap<string, { cost_usd: number; runs: number }>;

/** A turn's subagent fields when `subagents` is given (0 for a turn without subagents). */
export function subagentFields(subagents: TurnSubagents | undefined, turnId: string): { subagent_cost_usd?: number; subagent_runs?: number } {
  if (subagents === undefined) return {};
  const x = subagents.get(turnId);
  return { subagent_cost_usd: x?.cost_usd ?? 0, subagent_runs: x?.runs ?? 0 };
}

/** The compact session summary: counts, totals, insights, the costliest turns and the first raw keys. */
export function sessionView(s: SessionSummary, detail: SessionDetail, sections?: readonly InsightSection[], subagents?: TurnSubagents): SessionView {
  const agg = lifetimeAgg(detail);
  const keys = [...new Set(detail.entries.map((e) => e.k))].toSorted();
  const tokens = turnTokens(detail.turns);
  const turns = Object.entries(detail.turns)
    .map(([turn_id, t]) => ({
      turn_id,
      started_at: new Date(t.first_at).toISOString(),
      duration_ms: Math.max(0, t.last_at - t.first_at),
      prompts: t.prompts,
      tool_calls: t.tool_calls,
      errors: t.errors,
      totals: tokens.get(turn_id)?.totals ?? t.totals,
      tokens_from: tokens.get(turn_id)?.from ?? ("records" as const),
      effort: t.effort,
      ...subagentFields(subagents, turn_id),
    }))
    .toSorted((a, b) => b.totals.cost_usd - a.totals.cost_usd || b.totals.requests - a.totals.requests || (a.turn_id < b.turn_id ? -1 : 1));
  return {
    tool: s.tool,
    session_id: s.session_id,
    service_name: s.service_name,
    worktree: s.worktree,
    repo: s.repo,
    branch: s.branch,
    location_source: s.location_source,
    started_at: s.started_at,
    last_seen_at: s.last_seen_at,
    duration_ms: Math.max(0, Date.parse(s.last_seen_at) - Date.parse(s.started_at)),
    prompt_count: s.prompt_count,
    command_count: s.command_count,
    turn_count: s.turn_count,
    tool_call_count: s.tool_call_count,
    error_count: s.error_count,
    totals: s.totals,
    by_model: s.by_model,
    insights: pickSections(toInsights(agg), sections),
    turns: { count: turns.filter((t) => t.turn_id !== NONE).length, top: turns.slice(0, SUMMARY_TURNS) },
    raw_keys: keys.slice(0, SUMMARY_RAW_KEYS),
    raw_keys_total: keys.length,
    raw_keys_truncated: keys.length > SUMMARY_RAW_KEYS,
  };
}

/** view=summary: the most complete of four stages that fits `cap` (raw keys, then turns, then lists dropped). */
export function summaryPage(summary: SessionSummary, detail: SessionDetail, sections: readonly InsightSection[] | undefined, sourceKeys: string[], cap: number, subagents?: TurnSubagents): TelemetryGetOutput {
  const v = sessionView(summary, detail, sections, subagents);
  const out = (session: SessionView) => ({ view: "summary" as const, kind: "agent" as const, session, canonical: [], spans: [], source_keys: sourceKeys });
  const lean = { ...v, raw_keys: [], raw_keys_truncated: v.raw_keys_total > 0 };
  const leaner = { ...lean, turns: { count: v.turns.count, top: [] } };
  const leanest = { ...leaner, by_model: {}, insights: leanInsights(v.insights) };
  return firstFitting(cap, [() => out(v), () => out(lean), () => out(leaner), () => out(leanest)]);
}

/** view=turns: up to `TURNS_PAGE` turns from the offset in `cursor`, with their prompts, under `cap`. */
export async function turnsPage(id: string, detail: SessionDetail, cursor: string | undefined, cap: number, load: LoadRecords, subagents?: TurnSubagents): Promise<TelemetryGetOutput> {
  const all = sessionTurns(detail);
  const start = Math.min(decodeCursor(cursor), all.length);
  const rows = (await turnRows(detail, all.slice(start, start + TURNS_PAGE), all, load)).map((r) => ({ ...r, ...subagentFields(subagents, r.turn_id) }));
  const unattributed = unattributedCost(detail);
  return fitHead(rows, cap, (turns, consumed) => ({
    view: "turns" as const,
    kind: "agent" as const,
    id,
    turn_count: all.length,
    unattributed_cost_usd: unattributed,
    turns,
    next_cursor: start + consumed < all.length ? encodeCursor(start + Math.max(consumed, 1)) : null,
  }));
}

/** One timeline entry of an agent record at event time `at`, located by `sourceKey`. */
export function agentEntry(tool: AgentTool, rec: DecodedRecord, sourceKey: string, at: number): TimelineEntry {
  const info = classify(tool, rec);
  const row = tokenRow(tool, rec, sourceKey);
  return {
    at: new Date(at).toISOString(),
    type: info.type,
    name: info.name,
    duration_ms: info.durationMs === null ? null : Math.max(0, info.durationMs),
    model: info.model,
    tool_name: info.toolName,
    success: info.success,
    tokens: row === null ? null : toTokens(totalsOfRow(row)),
    text: info.text === null ? null : truncate(info.text, TEXT_MAX),
    trace_id: rec.traceId,
    span_id: rec.spanId,
    source_key: sourceKey,
  };
}

/** A record of a session page: where it is, when, and the cursor that resumes after it. */
export interface PageRecord {
  key: string;
  at: number;
  rec: DecodedRecord;
  /** The position cursor just after this record (its backend's format). */
  cursor: () => string;
}

/**
 * view=timeline or raw: the longest head of `head` that fits `cap`. `more`: records exist after
 * `head` (so a page that takes all of `head` still gets a cursor).
 */
export function recordsPage(view: "timeline" | "raw", tool: AgentTool, id: string, head: readonly PageRecord[], more: boolean, cap: number): TelemetryGetOutput {
  const next = (consumed: number): string | null => {
    const last = head[consumed - 1];
    return (consumed < head.length || more) && last !== undefined ? last.cursor() : null;
  };
  return view === "timeline"
    ? fitHead(
        head.map((r) => agentEntry(tool, r.rec, r.key, r.at)),
        cap,
        (entries, consumed) => ({ view: "timeline" as const, kind: "agent" as const, id, entries, next_cursor: next(consumed) }),
      )
    : fitHead(
        head.map((r) => ({ source_key: r.key, signal: r.rec.signal, resource: r.rec.resource, record: r.rec.raw })),
        cap,
        (records, consumed) => ({ view: "raw" as const, kind: "agent" as const, id, records, next_cursor: next(consumed) }),
      );
}
