/**
 * agent_outcomes end to end in memory: synthetic Claude sessions indexed, link files in a temp state
 * dir, the outcome checker against a fake gh, then the query and its MCP/API shape.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentOutcomesOutputSchema, ConfigSchema, DEFAULT_OUTCOME_FIELDS, LINK_FILES, MCP_TOOLS, OutcomeFieldSchema, OutcomeRowSchema, type LinkEvent } from "@devstation/contracts";
import { createReadPathModule } from "../src/module.ts";
import type { Run } from "../src/outcome-checker.ts";
import { FixedClock, claudeRequest, logsObject, makeDeps, memStore, putAll, type SynthLog } from "./helpers.ts";

const MIN = 60_000;
const T0 = Date.parse("2026-12-30T10:00:00Z");
const iso = (t: number): string => new Date(t).toISOString();
const S1 = "22222222-0000-4000-8000-000000000001";
const S2 = "22222222-0000-4000-8000-000000000002";
const S3 = "22222222-0000-4000-8000-000000000003";
const REPO = "acme/widgets";

let state = "";
beforeEach(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), "outcomes-query-"));
});
afterEach(() => {
  fs.rmSync(state, { recursive: true, force: true });
});

const link = (session: string, at: number, over: Partial<LinkEvent> = {}): LinkEvent => ({
  v: 1,
  at: iso(at),
  method: "hook",
  tool: "claude-code",
  session_id: session,
  agent_id: null,
  agent_type: null,
  kinds: ["push"],
  dir: "/work/widgets",
  repo_root: "/work/widgets",
  repo: REPO,
  branch: "feat/x",
  sha: "a".repeat(40),
  pr: null,
  ...over,
});

interface FakePr {
  number: number;
  state: "OPEN" | "CLOSED" | "MERGED";
  branch: string;
  created: number;
  closed: number | null;
}

const ghJson = (v: unknown) => Promise.resolve({ code: 0, stdout: JSON.stringify(v), stderr: "" });
const url = (n: number): string => `https://github.com/${REPO}/pull/${n}`;

/** A fake gh: PRs of acme/widgets, all with one commit and the CI runs given. */
function fakeGh(prs: readonly FakePr[], ci: { conclusion: string; sha: string; at: number }[] = []): Run {
  return (_cmd, args) => {
    const flag = (f: string): string | undefined => args[args.indexOf(f) + 1];
    if (args[1] === "list" && args[0] === "pr") {
      return ghJson(prs.filter((p) => p.branch === flag("--head")).map((p) => ({ number: p.number, url: url(p.number), state: p.state, createdAt: iso(p.created), closedAt: p.closed === null ? null : iso(p.closed) })));
    }
    if (args[1] === "view") {
      const p = prs.find((x) => x.number === Number(args[2]));
      if (p === undefined) return Promise.resolve({ code: 1, stdout: "", stderr: "not found" });
      return ghJson({
        number: p.number,
        title: `PR ${p.number}`,
        url: url(p.number),
        state: p.state,
        createdAt: iso(p.created),
        mergedAt: p.state === "MERGED" && p.closed !== null ? iso(p.closed) : null,
        closedAt: p.closed === null ? null : iso(p.closed),
        additions: 10,
        deletions: 2,
        headRefName: p.branch,
        commits: [
          { oid: "a".repeat(40), committedDate: iso(p.created - MIN), authors: [{ email: "dev@example.com" }] },
          { oid: "b".repeat(40), committedDate: iso(p.created + 5 * MIN), authors: [{ email: "dev@example.com" }] },
        ],
      });
    }
    if (args[0] === "run") return ghJson(ci.map((r, i) => ({ databaseId: i + 1, status: "completed", conclusion: r.conclusion, createdAt: iso(r.at), headSha: r.sha, event: "pull_request", workflowName: "ci" })));
    return Promise.resolve({ code: 1, stdout: "", stderr: "unexpected" });
  };
}

const req = (session: string, at: number, cost: number, promptId: string, source?: string): SynthLog =>
  claudeRequest(session, at, { cost, promptId, ...(source === undefined ? {} : { source }) });

const records: SynthLog[] = [
  req(S1, T0, 1, "p1", "repl_main_thread"),
  req(S1, T0 + MIN, 0.5, "p1", "agent:general-purpose"),
  req(S1, T0 + 10 * MIN, 2, "p2"),
  req(S1, T0 + 30 * MIN, 4, "p3"),
  req(S1, T0 + 50 * MIN, 8, "p4"),
  req(S2, T0 + 5 * MIN, 16, "q1"),
  req(S3, T0 + 7 * MIN, 32, "r1"),
];
const links = [
  link(S1, T0 + 20 * MIN),
  link(S1, T0 + 40 * MIN, { kinds: ["pr_create"], pr: { number: 57, url: `https://github.com/${REPO}/pull/57` } }),
  link(S2, T0 + 6 * MIN, { kinds: ["commit"], branch: "main" }),
];
const pr57: FakePr = { number: 57, state: "MERGED", branch: "feat/x", created: T0 + 39 * MIN, closed: T0 + 3 * 60 * MIN };

async function station(opts: { links?: readonly LinkEvent[]; prs?: readonly FakePr[]; cap?: number; recs?: readonly SynthLog[] } = {}) {
  const clock = new FixedClock(T0 + 4 * 60 * MIN);
  const store = memStore(clock);
  await putAll(store, [logsObject("claude-code", opts.recs ?? records, T0 + 60 * MIN, "logs_a")]);
  fs.mkdirSync(path.join(state, LINK_FILES.dir), { recursive: true });
  fs.writeFileSync(path.join(state, LINK_FILES.claude), (opts.links ?? links).map((l) => `${JSON.stringify(l)}\n`).join(""));
  const config = ConfigSchema.parse(opts.cap === undefined ? {} : { mcp: { response_cap_bytes: opts.cap } });
  const deps = { ...makeDeps(store, clock, config), stateDir: state };
  const ci = [
    { conclusion: "failure", sha: "a".repeat(40), at: T0 + 39 * MIN + 10_000 },
    { conclusion: "success", sha: "b".repeat(40), at: T0 + 45 * MIN },
  ];
  const rp = createReadPathModule(deps, { indexer: { settleMs: 0 }, outcomes: { run: fakeGh(opts.prs ?? [pr57], ci) } });
  await rp.indexOnce();
  await rp.checkOutcomes();
  return { rp, store, clock };
}

const window = { from: iso(T0 - 60 * MIN), to: iso(T0 + 2 * 60 * MIN) };
/** A row's identity: GitHub names are case-insensitive. */
const key = (r: { repo: string; number: number }): string => `${r.repo.toLowerCase()}#${r.number}`;

describe("agent_outcomes", () => {
  it("one row per PR with its attributed cost, CI and fix rounds; totals; the window's cost split", async () => {
    const { rp } = await station();
    const out = AgentOutcomesOutputSchema.parse(await rp.outcomes({ ...window, fields: [...OutcomeFieldSchema.options] }));
    expect(out.rows).toEqual([
      {
        repo: REPO,
        number: 57,
        title: "PR 57",
        url: `https://github.com/${REPO}/pull/57`,
        state: "merged",
        created_at: iso(T0 + 39 * MIN),
        merged_at: iso(T0 + 180 * MIN),
        closed_at: iso(T0 + 180 * MIN),
        hours_open: 2.35,
        sessions: 1,
        cost_usd: 7.5,
        requests: 4,
        turns: 3,
        ci_runs: 2,
        ci_failures: 1,
        first_run_passed: false,
        fix_rounds: 1,
        additions: 10,
        deletions: 2,
        checked_at: iso(T0 + 240 * MIN),
      },
    ]);
    expect(out.totals).toEqual({ prs: 1, merged: 1, closed_unmerged: 0, open: 0, unknown: 0, cost_usd: 7.5, cost_per_merged_pr_usd: 7.5, ci_first_pass_rate: 0, ci_runs: 2, ci_failures: 1 });
    expect(out.window).toEqual({ cost_usd: 63.5, pr_cost_usd: 7.5, no_pr_cost_usd: 16, unshipped_cost_usd: 40, sessions: 3, linked_sessions: 2 });
    expect(out.next_cursor).toBeNull();
    expect(JSON.stringify(out)).not.toMatch(/example\.com|\/work\//);
  });

  it("filters: repo by owner/name or name, tool, state; a PR outside the window is not listed", async () => {
    const { rp } = await station();
    expect((await rp.outcomes({ ...window, repo: "widgets" })).rows).toHaveLength(1);
    expect((await rp.outcomes({ ...window, repo: ["other", "ACME/Widgets"] })).rows).toHaveLength(1);
    expect((await rp.outcomes({ ...window, repo: "other" })).rows).toHaveLength(0);
    expect((await rp.outcomes({ ...window, tool: "codex" })).rows).toHaveLength(0);
    expect((await rp.outcomes({ ...window, state: "open" })).totals.prs).toBe(0);
    expect((await rp.outcomes({ from: iso(T0 + 300 * MIN), to: iso(T0 + 400 * MIN) })).rows).toHaveLength(0);
    await expect(rp.outcomes({ from: iso(T0), to: iso(T0 - 1) })).rejects.toThrow(/after/);
  });

  it("before the checker could ask GitHub: rows in state unknown, costs still attributed", async () => {
    const { rp } = await station({ prs: [] });
    const out = await rp.outcomes(window);
    expect(out.rows).toMatchObject([{ number: 57, state: "unknown", title: null, cost_usd: 4, turns: 1, ci_runs: null }]);
    expect(out.totals).toMatchObject({ prs: 1, unknown: 1, merged: 0, cost_per_merged_pr_usd: null, ci_first_pass_rate: null });
    expect(out.window).toMatchObject({ pr_cost_usd: 4, no_pr_cost_usd: 19.5 });
  });

  it("pages rows (limit and cap), each PR exactly once, newest first", async () => {
    const n = 12;
    const prs: FakePr[] = Array.from({ length: n }, (_, i) => ({ number: i + 1, state: "OPEN", branch: `b${i}`, created: T0 + i * MIN, closed: null }));
    const many = prs.map((p) => link(S1, p.created + 1000, { kinds: ["pr_create"], branch: p.branch, pr: { number: p.number, url: `https://github.com/${REPO}/pull/${p.number}` } }));
    const { rp } = await station({ links: many, prs, cap: 8192 });
    const seen: number[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await rp.outcomes({ ...window, limit: 5, ...(cursor === undefined ? {} : { cursor }) });
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
      expect(page.totals.prs).toBe(n);
      seen.push(...page.rows.map((r) => r.number));
      if (page.next_cursor === null) break;
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(prs.map((p) => p.number).toReversed());
  });

  it("property: PR, no-PR and unshipped cost add up to the window's cost, wherever the links fall", async () => {
    const linksArb = fc.array(fc.record({ m: fc.integer({ min: -10, max: 70 }), pr: fc.boolean() }), { maxLength: 4 });
    await fc.assert(
      fc.property(linksArb, async (c) => {
        const ls = c.map((x, i) => link(S1, T0 + x.m * MIN, x.pr ? { kinds: ["pr_create"], pr: { number: 57, url: `https://github.com/${REPO}/pull/57` } } : { branch: `nopr-${i}` }));
        const { rp } = await station({ links: ls });
        const out = await rp.outcomes(window);
        const w = out.window;
        expect(w.pr_cost_usd + w.no_pr_cost_usd + w.unshipped_cost_usd).toBeCloseTo(w.cost_usd, 6);
        expect(w.cost_usd).toBeCloseTo(63.5, 6);
        expect(out.totals.cost_usd).toBeCloseTo(w.pr_cost_usd, 6);
      }),
      { numRuns: 15 },
    );
  });

  it("is registered as an MCP tool with a description that says what it answers", () => {
    expect(MCP_TOOLS.agent_outcomes.description).toMatch(/pull request/);
    expect(MCP_TOOLS.agent_outcomes.description).toMatch(/cost/);
  });
});

/**
 * One row per PR. A renamed repo (or a differently cased remote) gives one PR several spellings: a push
 * link carries the checkout's remote (`OLD/widgets`, which GitHub redirects), a `gh pr create` link the
 * owner in the printed URL (`acme/widgets`). The fake gh answers for any spelling with the canonical URL,
 * as GitHub does.
 */
describe("agent_outcomes fields", () => {
  it("every row field but repo and number can be asked for", () => {
    expect([...OutcomeFieldSchema.options, "repo", "number"].toSorted()).toEqual(Object.keys(OutcomeRowSchema.shape).toSorted());
  });

  it("the default leaves out created_at, closed_at and checked_at; the totals do not change", async () => {
    const { rp } = await station();
    const all = await rp.outcomes({ ...window, fields: [...OutcomeFieldSchema.options] });
    const out = AgentOutcomesOutputSchema.parse(await rp.outcomes(window));
    expect(out.rows).toHaveLength(1);
    expect(Object.keys(out.rows[0] ?? {}).toSorted()).toEqual(["repo", "number", ...DEFAULT_OUTCOME_FIELDS].toSorted());
    expect(out.rows[0]).not.toHaveProperty("checked_at");
    expect(out.rows[0]).toMatchObject({ number: 57, state: "merged", merged_at: iso(T0 + 180 * MIN), hours_open: 2.35, cost_usd: 7.5 });
    expect({ ...out, rows: [] }).toEqual({ ...all, rows: [] });
  });

  it("property: a projection returns repo, number and exactly the requested fields, with the full row's values", async () => {
    const { rp } = await station();
    const full = (await rp.outcomes({ ...window, fields: [...OutcomeFieldSchema.options] })).rows[0] ?? { repo: "", number: 0 };
    await fc.assert(
      fc.property(fc.uniqueArray(fc.constantFrom(...OutcomeFieldSchema.options), { minLength: 1 }), (fields) =>
        rp.outcomes({ ...window, fields }).then((out) => {
          const row = out.rows[0] ?? {};
          expect(Object.keys(row).toSorted()).toEqual(["repo", "number", ...fields].toSorted());
          for (const [k, v] of Object.entries(row)) expect(v).toEqual(full[k as keyof typeof full]);
        }),
      ),
      { numRuns: 40 },
    );
  });
});

describe("agent_outcomes: one row per PR", () => {
  const OLD = "old-owner/widgets";
  const prUrl = { number: 57, url: `https://github.com/${REPO}/pull/57` };
  const pr58: FakePr = { number: 58, state: "OPEN", branch: "feat/y", created: T0 + 25 * MIN, closed: null };

  it("two sessions linked to one PR under two repo spellings: one row, both sessions, costs summed", async () => {
    const { rp } = await station({
      links: [link(S1, T0 + 40 * MIN, { kinds: ["pr_create"], repo: OLD, pr: prUrl }), link(S2, T0 + 6 * MIN, { repo: OLD })],
    });
    const out = await rp.outcomes(window);
    // S1: p1..p3 (1.5 + 2 + 4) before its PR link; S2: q1 (16) before its push.
    expect(out.rows).toMatchObject([{ repo: REPO, number: 57, sessions: 2, cost_usd: 23.5, requests: 5, turns: 4 }]);
    expect(out.totals).toMatchObject({ prs: 1, merged: 1, cost_usd: 23.5, cost_per_merged_pr_usd: 23.5, ci_first_pass_rate: 0, ci_runs: 2, ci_failures: 1 });
  });

  it("two link events of one session to one PR (push under the old owner, then gh pr create): one row, no turn twice", async () => {
    const { rp } = await station({
      links: [link(S1, T0 + 20 * MIN, { repo: OLD }), link(S1, T0 + 40 * MIN, { kinds: ["pr_create"], repo: OLD, pr: prUrl })],
    });
    const out = await rp.outcomes(window);
    expect(out.rows).toMatchObject([{ repo: REPO, number: 57, sessions: 1, cost_usd: 7.5, requests: 4, turns: 3 }]);
    expect(out.totals).toMatchObject({ prs: 1, merged: 1, cost_usd: 7.5, ci_runs: 2, ci_failures: 1 });
    expect(out.window.pr_cost_usd).toBeCloseTo(7.5, 6);
  });

  it("the same two links with one spelling, and the repo filter by either owner: still one row", async () => {
    const { rp } = await station({ links: [link(S1, T0 + 20 * MIN), link(S1, T0 + 40 * MIN, { kinds: ["pr_create"], pr: prUrl })] });
    expect((await rp.outcomes(window)).rows).toMatchObject([{ number: 57, sessions: 1, cost_usd: 7.5, turns: 3 }]);
    const renamed = await station({ links: [link(S1, T0 + 20 * MIN, { repo: OLD }), link(S1, T0 + 40 * MIN, { kinds: ["pr_create"], pr: prUrl })] });
    expect((await renamed.rp.outcomes({ ...window, repo: REPO })).rows).toMatchObject([{ number: 57, cost_usd: 7.5 }]);
    expect((await renamed.rp.outcomes({ ...window, repo: OLD })).rows).toMatchObject([{ number: 57, cost_usd: 7.5 }]);
  });

  /** Turn costs of the synthetic `records` (a turn is a prompt id; its start is its first record). */
  const turnsOf: Record<string, { start: number; cost: number }[]> = {
    [S1]: [
      { start: T0, cost: 1.5 },
      { start: T0 + 10 * MIN, cost: 2 },
      { start: T0 + 30 * MIN, cost: 4 },
      { start: T0 + 50 * MIN, cost: 8 },
    ],
    [S2]: [{ start: T0 + 5 * MIN, cost: 16 }],
    [S3]: [{ start: T0 + 7 * MIN, cost: 32 }],
  };
  const sessionIds = [S1, S2, S3];
  const spelling = fc.constantFrom(REPO, OLD, "ACME/Widgets");
  const linkArb = fc.record({
    s: fc.integer({ min: 0, max: 2 }),
    m: fc.integer({ min: -10, max: 70 }),
    kind: fc.constantFrom("push", "pr_url", "nopr"),
    pr: fc.constantFrom(57, 58),
    repo: spelling,
  });

  it("property: unique row keys, row costs = the distinct attributed turn costs, prs = rows", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(linkArb, { maxLength: 6, selector: (x) => `${x.s}:${x.m}` }), async (spec) => {
        const ls = spec.map((x, i) => {
          const session = sessionIds[x.s] ?? S1;
          const at = T0 + x.m * MIN;
          if (x.kind === "nopr") return link(session, at, { repo: x.repo, branch: `nopr-${i}` });
          const branch = x.pr === 57 ? "feat/x" : "feat/y";
          if (x.kind === "push") return link(session, at, { repo: x.repo, branch });
          return link(session, at, { kinds: ["pr_create"], repo: x.repo, branch, pr: { number: x.pr, url: `https://github.com/${REPO}/pull/${x.pr}` } });
        });
        // Oracle: each turn goes to the first link at or after its start; a link names a PR unless "nopr".
        const expected = new Map<number, { cost: number; sessions: Set<string> }>();
        for (const [si, session] of sessionIds.entries()) {
          const mine = spec.filter((x) => x.s === si).toSorted((a, b) => a.m - b.m);
          for (const x of mine) {
            if (x.kind === "nopr") continue;
            const e = expected.get(x.pr) ?? { cost: 0, sessions: new Set<string>() };
            e.sessions.add(session);
            expected.set(x.pr, e);
          }
          for (const t of turnsOf[session] ?? []) {
            const first = mine.find((x) => T0 + x.m * MIN >= t.start);
            if (first === undefined || first.kind === "nopr") continue;
            const e = expected.get(first.pr);
            if (e !== undefined) e.cost += t.cost;
          }
        }
        const { rp } = await station({ links: ls, prs: [pr57, pr58] });
        const out = await rp.outcomes(window);
        const keys = out.rows.map(key);
        expect(new Set(keys).size).toBe(keys.length);
        expect(out.next_cursor).toBeNull();
        expect(out.totals.prs).toBe(out.rows.length);
        expect(out.rows.map((r) => r.number).toSorted()).toEqual([...expected.keys()].toSorted());
        for (const r of out.rows) {
          expect(r.repo).toBe(REPO);
          expect(r.cost_usd).toBeCloseTo(expected.get(r.number)?.cost ?? NaN, 6);
          expect(r.sessions).toBe(expected.get(r.number)?.sessions.size);
        }
        const expectedTotal = [...expected.values()].reduce((n, e) => n + e.cost, 0);
        expect(out.rows.reduce((n, r) => n + (r.cost_usd ?? NaN), 0)).toBeCloseTo(expectedTotal, 6);
        expect(out.totals.cost_usd).toBeCloseTo(expectedTotal, 6);
        expect(out.totals.merged).toBe(out.rows.filter((r) => r.state === "merged").length);
        expect(out.totals.ci_runs).toBe(out.rows.reduce((n, r) => n + (r.ci_runs ?? 0), 0));
      }),
      { numRuns: 25 },
    );
  });

  it("property: with paging, every PR appears on exactly one page and totals do not depend on the page", async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(linkArb, { minLength: 1, maxLength: 6, selector: (x) => `${x.s}:${x.m}` }), async (spec) => {
        const ls = spec.map((x) =>
          link(sessionIds[x.s] ?? S1, T0 + x.m * MIN, { kinds: ["pr_create"], repo: x.repo, branch: x.pr === 57 ? "feat/x" : "feat/y", pr: { number: x.pr, url: `https://github.com/${REPO}/pull/${x.pr}` } }),
        );
        const { rp } = await station({ links: ls, prs: [pr57, pr58] });
        const whole = await rp.outcomes(window);
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 5; i++) {
          const page = await rp.outcomes({ ...window, limit: 1, ...(cursor === undefined ? {} : { cursor }) });
          expect(page.totals).toEqual(whole.totals);
          seen.push(...page.rows.map(key));
          if (page.next_cursor === null) break;
          cursor = page.next_cursor;
        }
        expect(seen).toEqual(whole.rows.map(key));
        expect(new Set(seen).size).toBe(seen.length);
      }),
      { numRuns: 15 },
    );
  });
});
