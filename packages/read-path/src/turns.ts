/**
 * `telemetry_get` view=turns: a session's turns (the index's `SessionDetail.turns`) in start order,
 * each with the prompt that started it. Prompt text is not in the index: it is read from the raw log
 * objects within `PROMPT_SLACK_MS` of each turn's start, so a page reads about one object per turn.
 */
import { TURN_PROMPT_MAX, type SessionDetail, type TurnListItem } from "@devstation/contracts";
import { NONE, turnTokens } from "./agg.ts";
import { truncate } from "./cap.ts";
import { userPromptOf } from "./normalize.ts";
import { logRecordsBetween, type LoadRecords } from "./session-read.ts";

/** How far from a turn's start its prompt is looked for (Codex logs it just before or after the turn span starts). */
export const PROMPT_SLACK_MS = 5_000;

export interface TurnRef {
  id: string;
  first_at: number;
  last_at: number;
}

/** The session's turns (records without a turn id excluded), by start time, then id. */
export function sessionTurns(detail: SessionDetail): TurnRef[] {
  return Object.entries(detail.turns)
    .filter(([id]) => id !== NONE)
    .map(([id, t]) => ({ id, first_at: t.first_at, last_at: t.last_at }))
    .toSorted((a, b) => a.first_at - b.first_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Cost of the records without a turn id (after what Codex turn spans claimed). */
export function unattributedCost(detail: SessionDetail): number {
  return turnTokens(detail.turns).get(NONE)?.totals.cost_usd ?? 0;
}

/** A prompt without a turn id (Codex) belongs to the first turn, by start, that had not ended when it was sent. */
function owningTurn(all: readonly TurnRef[], at: number): string | null {
  return all.find((t) => t.last_at >= at)?.id ?? null;
}

/** Time ranges around each turn's start, overlapping ones merged. */
function ranges(page: readonly TurnRef[]): [number, number][] {
  const out: [number, number][] = [];
  for (const t of page.toSorted((a, b) => a.first_at - b.first_at)) {
    const last = out.at(-1);
    const from = t.first_at - PROMPT_SLACK_MS;
    const to = t.first_at + PROMPT_SLACK_MS;
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** The rows of `page` (a slice of `all`, both from `sessionTurns`). */
export async function turnRows(detail: SessionDetail, page: readonly TurnRef[], all: readonly TurnRef[], load: LoadRecords): Promise<TurnListItem[]> {
  const prompts = new Map<string, { text: string | null; midTurn: boolean }>();
  for (const [from, to] of ranges(page)) {
    for (const r of await logRecordsBetween(detail, from, to, load)) {
      const p = userPromptOf(detail.tool, r.rec);
      if (p === null) continue;
      const id = p.turnId ?? owningTurn(all, r.pos.t);
      if (id === null) continue;
      // Records come in time order: the first prompt wins, unless it was a mid-turn message.
      const prev = prompts.get(id);
      if (prev === undefined || (prev.midTurn && !p.midTurn)) prompts.set(id, { text: p.text, midTurn: p.midTurn });
    }
  }
  const tokens = turnTokens(detail.turns);
  return page.flatMap((ref) => {
    const t = detail.turns[ref.id];
    if (t === undefined) return [];
    const tok = tokens.get(ref.id);
    const totals = tok?.totals ?? t.totals;
    const text = prompts.get(ref.id)?.text ?? null;
    return [
      {
        turn_id: ref.id,
        started_at: new Date(t.first_at).toISOString(),
        duration_ms: Math.max(0, t.last_at - t.first_at),
        prompt: text === null ? null : truncate(text, TURN_PROMPT_MAX),
        cost_usd: totals.cost_usd,
        requests: totals.requests,
        tool_calls: t.tool_calls,
        errors: t.errors,
        tokens_from: tok?.from ?? "records",
      },
    ];
  });
}
