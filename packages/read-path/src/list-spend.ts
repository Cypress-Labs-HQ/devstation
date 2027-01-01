/**
 * The backend-independent halves of `telemetry_list` (agent) and `token_spend`: filtering, order,
 * paging, grouping and the cap. The index (`queries.ts`) and ClickHouse (`ch-queries.ts`) only
 * gather sessions and token totals; both hand them to these functions, so their outputs can only
 * differ where the gathered data does (docs/plans/clickhouse.md section 3, the parity harness).
 */
import {
  repoMatches,
  zeroTotals,
  type AgentTool,
  type RepoFilter,
  type SessionListItem,
  type TelemetryListOutput,
  type TokenSpendOutput,
  type TokenTotals,
} from "@devstation/contracts";
import { NONE } from "./agg.ts";
import { encodeCursor, fitHead, fitPrefix, jsonBytes } from "./cap.ts";
import { addTotals, combineCostSource, pickTotals, type CostSource } from "./totals.ts";

// ---------------------------------------------------------------- telemetry_list (agent)

/** What the agent list filters and sorts on: a session summary's fields. */
export interface ListedSession {
  tool: AgentTool;
  session_id: string;
  worktree: string | null;
  repo: string | null;
  service_name: string;
  error_count: number;
  last_seen_at: string;
}

export interface AgentListFilter {
  worktree?: string | undefined;
  repo?: RepoFilter | undefined;
  service?: string | undefined;
  status?: "ok" | "error" | undefined;
}

/** The sessions a filter keeps (the tool filter and the window are the gatherer's). */
export function listFilter(f: AgentListFilter): (s: ListedSession) => boolean {
  return (s) => {
    if (f.worktree !== undefined && s.worktree !== f.worktree) return false;
    if (!repoMatches(f.repo, s.repo)) return false;
    if (f.service !== undefined && s.service_name !== f.service) return false;
    if (f.status === "error" && s.error_count === 0) return false;
    if (f.status === "ok" && s.error_count > 0) return false;
    return true;
  };
}

/** Newest activity first, then session id. */
export function compareListed(x: ListedSession, y: ListedSession): number {
  return x.last_seen_at === y.last_seen_at ? (x.session_id < y.session_id ? -1 : 1) : x.last_seen_at < y.last_seen_at ? 1 : -1;
}

/**
 * One page of the agent list: `found` filtered and sorted, from `offset`, at most `limit` items,
 * cut to fit `capBytes`; `item` builds the items of the page only.
 */
export async function agentListPage<T>(
  found: readonly T[],
  listed: (t: T) => ListedSession,
  f: AgentListFilter,
  offset: number,
  limit: number,
  capBytes: number,
  item: (t: T) => Promise<SessionListItem>,
): Promise<TelemetryListOutput> {
  const keep = listFilter(f);
  const sorted = found.filter((t) => keep(listed(t))).toSorted((a, b) => compareListed(listed(a), listed(b)));
  const start = Math.min(offset, sorted.length);
  const items: SessionListItem[] = [];
  for (const t of sorted.slice(start, start + limit)) items.push(await item(t));
  return fitHead(items, capBytes, (page, consumed) => ({
    kind: "agent" as const,
    items: page,
    next_cursor: start + consumed < sorted.length ? encodeCursor(start + Math.max(consumed, 1)) : null,
  }));
}

// ---------------------------------------------------------------- token_spend

export type SpendGroupBy = TokenSpendOutput["group_by"];

/** A session's location as its spend rows carry it. */
export interface SpendWhere {
  worktree: string | null;
  repo: string | null;
}

interface Group {
  totals: TokenTotals;
  sessions: Set<string>;
  source: CostSource | null;
}

/** Token totals grouped by `group_by`; the order rows arrive in does not matter (exact cost grid, sets). */
export class SpendGroups {
  private readonly groups = new Map<string, Group>();
  private readonly groupBy: SpendGroupBy;

  constructor(groupBy: SpendGroupBy) {
    this.groupBy = groupBy;
  }

  /** Adds the totals of one session × model × day (`day` is `YYYY-MM-DD`). */
  add(tool: AgentTool, sessionId: string, model: string, where: SpendWhere, day: string, t: TokenTotals, source: CostSource): void {
    const g = this.groupBy;
    const key =
      g === "session" ? sessionId
      : g === "tool" ? tool
      : g === "model" ? model
      : g === "worktree" ? (where.worktree ?? NONE)
      : g === "repo" ? (where.repo ?? NONE)
      : day;
    const prev = this.groups.get(key) ?? { totals: zeroTotals(), sessions: new Set<string>(), source: null };
    prev.totals = addTotals(prev.totals, t);
    prev.sessions.add(`${tool}/${sessionId}`);
    prev.source = combineCostSource(prev.source, source);
    this.groups.set(key, prev);
  }

  /** The output: rows by key, totals, the sorted source keys; past `capBytes`, the smallest groups fold. */
  output(w: { from: number; to: number }, sourceKeys: Iterable<string>, capBytes: number): TokenSpendOutput {
    const rows = [...this.groups.entries()]
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, g]) => ({ ...g.totals, key, sessions: g.sessions.size, cost_source: g.source ?? ("unknown" as const) }));
    const totals = rows.reduce<TokenTotals>((t, r) => addTotals(t, pickTotals(r)), zeroTotals());
    const out: TokenSpendOutput = {
      group_by: this.groupBy,
      from: new Date(w.from).toISOString(),
      to: new Date(w.to).toISOString(),
      rows,
      totals,
      source_keys: [...new Set(sourceKeys)].toSorted(),
    };
    return jsonBytes(out) <= capBytes ? out : foldSpendTail(out, capBytes);
  }
}

/** No cursor exists for token_spend: past the cap, the smallest groups fold into one `(other)` row. */
export function foldSpendTail(out: TokenSpendOutput, cap: number): TokenSpendOutput {
  const bySize = out.rows.toSorted((a, b) => b.cost_usd - a.cost_usd || b.requests - a.requests);
  const build = (keep: number): TokenSpendOutput => {
    const head = bySize.slice(0, keep);
    const tail = bySize.slice(keep);
    const other = tail.reduce(
      (acc, r) => ({ totals: addTotals(acc.totals, pickTotals(r)), sessions: acc.sessions + r.sessions, source: combineCostSource(acc.source, r.cost_source) }),
      { totals: zeroTotals(), sessions: 0, source: null as CostSource | null },
    );
    const rows = tail.length === 0 ? head : [...head, { ...other.totals, key: "(other)", sessions: other.sessions, cost_source: other.source ?? ("unknown" as const) }];
    return { ...out, rows, source_keys: out.source_keys };
  };
  let lo = 0;
  let hi = bySize.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (jsonBytes(build(mid)) <= cap) lo = mid;
    else hi = mid - 1;
  }
  const folded = build(lo);
  return jsonBytes(folded) <= cap ? folded : fitPrefix(folded.source_keys, cap, (kept) => ({ ...folded, source_keys: kept }));
}

/** The UTC days of the window the index reads whole from its daily rollups, and the partial ranges at either end. */
export function spendDays(w: { from: number; to: number }): { full: string[]; partial: { from: number; to: number }[] } {
  const DAY = 86_400_000;
  const dayStart = (ms: number): number => Math.floor(ms / DAY) * DAY;
  const firstFull = dayStart(w.from) === w.from ? w.from : dayStart(w.from) + DAY;
  const full: string[] = [];
  let fullEnd = firstFull;
  while (fullEnd + DAY - 1 <= w.to) {
    full.push(new Date(fullEnd).toISOString().slice(0, 10));
    fullEnd += DAY;
  }
  const partial = (fullEnd === firstFull ? [w] : [{ from: w.from, to: firstFull - 1 }, { from: fullEnd, to: w.to }]).filter((r) => r.from <= r.to);
  return { full, partial };
}
