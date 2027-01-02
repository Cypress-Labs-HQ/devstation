/**
 * The inputs of `devstation clickhouse parity` (STATUS.md "Live parity sweep"): a broad, deterministic
 * set of calls of the four tools on ClickHouse (`read_path.backend`), built from facts read off the live
 * data (sessions, repos, worktrees, tool names, models). The same facts and seed give the same plan.
 *
 * - Windows: 1 h, 24 h, 7 d and 30 d ending `PIN_LAG_MS` before the run (so records still arriving do not
 *   make answers unsettled), 7 days on day edges, a few seeded windows, and 1 h and 24 h ending at the
 *   run's start (pinned, as shadow mode pins them).
 * - token_spend: every window by every `group_by`; tool, repo (each, a list, none matching) and worktree
 *   filters.
 * - telemetry_list: every window; tool, repo, worktree, service and status filters; limits 1 to 200. The
 *   runner follows every cursor.
 * - telemetry_get: about 30 sessions of both tools, the largest of each first; summary (default and all
 *   sections), turns (every page), timeline and raw (first pages; every page for at least 10 sessions).
 * - telemetry_search: about 45 searches over 1 and 7 days: common and rare words, tool and model names,
 *   exact attributes (strings, booleans), tool filters, strings that match nothing, `verbose` and
 *   `fields`; the runner follows every page.
 * - agent_outcomes (M9): every window; over 30 and 7 days each tool, each linked repo spelling and its
 *   bare name, a list, one matching nothing, each state, field subsets, limits 1 and 5; the runner
 *   follows every page (offsets, shared).
 */
import {
  INSIGHT_SECTIONS,
  OutcomeFieldSchema,
  SpendGroupBySchema,
  type AgentOutcomesInput,
  type AgentTool,
  type BackendTool,
  type TelemetryGetInput,
  type TelemetryListInput,
  type TelemetrySearchInput,
  type TokenSpendInput,
} from "@devstation/contracts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Pinned windows end this long before the run. */
export const PIN_LAG_MS = 15 * MIN;
/** Sessions read by telemetry_get. */
export const GET_SESSIONS = 30;
/** Sessions whose timeline and raw are followed to the last page. */
export const FOLLOW_SESSIONS = 12;
/** A session is followed when its size (prompts + tool calls + requests) is at most this, or it is the largest of its tool. */
export const FOLLOW_MAX_SIZE = 1_500;

export interface SweepSession {
  tool: AgentTool;
  id: string;
  /** Lifetime prompts + tool calls + requests: how many records it has, roughly. */
  size: number;
  repo: string | null;
  worktree: string | null;
}

/** What the plan is built from (read off the live data by the runner). */
export interface SweepFacts {
  /** The run's start (epoch ms). */
  now: number;
  sessions: readonly SweepSession[];
  /** Claude Code tool names, most used first. */
  toolNames: readonly string[];
  /** Model names, most used first. */
  models: readonly string[];
  /** Agent `service.name`s seen. */
  services: readonly string[];
  /** Repos the outcome links name (as the links spell them, and GitHub's names), most linked first (M9). */
  outcomeRepos?: readonly string[];
}

export type SweepCase =
  | { tool: "token_spend"; label: string; input: TokenSpendInput }
  | { tool: "telemetry_list"; label: string; input: TelemetryListInput }
  /** `follow`: timeline and raw are read to the last page on both sides (turns always are). */
  | { tool: "telemetry_get"; label: string; input: TelemetryGetInput; follow: boolean }
  | { tool: "telemetry_search"; label: string; input: TelemetrySearchInput }
  | { tool: "agent_outcomes"; label: string; input: AgentOutcomesInput };

export interface SweepWindow {
  name: string;
  from: string;
  to: string;
}

/** A small seeded PRNG (mulberry32): the plan must not depend on Math.random. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const iso = (ms: number): string => new Date(ms).toISOString();
const pick = <T>(rand: () => number, xs: readonly T[]): T => {
  const x = xs[Math.floor(rand() * xs.length)];
  if (x === undefined) throw new Error("pick from an empty list");
  return x;
};
/** `xs` in a seeded order (Fisher-Yates). */
function shuffled<T>(rand: () => number, xs: readonly T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}
const distinct = (xs: readonly (string | null)[]): string[] => [...new Set(xs.filter((x): x is string => x !== null && x !== ""))].toSorted();

/** The windows of a run started at `now` (see the module comment). */
export function sweepWindows(now: number, rand: () => number): SweepWindow[] {
  const to = now - PIN_LAG_MS;
  const midnight = Math.floor(to / DAY) * DAY;
  const out: SweepWindow[] = [
    { name: "1h", from: iso(to - HOUR), to: iso(to) },
    { name: "24h", from: iso(to - DAY), to: iso(to) },
    { name: "7d", from: iso(to - 7 * DAY), to: iso(to) },
    { name: "30d", from: iso(to - 30 * DAY), to: iso(to) },
    { name: "7d-day-edges", from: iso(midnight - 7 * DAY), to: iso(midnight - 1) },
  ];
  for (let i = 0; i < 3; i++) {
    // Hour edges and a millisecond either side: where the index switches between rollups and details.
    const a = Math.floor(to / HOUR) * HOUR - Math.floor(rand() * 30 * 24) * HOUR + pick(rand, [0, 1, -1]);
    const b = Math.min(to, a + (1 + Math.floor(rand() * 96)) * HOUR + pick(rand, [0, 1, -1]));
    out.push({ name: `seeded-${i + 1}`, from: iso(Math.min(a, b)), to: iso(b) });
  }
  out.push({ name: "1h-now", from: iso(now - HOUR), to: iso(now) }, { name: "24h-now", from: iso(now - DAY), to: iso(now) });
  return out;
}

const windowOf = (ws: readonly SweepWindow[], name: string): SweepWindow => {
  const w = ws.find((x) => x.name === name);
  if (w === undefined) throw new Error(`no window ${name}`);
  return w;
};
const span = (w: SweepWindow): { from: string; to: string } => ({ from: w.from, to: w.to });
const NOPE = "no-such-repo-or-worktree";

function spendCases(f: SweepFacts, ws: readonly SweepWindow[], rand: () => number): SweepCase[] {
  const out: SweepCase[] = [];
  const groups = SpendGroupBySchema.options;
  for (const w of ws) for (const group_by of groups) out.push({ tool: "token_spend", label: `${w.name} by ${group_by}`, input: { group_by, ...span(w) } });
  const repos = distinct(f.sessions.map((s) => s.repo)).slice(0, 6);
  const worktrees = distinct(f.sessions.map((s) => s.worktree)).slice(0, 6);
  for (const name of ["30d", "7d"]) {
    const w = windowOf(ws, name);
    const g = () => pick(rand, groups);
    for (const tool of ["claude-code", "codex"] as const) out.push({ tool: "token_spend", label: `${name} tool`, input: { group_by: g(), tool, ...span(w) } });
    for (const repo of [...repos, NOPE]) out.push({ tool: "token_spend", label: `${name} repo`, input: { group_by: g(), repo, ...span(w) } });
    if (repos.length >= 2) out.push({ tool: "token_spend", label: `${name} repo list`, input: { group_by: g(), repo: repos.slice(0, 2), ...span(w) } });
    for (const worktree of [...worktrees, NOPE]) out.push({ tool: "token_spend", label: `${name} worktree`, input: { group_by: g(), worktree, ...span(w) } });
    const r = repos[0];
    if (r !== undefined) out.push({ tool: "token_spend", label: `${name} tool and repo`, input: { group_by: "session", tool: "claude-code", repo: r, ...span(w) } });
  }
  return out;
}

function listCases(f: SweepFacts, ws: readonly SweepWindow[]): SweepCase[] {
  const out: SweepCase[] = [];
  const list = (label: string, w: SweepWindow, extra: Omit<TelemetryListInput, "kind">): void => {
    out.push({ tool: "telemetry_list", label, input: { kind: "agent", ...extra, ...span(w) } });
  };
  for (const w of ws) list(w.name, w, { limit: 50 });
  const month = windowOf(ws, "30d");
  const week = windowOf(ws, "7d");
  const day = windowOf(ws, "24h");
  for (const tool of ["claude-code", "codex"] as const) list("30d tool", month, { tool, limit: 50 });
  const repos = distinct(f.sessions.map((s) => s.repo)).slice(0, 5);
  const worktrees = distinct(f.sessions.map((s) => s.worktree)).slice(0, 5);
  for (const repo of [...repos, NOPE]) list("30d repo", month, { repo, limit: 50 });
  if (repos.length >= 2) list("30d repo list", month, { repo: repos.slice(0, 2), limit: 50 });
  for (const worktree of [...worktrees, NOPE]) list("30d worktree", month, { worktree, limit: 50 });
  for (const status of ["ok", "error"] as const) list("30d status", month, { status, limit: 50 });
  for (const service of f.services.slice(0, 4)) list("30d service", month, { service, limit: 50 });
  list("30d limit 200", month, { limit: 200 });
  list("7d limit 5", week, { limit: 5 });
  list("7d tool limit 10", week, { tool: "claude-code", limit: 10 });
  list("24h limit 1", day, { limit: 1 });
  const r = repos[0];
  if (r !== undefined) list("30d tool, repo, status", month, { tool: "claude-code", repo: r, status: "error", limit: 20 });
  return out;
}

/** The sessions telemetry_get reads, the largest of each tool first, and which of them are followed to the end. */
export function getSessions(sessions: readonly SweepSession[], rand: () => number): { session: SweepSession; follow: boolean }[] {
  const bySize = sessions.toSorted((a, b) => b.size - a.size || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const chosen: SweepSession[] = [];
  const add = (s: SweepSession | undefined): void => {
    if (s !== undefined && chosen.length < GET_SESSIONS && !chosen.some((c) => c.tool === s.tool && c.id === s.id)) chosen.push(s);
  };
  for (const tool of ["claude-code", "codex"] as const) add(bySize.find((s) => s.tool === tool));
  for (const s of bySize.slice(0, 3)) add(s);
  // Codex is a small share of the sessions: up to 5 of them.
  for (const s of shuffled(rand, bySize.filter((x) => x.tool === "codex")).slice(0, 4)) add(s);
  for (const s of shuffled(rand, bySize)) add(s);
  const largest = new Set((["claude-code", "codex"] as const).map((tool) => bySize.find((s) => s.tool === tool)).filter((s): s is SweepSession => s !== undefined));
  const small = shuffled(
    rand,
    chosen.filter((s) => !largest.has(s) && s.size <= FOLLOW_MAX_SIZE),
  );
  // Too few small ones: the smallest of the rest.
  const rest = chosen.filter((s) => !largest.has(s) && s.size > FOLLOW_MAX_SIZE).toSorted((a, b) => a.size - b.size);
  const follow = new Set([...largest, ...[...small, ...rest].slice(0, FOLLOW_SESSIONS - largest.size)]);
  return chosen.map((session) => ({ session, follow: follow.has(session) }));
}

function getCases(f: SweepFacts, rand: () => number): SweepCase[] {
  const out: SweepCase[] = [];
  for (const { session, follow } of getSessions(f.sessions, rand)) {
    const base = { kind: "agent" as const, id: session.id };
    const label = (view: string) => `${session.tool} ${view}${follow ? " (followed)" : ""}`;
    out.push(
      { tool: "telemetry_get", label: label("summary"), input: { ...base, view: "summary" }, follow },
      { tool: "telemetry_get", label: label("summary, all sections"), input: { ...base, view: "summary", sections: [...INSIGHT_SECTIONS] }, follow },
      { tool: "telemetry_get", label: label("turns"), input: { ...base, view: "turns" }, follow },
      { tool: "telemetry_get", label: label("timeline"), input: { ...base, view: "timeline" }, follow },
      { tool: "telemetry_get", label: label("raw"), input: { ...base, view: "raw" }, follow },
    );
  }
  return out;
}

/** Common in agent work: the first page fills at once. */
export const COMMON_WORDS = ["git", "pnpm", "error", "test", "claude_code.tool", "api_request", "true", "src/"] as const;
/** Rare, or with LIKE and escape specials (`%`, `_`, a quote, a backslash). */
export const RARE_WORDS = ["ngrambf", "PREWHERE", "ReplacingMergeTree", "fast-check", "EXCHANGE TABLES", "100%", "don't", "\\n"] as const;

/** A string that matches nothing (letters that English and code rarely put together). */
const noMatch = (rand: () => number): string =>
  `zqxj${Array.from({ length: 10 }, () => "bcdfghjkmnpqvwxz"[Math.floor(rand() * 16)] ?? "q").join("")}`;

function searchCases(f: SweepFacts, ws: readonly SweepWindow[], rand: () => number): SweepCase[] {
  const out: SweepCase[] = [];
  const day = windowOf(ws, "24h");
  const week = windowOf(ws, "7d");
  const search = (label: string, w: SweepWindow, extra: Omit<TelemetrySearchInput, "kind">): void => {
    out.push({ tool: "telemetry_search", label, input: { kind: "agent", ...extra, ...span(w) } });
  };
  for (const query of COMMON_WORDS) search("24h common word", day, { query, limit: 200 });
  for (const query of COMMON_WORDS.slice(0, 3)) search("24h common word, claude-code, fields", day, { query, tool: "claude-code", fields: ["event.name", "tool_name"], limit: 100 });
  for (const query of RARE_WORDS) search("7d rare word", week, { query, limit: 50 });
  // The most used name (Bash) matches far past the page cap in a day: the next three.
  for (const query of f.toolNames.slice(1, 4)) search("24h common tool name", day, { query, limit: 200 });
  // Rare as a name; as a substring (`exec` in `execution`) maybe not.
  for (const query of f.toolNames.slice(-3)) search("7d rare tool name", week, { query, limit: 200 });
  // The most used model matches every request: a day of it; the others over 7 days.
  for (const query of f.models.slice(0, 1)) search("24h common model name", day, { query, limit: 200 });
  for (const query of f.models.slice(1, 6)) search("7d model name", week, { query, limit: 200 });
  search("24h attribute event.name", day, { attributes: { "event.name": "user_prompt" }, limit: 50 });
  search("7d attribute event.name", week, { attributes: { "event.name": "user_prompt" }, limit: 200 });
  search("7d attribute event.name, rare", week, { attributes: { "event.name": "api_error" }, limit: 50 });
  search("7d attribute decision", week, { attributes: { decision: "reject" }, limit: 50 });
  search("7d attribute boolean", week, { attributes: { success: false }, limit: 50 });
  search("24h attribute boolean as text", day, { attributes: { success: "false" }, limit: 50 });
  search("24h two attributes", day, { attributes: { "event.name": "tool_result", tool_name: "Edit" }, limit: 50 });
  search("24h query and attribute", day, { query: "git", attributes: { tool_name: "Bash" }, limit: 100 });
  const rareTool = f.toolNames.at(-1);
  if (rareTool !== undefined) search("7d attribute rare tool", week, { attributes: { tool_name: rareTool }, limit: 50 });
  search("7d codex span name", week, { query: "fs.read_file", tool: "codex", limit: 50 });
  search("7d codex", week, { query: "codex", tool: "codex", limit: 50 });
  search("24h verbose", day, { query: "tool_decision", verbose: true, limit: 30 });
  search("24h small pages", day, { query: "user_prompt", limit: 7 });
  for (const w of [day, day, week, week]) search(`${w.name === "7d" ? "7d" : "24h"} no match`, w, { query: noMatch(rand), limit: 50 });
  const dayNow = windowOf(ws, "24h-now");
  search("24h-now word", dayNow, { query: "api_request", limit: 200 });
  search("24h-now attribute", dayNow, { attributes: { "event.name": "user_prompt" }, limit: 50 });
  return out;
}

function outcomesCases(f: SweepFacts, ws: readonly SweepWindow[], rand: () => number): SweepCase[] {
  const out: SweepCase[] = [];
  const outcomes = (label: string, w: SweepWindow, extra: Omit<AgentOutcomesInput, "from" | "to">): void => {
    out.push({ tool: "agent_outcomes", label, input: { ...extra, ...span(w) } });
  };
  for (const w of ws) outcomes(w.name, w, {});
  const repos = (f.outcomeRepos ?? []).slice(0, 6);
  const bare = distinct(repos.map((r) => r.slice(r.indexOf("/") + 1)));
  const fields = OutcomeFieldSchema.options;
  for (const name of ["30d", "7d"]) {
    const w = windowOf(ws, name);
    for (const tool of ["claude-code", "codex"] as const) outcomes(`${name} tool`, w, { tool });
    for (const repo of [...repos, NOPE]) outcomes(`${name} repo`, w, { repo });
    for (const repo of bare.slice(0, 3)) outcomes(`${name} bare repo`, w, { repo });
    if (repos.length >= 2) outcomes(`${name} repo list`, w, { repo: repos.slice(0, 2) });
    for (const state of ["open", "closed", "merged"] as const) outcomes(`${name} state`, w, { state });
    outcomes(`${name} fields`, w, { fields: shuffled(rand, fields).slice(0, 1 + Math.floor(rand() * 5)) });
    outcomes(`${name} all fields`, w, { fields: [...fields] });
    outcomes(`${name} limit 1`, w, { limit: 1 });
    outcomes(`${name} limit 5`, w, { limit: 5 });
    const r = repos[0];
    if (r !== undefined) outcomes(`${name} tool, repo, state`, w, { tool: "claude-code", repo: r, state: "merged" });
  }
  return out;
}

/**
 * The tools the sweep compares (M5-M7, M9's agent_outcomes). agent_insights' parts (M8) are backend
 * tools too but not swept: their parity is the harness's insights.int.test.ts and M8's live check.
 */
export const SWEEP_TOOLS = ["token_spend", "telemetry_list", "telemetry_get", "telemetry_search", "agent_outcomes"] as const satisfies readonly BackendTool[];
export type SweepTool = (typeof SWEEP_TOOLS)[number];

/** The sweep's calls for `tools` (see the module comment); the same facts, seed and tools give the same plan. */
export function planSweep(f: SweepFacts, seed: number, tools: readonly SweepTool[] = SWEEP_TOOLS): SweepCase[] {
  const rand = prng(seed);
  const ws = sweepWindows(f.now, rand);
  const all: Record<SweepTool, SweepCase[]> = {
    token_spend: spendCases(f, ws, rand),
    telemetry_list: listCases(f, ws),
    telemetry_get: getCases(f, rand),
    telemetry_search: searchCases(f, ws, rand),
    // Last: the other tools' plans (the same seed) are what they were before it.
    agent_outcomes: outcomesCases(f, ws, rand),
  };
  return SWEEP_TOOLS.filter((t) => tools.includes(t)).flatMap((t) => all[t]);
}

/** `--tools a,b`: the tools named, in the order SWEEP_TOOLS has them; an unknown name is an error. */
export function parseTools(v: string | true | undefined): SweepTool[] {
  if (v === undefined) return [...SWEEP_TOOLS];
  if (v === true) throw new Error(`--tools needs a list: ${SWEEP_TOOLS.join(",")}`);
  const names = v.split(",").map((s) => s.trim()).filter((s) => s !== "");
  const unknown = names.filter((n) => !SWEEP_TOOLS.some((t) => t === n));
  if (unknown.length > 0 || names.length === 0) throw new Error(`unknown tool ${unknown.join(", ") || "(none)"}: --tools takes ${SWEEP_TOOLS.join(",")}`);
  return SWEEP_TOOLS.filter((t) => names.includes(t));
}
