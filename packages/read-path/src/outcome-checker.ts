/**
 * The outcome checker (STATUS.md "Outcomes"): a daemon job that turns the link events in
 * `<state dir>/links/*.jsonl` into index objects and asks GitHub, through the owner's `gh`, what became
 * of the linked pull requests.
 *
 * Per pass:
 * 1. Reads every link file (bad lines skipped); a backfilled event that repeats a hook event (same
 *    session, repo and branch within 2 minutes) is dropped.
 * 2. Matches links to PRs: the URL `gh pr create` printed, else `gh pr list --head <branch>` (the PR open
 *    at the link's time, else the first opened after it). Unmatched links are asked again at most hourly
 *    for 14 days after the link; a link never asked yet is always asked.
 * 3. Writes `index/outcomes/session/<tool>/<id>.json` per session (names only; no paths leave the state
 *    dir), when it changed.
 * 4. Refreshes PRs (`gh pr view`, `gh run list`) that are new, not final, or named by a link newer than
 *    their last check; a merged or closed PR with no CI still running is final after that refresh.
 *
 * `gh` missing or unauthenticated: the pass still writes the session links, logs the failure once and
 * stops asking until the next pass. Only GitHub and the local machine are involved.
 */
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  LINK_FILES,
  LinkEventSchema,
  OUTCOMES_SCHEMA_VERSION,
  PrOutcomeSchema,
  SessionLinksSchema,
  prOutcomeKey,
  sessionLinksKey,
  type Clock,
  type LinkEvent,
  type Logger,
  type OutcomeCheckResult,
  type PrCi,
  type PrOutcome,
  type SessionLink,
  type SessionLinks,
  type StoreClient,
} from "@devstation/contracts";
import { z } from "zod";
import { getJson, putJson } from "./store-json.ts";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program; never throws for a non-zero exit (a missing binary is code 127). Same shape as ingest's `Exec`. */
export type Run = (cmd: string, args: readonly string[], opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<RunResult>;

/** For tests and stations without GitHub: every program is missing. */
export const noRun: Run = () => Promise.resolve({ code: 127, stdout: "", stderr: "no runner configured" });

export interface OutcomeDeps {
  store: StoreClient;
  clock: Clock;
  log: Logger;
  stateDir: string;
  run: Run;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A backfilled event this close to a hook event of the same session, repo and branch is the same call. */
const DUPLICATE_MS = 2 * MINUTE;
/** Unmatched links are asked again at most this often, for this long after the link. */
const RECHECK_MS = HOUR;
const RECHECK_FOR_MS = 14 * DAY;
/** CI runs created this long before the PR opened still count (the push that preceded `gh pr create`). */
const CI_LEAD_MS = 5 * MINUTE;
const CI_FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const CI_PASSED = new Set(["success", "skipped", "neutral"]);
const GH_ENV = { GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_SPINNER_DISABLED: "1" };

// ---------------------------------------------------------------- link files

/** Every valid link event in `<stateDir>/links/*.jsonl`, in file order. */
export function readLinkEvents(stateDir: string): LinkEvent[] {
  const dir = path.join(stateDir, LINK_FILES.dir);
  let files: string[];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .toSorted();
  } catch {
    return [];
  }
  const out: LinkEvent[] = [];
  for (const f of files) {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, f), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const e = LinkEventSchema.safeParse(JSON.parse(line));
        if (e.success) out.push(e.data);
      } catch {
        // A torn or foreign line: skip it.
      }
    }
  }
  return out;
}

function sameCall(a: LinkEvent, b: LinkEvent): boolean {
  return a.tool === b.tool && a.session_id === b.session_id && a.repo === b.repo && a.branch === b.branch && Math.abs(Date.parse(a.at) - Date.parse(b.at)) <= DUPLICATE_MS;
}

/** Hook events win over backfilled copies of the same call. */
export function dedupeEvents(events: readonly LinkEvent[]): LinkEvent[] {
  const hooks = events.filter((e) => e.method === "hook");
  const seen = new Set<string>();
  const out: LinkEvent[] = [];
  for (const e of events) {
    if (e.method === "backfill" && hooks.some((h) => sameCall(h, e))) continue;
    const k = JSON.stringify(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

// ---------------------------------------------------------------- gh output

const PrListItem = z.object({ number: z.number().int().positive(), createdAt: z.string(), closedAt: z.string().nullable().optional() });
const GhPrView = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  createdAt: z.string(),
  mergedAt: z.string().nullable().optional(),
  closedAt: z.string().nullable().optional(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  headRefName: z.string(),
  // Only the fields used: gh also returns author names and emails, which are never kept.
  commits: z.array(z.object({ oid: z.string(), committedDate: z.string() })),
});
const GhRun = z.object({ status: z.string(), conclusion: z.string().nullable().optional(), createdAt: z.string(), headSha: z.string() });

export interface PrCandidate {
  number: number;
  createdAt: string;
  closedAt?: string | null | undefined;
}

/** The PR a link at `at` belongs to: the earliest-opened one not closed before `at`; null when none. */
export function pickPr(candidates: readonly PrCandidate[], at: number): number | null {
  const open = candidates.filter((c) => c.closedAt === null || c.closedAt === undefined || Date.parse(c.closedAt) >= at);
  const first = open.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number)[0];
  return first?.number ?? null;
}

/** CI of a PR from its head branch's runs (see `PrCiSchema`). */
export function ciOf(runs: readonly z.infer<typeof GhRun>[], pr: { createdAt: string; closedAt?: string | null | undefined; commits: readonly { oid: string }[] }): PrCi {
  const shas = new Set(pr.commits.map((c) => c.oid));
  const from = Date.parse(pr.createdAt) - CI_LEAD_MS;
  const to = pr.closedAt === null || pr.closedAt === undefined ? Infinity : Date.parse(pr.closedAt);
  const mine = runs.filter((r) => shas.has(r.headSha) || (Date.parse(r.createdAt) >= from && Date.parse(r.createdAt) <= to));
  const conclusions: Record<string, number> = {};
  let failures = 0;
  let pending = 0;
  for (const r of mine) {
    if (r.status !== "completed") {
      pending++;
      continue;
    }
    const c = r.conclusion ?? "";
    conclusions[c] = (conclusions[c] ?? 0) + 1;
    if (CI_FAILED.has(c)) failures++;
  }
  const firstSha = mine.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0]?.headSha;
  const firstRuns = mine.filter((r) => r.headSha === firstSha);
  const firstPassed =
    firstRuns.length === 0 || firstRuns.some((r) => r.status !== "completed") ? null : firstRuns.every((r) => CI_PASSED.has(r.conclusion ?? ""));
  return { runs: mine.length, failures, pending, conclusions, first_run_passed: firstPassed };
}

const iso = (s: string | null | undefined): string | null => (s === null || s === undefined || s === "" ? null : new Date(s).toISOString());

// ---------------------------------------------------------------- the checker

type GhAnswer = { ok: true; json: unknown } | { ok: false; fatal: boolean; error: string };

export class OutcomeChecker {
  private readonly deps: OutcomeDeps;
  private readonly warned = new Set<string>();

  constructor(deps: OutcomeDeps) {
    this.deps = deps;
  }

  private warnOnce(message: string, fields: Record<string, unknown>): void {
    const key = message + JSON.stringify(fields);
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.deps.log.warn(message, fields);
  }

  /** One pass (see the module comment). */
  async check(): Promise<OutcomeCheckResult> {
    const now = this.deps.clock.now();
    const nowMs = now.getTime();
    const events = dedupeEvents(readLinkEvents(this.deps.stateDir));
    let ghAvailable = true;
    let ghErrors = 0;

    const gh = async (args: string[]): Promise<GhAnswer> => {
      if (!ghAvailable) return { ok: false, fatal: true, error: "gh unavailable" };
      const r = await this.deps.run("gh", args, { timeoutMs: 60_000, env: { ...process.env, ...GH_ENV } });
      if (r.code === 0) {
        try {
          return { ok: true, json: JSON.parse(r.stdout) as unknown };
        } catch {
          ghErrors++;
          return { ok: false, fatal: false, error: "gh printed invalid JSON" };
        }
      }
      const error = (r.stderr || r.stdout).trim().split("\n")[0] ?? `exit ${r.code}`;
      if (r.code === 127 || /gh auth login|not logged in|authentication/i.test(r.stderr)) {
        ghAvailable = false;
        this.warnOnce("outcomes: gh is unavailable; PR outcomes are not refreshed", { error });
        return { ok: false, fatal: true, error };
      }
      ghErrors++;
      this.warnOnce("outcomes: gh call failed", { args: args.slice(0, 3).join(" "), error });
      return { ok: false, fatal: false, error };
    };

    // ---- links per session, matched to PRs
    const bySession = new Map<string, LinkEvent[]>();
    for (const e of events) {
      const k = `${e.tool}/${e.session_id}`;
      bySession.set(k, [...(bySession.get(k) ?? []), e]);
    }
    const listCache = new Map<string, PrCandidate[] | null>();
    const candidates = async (repo: string, branch: string): Promise<PrCandidate[] | null> => {
      const k = `${repo.toLowerCase()}@${branch}`;
      if (listCache.has(k)) return listCache.get(k) ?? null;
      const a = await gh(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--limit", "30", "--json", "number,url,state,createdAt,closedAt,mergedAt,headRefName"]);
      const parsed = a.ok ? z.array(PrListItem).safeParse(a.json) : null;
      const list = parsed?.success === true ? parsed.data : null;
      if (a.ok || !a.fatal) listCache.set(k, list);
      return list;
    };

    let sessionsWritten = 0;
    const prLinks = new Map<string, { repo: string; number: number; lastAt: number }>();
    for (const list of bySession.values()) {
      const first = list[0];
      if (first === undefined) continue;
      const key = sessionLinksKey(first.tool, first.session_id);
      const prior = await getJson(this.deps.store, key, SessionLinksSchema).catch(() => null);
      const priorById = new Map((prior?.links ?? []).map((l) => [linkId(l), l]));
      const links: SessionLink[] = [];
      for (const e of list.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
        const repo = e.pr !== null ? (prRepoOf(e.pr.url) ?? e.repo) : e.repo;
        const base: SessionLink = { at: new Date(e.at).toISOString(), method: e.method, agent_id: e.agent_id, kinds: e.kinds, repo, branch: e.branch, sha: e.sha, pr: e.pr?.number ?? null, pr_checked_at: null };
        const old = priorById.get(linkId(base));
        const link: SessionLink = { ...base, pr: base.pr ?? old?.pr ?? null, pr_checked_at: old?.pr_checked_at ?? null };
        const at = Date.parse(link.at);
        const due =
          link.pr === null &&
          link.repo !== null &&
          link.branch !== null &&
          (link.pr_checked_at === null || (nowMs - at < RECHECK_FOR_MS && nowMs - Date.parse(link.pr_checked_at) >= RECHECK_MS));
        if (due && link.repo !== null && link.branch !== null) {
          const found = await candidates(link.repo, link.branch);
          if (found !== null) {
            link.pr = pickPr(found, at);
            link.pr_checked_at = now.toISOString();
          }
        }
        links.push(link);
        if (link.pr !== null && link.repo !== null) {
          const pk = prOutcomeKey(link.repo, link.pr);
          const cur = prLinks.get(pk);
          prLinks.set(pk, { repo: link.repo, number: link.pr, lastAt: Math.max(cur?.lastAt ?? 0, at) });
        }
      }
      if (prior === null || !isDeepStrictEqual(prior.links, links)) {
        const doc: SessionLinks = { schema_version: OUTCOMES_SCHEMA_VERSION, tool: first.tool, session_id: first.session_id, links, updated_at: now.toISOString() };
        await putJson(this.deps.store, key, doc);
        sessionsWritten++;
      }
    }

    // ---- PR outcomes
    let refreshed = 0;
    let final = 0;
    for (const [key, { repo, number, lastAt }] of prLinks) {
      const prior = await getJson(this.deps.store, key, PrOutcomeSchema).catch(() => null);
      if (prior?.final === true && lastAt <= Date.parse(prior.checked_at)) {
        final++;
        continue;
      }
      const outcome = await this.fetchPr(gh, repo, number, now);
      if (outcome === null) {
        if (prior?.final === true) final++;
        continue;
      }
      await putJson(this.deps.store, key, outcome);
      refreshed++;
      if (outcome.final) final++;
    }

    return { link_events: events.length, sessions_written: sessionsWritten, prs_refreshed: refreshed, prs_final: final, gh_available: ghAvailable, gh_errors: ghErrors };
  }

  private async fetchPr(gh: (args: string[]) => Promise<GhAnswer>, repo: string, number: number, now: Date): Promise<PrOutcome | null> {
    const view = await gh(["pr", "view", String(number), "--repo", repo, "--json", "number,title,url,state,createdAt,mergedAt,closedAt,additions,deletions,headRefName,commits"]);
    if (!view.ok) return null;
    const v = GhPrView.safeParse(view.json);
    if (!v.success) {
      this.warnOnce("outcomes: unexpected gh pr view output", { repo, number });
      return null;
    }
    const p = v.data;
    const runsAnswer = await gh(["run", "list", "--repo", repo, "--branch", p.headRefName, "--limit", "100", "--json", "databaseId,status,conclusion,createdAt,headSha,event,workflowName"]);
    const runs = runsAnswer.ok ? z.array(GhRun).safeParse(runsAnswer.json) : null;
    const ci = ciOf(runs?.success === true ? runs.data : [], p);
    const created = Date.parse(p.createdAt);
    const state = p.state === "MERGED" ? "merged" : p.state === "OPEN" ? "open" : "closed";
    return PrOutcomeSchema.parse({
      schema_version: OUTCOMES_SCHEMA_VERSION,
      repo: prRepoOf(p.url) ?? repo,
      number: p.number,
      title: p.title,
      url: p.url,
      state,
      created_at: new Date(created).toISOString(),
      merged_at: iso(p.mergedAt),
      closed_at: iso(p.closedAt),
      head_branch: p.headRefName,
      additions: p.additions,
      deletions: p.deletions,
      commits: p.commits.length,
      fix_rounds: p.commits.filter((c) => Date.parse(c.committedDate) > created).length,
      ci,
      // CI of a run list that failed is unknown: keep refreshing.
      final: state !== "open" && ci.pending === 0 && runsAnswer.ok,
      checked_at: now.toISOString(),
    });
  }
}

/** A link's identity across passes (the checker's own fields excluded). */
function linkId(l: Pick<SessionLink, "at" | "method" | "kinds" | "repo" | "branch" | "sha" | "agent_id">): string {
  return JSON.stringify([l.at, l.method, l.kinds, l.repo, l.branch, l.sha, l.agent_id]);
}

function prRepoOf(url: string): string | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/\d+/.exec(url);
  return m === null ? null : `${m[1] ?? ""}/${m[2] ?? ""}`;
}
