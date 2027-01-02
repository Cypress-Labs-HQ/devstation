/**
 * The ClickHouse backends of `telemetry_list` (kind agent) and `token_spend` (M5), of `telemetry_get`
 * kind agent (M6, `ch-session.ts`), of `telemetry_search` kind agent (M7, `ch-search.ts`), of
 * `agent_insights` (M8, `ch-insights.ts`) and of `agent_outcomes` (M9, `ch-outcomes.ts`). The first
 * two gather sessions and token sums with the SQL of `ch-sql.ts`, then page, group and cap with the index's own
 * code (`list-spend.ts`), so their outputs are byte-compatible with the index's.
 *
 * `source_keys` name the index objects the index answer would have read (summary, detail and rollup
 * keys, all derivable from the rows), so shadow mode compares them exactly too; they go when the index
 * is retired (M10).
 */
import {
  AGENT_TOOLS,
  LocationSourceSchema,
  repoMatches,
  TelemetryListInputSchema,
  TokenSpendInputSchema,
  sessionDetailKey,
  sessionSummaryKey,
  spendRollupKey,
  type AgentTool,
  type Clock,
  type DevstationConfig,
  type SessionListItem,
  type TelemetryGetInput,
  type TelemetryGetOutput,
  type TelemetryListInput,
  type TelemetryListOutput,
  type TelemetrySearchInput,
  type TelemetrySearchOutput,
  type TokenSpendInput,
  type TokenSpendOutput,
  type TokenTotals,
  type AgentInsightsInput,
  type AgentInsightsOutput,
  type AgentOutcomesInput,
  type AgentOutcomesOutput,
} from "@devstation/contracts";
import { decodeCursor } from "./cap.ts";
import type { ChReader } from "./ch-read.ts";
import { ChSessions } from "./ch-session.ts";
import { chInsights } from "./ch-insights.ts";
import { chOutcomes } from "./ch-outcomes.ts";
import { chSearch, type ChSearchOptions } from "./ch-search.ts";
import { listSql, rollupDaysSql, spendSql } from "./ch-sql.ts";
import { daysBetween } from "./index-core.ts";
import { SpendGroups, agentListPage, spendDays, type ListedSession } from "./list-spend.ts";
import type { CostSource } from "./totals.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;
/** `YYYY-MM-DD` -> days since the epoch (ClickHouse's day number of the same date). */
const dayNo = (day: string): number => Date.parse(`${day}T00:00:00Z`) / DAY;

export interface ChQueryDeps {
  reader: ChReader;
  clock: Clock;
  config: DevstationConfig;
}

type Row = Record<string, unknown>;

const n = (v: unknown): number => {
  const x = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(x)) throw new Error(`ClickHouse returned a non-number: ${String(v).slice(0, 40)}`);
  return x;
};
const s = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return v === null || v === undefined ? "" : JSON.stringify(v);
};
const orNull = (v: unknown): string | null => (s(v) === "" ? null : s(v));
const toolOf = (v: unknown): AgentTool => {
  const t = AGENT_TOOLS.find((x) => x === v);
  if (t === undefined) throw new Error(`ClickHouse returned an unknown tool: ${s(v).slice(0, 40)}`);
  return t;
};

/** Token totals of a row's sum columns under prefix `p`; cost from nano-dollars (the index's 1e-9 grid). */
function totalsOf(r: Row, p: string): TokenTotals {
  return {
    requests: n(r[`${p}req`]),
    input_tokens: n(r[`${p}in`]),
    output_tokens: n(r[`${p}out`]),
    cache_read_tokens: n(r[`${p}cr`]),
    cache_write_tokens: n(r[`${p}cw`]),
    reasoning_tokens: n(r[`${p}rs`]),
    tool_tokens: n(r[`${p}tt`]),
    cost_usd: n(r[`${p}nanos`]) / 1e9,
  };
}

/** Model names in the order `Object.keys` gives the index's sorted `by_model` record. */
function modelOrder(models: unknown): string[] {
  const list = Array.isArray(models) ? models.map(s) : [];
  return Object.keys(Object.fromEntries(list.toSorted().map((m) => [m, true])));
}

const costSource = (v: unknown): CostSource => (v === "reported" || v === "computed" ? v : "unknown");

interface ChSession extends ListedSession {
  item: SessionListItem;
}

export class ChQueries {
  private readonly d: ChQueryDeps;
  private readonly sessions: ChSessions;

  constructor(d: ChQueryDeps) {
    this.d = d;
    this.sessions = new ChSessions({ reader: d.reader, clock: d.clock });
  }

  /** `telemetry_get` kind agent. Kind app is the index's alone. */
  get(input: TelemetryGetInput, capBytes = this.d.config.mcp.response_cap_bytes, signal?: AbortSignal): Promise<TelemetryGetOutput> {
    return this.sessions.get(input, capBytes, signal);
  }

  private window(input: { from?: string | undefined; to?: string | undefined }): { from: number; to: number } {
    const to = input.to === undefined ? this.d.clock.now().getTime() : Date.parse(input.to);
    const from = input.from === undefined ? to - this.d.config.mcp.default_window_hours * HOUR : Date.parse(input.from);
    return { from, to };
  }

  /** `telemetry_list` kind agent. Kind app is the index's alone (app telemetry is not in ClickHouse). */
  async list(raw: TelemetryListInput, capBytes = this.d.config.mcp.response_cap_bytes, signal?: AbortSignal): Promise<TelemetryListOutput> {
    const input = TelemetryListInputSchema.parse(raw);
    if (input.kind !== "agent") throw new Error("the ClickHouse backend of telemetry_list serves kind agent only");
    const w = this.window(input);
    const offset = decodeCursor(input.cursor);
    const tools = input.tool === undefined ? [...AGENT_TOOLS] : [input.tool];
    const rows = await this.d.reader.query(listSql(), { tools, from: w.from, to: w.to }, signal);
    const window = { from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() };
    const found = rows.map((r): ChSession => {
      const tool = toolOf(r.tool);
      const sessionId = s(r.session_id);
      const started = n(r.started);
      const last = n(r.last);
      const tagWorktree = orNull(r.tag_worktree);
      const tagRepo = orNull(r.tag_repo);
      const located = LocationSourceSchema.safeParse(r.loc_source);
      const worktree = tagWorktree ?? orNull(r.loc_worktree);
      const repo = tagRepo ?? orNull(r.loc_repo);
      const startedAt = new Date(started).toISOString();
      const lastSeenAt = new Date(last).toISOString();
      const item: SessionListItem = {
        session_id: sessionId,
        tool,
        worktree,
        repo,
        branch: orNull(r.loc_branch),
        location_source: tagWorktree !== null || tagRepo !== null ? "otel" : located.success ? located.data : null,
        started_at: startedAt,
        last_seen_at: lastSeenAt,
        duration_ms: Math.max(0, last - started),
        prompt_count: n(r.prompts),
        tool_call_count: n(r.calls),
        error_count: n(r.errors),
        models: modelOrder(r.models),
        totals: totalsOf(r, "l_"),
        window: { ...window, prompt_count: n(r.w_prompts), tool_call_count: n(r.w_calls), error_count: n(r.w_errors), totals: totalsOf(r, "w_") },
        source_keys: [sessionSummaryKey(new Date(started), tool, sessionId)],
      };
      return { tool, session_id: sessionId, worktree, repo, service_name: orNull(r.service) ?? tool, error_count: item.error_count, last_seen_at: lastSeenAt, item };
    });
    return agentListPage(found, (x) => x, input, offset, input.limit, capBytes, (x) => Promise.resolve(x.item));
  }

  /** `agent_insights` (ch-insights.ts). */
  insights(input: AgentInsightsInput, capBytes = this.d.config.mcp.response_cap_bytes, signal?: AbortSignal): Promise<AgentInsightsOutput> {
    return chInsights({ reader: this.d.reader, now: () => this.d.clock.now().getTime(), defaultWindowHours: this.d.config.mcp.default_window_hours }, input, capBytes, signal);
  }

  /** `agent_outcomes` (ch-outcomes.ts). */
  outcomes(input: AgentOutcomesInput, capBytes = this.d.config.mcp.response_cap_bytes, signal?: AbortSignal): Promise<AgentOutcomesOutput> {
    return chOutcomes({ reader: this.d.reader, now: () => this.d.clock.now().getTime() }, input, capBytes, signal);
  }

  /** `telemetry_search` kind agent (ch-search.ts). */
  search(raw: TelemetrySearchInput, capBytes = this.d.config.mcp.response_cap_bytes, signal?: AbortSignal, opts: ChSearchOptions = {}): Promise<TelemetrySearchOutput> {
    return chSearch({ reader: this.d.reader, now: () => this.d.clock.now().getTime(), config: this.d.config }, raw, capBytes, signal, opts);
  }

  async spend(raw: TokenSpendInput, capBytes = this.d.config.mcp.response_cap_bytes, signal?: AbortSignal): Promise<TokenSpendOutput> {
    const input = TokenSpendInputSchema.parse(raw);
    const w = this.window(input);
    const { full, partial } = spendDays(w);
    const partialDays = [...new Set(partial.flatMap((r) => daysBetween(new Date(r.from), new Date(r.to))))].map(dayNo);
    const tools = input.tool === undefined ? [...AGENT_TOOLS] : [input.tool];
    const [rows, rollupDays] = await Promise.all([
      this.d.reader.query(spendSql(), { tools, from: w.from, to: w.to, partial: partialDays }, signal),
      // The index names the rollup of every day it reads, whole or partial, when the rollup exists.
      this.d.reader.query(rollupDaysSql(), { days: [...full.map(dayNo), ...partialDays] }, signal),
    ]);
    const groups = new SpendGroups(input.group_by);
    const sourceKeys = new Set<string>(rollupDays.map((r) => spendRollupKey(new Date(n(r.day) * DAY))));
    const partialSet = new Set(partialDays);
    for (const r of rows) {
      const tool = toolOf(r.tool);
      const sessionId = s(r.session_id);
      const where = { worktree: orNull(r.tag_worktree) ?? orNull(r.loc_worktree), repo: orNull(r.tag_repo) ?? orNull(r.loc_repo) };
      if (input.worktree !== undefined && where.worktree !== input.worktree) continue;
      if (!repoMatches(input.repo, where.repo)) continue;
      const day = n(r.day);
      if (partialSet.has(day)) sourceKeys.add(sessionDetailKey(tool, sessionId));
      const t = totalsOf(r, "s_");
      if (t.requests === 0) continue;
      groups.add(tool, sessionId, s(r.model), where, new Date(day * DAY).toISOString().slice(0, 10), t, costSource(r.src));
    }
    return groups.output(w, sourceKeys, capBytes);
  }
}
