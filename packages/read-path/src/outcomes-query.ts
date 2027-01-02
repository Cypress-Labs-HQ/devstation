/**
 * `agent_outcomes` (STATUS.md "Outcomes"): PR rows with the cost attributed to them, from the outcome
 * checker's links and PR checks and the sessions' turns. Read-only. Both backends run this code over
 * their own sources (`OutcomeSources`): the index over the checker's objects and the session details
 * (`indexOutcomeSources`), ClickHouse over `session_links`, `pr_outcomes` and turns summed in SQL
 * (`ch-outcomes.ts`, M9).
 *
 * - Rows: PRs linked from a session (of the `tool` filter) whose links, opening, merge or close fall in
 *   the window. A row's cost is every turn attributed to the PR, over its whole life.
 * - `window`: the turns that started in the window, split into PR work, branch work without a PR, and
 *   unshipped work (after the session's last link, or in a session without links).
 */
import {
  AgentOutcomesInputSchema,
  DEFAULT_OUTCOME_FIELDS,
  OUTCOMES_DEFAULT_WINDOW_DAYS,
  OutcomeFieldSchema,
  OUTCOME_SESSIONS_PREFIX,
  PrOutcomeSchema,
  SessionLinksSchema,
  githubRepoMatches,
  prOutcomeKey,
  type AgentOutcomesInput,
  type AgentOutcomesOutput,
  type AgentTool,
  type OutcomeField,
  type OutcomeRow,
  type OutcomeRowOut,
  type PrOutcome,
  type SessionDetail,
  type SessionLinks,
  type StoreClient,
} from "@devstation/contracts";
import { attribute, attributionTurns, type AttrLink, type AttrTurn } from "./attribution.ts";
import { decodeCursor, encodeCursor, fitHead } from "./cap.ts";
import { getJson } from "./store-json.ts";
import { roundCost } from "./totals.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface OutcomeSources {
  now: () => number;
  /** The sessions of `tools` with at least one link, their links in time order. */
  links: (tools: readonly AgentTool[]) => Promise<SessionLinks[]>;
  /** The PR check the checker stored under a link's spelling (`prOutcomeKey(repo, number)`); null when there is none. */
  pr: (repo: string, number: number) => Promise<PrOutcome | null>;
  /** The session's turns as attribution units (`attributionTurns`); null when the session is unknown. */
  turns: (tool: AgentTool, sessionId: string) => Promise<AttrTurn[] | null>;
  /**
   * Sessions whose time span overlaps the window, with their repo. Only those with a turn that started
   * in the window count for the window split, so a backend may leave out the others.
   */
  sessionsOverlapping: (from: number, to: number, tools: readonly AgentTool[]) => Promise<{ tool: AgentTool; session_id: string; repo: string | null }[]>;
}

/** The index's sources: the outcome checker's objects and the session details. */
export function indexOutcomeSources(d: {
  store: StoreClient;
  now: () => number;
  /** The session's index detail; null when it is not indexed (or was purged). */
  detail: (tool: AgentTool, sessionId: string) => Promise<SessionDetail | null>;
  sessionsOverlapping: OutcomeSources["sessionsOverlapping"];
}): OutcomeSources {
  return {
    now: d.now,
    async links(tools) {
      const out: SessionLinks[] = [];
      for (const o of await d.store.list(OUTCOME_SESSIONS_PREFIX)) {
        const doc = await getJson(d.store, o.key, SessionLinksSchema).catch(() => null);
        if (doc !== null && tools.includes(doc.tool) && doc.links.length > 0) out.push(doc);
      }
      return out;
    },
    pr: (repo, n) => getJson(d.store, prOutcomeKey(repo, n), PrOutcomeSchema).catch(() => null),
    async turns(tool, id) {
      const detail = await d.detail(tool, id);
      return detail === null ? null : attributionTurns(detail);
    },
    sessionsOverlapping: d.sessionsOverlapping,
  };
}

interface PrAgg {
  repo: string;
  number: number;
  /** What the checker stored; null until it reached GitHub. */
  pr: PrOutcome | null;
  /** Every repo spelling its links used (the filter matches any). */
  linkRepos: Set<string>;
  sessions: Set<string>;
  cost: number;
  requests: number;
  turns: number;
  linkTimes: number[];
}

const PR_TARGET = "pr:";
const prTarget = (repo: string, n: number): string => `${PR_TARGET}${repo.toLowerCase()}#${n}`;

function hoursOpen(pr: PrOutcome, now: number): number {
  const end = pr.merged_at ?? pr.closed_at;
  const ms = (end === null ? now : Date.parse(end)) - Date.parse(pr.created_at);
  return Math.max(0, Math.round((ms / HOUR) * 100) / 100);
}

export async function agentOutcomes(raw: AgentOutcomesInput, src: OutcomeSources, capBytes: number): Promise<AgentOutcomesOutput> {
  const input = AgentOutcomesInputSchema.parse(raw);
  const now = src.now();
  const to = input.to === undefined ? now : Date.parse(input.to);
  const from = input.from === undefined ? to - OUTCOMES_DEFAULT_WINDOW_DAYS * DAY : Date.parse(input.from);
  const inWindow = (t: number): boolean => t >= from && t <= to;
  const tools: readonly AgentTool[] = input.tool === undefined ? ["claude-code", "codex"] : [input.tool];

  // ---- every session's links (names only)
  const linkDocs = new Map<string, SessionLinks>();
  for (const d of await src.links(tools)) if (tools.includes(d.tool) && d.links.length > 0) linkDocs.set(`${d.tool}/${d.session_id}`, d);

  // ---- one PR, one identity. A link's repo is the checkout's remote, which after a rename (or in another
  // case) differs from the PR URL's owner: `old/x#5` and `new/x#5` are one PR. The checker stores the
  // PR under each spelling with GitHub's own `repo`, so that names the PR.
  const prByLink = new Map<string, PrOutcome | null>();
  const prOf = async (repo: string, n: number): Promise<PrOutcome | null> => {
    const k = prOutcomeKey(repo, n);
    if (!prByLink.has(k)) prByLink.set(k, await src.pr(repo, n));
    return prByLink.get(k) ?? null;
  };
  const canonical = new Map<string, string>();
  for (const d of linkDocs.values()) {
    for (const l of d.links) {
      if (l.pr === null || l.repo === null) continue;
      const pr = await prOf(l.repo, l.pr);
      canonical.set(prTarget(l.repo, l.pr), prTarget(pr?.repo ?? l.repo, pr?.number ?? l.pr));
    }
  }
  const targetOf = (repo: string, n: number): string => {
    const t = prTarget(repo, n);
    return canonical.get(t) ?? t;
  };

  // ---- sessions to attribute: linked ones (for PR rows) and those in the window (for the split)
  const overlapping = await src.sessionsOverlapping(from, to, tools);
  const sessionRepoOk = new Map<string, boolean>();
  for (const s of overlapping) sessionRepoOk.set(`${s.tool}/${s.session_id}`, githubRepoMatches(input.repo, s.repo));
  for (const [k, d] of linkDocs) if (d.links.some((l) => githubRepoMatches(input.repo, l.repo))) sessionRepoOk.set(k, true);

  const prs = new Map<string, PrAgg>();
  const split = { cost: 0, pr: 0, nopr: 0, unshipped: 0 };
  const windowSessions = new Set<string>();
  const sessionKeys = new Set([...linkDocs.keys(), ...overlapping.map((s) => `${s.tool}/${s.session_id}`)]);
  for (const sk of [...sessionKeys].toSorted()) {
    const doc = linkDocs.get(sk);
    const tool = (doc?.tool ?? sk.slice(0, sk.indexOf("/"))) as AgentTool;
    const id = doc?.session_id ?? sk.slice(sk.indexOf("/") + 1);
    const links: AttrLink[] = (doc?.links ?? []).map((l) => ({
      at: Date.parse(l.at),
      target: l.pr !== null && l.repo !== null ? targetOf(l.repo, l.pr) : `branch:${l.repo ?? "?"}@${l.branch ?? "?"}`,
    }));
    for (const l of doc?.links ?? []) {
      if (l.pr === null || l.repo === null) continue;
      const t = targetOf(l.repo, l.pr);
      const pr = await prOf(l.repo, l.pr);
      const agg = prs.get(t) ?? { repo: pr?.repo ?? l.repo, number: l.pr, pr, linkRepos: new Set<string>(), sessions: new Set<string>(), cost: 0, requests: 0, turns: 0, linkTimes: [] };
      agg.pr ??= pr;
      agg.linkRepos.add(l.repo);
      agg.sessions.add(sk);
      agg.linkTimes.push(Date.parse(l.at));
      prs.set(t, agg);
    }
    const turns = await src.turns(tool, id);
    if (turns === null) continue;
    const a = attribute(turns, links);
    const countInWindow = sessionRepoOk.get(sk) === true;
    for (const t of turns) {
      const target = a.turnTarget.get(t.id) ?? null;
      const agg = target === null ? undefined : prs.get(target);
      if (agg !== undefined) {
        agg.cost += t.cost_usd;
        agg.requests += t.requests;
        agg.turns += 1;
      }
      if (!countInWindow || !inWindow(t.start)) continue;
      windowSessions.add(sk);
      split.cost += t.cost_usd;
      if (target === null) split.unshipped += t.cost_usd;
      else if (target.startsWith(PR_TARGET)) split.pr += t.cost_usd;
      else split.nopr += t.cost_usd;
    }
  }

  // ---- PR rows
  const rows: { row: OutcomeRow; sortAt: number }[] = [];
  for (const agg of prs.values()) {
    const pr = agg.pr;
    if (!githubRepoMatches(input.repo, agg.repo) && ![...agg.linkRepos].some((r) => githubRepoMatches(input.repo, r))) continue;
    const times = [...agg.linkTimes, ...(pr === null ? [] : [pr.created_at, pr.merged_at, pr.closed_at].filter((x): x is string => x !== null).map((x) => Date.parse(x)))];
    if (!times.some(inWindow)) continue;
    if (input.state !== undefined && pr?.state !== input.state) continue;
    rows.push({
      sortAt: pr === null ? Math.min(...agg.linkTimes) : Date.parse(pr.created_at),
      row: {
      repo: pr?.repo ?? agg.repo,
      number: agg.number,
      title: pr?.title ?? null,
      url: pr?.url ?? `https://github.com/${agg.repo}/pull/${agg.number}`,
      state: pr?.state ?? "unknown",
      created_at: pr?.created_at ?? null,
      merged_at: pr?.merged_at ?? null,
      closed_at: pr?.closed_at ?? null,
      hours_open: pr === null ? null : hoursOpen(pr, now),
      sessions: agg.sessions.size,
      cost_usd: roundCost(agg.cost),
      requests: agg.requests,
      turns: agg.turns,
      ci_runs: pr?.ci.runs ?? null,
      ci_failures: pr?.ci.failures ?? null,
      first_run_passed: pr?.ci.first_run_passed ?? null,
      fix_rounds: pr?.fix_rounds ?? null,
      additions: pr?.additions ?? null,
      deletions: pr?.deletions ?? null,
      checked_at: pr?.checked_at ?? null,
      },
    });
  }
  rows.sort((a, b) => b.sortAt - a.sortAt || (a.row.repo < b.row.repo ? -1 : a.row.repo > b.row.repo ? 1 : 0) || b.row.number - a.row.number);
  const all: OutcomeRow[] = rows.map((r) => r.row);

  const merged = all.filter((r) => r.state === "merged");
  const firstKnown = all.filter((r) => r.first_run_passed !== null);
  const mergedCost = merged.reduce((n, r) => n + r.cost_usd, 0);
  const base = {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    totals: {
      prs: all.length,
      merged: merged.length,
      closed_unmerged: all.filter((r) => r.state === "closed").length,
      open: all.filter((r) => r.state === "open").length,
      unknown: all.filter((r) => r.state === "unknown").length,
      cost_usd: roundCost(all.reduce((n, r) => n + r.cost_usd, 0)),
      cost_per_merged_pr_usd: merged.length === 0 ? null : roundCost(mergedCost / merged.length),
      ci_first_pass_rate: firstKnown.length === 0 ? null : Math.round((firstKnown.filter((r) => r.first_run_passed === true).length / firstKnown.length) * 1e4) / 1e4,
      ci_runs: all.reduce((n, r) => n + (r.ci_runs ?? 0), 0),
      ci_failures: all.reduce((n, r) => n + (r.ci_failures ?? 0), 0),
    },
    window: {
      cost_usd: roundCost(split.cost),
      pr_cost_usd: roundCost(split.pr),
      no_pr_cost_usd: roundCost(split.nopr),
      unshipped_cost_usd: roundCost(split.unshipped),
      sessions: windowSessions.size,
      linked_sessions: [...windowSessions].filter((k) => linkDocs.has(k)).length,
    },
  };
  const start = Math.min(decodeCursor(input.cursor), all.length);
  const slice = all.slice(start, start + input.limit).map((r) => projectRow(r, input.fields ?? DEFAULT_OUTCOME_FIELDS));
  return fitHead(slice, capBytes, (page, consumed) => ({
    ...base,
    rows: page,
    next_cursor: start + consumed < all.length ? encodeCursor(start + Math.max(consumed, 1)) : null,
  }));
}

function copyField<K extends OutcomeField>(out: Pick<OutcomeRowOut, K>, row: Pick<OutcomeRow, K>, k: K): void {
  out[k] = row[k];
}

/** `repo`, `number` and the requested fields of a row, in the row's own key order. */
function projectRow(row: OutcomeRow, fields: readonly OutcomeField[]): OutcomeRowOut {
  const want = new Set(fields);
  const out: OutcomeRowOut = { repo: row.repo, number: row.number };
  for (const f of OutcomeFieldSchema.options) if (want.has(f)) copyField(out, row, f);
  return out;
}
