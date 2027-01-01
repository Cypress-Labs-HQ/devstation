/**
 * The dimension tables (ch-dims.ts): rows equal their sources, renames resolve like agent_outcomes,
 * full replaces swap atomically, refreshes skip when nothing changed, and locations are written only
 * for sessions without one.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { prOutcomeKey, sessionLinksKey, type PrOutcome, type SessionLink, type SessionLinks } from "@devstation/contracts";
import { MemoryStore } from "@devstation/store";
import { DIM_TABLES, codexPriceRows, locateSessions, outcomeDimRows, refreshOutcomeDims, replaceTable } from "../src/ch-dims.ts";
import { FakeCh } from "./ch-fake.ts";

const AT = "2026-12-20T10:00:00.000Z";

const link = (over: Partial<SessionLink> = {}): SessionLink => ({
  at: AT,
  method: "hook",
  agent_id: null,
  kinds: ["push"],
  repo: "Old/Repo",
  branch: "feat/x",
  sha: "abc1234",
  pr: 5,
  pr_checked_at: AT,
  ...over,
});
const doc = (session_id: string, links: SessionLink[]): SessionLinks => ({ schema_version: 1, tool: "claude-code", session_id, links, updated_at: AT });
const pr = (repo: string, number: number, over: Partial<PrOutcome> = {}): PrOutcome => ({
  schema_version: 1,
  repo,
  number,
  title: "t",
  url: `https://github.com/${repo}/pull/${number}`,
  state: "merged",
  created_at: AT,
  merged_at: "2026-12-20T12:00:00.000Z",
  closed_at: "2026-12-20T12:00:00.000Z",
  head_branch: "feat/x",
  additions: 1,
  deletions: 2,
  commits: 3,
  fix_rounds: 1,
  ci: { runs: 2, failures: 1, pending: 0, conclusions: { success: 1, failure: 1 }, first_run_passed: false },
  final: true,
  checked_at: "2026-12-20T13:00:00.000Z",
  ...over,
});

describe("outcomeDimRows", () => {
  it("one link row per link, names only; one PR row per PR under GitHub's name; every spelling aliased to it", () => {
    // The repo was renamed Old/Repo -> new/repo: the checker stored the PR under the link's spelling
    // with GitHub's own name inside, and again under the new name.
    const prs = new Map([
      [prOutcomeKey("Old/Repo", 5), pr("New/Repo", 5)],
      [prOutcomeKey("New/Repo", 5), pr("New/Repo", 5, { checked_at: "2026-12-20T14:00:00.000Z", state: "merged" })],
      [prOutcomeKey("other/x", 1), pr("other/x", 1, { state: "open", merged_at: null, closed_at: null, ci: { runs: 0, failures: 0, pending: 0, conclusions: {}, first_run_passed: null }, final: false })],
    ]);
    const sessions = [doc("s1", [link(), link({ at: "2026-12-20T11:00:00.000Z", pr: null, pr_checked_at: null, kinds: ["commit"], agent_id: "a1" })]), doc("s2", [link({ repo: null, branch: null, sha: null, pr: null, pr_checked_at: null })])];
    const rows = outcomeDimRows(sessions, prs);
    expect(rows.session_links).toEqual([
      { tool: "claude-code", session_id: "s1", at: AT, method: "hook", agent_id: "", kinds: ["push"], repo: "Old/Repo", branch: "feat/x", sha: "abc1234", pr_number: 5, pr_repo_key: "new/repo", pr_checked_at: AT },
      { tool: "claude-code", session_id: "s1", at: "2026-12-20T11:00:00.000Z", method: "hook", agent_id: "a1", kinds: ["commit"], repo: "Old/Repo", branch: "feat/x", sha: "abc1234", pr_number: null, pr_repo_key: "", pr_checked_at: null },
      { tool: "claude-code", session_id: "s2", at: AT, method: "hook", agent_id: "", kinds: ["push"], repo: "", branch: "", sha: "", pr_number: null, pr_repo_key: "", pr_checked_at: null },
    ]);
    expect(rows.pr_outcomes.map((r) => [r.repo_key, r.pr_number, r.repo, r.checked_at, r.ci_first_run_passed])).toEqual([
      ["new/repo", 5, "New/Repo", "2026-12-20T14:00:00.000Z", false],
      ["other/x", 1, "other/x", "2026-12-20T13:00:00.000Z", null],
    ]);
    expect(rows.pr_outcomes[0]).toMatchObject({ title: "t", url: "https://github.com/New/Repo/pull/5", state: "merged", ci_runs: 2, ci_failures: 1, ci_pending: 0, ci_conclusions: { success: 1, failure: 1 }, fix_rounds: 1, additions: 1, deletions: 2, commits: 3, final: true });
    expect(rows.repo_alias.map((r) => [r.alias, r.repo_key, r.repo])).toEqual([
      ["new/repo", "new/repo", "New/Repo"],
      ["old/repo", "new/repo", "New/Repo"],
      ["other/x", "other/x", "other/x"],
    ]);
  });

  it("property: link rows equal the links; each PR appears once; a link reaches its stored PR's row through pr_repo_key, as agent_outcomes resolves it", async () => {
    const repo = fc.constantFrom("a/x", "A/X", "b/y", "c/z");
    const linkArb = fc.record({ repo: fc.option(repo, { nil: null }), pr: fc.option(fc.integer({ min: 1, max: 4 }), { nil: null }), at: fc.constantFrom(AT, "2026-12-21T00:00:00.000Z") });
    await fc.assert(
      fc.property(
        fc.array(fc.array(linkArb, { maxLength: 4 }), { maxLength: 4 }),
        fc.array(fc.record({ spelling: repo, canonical: repo, n: fc.integer({ min: 1, max: 4 }), checked: fc.integer({ min: 0, max: 5 }) }), { maxLength: 6 }),
        (sessionLinks, stored) => {
          const sessions = sessionLinks.map((ls, i) => doc(`s${i}`, ls.map((l) => link(l))));
          const prs = new Map(stored.map((p) => [prOutcomeKey(p.spelling, p.n), pr(p.canonical, p.n, { checked_at: `2026-12-2${p.checked}T00:00:00.000Z` })]));
          const rows = outcomeDimRows(sessions, prs);
          const links = sessions.flatMap((d) => d.links);
          expect(rows.session_links.map((r) => [r.at, r.repo, r.pr_number])).toEqual(links.map((l) => [l.at, l.repo ?? "", l.pr]));
          const keys = rows.pr_outcomes.map((r) => `${String(r.repo_key)}#${String(r.pr_number)}`);
          expect(new Set(keys).size).toBe(keys.length);
          expect(new Set(keys)).toEqual(new Set([...prs.values()].map((p) => `${p.repo.toLowerCase()}#${p.number}`)));
          for (const [i, l] of links.entries()) {
            const r = rows.session_links[i];
            const storedPr = l.repo === null || l.pr === null ? undefined : prs.get(prOutcomeKey(l.repo, l.pr));
            if (storedPr !== undefined) expect(keys).toContain(`${String(r?.pr_repo_key)}#${String(l.pr)}`);
            else expect(r?.pr_repo_key).toBe(l.repo === null || l.pr === null ? "" : l.repo.toLowerCase());
          }
          const alias = new Map(rows.repo_alias.map((r) => [r.alias, r.repo_key]));
          expect(alias.size).toBe(rows.repo_alias.length);
          for (const p of prs.values()) expect(alias.has(p.repo.toLowerCase())).toBe(true);
          for (const l of links) if (l.repo !== null && l.pr !== null && prs.has(prOutcomeKey(l.repo, l.pr))) expect(alias.has(l.repo.toLowerCase())).toBe(true);
        },
      ),
    );
  });
});

describe("replaceTable", () => {
  it("fills a copy, swaps it in and drops the old rows; an empty source empties the table", async () => {
    const ch = new FakeCh();
    ch.tables.set("otel.x", ["old"]);
    await replaceTable(ch, "otel.x", [{ a: 1 }, { a: 2 }]);
    expect(ch.rows("otel.x")).toEqual(['{"a":1}', '{"a":2}']);
    expect(ch.tables.has("otel.x__refresh")).toBe(false);
    expect(ch.executed).toEqual([
      "DROP TABLE IF EXISTS otel.x__refresh",
      "CREATE TABLE otel.x__refresh AS otel.x",
      "INSERT INTO otel.x__refresh SETTINGS date_time_input_format = 'best_effort' FORMAT JSONEachRow",
      "EXCHANGE TABLES otel.x AND otel.x__refresh",
      "DROP TABLE otel.x__refresh",
    ]);
    await replaceTable(ch, "otel.x", []);
    expect(ch.rows("otel.x")).toEqual([]);
  });
});

describe("refreshOutcomeDims", () => {
  it("writes the three tables from the outcome objects, then skips while their listing is unchanged", async () => {
    const store = new MemoryStore();
    await store.put(sessionLinksKey("claude-code", "s1"), JSON.stringify(doc("s1", [link()])));
    await store.put(sessionLinksKey("codex", "bad"), "{not json");
    await store.put(prOutcomeKey("Old/Repo", 5), JSON.stringify(pr("New/Repo", 5)));
    const ch = new FakeCh();
    const first = await refreshOutcomeDims(ch, store, null);
    expect(first).toMatchObject({ refreshed: true, rows: { session_links: 1, pr_outcomes: 1, repo_alias: 2 } });
    expect(ch.rows(DIM_TABLES.sessionLinks)).toHaveLength(1);
    expect(ch.rows(DIM_TABLES.prOutcomes)).toHaveLength(1);
    expect(ch.rows(DIM_TABLES.repoAlias)).toHaveLength(2);
    const before = ch.executed.length;
    expect(await refreshOutcomeDims(ch, store, first.fingerprint)).toEqual({ fingerprint: first.fingerprint, refreshed: false, rows: null });
    expect(ch.executed.length).toBe(before);
    await store.put(prOutcomeKey("x/y", 1), JSON.stringify(pr("x/y", 1)));
    const third = await refreshOutcomeDims(ch, store, first.fingerprint);
    expect(third).toMatchObject({ refreshed: true, rows: { pr_outcomes: 2 } });
    // Idempotent: the same sources give the same rows.
    const rows = ch.rows(DIM_TABLES.prOutcomes);
    await refreshOutcomeDims(ch, store, null);
    expect(ch.rows(DIM_TABLES.prOutcomes)).toEqual(rows);
  });
});

describe("locateSessions", () => {
  it("asks the locator for sessions without a row and inserts the ones it finds", async () => {
    const ch = new FakeCh();
    ch.answers.push({ match: "FROM otel.otel_logs", rows: [{ tool: "claude-code", session_id: "s1", last: "x" }, { tool: "codex", session_id: "s2", last: "x" }] });
    const asked: string[] = [];
    const r = await locateSessions(
      ch,
      (tool, id) => {
        asked.push(`${tool}/${id}`);
        return Promise.resolve(id === "s1" ? { repo: "workstation", worktree: null, branch: "main", source: "claude-code-log" } : null);
      },
      { since: null, limit: 100, now: new Date(AT) },
    );
    expect(r).toEqual({ candidates: 2, located: 1 });
    expect(asked).toEqual(["claude-code/s1", "codex/s2"]);
    expect(ch.rows(DIM_TABLES.sessionLocation).map((l) => JSON.parse(l) as unknown)).toEqual([{ tool: "claude-code", session_id: "s1", repo: "workstation", worktree: "", branch: "main", source: "claude-code-log", updated_at: AT }]);
    expect(ch.queries[0]).toMatch(/NOT IN \(SELECT tool, session_id FROM otel\.session_location\)/);
    expect(ch.queries[0]).not.toMatch(/Timestamp >=/);
  });

  it("finds sessions as the index does: spans too, Codex by conversation.id then thread_id (not session.id)", async () => {
    const ch = new FakeCh();
    ch.answers.push({ match: "FROM otel.otel_logs", rows: [] });
    await locateSessions(ch, () => Promise.resolve(null), { since: null, limit: 10, now: new Date(AT) });
    const q = ch.queries[0] ?? "";
    expect(q).toContain("FROM otel.otel_traces");
    expect(q).toContain("multiIf(tool = 'claude-code', LogAttributes['session.id'], LogAttributes['conversation.id'] != '', LogAttributes['conversation.id'], LogAttributes['thread_id'])");
    expect(q).toContain("multiIf(tool = 'claude-code', SpanAttributes['session.id'], SpanAttributes['conversation.id'] != '', SpanAttributes['conversation.id'], SpanAttributes['thread_id'])");
  });

  it("with `since`, looks only at sessions seen since then; nothing found inserts nothing", async () => {
    const ch = new FakeCh();
    ch.answers.push({ match: "FROM otel.otel_logs", rows: [] });
    expect(await locateSessions(ch, () => Promise.resolve(null), { since: new Date(AT), limit: 10, now: new Date(AT) })).toEqual({ candidates: 0, located: 0 });
    expect(ch.queries[0]).toContain(`Timestamp >= parseDateTime64BestEffort('${AT}', 9)`);
    expect(ch.executed).toEqual([]);
  });
});

describe("codexPriceRows", () => {
  it("one row per model, long-context prices 0 where there are none", () => {
    const rows = codexPriceRows(
      { b: { input: 1, cached_input: 0.1, output: 5, cache_write: 1.25, long: null }, a: { input: 2, cached_input: 0.2, output: 10, cache_write: 2.5, long: { input: 4, cached_input: 0.4, output: 15, cache_write: 5 } } },
      272_000,
    );
    expect(rows).toEqual([
      { model: "a", input: 2, cached_input: 0.2, cache_write: 2.5, output: 10, long_input: 4, long_cached: 0.4, long_cache_write: 5, long_output: 15, long_context_threshold: 272_000 },
      { model: "b", input: 1, cached_input: 0.1, cache_write: 1.25, output: 5, long_input: 0, long_cached: 0, long_cache_write: 0, long_output: 0, long_context_threshold: 272_000 },
    ]);
  });
});
