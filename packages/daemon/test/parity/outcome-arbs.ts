/**
 * Synthetic outcome checker objects for the parity harness (M9): session links (commits, pushes, PRs)
 * of an archive's sessions and the PR checks they name, as the outcome checker stores them. Covered:
 * repo renames and case spellings of one PR (`old-org/alpha` and `Acme/Alpha` name `acme/alpha`), links
 * without a repo or branch, PRs the checker never reached (no object), two links in one millisecond,
 * links before a session's first record and days after it, every PR state, CI unknown.
 */
import * as fc from "fast-check";
import type { AgentTool, LinkKind, PrOutcome, SessionLinks } from "@devstation/contracts";
import { DAY, MIN, NOW, T0 } from "./archive.ts";
import type { OutcomeObjects } from "./harness.ts";

/** GitHub's names, and the spellings links use for them. */
export const OUTCOME_REPOS = [
  { repo: "acme/alpha", spellings: ["acme/alpha", "Acme/Alpha", "old-org/alpha"] },
  { repo: "acme/beta", spellings: ["acme/beta"] },
] as const;
const SPELLINGS = OUTCOME_REPOS.flatMap((r) => r.spellings.map((s) => ({ spelling: s, repo: r.repo })));

const linkArb = fc.record({
  offMin: fc.oneof({ weight: 4, arbitrary: fc.integer({ min: -30, max: 240 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 4 * 24 * 60 }) }),
  ms: fc.integer({ min: 0, max: MIN - 1 }),
  /** At the previous link's millisecond. */
  tie: fc.boolean(),
  repo: fc.option(fc.integer({ min: 0, max: SPELLINGS.length - 1 }), { nil: null, freq: 5 }),
  branch: fc.constantFrom<string | null>(null, "main", "feat/x"),
  pr: fc.option(fc.integer({ min: 1, max: 4 }), { nil: null, freq: 3 }),
  kinds: fc.subarray<LinkKind>(["commit", "push", "pr_create"], { minLength: 1 }),
  method: fc.constantFrom<"hook" | "backfill">("hook", "backfill"),
  agent: fc.boolean(),
});

const prArb = fc.record({
  exists: fc.integer({ min: 0, max: 3 }).map((n) => n > 0),
  state: fc.constantFrom<PrOutcome["state"]>("open", "closed", "merged"),
  createdMin: fc.integer({ min: 0, max: 16 * 24 * 60 }),
  openMin: fc.integer({ min: 1, max: 3 * 24 * 60 }),
  runs: fc.integer({ min: 0, max: 5 }),
  failures: fc.integer({ min: 0, max: 2 }),
  firstPassed: fc.constantFrom<boolean | null>(true, false, null),
  fixRounds: fc.integer({ min: 0, max: 3 }),
  size: fc.integer({ min: 0, max: 500 }),
});

const iso = (ms: number): string => new Date(ms).toISOString();

/** Links for some of `refs`' sessions, and the PR checks they name (`OutcomeObjects`). */
export function outcomeObjectsArb(refs: readonly { tool: AgentTool; id: string; start: number }[]): fc.Arbitrary<OutcomeObjects> {
  return fc
    .record({
      links: fc.array(fc.option(fc.array(linkArb, { minLength: 1, maxLength: 6 }), { nil: null, freq: 4 }), { minLength: refs.length, maxLength: refs.length }),
      prs: fc.array(prArb, { minLength: 8, maxLength: 8 }),
    })
    .map(({ links, prs }) => {
      const sessions: SessionLinks[] = [];
      const used = new Map<string, Set<string>>();
      refs.forEach((ref, i) => {
        const specs = links[i];
        if (specs === null || specs === undefined) return;
        let prev: number | null = null;
        const out = specs.map((l) => {
          const at: number = l.tie && prev !== null ? prev : ref.start + l.offMin * MIN + l.ms;
          prev = at;
          const sp = l.repo === null ? null : (SPELLINGS[l.repo] ?? null);
          if (sp !== null && l.pr !== null) {
            const k = `${sp.repo}#${l.pr}`;
            used.set(k, (used.get(k) ?? new Set()).add(sp.spelling));
          }
          return { at, link: { at: iso(at), method: l.method, agent_id: l.agent ? "agent-1" : null, kinds: l.kinds, repo: sp?.spelling ?? null, branch: l.branch, sha: null, pr: l.pr, pr_checked_at: l.pr === null ? null : iso(NOW - DAY) } };
        });
        // The checker keeps a session's links in time order (ties in the order they came).
        const sorted = out.map((x, j) => ({ ...x, j })).toSorted((a, b) => a.at - b.at || a.j - b.j).map((x) => x.link);
        sessions.push({ schema_version: 1, tool: ref.tool, session_id: ref.id, links: sorted, updated_at: iso(NOW - DAY) });
      });
      const objects: OutcomeObjects["prs"][number][] = [];
      let n = 0;
      for (const [k, spellings] of [...used].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
        const spec = prs[n++ % prs.length];
        if (spec === undefined || !spec.exists) continue;
        const [repo = "", num = "0"] = k.split("#");
        const number = Number(num);
        const created = T0 + spec.createdMin * MIN;
        const end = created + spec.openMin * MIN;
        const pr: PrOutcome = {
          schema_version: 1,
          repo,
          number,
          title: `PR ${number}`,
          url: `https://github.com/${repo}/pull/${number}`,
          state: spec.state,
          created_at: iso(created),
          merged_at: spec.state === "merged" ? iso(end) : null,
          closed_at: spec.state === "open" ? null : iso(end),
          head_branch: "feat/x",
          additions: spec.size,
          deletions: Math.floor(spec.size / 3),
          commits: spec.fixRounds + 1,
          fix_rounds: spec.fixRounds,
          ci: { runs: spec.runs, failures: Math.min(spec.failures, spec.runs), pending: 0, conclusions: spec.runs === 0 ? {} : { success: spec.runs - Math.min(spec.failures, spec.runs), failure: Math.min(spec.failures, spec.runs) }, first_run_passed: spec.runs === 0 ? null : spec.firstPassed },
          final: spec.state !== "open",
          checked_at: iso(NOW - DAY),
        };
        // The checker stores the PR under every spelling its links use.
        for (const spelling of [...spellings].toSorted()) objects.push({ spelling, pr });
      }
      return { sessions, prs: objects };
    });
}
