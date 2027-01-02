/**
 * The read tools (DESIGN.md "MCP server"): list, get, search, spend, insights. Read-only: nothing
 * here writes to the store. Every output is bounded to `capBytes` of JSON.
 *
 * Windows are exact and inclusive: hour buckets wholly inside a window come from the session
 * details, and the hours a window edge cuts through are re-folded from the raw objects
 * (`session-read.ts`). token_spend reads whole days inside the window from the daily rollups.
 */
import {
  AGENT_TOOLS,
  AgentInsightsInputSchema,
  AgentOutcomesInputSchema,
  BadRequestError,
  OUTCOMES_DEFAULT_WINDOW_DAYS,
  INDEX_AGENT_PREFIX,
  INDEX_FORMAT_VERSION,
  SPEND_ROLLUP_VERSION,
  SessionDetailSchema,
  NotFoundError,
  RESOURCE_ATTRS,
  repoMatches,
  searchWindowDays,
  SessionSummarySchema,
  SpendRollupSchema,
  TelemetryGetInputSchema,
  TelemetryListInputSchema,
  TelemetrySearchInputSchema,
  TokenSpendInputSchema,
  agentSignalPrefix,
  appServicePrefix,
  appWorktreePrefix,
  hourPartition,
  parseRawKey,
  sanitizeSegment,
  sessionDetailKey,
  spendRollupKey,
  type AgentInsightsInput,
  type AgentInsightsOutput,
  type AgentOutcomesInput,
  type AgentOutcomesOutput,
  type AgentTool,
  type Clock,
  type DevstationConfig,
  type Logger,
  type RawKey,
  type RequestListItem,
  type SearchMatch,
  type InsightSection,
  type SessionAgg,
  type SessionDetail,
  type SessionListItem,
  type SessionSummary,
  type StoreClient,
  type TelemetryGetInput,
  type TelemetryGetOutput,
  type TelemetryListInput,
  type TelemetryListOutput,
  type TelemetrySearchInput,
  type TelemetrySearchOutput,
  type TokenSpendInput,
  type TokenSpendOutput,
} from "@devstation/contracts";
import { appTimelineEntry, canonicalItem, recordTime, spanSummary, type SpanSummary } from "./app-records.ts";
import {
  NONE,
  aggTotals,
  emptyAgg,
  errorTotal,
  mergeAll,
  mergeInto,
  turnTokens,
} from "./agg.ts";
import { decodeCursor, fitHead, fitPage, fitPrefix, shrinkStrings } from "./cap.ts";
import { decodeObject, strAttr, type DecodedRecord } from "./decode.ts";
import { daysBetween, sessionKeyOf } from "./index-core.ts";
import { loadSessionMap, sessionKeyFromSummaryKey } from "./indexer.ts";
import { redactIdentity } from "./redact.ts";
import { ATTR_VALUE_MAX } from "./search-attrs.ts";
import { matchRecord, searchMatch, type MatchOrigin } from "./search-match.ts";
import { chSearchUnavailable, decodeSearchCursor, encodeIndexCursor, foreignCursor, type IndexSearchPos } from "./search-cursor.ts";
import { RecordCache, encodePosCursor, recordsAfter, windowHours } from "./session-read.ts";
import { chCursorUnavailable, cursorOrigin, decodeIndexPosCursor } from "./get-cursors.ts";
import { RAW_GATHER, TIMELINE_GATHER, recordsPage, summaryPage, turnsPage, type PageRecord } from "./session-views.ts";
import { discoverSignalPrefixes, getIndexJson, hourStartMs } from "./store-json.ts";
import { pickTotals } from "./totals.ts";
import { insightParts, insightsAnswer, splitSections } from "./insights-answer.ts";
import { agentOutcomes, indexOutcomeSources } from "./outcomes-query.ts";
import { SpendGroups, agentListPage, spendDays, type SpendWhere } from "./list-spend.ts";
import type { ReadBackends } from "./backends.ts";
import type { ChQueries } from "./ch-queries.ts";
import { z } from "zod";

/** telemetry_get view=subagents without ClickHouse (M9: the index keeps no per-run data). */
const subagentsUnavailable = (why: string): BadRequestError =>
  new BadRequestError(`view=subagents is answered by ClickHouse only (${why}); enable ClickHouse (clickhouse.enabled in config.json, then devstation up), or use view=summary with sections ["subagents"]`);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** `telemetry_search`: objects read per call at most. */
export const SEARCH_MAX_OBJECTS = 2_000;
/** First gather of a page; grows 4x while the page has room. */
const PAGE_FIRST_GATHER = 16;
/** Decoded raw objects kept in memory across pages. */
const RECORD_CACHE_OBJECTS = 64;

export interface QueryDeps {
  store: StoreClient;
  clock: Clock;
  config: DevstationConfig;
  log: Logger;
  /** The migrated tools' other backend and the router (`read_path.backend`); none: the index answers. */
  backends?: { router: ReadBackends; clickhouse: ChQueries };
}

interface Window {
  from: number;
  to: number;
}

interface Loaded {
  key: string;
  parsed: RawKey;
  records: DecodedRecord[];
}

interface Located {
  key: string;
  summary: SessionSummary;
}

/** Search iteration order: newest hour first, then key descending. */
function compareSearchKeys(a: string, b: string): number {
  const ha = parseRawKey(a)?.hour ?? "";
  const hb = parseRawKey(b)?.hour ?? "";
  if (ha !== hb) return ha < hb ? 1 : -1;
  return a < b ? 1 : a > b ? -1 : 0;
}

export class Queries {
  private readonly deps: QueryDeps;
  private sessionMap: Map<string, string> | null = null;
  private readonly cache = new RecordCache(RECORD_CACHE_OBJECTS);
  /** Session summaries by key, with the listing's `lastModified:size` they were read at. */
  private readonly summaryCache = new Map<string, { stamp: string; summary: SessionSummary | null }>();

  constructor(deps: QueryDeps) {
    this.deps = deps;
  }

  /** Decoded-object cache counters (tests measure paging cost with them). */
  get recordCacheStats(): { hits: number; loads: number } {
    return this.cache.stats;
  }

  private window(input: { from?: string | undefined; to?: string | undefined }): Window {
    const to = input.to === undefined ? this.deps.clock.now().getTime() : Date.parse(input.to);
    const from = input.from === undefined ? to - this.deps.config.mcp.default_window_hours * HOUR : Date.parse(input.from);
    return { from, to };
  }

  private async load(key: string): Promise<Loaded | null> {
    const parsed = parseRawKey(key);
    if (parsed === null) return null;
    const bytes = await this.deps.store.get(key);
    if (bytes === null) return null;
    try {
      const records = decodeObject(bytes).records;
      return { key, parsed, records: parsed.kind === "agent" ? records.map(redactIdentity) : records };
    } catch (err) {
      this.deps.log.warn("read path: skipping unreadable object", { key, error: String(err) });
      return null;
    }
  }

  /** Raw keys under the signal prefixes whose write hour can hold records of the window, newest first. */
  private async keysInWindow(signalPrefixes: readonly string[], w: Window): Promise<string[]> {
    const lastHour = hourPartition(new Date(w.to + HOUR));
    const out: string[] = [];
    for (const p of signalPrefixes) {
      for (const o of await this.deps.store.list(p, { startAfter: `${p}${hourPartition(new Date(w.from))}` })) {
        const k = parseRawKey(o.key);
        if (k !== null && k.hour <= lastHour) out.push(o.key);
      }
    }
    return out.toSorted((a, b) => {
      const ha = parseRawKey(a)?.hour ?? "";
      const hb = parseRawKey(b)?.hour ?? "";
      if (ha !== hb) return ha < hb ? 1 : -1;
      return a < b ? 1 : a > b ? -1 : 0;
    });
  }

  private async appSignalPrefixes(worktree: string | undefined, service: string | undefined, signals: readonly string[]): Promise<string[]> {
    const root = worktree === undefined ? "app/" : service === undefined ? appWorktreePrefix(worktree) : appServicePrefix(worktree, service);
    const all = await discoverSignalPrefixes(this.deps.store, root);
    const svc = service === undefined ? null : sanitizeSegment(service);
    return all.filter((p) => {
      const parts = p.split("/");
      return signals.includes(parts[3] ?? "") && (svc === null || parts[2] === svc);
    });
  }

  private readonly loadRecords = (key: string): Promise<DecodedRecord[] | null> =>
    this.cache.get(key, async (k) => (await this.load(k))?.records ?? null);

  // ---------------------------------------------------------------- sessions

  private async sessionKeys(): Promise<Map<string, string>> {
    this.sessionMap ??= (await loadSessionMap(this.deps.store)).map;
    return this.sessionMap;
  }

  /** Finds a session summary by session id (either tool); reloads the key map once on a miss. */
  async findSession(id: string): Promise<{ key: string; summary: SessionSummary } | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const map = await this.sessionKeys();
      for (const tool of AGENT_TOOLS) {
        const key = map.get(sessionKeyOf(tool, id));
        if (key === undefined) continue;
        const summary = await getIndexJson(this.deps.store, key, SessionSummarySchema, INDEX_FORMAT_VERSION);
        if (summary !== null) return { key, summary };
      }
      this.sessionMap = null;
    }
    return null;
  }

  private async detailOf(tool: AgentTool, sessionId: string): Promise<SessionDetail> {
    const key = sessionDetailKey(tool, sessionId);
    const d = await getIndexJson(this.deps.store, key, SessionDetailSchema, INDEX_FORMAT_VERSION);
    if (d === null) throw new NotFoundError(`no index detail for agent session ${sessionId} (${key}); the index may need a rebuild`);
    return d;
  }

  /**
   * Session summaries whose time span overlaps the window. A summary is filed under its start day,
   * and a resumed session keeps its id, so a session can start any number of days before the
   * window: every summary is listed, and each is read again only when its object changes.
   */
  private async summariesOverlapping(w: Window, tools: readonly AgentTool[]): Promise<Located[]> {
    const out: Located[] = [];
    const listed = new Set<string>();
    for (const o of await this.deps.store.list(INDEX_AGENT_PREFIX)) {
      listed.add(o.key);
      const tool = sessionKeyFromSummaryKey(o.key)?.split("/")[0];
      if (tool === undefined || !tools.some((t) => t === tool)) continue;
      const stamp = `${o.lastModified.getTime()}:${o.size}`;
      let hit = this.summaryCache.get(o.key);
      if (hit?.stamp !== stamp) {
        hit = { stamp, summary: await getIndexJson(this.deps.store, o.key, SessionSummarySchema, INDEX_FORMAT_VERSION) };
        this.summaryCache.set(o.key, hit);
      }
      const s = hit.summary;
      if (s === null) continue;
      if (Date.parse(s.started_at) > w.to || Date.parse(s.last_seen_at) < w.from) continue;
      out.push({ key: o.key, summary: s });
    }
    for (const k of this.summaryCache.keys()) if (!listed.has(k)) this.summaryCache.delete(k);
    return out;
  }

  private async windowAgg(tool: AgentTool, sessionId: string, w: Window): Promise<{ detail: SessionDetail; hours: Map<string, SessionAgg> }> {
    const detail = await this.detailOf(tool, sessionId);
    return { detail, hours: await windowHours(detail, w, this.loadRecords) };
  }

  private async sessionItem(loc: Located, w: Window): Promise<SessionListItem> {
    const s = loc.summary;
    const { hours } = await this.windowAgg(s.tool, s.session_id, w);
    const a = mergeAll(hours.values());
    return {
      session_id: s.session_id,
      tool: s.tool,
      worktree: s.worktree,
      repo: s.repo,
      branch: s.branch,
      location_source: s.location_source,
      started_at: s.started_at,
      last_seen_at: s.last_seen_at,
      duration_ms: Math.max(0, Date.parse(s.last_seen_at) - Date.parse(s.started_at)),
      prompt_count: s.prompt_count,
      tool_call_count: s.tool_call_count,
      error_count: s.error_count,
      models: Object.keys(s.by_model),
      totals: s.totals,
      window: {
        from: new Date(w.from).toISOString(),
        to: new Date(w.to).toISOString(),
        prompt_count: a.prompts,
        tool_call_count: a.tool_calls,
        error_count: errorTotal(a.errors),
        totals: aggTotals(a),
      },
      source_keys: [loc.key],
    };
  }

  // ---------------------------------------------------------------- telemetry_list

  /** The input with its window made explicit, so both backends (and a shadow run) read the same window. */
  private pinned<T extends { from?: string | undefined; to?: string | undefined }>(input: T): T {
    const w = this.window(input);
    return { ...input, from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() };
  }

  async list(raw: TelemetryListInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TelemetryListOutput> {
    const input = TelemetryListInputSchema.parse(raw);
    const b = this.deps.backends;
    // App telemetry is not in ClickHouse: kind app always reads the archive.
    if (b === undefined || input.kind !== "agent") return this.indexList(input, capBytes);
    return b.router.run("telemetry_list", this.pinned(input), (i) => this.indexList(i, capBytes), (i, signal) => b.clickhouse.list(i, capBytes, signal));
  }

  private async indexList(raw: TelemetryListInput, capBytes: number): Promise<TelemetryListOutput> {
    const input = TelemetryListInputSchema.parse(raw);
    const w = this.window(input);
    const offset = decodeCursor(input.cursor);
    if (input.kind === "agent") {
      const found = await this.summariesOverlapping(w, input.tool === undefined ? AGENT_TOOLS : [input.tool]);
      return agentListPage(found, (l) => l.summary, input, offset, input.limit, capBytes, (loc) => this.sessionItem(loc, w));
    }
    const items: RequestListItem[] = [];
    const prefixes = await this.appSignalPrefixes(input.worktree, input.service, ["logs"]);
    for (const key of await this.keysInWindow(prefixes, w)) {
      const obj = await this.load(key);
      if (obj === null) continue;
      for (const rec of obj.records) {
        const item = canonicalItem(rec, key, obj.parsed);
        if (item === null) continue;
        const at = Date.parse(item.at);
        if (at < w.from || at > w.to) continue;
        if (input.status !== undefined && item.outcome !== input.status) continue;
        items.push(item);
      }
    }
    items.sort((a, b) => (a.at === b.at ? ((a.trace_id ?? "") < (b.trace_id ?? "") ? -1 : 1) : a.at < b.at ? 1 : -1));
    return fitPage(items, offset, input.limit, capBytes, (page, next) => ({ kind: "app" as const, items: page, next_cursor: next }));
  }

  // ---------------------------------------------------------------- telemetry_get

  /**
   * Kind agent follows `read_path.backend.telemetry_get`, except a timeline or raw cursor: that is
   * answered by the backend that issued it (get-cursors.ts), so a flag flipped mid-paging neither
   * fails nor returns a wrong page. Turns cursors (offsets) are read by both.
   */
  async get(raw: TelemetryGetInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TelemetryGetOutput> {
    const input = TelemetryGetInputSchema.parse(raw);
    const b = this.deps.backends;
    if (b === undefined && input.view === "subagents") throw subagentsUnavailable("no ClickHouse backend in this server");
    if (b === undefined || input.kind !== "agent") return this.indexGet(input, capBytes);
    const index = (i: TelemetryGetInput): Promise<TelemetryGetOutput> => this.indexGet(i, capBytes);
    const clickhouse = (i: TelemetryGetInput, signal: AbortSignal): Promise<TelemetryGetOutput> => b.clickhouse.get(i, capBytes, signal);
    // view=subagents (M9): ClickHouse only, whatever the flag.
    if (input.view === "subagents") return b.router.runClickHouse(["telemetry_get"], input, clickhouse, subagentsUnavailable);
    if ((input.view === "timeline" || input.view === "raw") && input.cursor !== undefined) {
      const origin = cursorOrigin(input.cursor);
      // Malformed: the index's own "invalid cursor".
      if (origin === null) return index(input);
      return b.router.runOn("telemetry_get", origin, input, index, clickhouse, chCursorUnavailable);
    }
    return b.router.run("telemetry_get", input, index, clickhouse, { latest: async (i) => this.lastSeen(i.id) });
  }

  /** The session's last record time (ms) in the index; null when it has none. */
  private async lastSeen(id: string): Promise<number | null> {
    const found = await this.findSession(id);
    return found === null ? null : Date.parse(found.summary.last_seen_at);
  }

  private async indexGet(raw: TelemetryGetInput, capBytes: number): Promise<TelemetryGetOutput> {
    const input = TelemetryGetInputSchema.parse(raw);
    // Routed to ClickHouse before this (get); kept for the type.
    if (input.view === "subagents") throw subagentsUnavailable("the index has no subagent runs");
    if (input.kind === "agent") return this.getSession(input.id, input.view, input.cursor, capBytes, input.sections);
    // The input schema refuses this; kept for the type.
    if (input.view === "turns") throw new Error("view `turns` applies to kind `agent` only");
    return this.getTrace(input.id.toLowerCase(), input.view, decodeCursor(input.cursor), capBytes);
  }

  private async getSession(id: string, view: "summary" | "timeline" | "raw" | "turns", cursor: string | undefined, cap: number, sections?: readonly InsightSection[]): Promise<TelemetryGetOutput> {
    const after = view === "turns" ? null : decodeIndexPosCursor(cursor);
    const found = await this.findSession(id);
    if (found === null) throw new NotFoundError(`no agent session ${id}`);
    const { key, summary } = found;
    const detail = await this.detailOf(summary.tool, summary.session_id);
    if (view === "summary") return summaryPage(summary, detail, sections, [key, sessionDetailKey(summary.tool, summary.session_id)], cap);
    if (view === "turns") return turnsPage(id, detail, cursor, cap, this.loadRecords);
    // Gather a few records, then more only while the page still has room: a page reads about the
    // objects it returns (plus the long-lived ones spanning its start), never the whole session.
    const max = view === "timeline" ? TIMELINE_GATHER : RAW_GATHER;
    for (let want = Math.min(PAGE_FIRST_GATHER, max); ; want = Math.min(want * 4, max)) {
      const recs = await recordsAfter(detail, after, want + 1, this.loadRecords);
      const head = recs.slice(0, want).map((r): PageRecord => ({ key: r.key, at: r.pos.t, rec: r.rec, cursor: () => encodePosCursor(r.pos) }));
      const page = recordsPage(view, summary.tool, id, head, recs.length > want, cap);
      const returned = page.view === "timeline" ? page.entries.length : page.view === "raw" ? page.records.length : 0;
      if (returned < head.length || recs.length <= want || want >= max) return page;
    }
  }

  /** Scans app logs and traces, newest hour first within the search window cap, for one trace id. */
  private async findTrace(traceId: string): Promise<Loaded[]> {
    const now = this.deps.clock.now().getTime();
    const w = { from: now - searchWindowDays(this.deps.config, false) * DAY, to: now };
    const keys = await this.keysInWindow(await this.appSignalPrefixes(undefined, undefined, ["logs", "traces"]), w);
    const byHour = new Map<string, string[]>();
    for (const k of keys) {
      const h = parseRawKey(k)?.hour ?? "";
      byHour.set(h, [...(byHour.get(h) ?? []), k]);
    }
    const hours = [...byHour.keys()].toSorted().toReversed();
    const hit = new Map<string, Loaded>();
    const scanHour = async (h: string): Promise<void> => {
      for (const k of byHour.get(h) ?? []) {
        if (hit.has(k)) continue;
        const obj = await this.load(k);
        if (obj?.records.some((r) => r.traceId === traceId) === true) hit.set(k, obj);
      }
    };
    for (const h of hours) {
      await scanHour(h);
      if (hit.size === 0) continue;
      // The trace's hour and its neighbours (a trace can straddle an hour boundary).
      const t = hourStartMs(h);
      await scanHour(hourPartition(new Date(t - HOUR)));
      await scanHour(hourPartition(new Date(t + HOUR)));
      break;
    }
    return [...hit.values()].toSorted((a, b) => (a.key < b.key ? -1 : 1));
  }

  private async getTrace(traceId: string, view: "summary" | "timeline" | "raw", offset: number, cap: number): Promise<TelemetryGetOutput> {
    const objs = await this.findTrace(traceId);
    if (objs.length === 0) throw new NotFoundError(`no app trace ${traceId} in the last ${searchWindowDays(this.deps.config, false)} days`);
    const recs = objs.flatMap((o) => o.records.filter((r) => r.traceId === traceId).map((r, i) => ({ obj: o, rec: r, at: recordTime(r, o.parsed), i })));
    recs.sort((a, b) => a.at - b.at || (a.obj.key < b.obj.key ? -1 : a.obj.key > b.obj.key ? 1 : 0) || a.i - b.i);
    const sourceKeys = objs.map((o) => o.key);
    if (view === "summary") {
      const canonical = recs.flatMap(({ obj, rec }) => {
        const c = canonicalItem(rec, obj.key, obj.parsed);
        return c === null ? [] : [c];
      });
      const spans = recs.flatMap(({ obj, rec }) => {
        const s = spanSummary(rec, obj.parsed);
        return s === null ? [] : [s];
      });
      const build = (kept: SpanSummary[]) => ({ view: "summary" as const, kind: "app" as const, session: null, canonical, spans: kept, source_keys: sourceKeys });
      return fitPrefix(spans.map((s) => shrinkStrings(s, ATTR_VALUE_MAX * 5)), cap, build);
    }
    if (view === "timeline") {
      return fitPage(recs.map(({ obj, rec }) => appTimelineEntry(rec, obj.key, obj.parsed)), offset, Number.MAX_SAFE_INTEGER, cap, (page, next) => ({ view: "timeline" as const, kind: "app" as const, id: traceId, entries: page, next_cursor: next }));
    }
    const records = recs.map(({ obj, rec }) => ({ source_key: obj.key, signal: rec.signal, resource: rec.resource, record: rec.raw }));
    return fitPage(records, offset, Number.MAX_SAFE_INTEGER, cap, (page, next) => ({ view: "raw" as const, kind: "app" as const, id: traceId, records: page, next_cursor: next }));
  }

  // ---------------------------------------------------------------- telemetry_search

  /**
   * `telemetry_search`. Kind app always scans the archive. Kind agent follows
   * `read_path.backend.telemetry_search`, except that a cursor is served by the backend that issued it
   * (search-cursor.ts). The window is capped by `searchWindowDays` for the backend in effect, and
   * pinned before dispatch, so both backends of a shadow run search the same window.
   */
  async search(raw: TelemetrySearchInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TelemetrySearchOutput> {
    const input = TelemetrySearchInputSchema.parse(raw);
    const b = this.deps.backends;
    const cursor = input.cursor === undefined ? null : decodeSearchCursor(input.cursor);
    if (input.kind !== "agent" || b === undefined) {
      if (cursor?.backend === "clickhouse") throw foreignCursor("clickhouse", "does not serve this search");
      return this.indexSearch(input, capBytes, searchWindowDays(this.deps.config, false), false);
    }
    const tool = "telemetry_search";
    if (cursor !== null) {
      // The cursor pins its window; neither backend can continue the other's.
      return b.router.runOn(
        tool,
        cursor.backend,
        input,
        (i) => this.indexSearch(i, capBytes, searchWindowDays(this.deps.config, false), false),
        (i, signal) => b.clickhouse.search(i, capBytes, signal),
        chSearchUnavailable,
      );
    }
    const days = searchWindowDays(this.deps.config, b.router.backendOf(tool) === "clickhouse");
    const { w, capped } = this.searchWindow(input, days);
    const pinned = { ...input, from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() };
    return b.router.run(
      tool,
      pinned,
      (i) => this.indexSearch(i, capBytes, days, capped),
      (i, signal) => b.clickhouse.search(i, capBytes, signal, { capped }),
    );
  }

  /** The input's window, cut to its last `days` days when longer. */
  private searchWindow(input: { from?: string | undefined; to?: string | undefined }, days: number): { w: Window; capped: boolean } {
    const w = this.window(input);
    const maxSpan = days * DAY;
    return w.to - w.from > maxSpan ? { w: { from: w.to - maxSpan, to: w.to }, capped: true } : { w, capped: false };
  }

  /** The index backend: raw objects newest hour first, at most SEARCH_MAX_OBJECTS a call. `cappedBefore`: the caller cut the window. */
  private async indexSearch(input: z.output<typeof TelemetrySearchInputSchema>, capBytes: number, days: number, cappedBefore: boolean): Promise<TelemetrySearchOutput> {
    const cursor = input.cursor === undefined ? null : decodeSearchCursor(input.cursor);
    if (cursor?.backend === "clickhouse") throw foreignCursor("clickhouse", "is not answering now");
    const resume = cursor?.pos ?? null;
    const cut = this.searchWindow(input, days);
    const windowCapped = cut.capped || cappedBefore;
    // A cursor pins the window it was issued for, so `to` defaulting to now cannot shift pages.
    const w = resume === null ? cut.w : { from: resume.f, to: resume.t };
    const prefixes =
      input.kind === "agent"
        ? (input.tool === undefined ? AGENT_TOOLS : [input.tool]).flatMap((t) => [agentSignalPrefix(t, "logs"), agentSignalPrefix(t, "traces")])
        : await this.appSignalPrefixes(input.worktree, input.service, ["logs", "traces"]);
    const keys = await this.keysInWindow(prefixes, w);
    const startIdx = resume === null ? 0 : keys.findIndex((k) => compareSearchKeys(k, resume.k) >= 0);
    const needle = input.query?.toLowerCase();
    const found: { match: SearchMatch; pos: IndexSearchPos }[] = [];
    let scanned = 0;
    let stoppedAt: IndexSearchPos | null = null;
    for (let ki = startIdx < 0 ? keys.length : startIdx; ki < keys.length; ki++) {
      const key = keys[ki] ?? "";
      if (found.length > input.limit) break;
      if (scanned >= SEARCH_MAX_OBJECTS) {
        stoppedAt = { f: w.from, t: w.to, k: key, i: 0 };
        break;
      }
      const obj = await this.load(key);
      scanned += 1;
      if (obj === null) continue;
      const k = obj.parsed;
      const origin: MatchOrigin = k.kind === "agent" ? { kind: "agent", tool: k.tool, sourceKey: key } : { kind: "app", worktree: k.worktree, service: k.service, sourceKey: key };
      const first = resume !== null && key === resume.k ? resume.i : 0;
      for (let ri = first; ri < obj.records.length && found.length <= input.limit; ri++) {
        const rec = obj.records[ri];
        if (rec === undefined) continue;
        const at = recordTime(rec, obj.parsed);
        if (at < w.from || at > w.to) continue;
        if (input.kind === "agent" && input.worktree !== undefined && strAttr(rec, RESOURCE_ATTRS.worktree) !== input.worktree) continue;
        if (input.kind === "agent" && input.service !== undefined && strAttr(rec, RESOURCE_ATTRS.serviceName) !== input.service) continue;
        const m = matchRecord(rec, needle, input.attributes);
        if (m === null) continue;
        found.push({ match: searchMatch(rec, at, m, origin, input), pos: { f: w.from, t: w.to, k: key, i: ri + 1 } });
      }
    }
    const head = found.slice(0, input.limit);
    return fitHead(head, capBytes, (page, consumed) => {
      const last = head[consumed - 1];
      const next = consumed < found.length && last !== undefined ? encodeIndexCursor(last.pos) : stoppedAt === null ? null : encodeIndexCursor(stoppedAt);
      return {
        matches: page.map((p) => p.match),
        scanned_objects: scanned,
        next_cursor: next,
        scan_capped: stoppedAt !== null,
        window_capped: windowCapped,
        from: new Date(w.from).toISOString(),
        to: new Date(w.to).toISOString(),
        truncated: next !== null || windowCapped,
      };
    });
  }

  // ---------------------------------------------------------------- token_spend

  async spend(raw: TokenSpendInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<TokenSpendOutput> {
    const input = TokenSpendInputSchema.parse(raw);
    const b = this.deps.backends;
    if (b === undefined) return this.indexSpend(input, capBytes);
    return b.router.run("token_spend", this.pinned(input), (i) => this.indexSpend(i, capBytes), (i, signal) => b.clickhouse.spend(i, capBytes, signal));
  }

  private async indexSpend(raw: TokenSpendInput, capBytes: number): Promise<TokenSpendOutput> {
    const input = TokenSpendInputSchema.parse(raw);
    const w = this.window(input);
    const groups = new SpendGroups(input.group_by);
    const sourceKeys = new Set<string>();
    // Rows carry the session's location, so the filters and groups are per session.
    const rollup = async (day: string) => {
      const key = spendRollupKey(new Date(`${day}T00:00:00Z`));
      const r = await getIndexJson(this.deps.store, key, SpendRollupSchema, SPEND_ROLLUP_VERSION);
      if (r !== null) sourceKeys.add(key);
      return (r?.rows ?? []).filter(
        (row) =>
          (input.tool === undefined || row.tool === input.tool) &&
          (input.worktree === undefined || row.worktree === input.worktree) &&
          repoMatches(input.repo, row.repo),
      );
    };
    const { full, partial } = spendDays(w);
    // Whole UTC days inside the window come from the daily rollups.
    for (const day of full) {
      for (const row of await rollup(day)) groups.add(row.tool, row.session_id, row.model, row, day, pickTotals(row), row.cost_source);
    }
    // The partial days at either end come from the session details, cut exactly at the window.
    for (const range of partial) {
      const sessions = new Map<string, { tool: AgentTool; session_id: string; where: SpendWhere }>();
      for (const day of daysBetween(new Date(range.from), new Date(range.to))) {
        for (const row of await rollup(day)) sessions.set(`${row.tool}/${row.session_id}`, { tool: row.tool, session_id: row.session_id, where: row });
      }
      for (const [, s] of [...sessions].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
        const { hours } = await this.windowAgg(s.tool, s.session_id, range);
        sourceKeys.add(sessionDetailKey(s.tool, s.session_id));
        for (const [hk, agg] of hours) {
          for (const [model, totals] of Object.entries(agg.by_model)) {
            groups.add(s.tool, s.session_id, model, s.where, hk.slice(0, 10), totals, agg.cost_source[model] ?? "unknown");
          }
        }
      }
    }
    return groups.output(w, sourceKeys, capBytes);
  }

  // ---------------------------------------------------------------- agent_insights

  async insights(raw: AgentInsightsInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<AgentInsightsOutput> {
    const input = AgentInsightsInputSchema.parse(raw);
    const b = this.deps.backends;
    const sections = splitSections(input.sections);
    // ClickHouse-only sections (M9): ClickHouse answers the whole call, whatever the part flags.
    if (sections.ch.length > 0) {
      const unavailable = (why: string): BadRequestError =>
        new BadRequestError(`sections ${sections.ch.join(", ")} are answered by ClickHouse only (${why}); enable ClickHouse (clickhouse.enabled in config.json, then devstation up) or ask without them`);
      if (b === undefined) throw unavailable("no ClickHouse backend in this server");
      return b.router.runClickHouse(insightParts(sections.index), this.pinned(input), (i, signal) => b.clickhouse.insights(i, capBytes, signal), unavailable);
    }
    if (b === undefined) return this.indexInsights(input, capBytes);
    return b.router.runParts(
      insightParts(sections.index),
      this.pinned(input),
      (i) => this.indexInsights(i, capBytes),
      (i, signal) => b.clickhouse.insights(i, capBytes, signal),
    );
  }

  private async indexInsights(raw: AgentInsightsInput, capBytes: number): Promise<AgentInsightsOutput> {
    const input = AgentInsightsInputSchema.parse(raw);
    const w = this.window(input);
    const located = (await this.summariesOverlapping(w, input.tool === undefined ? AGENT_TOOLS : [input.tool])).filter(
      ({ summary: s }) =>
        (input.worktree === undefined || s.worktree === input.worktree) &&
        repoMatches(input.repo, s.repo) &&
        (input.session === undefined || s.session_id === input.session),
    );
    const groups = new Map<string, { agg: SessionAgg; sessions: Set<string> }>();
    const overall = emptyAgg();
    const sessions = new Set<string>();
    const turnCosts: number[] = [];
    for (const { summary: s } of located.toSorted((a, b) => (a.key < b.key ? -1 : 1))) {
      const { detail, hours } = await this.windowAgg(s.tool, s.session_id, w);
      if (hours.size === 0) continue;
      const sk = `${s.tool}/${s.session_id}`;
      sessions.add(sk);
      const tokens = turnTokens(detail.turns);
      for (const [turnId, t] of Object.entries(detail.turns)) {
        if (turnId !== NONE && t.first_at >= w.from && t.first_at <= w.to) turnCosts.push(tokens.get(turnId)?.totals.cost_usd ?? t.totals.cost_usd);
      }
      for (const [hk, agg] of hours) {
        const key =
          input.group_by === "session" ? s.session_id
          : input.group_by === "tool" ? s.tool
          : input.group_by === "worktree" ? (s.worktree ?? NONE)
          : input.group_by === "repo" ? (s.repo ?? NONE)
          : hk.slice(0, 10);
        const g = groups.get(key) ?? { agg: emptyAgg(), sessions: new Set<string>() };
        mergeInto(g.agg, agg);
        g.sessions.add(sk);
        groups.set(key, g);
        mergeInto(overall, agg);
      }
    }
    return insightsAnswer(
      { group_by: input.group_by, from: w.from, to: w.to, groups, overall, sessions: sessions.size, turnCosts },
      { sections: splitSections(input.sections).index, row_insights: input.row_insights, limit: input.limit, offset: decodeCursor(input.cursor) },
      capBytes,
    );
  }

  /**
   * `agent_outcomes`: PRs linked from sessions, with attributed cost and GitHub's outcome (outcomes-query.ts),
   * from the index or ClickHouse as `read_path.backend.agent_outcomes` says. The window (default 7 days)
   * is pinned before dispatch; a shadow difference is unsettled while a session behind the answer was
   * seen within SETTLE_MS (turn costs are whole turns over the linked sessions' lives).
   */
  async outcomes(raw: AgentOutcomesInput, capBytes = this.deps.config.mcp.response_cap_bytes): Promise<AgentOutcomesOutput> {
    const input = AgentOutcomesInputSchema.parse(raw);
    const b = this.deps.backends;
    if (b === undefined) return this.indexOutcomes(input, capBytes);
    const to = input.to === undefined ? this.deps.clock.now().getTime() : Date.parse(input.to);
    const from = input.from === undefined ? to - OUTCOMES_DEFAULT_WINDOW_DAYS * DAY : Date.parse(input.from);
    const pinned = { ...input, from: new Date(from).toISOString(), to: new Date(to).toISOString() };
    return b.router.run("agent_outcomes", pinned, (i) => this.indexOutcomes(i, capBytes), (i, signal) => b.clickhouse.outcomes(i, capBytes, signal), {
      latest: (i) => this.outcomesLatest(i),
    });
  }

  /** The newest record (index `last_seen_at`) of the sessions an outcomes answer reads: linked ones and those overlapping its window. */
  async outcomesLatest(input: AgentOutcomesInput): Promise<number | null> {
    const tools = input.tool === undefined ? AGENT_TOOLS : [input.tool];
    const w = this.window(input);
    const linked = new Set((await indexOutcomeSources(this.outcomeDeps()).links(tools)).map((d) => `${d.tool}/${d.session_id}`));
    let latest: number | null = null;
    for (const { summary: s } of await this.summariesOverlapping({ from: 0, to: Number.MAX_SAFE_INTEGER }, tools)) {
      const seen = Date.parse(s.last_seen_at);
      const overlaps = Date.parse(s.started_at) <= w.to && seen >= w.from;
      if ((overlaps || linked.has(`${s.tool}/${s.session_id}`)) && (latest === null || seen > latest)) latest = seen;
    }
    return latest;
  }

  private outcomeDeps(): Parameters<typeof indexOutcomeSources>[0] {
    return {
      store: this.deps.store,
      now: () => this.deps.clock.now().getTime(),
      detail: (tool, id) => getIndexJson(this.deps.store, sessionDetailKey(tool, id), SessionDetailSchema, INDEX_FORMAT_VERSION),
      sessionsOverlapping: async (from, to, tools) =>
        (await this.summariesOverlapping({ from, to }, tools)).map(({ summary: s }) => ({ tool: s.tool, session_id: s.session_id, repo: s.repo })),
    };
  }

  private async indexOutcomes(raw: AgentOutcomesInput, capBytes: number): Promise<AgentOutcomesOutput> {
    return agentOutcomes(raw, indexOutcomeSources(this.outcomeDeps()), capBytes);
  }
}
