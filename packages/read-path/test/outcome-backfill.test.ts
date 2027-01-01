/**
 * The outcomes backfill (src/outcome-backfill.ts): link events from past Bash tool_result records (Claude)
 * and exec_command results (Codex) in the in-memory store, against throwaway git checkouts; never GitHub.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LINK_FILES, LinkEventSchema, type AgentTool } from "@devstation/contracts";
import { runGitSync } from "@devstation/contracts/link-hook";
import { scanBackfill, writeBackfill, type BackfillDeps } from "../src/outcome-backfill.ts";
import { FixedClock, bashResult, claudeEvent, logsObject, memStore, putAll, type SynthLog } from "./helpers.ts";

const T0 = Date.parse("2026-12-20T10:00:00Z");
let tmp = "";
let repo = "";
let wt = "";
let gone = "";
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "outcomes-backfill-")));
  repo = path.join(tmp, "widgets");
  wt = path.join(tmp, "tracks", "wt");
  gone = path.join(tmp, "tracks", "gone");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "dev@example.com");
  git(repo, "config", "user.name", "Dev");
  git(repo, "remote", "add", "origin", "https://github.com/acme/widgets.git");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
  git(repo, "worktree", "add", "-q", "-b", "feat/wt", wt);
  fs.mkdirSync(path.join(tmp, "plain"));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const S1 = "11111111-0000-4000-8000-000000000001";
const S2 = "11111111-0000-4000-8000-000000000002";
const S3 = "11111111-0000-4000-8000-000000000003";
const X = "019b3000-0000-7000-8000-00000000000a";

const ghJson = (v: unknown) => Promise.resolve({ code: 0, stdout: JSON.stringify(v), stderr: "" });
const bash = (session: string, at: number, command: string, o: { ok?: boolean; agentId?: string; toolUseId?: string } = {}): SynthLog => {
  const r = bashResult(session, at, { command, ms: 100, ...(o.ok === undefined ? {} : { ok: o.ok }), ...(o.agentId === undefined ? {} : { agentId: o.agentId }) });
  return { ...r, attrs: { ...r.attrs, tool_input: JSON.stringify({ command, description: "d" }), tool_use_id: o.toolUseId ?? `toolu_${at}` } };
};
const codexExec = (at: number, args: Record<string, unknown>, output: string): SynthLog => ({
  at,
  attrs: { "conversation.id": X, "event.name": "codex.tool_result", tool_name: "exec_command", call_id: `exec-${at}`, success: "true", arguments: JSON.stringify(args), output },
});

async function scenario(): Promise<BackfillDeps> {
  const clock = new FixedClock(T0 + 86_400_000);
  const store = memStore(clock);
  const claude: SynthLog[] = [
    bash(S1, T0 + 1000, `cd ${wt} && git push`),
    bash(S1, T0 + 2000, "git -C ../tracks/wt commit -m x", { agentId: "agent-3" }),
    bash(S1, T0 + 3000, `git commit -m "$(cat <<'EOF'\nnot a git push\nEOF\n)"`),
    bash(S1, T0 + 4000, "git push origin main", { ok: false }),
    bash(S2, T0 + 5000, `W=${gone}; cd $W && git push origin feat/gone`),
    bash(S2, T0 + 6000, `cd ${gone} && git push`),
    bash(S3, T0 + 7000, "git status && grep 'git push' notes.md"),
    bash(S3, T0 + 8000, "cd sub && git push"),
    bash(S3, T0 + 9000, `cd ${path.join(tmp, "plain")} && git commit -m x`),
    claudeEvent(S3, T0 + 9500, "tool_result", { tool_name: "Read", success: "true" }),
  ];
  const codex: SynthLog[] = [
    codexExec(T0 + 10_000, { cmd: "gh pr create --title t --body-file body.md", workdir: wt }, "Chunk ID: 1\nProcess exited with code 0\nOutput:\n\nhttps://github.com/acme/widgets/pull/12\n"),
    codexExec(T0 + 11_000, { cmd: "ls" }, "a\nb\n"),
  ];
  await putAll(store, [logsObject("claude-code", claude, T0 + 60_000, "a"), logsObject("codex", codex, T0 + 60_000, "b")]);
  const cwds: Record<string, string> = { [`claude-code/${S1}`]: repo, [`claude-code/${S2}`]: repo };
  return {
    store,
    git: runGitSync,
    cwdOf: (tool: AgentTool, id: string) => Promise.resolve(cwds[`${tool}/${id}`] ?? null),
    worktrees: () => Promise.resolve([{ path: gone, repo_root: repo, branch: "feat/gone-registered" }]),
    home: "/home/u",
  };
}

describe("scanBackfill", () => {
  it("links from commands: cd, git -C and VAR=path; cd $VAR resolved; registry for removed worktrees; Codex PR URLs", async () => {
    const { events, report } = await scanBackfill(await scenario());
    for (const e of events) expect(LinkEventSchema.parse(e)).toMatchObject({ method: "backfill", sha: null });
    expect(events.map((e) => [e.session_id.slice(-1), e.kinds.join("+"), e.dir, e.repo, e.branch, e.agent_id, e.pr?.number ?? null])).toEqual([
      ["1", "push", wt, "acme/widgets", "feat/wt", null, null],
      ["1", "commit", wt, "acme/widgets", "feat/wt", "agent-3", null],
      ["1", "commit", repo, "acme/widgets", "main", null, null],
      ["2", "push", gone, "acme/widgets", "feat/gone", null, null],
      ["2", "push", gone, "acme/widgets", "feat/gone-registered", null, null],
      ["3", "push", null, null, null, null, null],
      ["3", "commit", path.join(tmp, "plain"), null, null, null, null],
      ["a", "pr_create", wt, "acme/widgets", "feat/wt", null, 12],
    ]);
    expect(report).toMatchObject({
      commands_scanned: 11,
      commands_matched: 8,
      events: 8,
      sessions: 4,
      by_tool: { "claude-code": { events: 7, sessions: 3 }, codex: { events: 1, sessions: 1 } },
      resolved: 6,
      with_pr_url: 1,
      gaps: { no_directory: 1, directory_gone: 0, not_a_checkout: 1, no_github_remote: 0, no_branch: 0 },
    });
  });

  it("writeBackfill replaces links/backfill.jsonl", async () => {
    const state = path.join(tmp, "state");
    const { events } = await scanBackfill(await scenario());
    writeBackfill(state, events);
    writeBackfill(state, events);
    const lines = fs.readFileSync(path.join(state, LINK_FILES.backfill), "utf8").trim().split("\n");
    expect(lines).toHaveLength(events.length);
  });
});

describe("toolCallFolders", () => {
  it("Claude: the cwd of the transcript entry holding the tool_use (subagents too), else the session's start; Codex: session_meta", async () => {
    const { toolCallFolders } = await import("../src/locate.ts");
    const home = path.join(tmp, "home");
    const proj = path.join(home, ".claude", "projects", "-work-widgets");
    fs.mkdirSync(path.join(proj, S1, "subagents"), { recursive: true });
    const entry = (cwd: string, content: unknown[]): string => JSON.stringify({ type: "assistant", cwd, sessionId: S1, gitBranch: "main", message: { content } });
    fs.writeFileSync(
      path.join(proj, `${S1}.jsonl`),
      [JSON.stringify({ type: "user", cwd: "/work/widgets" }), entry("/work/widgets/sub", [{ type: "tool_use", id: "toolu_A1", name: "Bash", input: { command: "git push" } }])].join("\n"),
    );
    fs.writeFileSync(path.join(proj, S1, "subagents", "agent-x.jsonl"), entry("/work/tracks/wt", [{ type: "tool_use", id: "toolu_B2", name: "Bash" }]));
    const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "20");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, `rollout-2026-12-20T10-00-00-${X}.jsonl`), JSON.stringify({ type: "session_meta", payload: { cwd: "/work/codex", git: { branch: "main" } } }));
    const { agentLogRoots } = await import("../src/locate.ts");
    const find = toolCallFolders(agentLogRoots(home));
    expect(await find("claude-code", S1, "toolu_A1")).toBe("/work/widgets/sub");
    expect(await find("claude-code", S1, "toolu_B2")).toBe("/work/tracks/wt");
    expect(await find("claude-code", S1, "toolu_none")).toBe("/work/widgets");
    expect(await find("claude-code", S1, null)).toBe("/work/widgets");
    expect(await find("claude-code", S2, null)).toBeNull();
    expect(await find("codex", X, "exec-1")).toBe("/work/codex");
  });
});

describe("backfillOutcomes (module)", () => {
  it("dry run reports and writes nothing; a real run writes links/backfill.jsonl, asks gh for the PR and links it", async () => {
    const { createReadPathModule } = await import("../src/module.ts");
    const { makeDeps } = await import("./helpers.ts");
    const clock = new FixedClock(T0 + 86_400_000);
    const store = memStore(clock);
    await putAll(store, [logsObject("claude-code", [bash(S1, T0 + 1000, `cd ${wt} && git push -u origin feat/wt`)], T0 + 60_000, "m")]);
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "outcomes-backfill-state-"));
    const calls: string[] = [];
    const created = new Date(T0 + 120_000).toISOString();
    const run = (_cmd: string, args: readonly string[]) => {
      calls.push(args.slice(0, 2).join(" "));
      if (args[1] === "list") return ghJson([{ number: 5, url: "https://github.com/acme/widgets/pull/5", state: "MERGED", createdAt: created, closedAt: created }]);
      if (args[1] === "view") return ghJson({ number: 5, title: "t", url: "https://github.com/acme/widgets/pull/5", state: "MERGED", createdAt: created, mergedAt: created, closedAt: created, additions: 1, deletions: 0, headRefName: "feat/wt", commits: [] });
      return ghJson([]);
    };
    try {
      const rp = createReadPathModule({ ...makeDeps(store, clock), stateDir: state }, { outcomes: { run, home: null } });
      const dry = await rp.backfillOutcomes({ dry_run: true });
      expect(dry).toMatchObject({ dry_run: true, events: 1, resolved: 1, linked_to_pr: null, check: null });
      expect(fs.existsSync(path.join(state, LINK_FILES.backfill))).toBe(false);
      expect(calls).toEqual([]);
      const real = await rp.backfillOutcomes({});
      expect(real).toMatchObject({ dry_run: false, events: 1, linked_to_pr: 1, sessions_linked_to_pr: 1, check: { prs_refreshed: 1, prs_final: 1 } });
      expect(fs.readFileSync(path.join(state, LINK_FILES.backfill), "utf8").trim().split("\n")).toHaveLength(1);
      const out = await rp.outcomes({ from: new Date(T0).toISOString(), to: new Date(T0 + 3_600_000).toISOString() });
      expect(out.rows.map((r) => [r.repo, r.number, r.state])).toEqual([["acme/widgets", 5, "merged"]]);
    } finally {
      fs.rmSync(state, { recursive: true, force: true });
    }
  });
});
