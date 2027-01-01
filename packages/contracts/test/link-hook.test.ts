/**
 * The link hook (src/link-hook.mjs): command parsing, events from hook input against real throwaway git
 * checkouts, and the CLI over a real stdin pipe from an installed copy (`<state>/hooks/link-hook.mjs`).
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LinkEventSchema } from "../src/index.ts";
import { LINK_HOOK_FILE, githubRepoOf, hookEvents, lastPrUrl, parseLinkCommand, runGitSync, tokenize } from "../src/link-hook.mjs";

const kinds = (cmd: string): string[] => parseLinkCommand(cmd).map((o) => o.kind);

describe("parseLinkCommand", () => {
  it("finds commit, push and pr create, with the directory they run in", () => {
    expect(parseLinkCommand("git push")).toEqual([{ kind: "push", dir: null, unresolved: false, remote: null, branch: null, repo: null }]);
    expect(parseLinkCommand("cd ../wt && git push")).toMatchObject([{ kind: "push", dir: "../wt" }]);
    expect(parseLinkCommand("cd /abs/wt && git add -A && git commit -m x && git push -u origin feat/x")).toMatchObject([
      { kind: "commit", dir: "/abs/wt" },
      { kind: "push", dir: "/abs/wt", remote: "origin", branch: "feat/x" },
    ]);
    expect(parseLinkCommand("git -C ../other push -u origin b")).toMatchObject([{ kind: "push", dir: "../other", remote: "origin", branch: "b" }]);
    expect(parseLinkCommand("git -C /a -C sub commit -m x")).toMatchObject([{ kind: "commit", dir: "/a/sub" }]);
    expect(parseLinkCommand("cd /a && git -C b push")).toMatchObject([{ kind: "push", dir: "/a/b" }]);
  });

  it("expands variables set as their own step", () => {
    expect(parseLinkCommand("W=/tmp/wt; cd $W && git commit -m 'msg'")).toMatchObject([{ kind: "commit", dir: "/tmp/wt", unresolved: false }]);
    expect(parseLinkCommand('export W="/tmp/a b"; cd "${W}/c" && git push')).toMatchObject([{ kind: "push", dir: "/tmp/a b/c" }]);
    expect(parseLinkCommand("cd ~/src/x && git push", { home: "/home/u" })).toMatchObject([{ dir: "/home/u/src/x" }]);
    expect(parseLinkCommand("cd $UNKNOWN && git push")).toMatchObject([{ kind: "push", unresolved: true }]);
    expect(parseLinkCommand("cd - && git push")).toMatchObject([{ unresolved: true }]);
  });

  it("push refspecs name the remote branch", () => {
    expect(parseLinkCommand("git push origin HEAD:feat/y")).toMatchObject([{ branch: "feat/y" }]);
    expect(parseLinkCommand("git push --force-with-lease origin +local:refs/heads/remote-b")).toMatchObject([{ branch: "remote-b" }]);
    expect(parseLinkCommand("git push origin HEAD")).toMatchObject([{ branch: null, remote: "origin" }]);
    expect(parseLinkCommand("git push --set-upstream origin feat/z")).toMatchObject([{ branch: "feat/z" }]);
    expect(parseLinkCommand("git push origin --delete old")).toEqual([]);
    expect(parseLinkCommand("git push --dry-run")).toEqual([]);
  });

  it("ignores text inside heredocs, quotes and substitutions", () => {
    const heredoc = `git commit -m "$(cat <<'EOF'
fix: don't "git push" from here; cd /nowhere && gh pr create
EOF
)"`;
    expect(parseLinkCommand(heredoc)).toEqual([{ kind: "commit", dir: null, unresolved: false, remote: null, branch: null, repo: null }]);
    const bare = `git commit -F - <<EOF
git push origin main
cd /elsewhere
EOF
git push`;
    expect(parseLinkCommand(bare)).toMatchObject([
      { kind: "commit", dir: null },
      { kind: "push", dir: null, branch: null },
    ]);
    expect(kinds(`echo "git push" && grep -n 'gh pr create' notes.md`)).toEqual([]);
  });

  it("gh pr create with --repo, --head and --body-file", () => {
    expect(parseLinkCommand('gh pr create --title "t: x" --body-file /tmp/body.md --base main')).toMatchObject([{ kind: "pr_create", repo: null, branch: null }]);
    expect(parseLinkCommand("cd wt && gh pr create -R acme/widgets -H feat/q -t T -b B")).toMatchObject([{ kind: "pr_create", dir: "wt", repo: "acme/widgets", branch: "feat/q" }]);
    expect(parseLinkCommand("gh pr create --repo=acme/widgets --head=feat/q --fill")).toMatchObject([{ repo: "acme/widgets", branch: "feat/q" }]);
    expect(kinds("gh pr view 12 --json state")).toEqual([]);
    expect(kinds("gh pr list --head feat/x")).toEqual([]);
  });

  it("non-matching commands", () => {
    for (const c of ["git status", "git log --oneline -5", 'grep "git push" notes.md', "cat commit.txt", "gh run list --branch push", "echo git commit", "rg 'gh pr create' -n .", "ls push commit", "git show HEAD:push.txt"]) {
      expect(kinds(c)).toEqual([]);
    }
  });

  it("nested shells, wrappers and control flow", () => {
    expect(parseLinkCommand("bash -c 'cd /r && git push'")).toMatchObject([{ kind: "push", dir: "/r" }]);
    expect(kinds("timeout 60 git push")).toEqual(["push"]);
    expect(kinds("GIT_TRACE=1 git commit -m x")).toEqual(["commit"]);
    expect(kinds("if git diff --quiet; then echo clean; else git commit -am wip; fi")).toEqual(["commit"]);
    expect(kinds("git push 2>&1 | tail -5")).toEqual(["push"]);
    expect(kinds("(cd /x && git push) || true")).toEqual(["push"]);
  });

  it("tokenize never throws and never invents a link from quoted text (property)", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (s) => {
        tokenize(s);
        const quoted = `echo '${s.replaceAll("'", "")}'`;
        expect(parseLinkCommand(quoted)).toEqual([]);
      }),
    );
  });
});

describe("repo and PR parsing", () => {
  it("GitHub owner/name from remote URLs", () => {
    expect(githubRepoOf("git@github.com:acme/widgets.git")).toBe("acme/widgets");
    expect(githubRepoOf("https://github.com/acme/widgets")).toBe("acme/widgets");
    expect(githubRepoOf("https://x-token@github.com/acme/wid.gets.git\n")).toBe("acme/wid.gets");
    expect(githubRepoOf("ssh://git@github.com/acme/widgets.git")).toBe("acme/widgets");
    expect(githubRepoOf("git@gitlab.com:acme/widgets.git")).toBeNull();
  });

  it("the PR URL on the last line of gh pr create output", () => {
    const out = "Warning: 2 uncommitted changes\n\nCreating pull request for feat/x into main in acme/widgets\n\nhttps://github.com/acme/widgets/pull/41\n";
    expect(lastPrUrl(out)).toEqual({ repo: "acme/widgets", number: 41, url: "https://github.com/acme/widgets/pull/41" });
    expect(lastPrUrl("nothing here")).toBeNull();
  });
});

// ---------------------------------------------------------------- against real git checkouts

let tmp = "";
let repo = "";
const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "link-hook-")));
  repo = path.join(tmp, "widgets");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "dev@example.com");
  git(repo, "config", "user.name", "Dev");
  git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "first");
  git(repo, "worktree", "add", "-q", "-b", "feat/wt", path.join(tmp, "wt"));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const at = new Date("2026-12-31T12:00:00.000Z");
const deps = { now: () => at, home: "/home/u", git: runGitSync };
const input = (command: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  session_id: "sess-1",
  transcript_path: "/x.jsonl",
  cwd: repo,
  permission_mode: "default",
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  tool_input: { command, description: "d" },
  tool_response: { stdout: "", stderr: "", interrupted: false, isImage: false },
  tool_use_id: "toolu_1",
  ...extra,
});

describe("hookEvents", () => {
  it("a push from the session's folder: repo, branch and HEAD from git", () => {
    const [e, ...rest] = hookEvents(input("git push -u origin main"), deps);
    expect(rest).toEqual([]);
    expect(LinkEventSchema.parse(e)).toEqual({
      v: 1,
      at: at.toISOString(),
      method: "hook",
      tool: "claude-code",
      session_id: "sess-1",
      agent_id: null,
      agent_type: null,
      kinds: ["push"],
      dir: repo,
      repo_root: repo,
      repo: "acme/widgets",
      branch: "main",
      sha: git(repo, "rev-parse", "HEAD").trim(),
      pr: null,
    });
  });

  it("a subagent working in another worktree: cd and -C resolve against the cwd", () => {
    const wt = path.join(tmp, "wt");
    const [e] = hookEvents(input("cd ../wt && git commit --allow-empty -m x", { agent_id: "agent-7", agent_type: "general-purpose" }), deps);
    expect(e).toMatchObject({ agent_id: "agent-7", agent_type: "general-purpose", kinds: ["commit"], dir: wt, repo_root: wt, branch: "feat/wt", repo: "acme/widgets" });
    const [c] = hookEvents(input(`git -C ${wt} push origin feat/wt`), deps);
    expect(c).toMatchObject({ dir: wt, branch: "feat/wt" });
  });

  it("a relative cd the shell already applied falls back to the reported cwd", () => {
    const wt = path.join(tmp, "wt");
    const [e] = hookEvents(input("cd wt && git push", { cwd: wt }), deps);
    expect(e).toMatchObject({ dir: wt, branch: "feat/wt" });
  });

  it("gh pr create: the PR URL from stdout, repo from the URL", () => {
    const stdout = "\nCreating pull request for feat/wt into main in acme/widgets\n\nhttps://github.com/acme/widgets/pull/57\n";
    const [e] = hookEvents(input("cd ../wt && gh pr create --title t --body-file /tmp/b.md", { tool_response: { stdout, stderr: "", interrupted: false, isImage: false } }), deps);
    expect(e).toMatchObject({ kinds: ["pr_create"], repo: "acme/widgets", branch: "feat/wt", pr: { number: 57, url: "https://github.com/acme/widgets/pull/57" } });
  });

  it("two directories give two events; no-match and non-Bash give none", () => {
    expect(hookEvents(input(`git commit --allow-empty -m a && cd ${path.join(tmp, "wt")} && git push`), deps).map((e) => e.dir)).toEqual([repo, path.join(tmp, "wt")]);
    expect(hookEvents(input("git status"), deps)).toEqual([]);
    expect(hookEvents({ ...input("git push"), tool_name: "Edit" }, deps)).toEqual([]);
    expect(hookEvents("not an object", deps)).toEqual([]);
  });

  it("outside a checkout: an event without repo facts", () => {
    const [e] = hookEvents(input("git push", { cwd: tmp }), deps);
    expect(e).toMatchObject({ dir: tmp, repo_root: null, repo: null, branch: null, sha: null });
  });
});

// ---------------------------------------------------------------- the CLI, installed as a copy

const NODE = process.execPath;

function runInstalled(hook: string, stdin: string): Promise<{ code: number | null; ms: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const p = spawn(NODE, [hook], { stdio: ["pipe", "pipe", "pipe"], cwd: tmp });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    p.on("close", (code) => {
      resolve({ code, ms: performance.now() - t0, stdout, stderr });
    });
    // Written in two chunks: the hook must read the stream to its end.
    p.stdin.write(stdin.slice(0, 10));
    setTimeout(() => p.stdin.end(stdin.slice(10)), 5);
  });
}

describe("link hook CLI", () => {
  let state = "";
  let hook = "";
  beforeAll(() => {
    state = path.join(tmp, "state");
    hook = path.join(state, "hooks", "link-hook.mjs");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.copyFileSync(LINK_HOOK_FILE, hook);
  });
  const lines = (): unknown[] => {
    const f = path.join(state, "links", "claude.jsonl");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown) : [];
  };

  it("appends one line per link event to <state>/links/claude.jsonl and prints nothing", async () => {
    const r = await runInstalled(hook, JSON.stringify(input("git push origin main")));
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(lines()).toHaveLength(1);
    expect(LinkEventSchema.parse(lines()[0])).toMatchObject({ repo: "acme/widgets", branch: "main", method: "hook" });
  });

  it("no match: exits 0 and writes nothing", async () => {
    const before = lines().length;
    const r = await runInstalled(hook, JSON.stringify(input("git status")));
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(lines()).toHaveLength(before);
  });

  it("bad input: exits 0 silently and logs its own error to a side file", async () => {
    const r = await runInstalled(hook, '{"tool_name":"Bash","tool_input":{"command":"git push"');
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(fs.readFileSync(path.join(state, "links", "hook-errors.log"), "utf8")).toMatch(/JSON/);
  });

  it("an unwritable links folder still exits 0", async () => {
    const ro = path.join(tmp, "ro-state");
    const h = path.join(ro, "hooks", "link-hook.mjs");
    fs.mkdirSync(path.dirname(h), { recursive: true });
    fs.copyFileSync(LINK_HOOK_FILE, h);
    fs.writeFileSync(path.join(ro, "links"), "a file, not a folder");
    const r = await runInstalled(h, JSON.stringify(input("git push")));
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
  });

  it("no-match path is fast (median of 20 runs)", async () => {
    const payload = JSON.stringify(input("pnpm vitest run packages/x.test.ts | tail -40"));
    const times: number[] = [];
    for (let i = 0; i < 20; i++) times.push((await runInstalled(hook, payload)).ms);
    const median = times.toSorted((a, b) => a - b)[10] ?? Infinity;
    // Generous bound for loaded CI machines; the measured figure is in STATUS.md.
    expect(median).toBeLessThan(250);
  });
});
