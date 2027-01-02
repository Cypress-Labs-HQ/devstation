/**
 * `agent_insights`' answer from its aggregates: the rows (one per group key), the overall block, the
 * turn-cost percentiles, the sections and the paging under the cap. Both backends call it (the index
 * over its hour aggregates, `queries.ts`; ClickHouse over aggregates summed in SQL, `ch-insights.ts`),
 * so everything after the aggregation is one definition.
 */
import {
  DEFAULT_INSIGHT_SECTIONS,
  insightsBackendTool,
  isChInsightSection,
  type AgentInsightSection,
  type AgentInsightsOutput,
  type BackendTool,
  type ChInsightSection,
  type InsightSection,
  type InsightsRow,
  type OverallInsights,
  type SessionAgg,
} from "@devstation/contracts";
import { aggTotals, cacheHitRate, costByCategory, errorTotal, histQuantile, toInsights, toolFailureRate } from "./agg.ts";
import { encodeCursor, fitHead, jsonBytes } from "./cap.ts";
import { leanInsights, pickSections } from "./session-views.ts";

/**
 * A call's sections split into the index's (M8's, undefined for the default) and the ClickHouse-only
 * ones (M9). Only ClickHouse-only sections asked: the index's are none (core alone), not the default.
 */
export function splitSections(sections: readonly AgentInsightSection[] | undefined): { index: InsightSection[] | undefined; ch: ChInsightSection[] } {
  if (sections === undefined) return { index: undefined, ch: [] };
  const ch = [...new Set(sections.filter(isChInsightSection))];
  return { index: sections.filter((x): x is InsightSection => !isChInsightSection(x)), ch };
}

/** Overall insights with their lists emptied (the index's sections' and the ClickHouse-only ones'), for tight caps. */
export function leanOverall(i: OverallInsights): OverallInsights {
  return {
    ...i,
    ...leanInsights(i),
    ...(i.subagent_runs === undefined ? {} : { subagent_runs: [] }),
    ...(i.rejections === undefined ? {} : { rejections: [] }),
    ...(i.context_overhead === undefined ? {} : { context_overhead: { ...i.context_overhead, by_day: [] } }),
  };
}

/** The backend parts a call needs (`read_path.backend.agent_insights.<part>`): core and its sections. */
export function insightParts(sections: readonly InsightSection[] | undefined): BackendTool[] {
  return [insightsBackendTool("core"), ...[...new Set(sections ?? DEFAULT_INSIGHT_SECTIONS)].map(insightsBackendTool)];
}

export interface InsightsGroup {
  agg: SessionAgg;
  /** `<tool>/<session id>` of the sessions with records in the group. */
  sessions: ReadonlySet<string>;
}

export interface InsightsAggregates {
  group_by: AgentInsightsOutput["group_by"];
  /** The window, epoch ms. */
  from: number;
  to: number;
  groups: ReadonlyMap<string, InsightsGroup>;
  overall: SessionAgg;
  /** Sessions with records in the window (after the filters). */
  sessions: number;
  /** Cost of each turn (whole turn) that started in the window, in any order. */
  turnCosts: readonly number[];
  /** The ClickHouse-only sections asked for (M9), added to the overall insights. */
  extra?: Pick<OverallInsights, ChInsightSection> | undefined;
}

export interface InsightsShape {
  sections?: readonly InsightSection[] | undefined;
  row_insights: boolean;
  limit: number;
  /** Row offset (the decoded cursor). */
  offset: number;
}

/** The answer of `agent_insights` for these aggregates (sorted rows, one page under `capBytes`). */
export function insightsAnswer(a: InsightsAggregates, shape: InsightsShape, capBytes: number): AgentInsightsOutput {
  const rows: InsightsRow[] = [...a.groups.entries()]
    .map(([key, g]) => {
      const totals = aggTotals(g.agg);
      const cat = costByCategory(g.agg);
      return {
        key,
        sessions: g.sessions.size,
        prompts: g.agg.prompts,
        tool_calls: g.agg.tool_calls,
        error_count: errorTotal(g.agg.errors),
        totals,
        cost_main_usd: cat.main.cost_usd,
        cost_subagent_usd: cat.subagent.cost_usd,
        cost_side_usd: cat.side.cost_usd,
        cache_hit_rate: cacheHitRate(totals),
        ttft_p50_ms: histQuantile(g.agg.ttft_ms, 0.5),
        ttft_p90_ms: histQuantile(g.agg.ttft_ms, 0.9),
        tool_failure_rate: toolFailureRate(g.agg),
        tool_rejections: g.agg.errors.tool_rejected,
        compactions: g.agg.compactions.count,
        ...(shape.row_insights ? { insights: pickSections(toInsights(g.agg), shape.sections) } : {}),
      };
    })
    .toSorted((x, y) => y.totals.cost_usd - x.totals.cost_usd || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  const sortedCosts = a.turnCosts.toSorted((x, y) => x - y);
  const quantile = (q: number): number | null => (sortedCosts.length === 0 ? null : (sortedCosts[Math.max(0, Math.ceil(q * sortedCosts.length) - 1)] ?? null));
  const base = {
    group_by: a.group_by,
    from: new Date(a.from).toISOString(),
    to: new Date(a.to).toISOString(),
    overall: {
      sessions: a.sessions,
      prompts: a.overall.prompts,
      totals: aggTotals(a.overall),
      turns: { count: sortedCosts.length, cost_p50_usd: quantile(0.5), cost_p90_usd: quantile(0.9), cost_max_usd: sortedCosts.at(-1) ?? null },
      insights: { ...pickSections(toInsights(a.overall), shape.sections), ...a.extra },
    },
  };
  const start = Math.min(shape.offset, rows.length);
  const slice = rows.slice(start, start + shape.limit);
  const page = (b: typeof base, items: InsightsRow[] = slice) =>
    fitHead(items, capBytes, (p, consumed) => ({
      ...b,
      rows: p,
      next_cursor: start + consumed < rows.length ? encodeCursor(start + Math.max(consumed, 1)) : null,
    }));
  // The overall lists give way when they would crowd out the rows; then the rows' own lists.
  const full = page(base);
  if (full.rows.length === slice.length && jsonBytes(full) <= capBytes) return full;
  const leanBase = { ...base, overall: { ...base.overall, insights: leanOverall(base.overall.insights) } };
  const lean = page(leanBase);
  const best = jsonBytes(full) <= capBytes && full.rows.length >= lean.rows.length ? full : lean;
  if (!shape.row_insights || (best.rows.length > 0 && jsonBytes(best) <= capBytes)) return best;
  return page(leanBase, slice.map((r) => (r.insights === undefined ? r : { ...r, insights: leanInsights(r.insights) })));
}
