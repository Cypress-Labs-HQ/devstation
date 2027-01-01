/**
 * Cost attribution (STATUS.md "Outcomes"). Within a session, link events (commits, pushes, PRs) are ordered
 * by time; each turn goes to the target (a PR, else a branch) of the first link event at or after the
 * turn's start: the work leading up to a commit or push belongs to it. Turns after the session's last
 * link event are unshipped. A subagent's records carry its parent turn's id, so its cost rides with that
 * turn. Pure: no I/O.
 */
import type { SessionDetail } from "@devstation/contracts";
import { turnTokens } from "./agg.ts";

export interface AttrTurn {
  id: string;
  /** Epoch ms. */
  start: number;
  cost_usd: number;
  requests: number;
}

export interface AttrLink {
  /** Epoch ms. */
  at: number;
  target: string;
}

export interface Share {
  cost_usd: number;
  requests: number;
  turns: number;
}

export interface Attribution {
  targets: Map<string, Share>;
  unshipped: Share;
  /** Each turn's target; null when unshipped. */
  turnTarget: Map<string, string | null>;
}

const zero = (): Share => ({ cost_usd: 0, requests: 0, turns: 0 });

function add(s: Share, t: AttrTurn): void {
  s.cost_usd += t.cost_usd;
  s.requests += t.requests;
  s.turns += 1;
}

/** Links by time; equal times by target, so the result does not depend on input order. */
function ordered(links: readonly AttrLink[]): AttrLink[] {
  return links.toSorted((a, b) => a.at - b.at || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
}

/** Index of the first link with `at >= t`, or `links.length`. */
function firstAtOrAfter(links: readonly AttrLink[], t: number): number {
  let lo = 0;
  let hi = links.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((links[mid]?.at ?? Infinity) < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function attribute(turns: readonly AttrTurn[], links: readonly AttrLink[]): Attribution {
  const sorted = ordered(links);
  const targets = new Map<string, Share>();
  const unshipped = zero();
  const turnTarget = new Map<string, string | null>();
  for (const t of turns) {
    const link = sorted[firstAtOrAfter(sorted, t.start)];
    if (link === undefined) {
      add(unshipped, t);
      turnTarget.set(t.id, null);
      continue;
    }
    const s = targets.get(link.target) ?? zero();
    add(s, t);
    targets.set(link.target, s);
    turnTarget.set(t.id, link.target);
  }
  return { targets, unshipped, turnTarget };
}

/**
 * A session's turns as attribution units: each turn's cost (Codex turns their turn-span cost, as in the
 * summary) at its first record; the `(none)` unit (records without a turn id, the rest of the session's
 * cost) at its own first record. Their costs add up to the session's total.
 */
export function attributionTurns(detail: Pick<SessionDetail, "turns">): AttrTurn[] {
  const tokens = turnTokens(detail.turns);
  return Object.entries(detail.turns)
    .map(([id, t]) => {
      const totals = tokens.get(id)?.totals ?? t.totals;
      return { id, start: t.first_at, cost_usd: totals.cost_usd, requests: totals.requests };
    })
    .toSorted((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
}
