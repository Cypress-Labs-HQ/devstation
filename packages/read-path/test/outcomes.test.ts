/**
 * agent_outcomes end to end in memory: synthetic Claude sessions indexed, link files in a temp state
 * dir, the outcome checker against a fake gh, then the query and its MCP/API shape.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentOutcomesOutputSchema, ConfigSchema, LINK_FILES, MCP_TOOLS, type LinkEvent } from "@devstation/contracts";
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

describe("agent_outcomes", () => {
  it("one row per PR with its attributed cost, CI and fix rounds; totals; the window's cost split", async () => {
    const { rp } = await station();
    const out = AgentOutcomesOutputSchema.parse(await rp.outcomes(window));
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
