/**
 * The outcome checker (src/outcome-checker.ts) over link JSONL files in a temp state dir, the in-memory
 * store and a fake `gh`: it never reaches GitHub.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LINK_FILES, PrOutcomeSchema, SessionLinksSchema, prOutcomeKey, sessionLinksKey, type LinkEvent, type Logger } from "@devstation/contracts";
import { OutcomeChecker, ciOf, pickPr, type Run } from "../src/outcome-checker.ts";
import { getJson } from "../src/store-json.ts";
import { FixedClock, memStore } from "./helpers.ts";

interface FakePr {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefName: string;
  createdAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  additions: number;
  deletions: number;
  commits: { oid: string; committedDate: string }[];
}
interface FakeRun {
  databaseId: number;
  status: string;
  conclusion: string;
  createdAt: string;
  headSha: string;
  event: string;
  workflowName: string;
}

const REPO = "acme/widgets";
const sha = (c: string): string => c.repeat(40);

const ghOk = (v: unknown) => Promise.resolve({ code: 0, stdout: JSON.stringify(v), stderr: "" });
const secs = (s: number): string => new Date(s * 1000).toISOString();
const prCand = (number: number, createdAt: string, closedAt: string | null) => ({ number, createdAt, closedAt });

/** A fake gh over `prs` and `runs` of one repo; every call is recorded. */
function fakeGh(prs: FakePr[], runs: FakeRun[], opts: { missing?: boolean } = {}): { run: Run; calls: string[][] } {
  const calls: string[][] = [];
  const run: Run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (opts.missing === true) return Promise.resolve({ code: 127, stdout: "", stderr: "spawn gh ENOENT" });
    const flag = (name: string): string | undefined => args[args.indexOf(name) + 1];
    if (flag("--repo") !== REPO) return Promise.resolve({ code: 1, stdout: "", stderr: "GraphQL: Could not resolve to a Repository" });
    const url = (n: number): string => `https://github.com/${REPO}/pull/${n}`;
    if (args[0] === "pr" && args[1] === "list") {
      return ghOk(prs.filter((p) => p.headRefName === flag("--head")).map((p) => ({ number: p.number, url: url(p.number), state: p.state, createdAt: p.createdAt, closedAt: p.closedAt, mergedAt: p.mergedAt, headRefName: p.headRefName })));
    }
    if (args[0] === "pr" && args[1] === "view") {
      const p = prs.find((x) => x.number === Number(args[2]));
      if (p === undefined) return Promise.resolve({ code: 1, stdout: "", stderr: "GraphQL: Could not resolve to a PullRequest with the number of 99." });
      return ghOk({ ...p, url: url(p.number), commits: p.commits.map((c) => ({ ...c, authors: [{ email: "dev@example.com", login: "dev" }] })) });
    }
    if (args[0] === "run" && args[1] === "list") return ghOk(flag("--branch") === "feat/x" ? runs : []);
    return Promise.resolve({ code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}` });
  };
  return { run, calls };
}

const event = (over: Partial<LinkEvent>): LinkEvent => ({
  v: 1,
  at: "2026-12-30T10:00:00.000Z",
  method: "hook",
  tool: "claude-code",
  session_id: "s1",
  agent_id: null,
  agent_type: null,
  kinds: ["push"],
  dir: "/work/widgets",
  repo_root: "/work/widgets",
  repo: REPO,
  branch: "feat/x",
  sha: sha("a"),
  pr: null,
  ...over,
});

let state = "";
beforeEach(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), "outcomes-state-"));
});
afterEach(() => {
  fs.rmSync(state, { recursive: true, force: true });
});

function writeLinks(file: string, events: readonly (LinkEvent | string)[]): void {
  const f = path.join(state, file);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, events.map((e) => `${typeof e === "string" ? e : JSON.stringify(e)}\n`).join(""));
}

function recordingLog(): Logger & { warns: string[] } {
  const warns: string[] = [];
  const note = (m: string, f?: Record<string, unknown>): void => {
    warns.push(`${m} ${JSON.stringify(f ?? {})}`);
  };
  return { warns, info: () => undefined, warn: note, error: note };
}

const merged: FakePr = {
  number: 57,
  title: "feat: widgets",
  state: "MERGED",
  headRefName: "feat/x",
  createdAt: "2026-12-30T10:05:00Z",
  closedAt: "2026-12-30T12:00:00Z",
  mergedAt: "2026-12-30T12:00:00Z",
  additions: 120,
  deletions: 7,
  commits: [
    { oid: sha("a"), committedDate: "2026-12-30T09:59:00Z" },
    { oid: sha("b"), committedDate: "2026-12-30T11:00:00Z" },
    { oid: sha("c"), committedDate: "2026-12-30T11:30:00Z" },
  ],
};
const ciRuns: FakeRun[] = [
  { databaseId: 1, status: "completed", conclusion: "failure", createdAt: "2026-12-30T10:05:10Z", headSha: sha("a"), event: "pull_request", workflowName: "ci" },
  { databaseId: 2, status: "completed", conclusion: "success", createdAt: "2026-12-30T10:05:11Z", headSha: sha("a"), event: "pull_request", workflowName: "lint" },
  { databaseId: 3, status: "completed", conclusion: "success", createdAt: "2026-12-30T11:00:30Z", headSha: sha("b"), event: "pull_request", workflowName: "ci" },
  { databaseId: 4, status: "completed", conclusion: "success", createdAt: "2026-12-30T11:30:30Z", headSha: sha("c"), event: "pull_request", workflowName: "ci" },
];

describe("OutcomeChecker", () => {
  it("links a session's push and PR, and records the PR's outcome; a merged PR is final after one refresh", async () => {
    writeLinks(LINK_FILES.claude, [event({}), event({ at: "2026-12-30T10:05:00.000Z", kinds: ["pr_create"], pr: { number: 57, url: `https://github.com/${REPO}/pull/57` } })]);
    const clock = new FixedClock("2026-12-31T12:00:00Z");
    const store = memStore(clock);
    const gh = fakeGh([merged], ciRuns);
    const checker = new OutcomeChecker({ store, clock, log: recordingLog(), stateDir: state, run: gh.run });

    const r = await checker.check();
    expect(r).toEqual({ link_events: 2, sessions_written: 1, prs_refreshed: 1, prs_final: 1, gh_available: true, gh_errors: 0 });
    const links = await getJson(store, sessionLinksKey("claude-code", "s1"), SessionLinksSchema);
    expect(links?.links.map((l) => [l.kinds, l.pr])).toEqual([
      [["push"], 57],
      [["pr_create"], 57],
    ]);
    expect(JSON.stringify(links)).not.toContain("/work/widgets");
    const pr = PrOutcomeSchema.parse(await getJson(store, prOutcomeKey(REPO, 57), PrOutcomeSchema));
    expect(pr).toMatchObject({
      repo: REPO,
      number: 57,
      state: "merged",
      merged_at: "2026-12-30T12:00:00.000Z",
      created_at: "2026-12-30T10:05:00.000Z",
      additions: 120,
      deletions: 7,
      commits: 3,
      fix_rounds: 2,
      ci: { runs: 4, failures: 1, pending: 0, first_run_passed: false, conclusions: { failure: 1, success: 3 } },
      final: true,
    });
    expect(JSON.stringify(pr)).not.toContain("example.com");

    gh.calls.length = 0;
    expect(await checker.check()).toMatchObject({ sessions_written: 0, prs_refreshed: 0, prs_final: 1 });
    expect(gh.calls).toEqual([]);
  });

  it("open PRs are refreshed every pass, final ones not; a later link only matches a PR open at its time", async () => {
    const open: FakePr = { ...merged, state: "OPEN", closedAt: null, mergedAt: null };
    writeLinks(LINK_FILES.claude, [event({})]);
    const clock = new FixedClock("2026-12-30T10:30:00Z");
    const store = memStore(clock);
    const prs = [open];
    const gh = fakeGh(prs, ciRuns);
    const checker = new OutcomeChecker({ store, clock, log: recordingLog(), stateDir: state, run: gh.run });
    expect(await checker.check()).toMatchObject({ prs_refreshed: 1, prs_final: 0 });
    clock.advance(15 * 60_000);
    expect(await checker.check()).toMatchObject({ prs_refreshed: 1, prs_final: 0 });
    prs[0] = merged;
    clock.set("2026-12-31T00:00:00Z");
    expect(await checker.check()).toMatchObject({ prs_refreshed: 1, prs_final: 1 });
    expect(await checker.check()).toMatchObject({ prs_refreshed: 0 });
    writeLinks(LINK_FILES.claude, [event({}), event({ at: "2026-12-31T01:00:00.000Z", kinds: ["commit"], sha: sha("d") })]);
    expect((await checker.check()).prs_refreshed).toBe(0); // the new commit is after the PR closed: no PR for it
    const links = await getJson(store, sessionLinksKey("claude-code", "s1"), SessionLinksSchema);
    expect(links?.links.map((l) => l.pr)).toEqual([57, null]);
  });

  it("CI still running: not final", async () => {
    writeLinks(LINK_FILES.claude, [event({})]);
    const clock = new FixedClock("2026-12-30T12:01:00Z");
    const store = memStore(clock);
    const running = [...ciRuns, { ...ciRuns[3], databaseId: 5, status: "in_progress", conclusion: "" } as FakeRun];
    const checker = new OutcomeChecker({ store, clock, log: recordingLog(), stateDir: state, run: fakeGh([merged], running).run });
    expect(await checker.check()).toMatchObject({ prs_final: 0 });
    const pr = await getJson(store, prOutcomeKey(REPO, 57), PrOutcomeSchema);
    expect(pr).toMatchObject({ final: false, ci: { pending: 1, runs: 5 } });
  });

  it("gh missing: session links are still written, the failure is logged once, nothing throws", async () => {
    writeLinks(LINK_FILES.claude, [event({})]);
    const clock = new FixedClock("2026-12-31T12:00:00Z");
    const store = memStore(clock);
    const log = recordingLog();
    const gh = fakeGh([merged], ciRuns, { missing: true });
    const checker = new OutcomeChecker({ store, clock, log, stateDir: state, run: gh.run });
    expect(await checker.check()).toMatchObject({ link_events: 1, sessions_written: 1, prs_refreshed: 0, gh_available: false });
    expect(await checker.check()).toMatchObject({ gh_available: false });
    expect(log.warns.filter((w) => w.includes("gh"))).toHaveLength(1);
    expect(gh.calls).toHaveLength(2); // one attempt per pass, then it stops asking
    const links = await getJson(store, sessionLinksKey("claude-code", "s1"), SessionLinksSchema);
    expect(links?.links[0]).toMatchObject({ pr: null, pr_checked_at: null });
  });

  it("gh errors for one PR do not stop the pass", async () => {
    writeLinks(LINK_FILES.claude, [
      event({ kinds: ["pr_create"], pr: { number: 99, url: `https://github.com/${REPO}/pull/99` } }),
      event({ session_id: "s2", at: "2026-12-30T10:01:00.000Z" }),
    ]);
    const clock = new FixedClock("2026-12-31T12:00:00Z");
    const store = memStore(clock);
    const log = recordingLog();
    const r = await new OutcomeChecker({ store, clock, log, stateDir: state, run: fakeGh([merged], ciRuns).run }).check();
    expect(r).toMatchObject({ sessions_written: 2, prs_refreshed: 1, gh_errors: 1, gh_available: true });
    expect(log.warns.join("\n")).toMatch(/Could not resolve to a PullRequest/);
  });

  it("skips bad lines; a backfilled copy of a hook event is dropped; links without repo or branch are kept, unlinked", async () => {
    writeLinks(LINK_FILES.claude, [event({}), "{not json", JSON.stringify({ v: 1, at: "nope" })]);
    writeLinks(LINK_FILES.backfill, [event({ method: "backfill", at: "2026-12-30T10:00:40.000Z", sha: null }), event({ method: "backfill", session_id: "s3", repo: null, branch: null, sha: null })]);
    const clock = new FixedClock("2026-12-31T12:00:00Z");
    const store = memStore(clock);
    const r = await new OutcomeChecker({ store, clock, log: recordingLog(), stateDir: state, run: fakeGh([merged], ciRuns).run }).check();
    expect(r).toMatchObject({ link_events: 2, sessions_written: 2 });
    expect((await getJson(store, sessionLinksKey("claude-code", "s1"), SessionLinksSchema))?.links.map((l) => l.method)).toEqual(["hook"]);
    expect((await getJson(store, sessionLinksKey("claude-code", "s3"), SessionLinksSchema))?.links[0]).toMatchObject({ repo: null, pr: null, pr_checked_at: null });
  });

  it("no links folder: nothing to do, no gh calls", async () => {
    const clock = new FixedClock("2026-12-31T12:00:00Z");
    const gh = fakeGh([], []);
    expect(await new OutcomeChecker({ store: memStore(clock), clock, log: recordingLog(), stateDir: state, run: gh.run }).check()).toMatchObject({ link_events: 0, prs_refreshed: 0 });
    expect(gh.calls).toEqual([]);
  });
});

describe("pickPr", () => {
  it("the PR open at the link's time, else the first opened after it", () => {
    const cands = [prCand(3, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z"), prCand(8, "2026-12-05T00:00:00Z", null)];
    expect(pickPr(cands, Date.parse("2026-12-01T12:00:00Z"))).toBe(3);
    expect(pickPr(cands, Date.parse("2026-12-03T00:00:00Z"))).toBe(8);
    expect(pickPr(cands, Date.parse("2026-11-30T00:00:00Z"))).toBe(3);
    expect(pickPr([prCand(3, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")], Date.parse("2026-12-03T00:00:00Z"))).toBeNull();
  });

  it("property: the pick was not closed before the link, and no earlier-opened PR qualifies", async () => {
    const t = fc.integer({ min: 0, max: 1000 });
    const cand = fc.record({ number: fc.integer({ min: 1, max: 50 }), open: t, len: fc.option(fc.integer({ min: 0, max: 300 }), { nil: null }) });
    await fc.assert(
      fc.property(fc.array(cand, { maxLength: 6 }), t, (cs, at) => {
        const list = cs.map((c) => ({ number: c.number, createdAt: secs(c.open), closedAt: c.len === null ? null : secs(c.open + c.len) }));
        const n = pickPr(list, at * 1000);
        const ok = list.filter((c) => c.closedAt === null || Date.parse(c.closedAt) >= at * 1000);
        if (ok.length === 0) expect(n).toBeNull();
        else {
          const first = ok.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
          expect(list.filter((c) => c.number === n).some((c) => c.createdAt === first?.createdAt)).toBe(true);
        }
      }),
    );
  });
});

describe("ciOf", () => {
  it("runs on the PR's commits or after it opened; the earliest commit's runs decide first_run_passed", () => {
    const pr = { createdAt: "2026-12-30T10:05:00Z", closedAt: null, commits: [{ oid: sha("b") }] };
    const runs = [
      { databaseId: 1, status: "completed", conclusion: "success", createdAt: "2026-12-29T00:00:00Z", headSha: sha("z"), event: "push", workflowName: "ci" },
      { databaseId: 2, status: "completed", conclusion: "success", createdAt: "2026-12-30T10:01:00Z", headSha: sha("a"), event: "push", workflowName: "ci" },
      { databaseId: 3, status: "completed", conclusion: "failure", createdAt: "2026-12-30T10:06:00Z", headSha: sha("b"), event: "pull_request", workflowName: "ci" },
    ];
    expect(ciOf(runs, pr)).toEqual({ runs: 2, failures: 1, pending: 0, conclusions: { success: 1, failure: 1 }, first_run_passed: true });
    expect(ciOf([], pr).first_run_passed).toBeNull();
  });
});
