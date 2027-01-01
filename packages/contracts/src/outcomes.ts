/**
 * Outcomes (STATUS.md "Outcomes"): which agent sessions produced which commits and pull requests, and
 * what became of those PRs.
 *
 * - Link events: JSON lines in `<state dir>/links/*.jsonl`, written by the Claude Code link hook
 *   (`link-hook.mjs`, method `hook`) and by the backfill (method `backfill`). Local only: they hold paths.
 * - The outcome checker (a daemon job) reads them, finds each link's PR with `gh`, and writes index
 *   objects under `index/outcomes/`: per session its links (names only, no paths) and per PR what GitHub
 *   reports. They have their own `schema_version`; no other index object changed, so
 *   `INDEX_FORMAT_VERSION` stays and `index rebuild` leaves them alone.
 */
import { z } from "zod";
import { AgentToolSchema } from "./index-objects.ts";
import { INDEX_PREFIX } from "./keys.ts";
import { PrStateSchema } from "./registry.ts";
import { sanitizeSegment } from "./slug.ts";

const isoTime = z.iso.datetime({ offset: true });
const count = z.number().int().nonnegative();

/** Layout under the state dir. */
export const LINK_FILES = {
  hook: "hooks/link-hook.mjs",
  /** Written by the hook. */
  claude: "links/claude.jsonl",
  /** Written by the backfill (replaced on every run). */
  backfill: "links/backfill.jsonl",
  hookErrors: "links/hook-errors.log",
  dir: "links",
} as const;

export const LinkKindSchema = z.enum(["commit", "push", "pr_create"]);
export type LinkKind = z.infer<typeof LinkKindSchema>;

/** GitHub `owner/name`. */
export const GithubRepoSchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);

/**
 * One line of `<state dir>/links/*.jsonl`: a Bash call that committed, pushed or opened a PR, for one
 * directory it ran in. `dir` and `repo_root` are local paths and never leave the state dir.
 */
export const LinkEventSchema = z.object({
  v: z.literal(1),
  /** When the call finished (hook) or its tool_result record's time (backfill). */
  at: isoTime,
  method: z.enum(["hook", "backfill"]),
  tool: AgentToolSchema,
  session_id: z.string().min(1),
  /** The subagent the call ran in (hook input `agent_id`), null on the main thread or when unknown. */
  agent_id: z.string().nullable(),
  agent_type: z.string().nullable(),
  kinds: z.array(LinkKindSchema).min(1),
  dir: z.string().nullable(),
  repo_root: z.string().nullable(),
  repo: GithubRepoSchema.nullable(),
  branch: z.string().nullable(),
  sha: z.string().nullable(),
  /** From the URL `gh pr create` printed. */
  pr: z.object({ number: z.number().int().positive(), url: z.url() }).nullable(),
});
export type LinkEvent = z.infer<typeof LinkEventSchema>;

export const OUTCOMES_PREFIX = `${INDEX_PREFIX}outcomes/`;
export const OUTCOME_SESSIONS_PREFIX = `${OUTCOMES_PREFIX}session/`;
export const OUTCOME_PRS_PREFIX = `${OUTCOMES_PREFIX}pr/`;

/** `index/outcomes/session/<tool>/<session>.json` */
export function sessionLinksKey(tool: z.infer<typeof AgentToolSchema>, sessionId: string): string {
  return `${OUTCOME_SESSIONS_PREFIX}${tool}/${sanitizeSegment(sessionId)}.json`;
}

/** `index/outcomes/pr/<owner>/<repo>/<number>.json` (lowercased: GitHub names are case-insensitive). */
export function prOutcomeKey(repo: string, number: number): string {
  const [owner = "", name = ""] = repo.split("/");
  return `${OUTCOME_PRS_PREFIX}${sanitizeSegment(owner)}/${sanitizeSegment(name)}/${number}.json`;
}

export const OUTCOMES_SCHEMA_VERSION = 1;

/** A session's link, names only. `pr` is the PR the checker matched (null: none found yet or no repo). */
export const SessionLinkSchema = z.object({
  at: isoTime,
  method: z.enum(["hook", "backfill"]),
  agent_id: z.string().nullable(),
  kinds: z.array(LinkKindSchema).min(1),
  repo: GithubRepoSchema.nullable(),
  branch: z.string().nullable(),
  sha: z.string().nullable(),
  pr: z.number().int().positive().nullable(),
  /** When the checker last looked for this link's PR; null when it never could (no repo or branch, or gh unavailable). */
  pr_checked_at: isoTime.nullable(),
});
export type SessionLink = z.infer<typeof SessionLinkSchema>;

export const SessionLinksSchema = z.object({
  schema_version: z.literal(OUTCOMES_SCHEMA_VERSION),
  tool: AgentToolSchema,
  session_id: z.string(),
  /** Sorted by time. */
  links: z.array(SessionLinkSchema),
  updated_at: isoTime,
});
export type SessionLinks = z.infer<typeof SessionLinksSchema>;

/** CI on the PR's head branch: runs created after the PR opened (less 5 minutes) or on one of its commits. */
export const PrCiSchema = z.object({
  runs: count,
  /** Conclusions failure, timed_out, startup_failure. */
  failures: count,
  /** Runs not completed yet. */
  pending: count,
  conclusions: z.record(z.string(), count),
  /** Every run on the earliest head commit that ran CI succeeded (or was skipped/neutral); null while running or without runs. */
  first_run_passed: z.boolean().nullable(),
});
export type PrCi = z.infer<typeof PrCiSchema>;

/** `index/outcomes/pr/<owner>/<repo>/<number>.json`: what GitHub reported at `checked_at`. */
export const PrOutcomeSchema = z.object({
  schema_version: z.literal(OUTCOMES_SCHEMA_VERSION),
  repo: GithubRepoSchema,
  number: z.number().int().positive(),
  title: z.string(),
  url: z.url(),
  state: PrStateSchema,
  created_at: isoTime,
  merged_at: isoTime.nullable(),
  closed_at: isoTime.nullable(),
  head_branch: z.string(),
  additions: count,
  deletions: count,
  commits: count,
  /** Commits whose commit date is after the PR opened. */
  fix_rounds: count,
  ci: PrCiSchema,
  /** Merged or closed with no CI still running: not refreshed again unless a new link names it. */
  final: z.boolean(),
  checked_at: isoTime,
});
export type PrOutcome = z.infer<typeof PrOutcomeSchema>;

/** What one checker pass did. */
export const OutcomeCheckResultSchema = z.object({
  link_events: count,
  sessions_written: count,
  prs_refreshed: count,
  prs_final: count,
  gh_available: z.boolean(),
  gh_errors: count,
});
export type OutcomeCheckResult = z.infer<typeof OutcomeCheckResultSchema>;

export const OutcomesBackfillInputSchema = z.object({ dry_run: z.boolean().default(false) }).strict();
export type OutcomesBackfillInput = z.input<typeof OutcomesBackfillInputSchema>;

/** Why a backfilled link has no repo or branch. */
export const BackfillGapSchema = z.enum(["no_directory", "directory_gone", "not_a_checkout", "no_github_remote", "no_branch"]);

export const OutcomesBackfillResultSchema = z.object({
  dry_run: z.boolean(),
  objects_scanned: count,
  /** Bash tool_result records (Claude) and exec_command results (Codex) read. */
  commands_scanned: count,
  /** Of those, the ones that commit, push or open a PR. */
  commands_matched: count,
  events: count,
  sessions: count,
  by_tool: z.record(z.string(), z.object({ events: count, sessions: count })),
  /** Events with a GitHub repo and a branch (the checker can look for their PR). */
  resolved: count,
  /** Events from which gh pr create printed the PR URL (Codex tool output only). */
  with_pr_url: count,
  gaps: z.record(BackfillGapSchema, count),
  /** After the PR lookup (null on a dry run without gh): events matched to a PR, and sessions with one. */
  linked_to_pr: count.nullable(),
  sessions_linked_to_pr: count.nullable(),
  check: OutcomeCheckResultSchema.nullable(),
});
export type OutcomesBackfillResult = z.infer<typeof OutcomesBackfillResultSchema>;
