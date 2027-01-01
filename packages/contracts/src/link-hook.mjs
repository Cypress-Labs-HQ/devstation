// @ts-check
/**
 * Devstation link hook: a Claude Code `PostToolUse` hook on `Bash` that records which session made a
 * commit, a push or a pull request (STATUS.md "Outcomes"). `devstation agents setup` copies this file to
 * `<state dir>/hooks/link-hook.mjs` and registers it in `~/.claude/settings.json`; it runs from that
 * copy, so it must stay one dependency-free ES module.
 *
 * Input (code.claude.com/docs/en/hooks, read 2026-12-31): JSON on stdin with the common fields
 * `session_id`, `cwd`, `hook_event_name`, `agent_id` / `agent_type` (inside a subagent), and for
 * PostToolUse `tool_name`, `tool_input` (Bash: `command`) and `tool_response` (Bash: `stdout`, `stderr`,
 * `interrupted`, `isImage`). PostToolUse runs after a tool call succeeds.
 *
 * It only acts on commands that run `git commit`, `git push` or `gh pr create` (also `git -C <dir> …`,
 * after `cd <dir> &&`, and with `VAR=path; cd $VAR`). For each directory they ran in it appends one JSON
 * line to `<state dir>/links/claude.jsonl`: time, session, subagent, directory, repo root, GitHub
 * `owner/name` of the remote, branch, HEAD and the PR URL printed by `gh pr create`. It reads git with
 * `git -C <dir> rev-parse` and `git remote get-url`; it makes no network calls.
 *
 * It never blocks or fails a tool call: it always exits 0, and its own errors go to
 * `<state dir>/links/hook-errors.log`. The common no-match path reads stdin and one regex, nothing more.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** @typedef {"commit" | "push" | "pr_create"} LinkKind */

/**
 * One git/gh operation found in a command.
 * `dir`: where it ran, relative to the command's starting directory (null: that directory itself).
 * `unresolved`: the directory depends on something the parser cannot know (`cd -`, an unknown variable).
 * @typedef {{ kind: LinkKind, dir: string | null, unresolved: boolean, remote: string | null, branch: string | null, repo: string | null }} LinkOp
 */

/**
 * A link event line (contracts `LinkEventSchema`).
 * @typedef {{
 *   v: 1, at: string, method: "hook" | "backfill", tool: "claude-code" | "codex", session_id: string,
 *   agent_id: string | null, agent_type: string | null, kinds: LinkKind[], dir: string | null,
 *   repo_root: string | null, repo: string | null, branch: string | null, sha: string | null,
 *   pr: { number: number, url: string } | null
 * }} LinkEvent
 */

/** This file; `devstation agents setup` copies it to `<state dir>/hooks/link-hook.mjs`. */
export const LINK_HOOK_FILE = import.meta.filename;

/** Cheap pre-check over the raw command (or the raw hook JSON): could it run one of the three? */
export const LINK_COMMAND_HINT = /\bgit\b[\s\S]*?\b(?:commit|push)\b|\bgh\b[\s\S]*?\bpr\b[\s\S]*?\bcreate\b/;

const PR_URL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g;

// ---------------------------------------------------------------- tokenizer

/** @typedef {{ t: "word", v: string } | { t: "op", v: string }} Token */

const OPS = ["&&", "||", ";;", "|&", ";", "|", "&", "(", ")"];

/**
 * End index (exclusive) of a `$( … )` or `` ` … ` `` region starting at `i` (at the `$` or the backtick).
 * Quotes, nested substitutions and heredocs inside are skipped, so their text never counts.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
function skipSubst(s, i) {
  if (s[i] === "`") {
    let j = i + 1;
    while (j < s.length && s[j] !== "`") j += s[j] === "\\" ? 2 : 1;
    return Math.min(s.length, j + 1);
  }
  let depth = 0;
  let j = i + 1; // at "("
  /** @type {string[]} */
  const heredocs = [];
  while (j < s.length) {
    const c = s[j];
    if (c === "\\") j += 2;
    else if (c === "'") {
      const k = s.indexOf("'", j + 1);
      j = k < 0 ? s.length : k + 1;
    } else if (c === '"') j = skipDouble(s, j);
    else if (c === "$" && s[j + 1] === "(") j = skipSubst(s, j);
    else if (c === "`") j = skipSubst(s, j);
    else if (c === "<" && s[j + 1] === "<" && s[j + 2] !== "<") {
      const h = readHeredocDelimiter(s, j);
      heredocs.push(h.delim);
      j = h.end;
    } else if (c === "\n" && heredocs.length > 0) {
      j = skipHeredocBodies(s, j + 1, heredocs.splice(0));
    } else if (c === "(") {
      depth++;
      j++;
    } else if (c === ")") {
      depth--;
      j++;
      if (depth === 0) return j;
    } else j++;
  }
  return s.length;
}

/**
 * End index (exclusive) of a double-quoted string starting at `i`.
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
function skipDouble(s, i) {
  let j = i + 1;
  while (j < s.length && s[j] !== '"') {
    if (s[j] === "\\") j += 2;
    else if (s[j] === "$" && s[j + 1] === "(") j = skipSubst(s, j);
    else if (s[j] === "`") j = skipSubst(s, j);
    else j++;
  }
  return Math.min(s.length, j + 1);
}

/**
 * Reads the delimiter after `<<` / `<<-` at `i`.
 * @param {string} s
 * @param {number} i
 * @returns {{ delim: string, end: number }}
 */
function readHeredocDelimiter(s, i) {
  let j = i + 2;
  if (s[j] === "-") j++;
  while (s[j] === " " || s[j] === "\t") j++;
  let delim = "";
  while (j < s.length && !/[\s;&|<>()]/.test(s[j] ?? "")) {
    const c = s[j] ?? "";
    if (c === "'" || c === '"') {
      const k = s.indexOf(c, j + 1);
      delim += s.slice(j + 1, k < 0 ? s.length : k);
      j = k < 0 ? s.length : k + 1;
    } else if (c === "\\") {
      delim += s[j + 1] ?? "";
      j += 2;
    } else {
      delim += c;
      j++;
    }
  }
  return { delim, end: j };
}

/**
 * Skips heredoc bodies starting at line start `i`, one per delimiter in order; returns the index after them.
 * @param {string} s
 * @param {number} i
 * @param {readonly string[]} delims
 * @returns {number}
 */
function skipHeredocBodies(s, i, delims) {
  let j = i;
  for (const d of delims) {
    for (;;) {
      if (j >= s.length) return s.length;
      const nl = s.indexOf("\n", j);
      const line = s.slice(j, nl < 0 ? s.length : nl);
      j = nl < 0 ? s.length : nl + 1;
      if (line.replace(/^\t+/, "") === d) break;
    }
  }
  return j;
}

/**
 * Splits a shell command into words and control operators. Quoted text, substitutions, heredoc bodies
 * and comments never produce words of their own; a word keeps its quotes removed (substitutions are
 * kept as written). Redirections and their targets are dropped.
 * @param {string} s
 * @returns {Token[]}
 */
export function tokenize(s) {
  /** @type {Token[]} */
  const out = [];
  /** @type {string[]} */
  let pendingHeredocs = [];
  let word = "";
  let inWord = false;
  let skipNextWord = false;
  const flush = () => {
    if (inWord) {
      if (skipNextWord) skipNextWord = false;
      else out.push({ t: "word", v: word });
    }
    word = "";
    inWord = false;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i] ?? "";
    if (c === "\\") {
      if (s[i + 1] === "\n") i += 2;
      else {
        word += s[i + 1] ?? "";
        inWord = true;
        i += 2;
      }
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      flush();
      i++;
      continue;
    }
    if (c === "\n") {
      flush();
      out.push({ t: "op", v: ";" });
      i++;
      if (pendingHeredocs.length > 0) {
        i = skipHeredocBodies(s, i, pendingHeredocs);
        pendingHeredocs = [];
      }
      continue;
    }
    if (c === "#" && !inWord) {
      const nl = s.indexOf("\n", i);
      i = nl < 0 ? s.length : nl;
      continue;
    }
    if (c === "'") {
      const k = s.indexOf("'", i + 1);
      word += s.slice(i + 1, k < 0 ? s.length : k);
      inWord = true;
      i = k < 0 ? s.length : k + 1;
      continue;
    }
    if (c === '"') {
      const end = skipDouble(s, i);
      word += s.slice(i + 1, s[end - 1] === '"' ? end - 1 : end).replace(/\\(["\\$`])/g, "$1");
      inWord = true;
      i = end;
      continue;
    }
    if ((c === "$" && s[i + 1] === "(") || c === "`") {
      const end = skipSubst(s, i);
      word += s.slice(i, end);
      inWord = true;
      i = end;
      continue;
    }
    if (c === "<" && s[i + 1] === "<" && s[i + 2] !== "<") {
      flush();
      const h = readHeredocDelimiter(s, i);
      pendingHeredocs.push(h.delim);
      i = h.end;
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && s[i + 1] === ">")) {
      // A redirection: drop a leading fd number (`2>`), the operator, and its target word.
      if (inWord && /^\d+$/.test(word)) {
        word = "";
        inWord = false;
      } else flush();
      i++;
      while (s[i] === ">" || s[i] === "<" || s[i] === "&" || s[i] === "|") i++;
      skipNextWord = true;
      continue;
    }
    const op = OPS.find((o) => s.startsWith(o, i));
    if (op !== undefined) {
      flush();
      out.push({ t: "op", v: op });
      i += op.length;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------- parser

const LEADING_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "command", "nohup", "exec", "builtin"]);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/;

/**
 * Expands `$VAR`, `${VAR}` and a leading `~` with known values; null when something stays unknown.
 * @param {string} w
 * @param {ReadonlyMap<string, string>} vars
 * @param {string | undefined} home
 * @returns {string | null}
 */
function expand(w, vars, home) {
  let v = "";
  let last = 0;
  for (const m of w.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = m[1] ?? m[2] ?? "";
    const value = vars.get(name) ?? (name === "HOME" ? home : undefined);
    if (value === undefined) return null;
    v += w.slice(last, m.index) + value;
    last = m.index + m[0].length;
  }
  v += w.slice(last);
  if (v === "~" || v.startsWith("~/")) {
    if (home === undefined) return null;
    v = home + v.slice(1);
  }
  if (v.includes("$(") || v.includes("`")) return null;
  return v;
}

/**
 * `base` joined with `next` (absolute `next` replaces it); `base` null means the starting directory.
 * @param {string | null} base
 * @param {string} next
 * @returns {string}
 */
function joinDir(base, next) {
  if (path.isAbsolute(next) || base === null) return next;
  return path.join(base, next);
}

/**
 * The branch a `git push` refspec names on the remote: `src:dst` → dst, `src` → src, HEAD → null.
 * @param {string} spec
 * @returns {string | null}
 */
function refspecBranch(spec) {
  const s = spec.replace(/^\+/, "");
  const dst = s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
  const b = dst.replace(/^refs\/heads\//, "");
  return b === "" || b === "HEAD" || b.startsWith("refs/") ? null : b;
}

/**
 * The link operations a Bash command runs, in order. `cd` and `pushd` steps move the directory of the
 * operations after them; `git -C <dir>` moves only its own. Variables set with `NAME=value` (or
 * `export NAME=value`) as their own step are expanded in those directories.
 * @param {string} command
 * @param {{ home?: string | undefined }} [opts]
 * @returns {LinkOp[]}
 */
export function parseLinkCommand(command, opts = {}) {
  if (!LINK_COMMAND_HINT.test(command)) return [];
  return parseTokens(tokenize(command), opts.home, { dir: null, unresolved: false }, new Map(), 0);
}

/**
 * @param {Token[]} tokens
 * @param {string | undefined} home
 * @param {{ dir: string | null, unresolved: boolean }} start
 * @param {Map<string, string>} vars
 * @param {number} depth
 * @returns {LinkOp[]}
 */
function parseTokens(tokens, home, start, vars, depth) {
  /** @type {LinkOp[]} */
  const ops = [];
  let dir = start.dir;
  let unresolved = start.unresolved;
  /** @type {string[][]} */
  const segments = [[]];
  for (const t of tokens) {
    if (t.t === "op") segments.push([]);
    else segments.at(-1)?.push(t.v);
  }
  for (const seg of segments) {
    let i = 0;
    while (i < seg.length && LEADING_KEYWORDS.has(seg[i] ?? "")) i++;
    let assigned = false;
    let onlyAssignments = true;
    const words = seg.slice(i);
    const rest = [];
    for (const w of words) {
      const m = rest.length === 0 ? ASSIGNMENT.exec(w) : null;
      if (m !== null) {
        assigned = true;
        const value = expand(m[2] ?? "", vars, home);
        if (value !== null) vars.set(m[1] ?? "", value);
        else vars.delete(m[1] ?? "");
        continue;
      }
      onlyAssignments = false;
      rest.push(w);
    }
    if (assigned && onlyAssignments) continue;
    // A prefix assignment (`A=1 git push`) applies to that command only; it was recorded above, undo is
    // not worth it: directories rarely come from such variables.
    let prog = rest[0];
    let args = rest.slice(1);
    while (prog === "env" || prog === "sudo" || prog === "timeout" || prog === "nice") {
      if (prog === "timeout") {
        while (args[0]?.startsWith("-")) args = args.slice(1);
        args = args.slice(1); // the duration
      }
      while (args[0] !== undefined && (args[0].startsWith("-") || ASSIGNMENT.test(args[0]))) args = args.slice(1);
      prog = args[0];
      args = args.slice(1);
    }
    if (prog === undefined) continue;
    const name = path.basename(prog);
    if (name === "export" || name === "declare" || name === "local") {
      for (const w of args) {
        const m = ASSIGNMENT.exec(w);
        if (m === null) continue;
        const value = expand(m[2] ?? "", vars, home);
        if (value !== null) vars.set(m[1] ?? "", value);
      }
      continue;
    }
    if (name === "cd" || name === "pushd") {
      const target = args.find((a) => !a.startsWith("-") || a === "-");
      if (target === undefined || target === "-") {
        if (target === "-" || home === undefined) unresolved = true;
        else dir = home;
        continue;
      }
      const t = expand(target, vars, home);
      if (t === null) unresolved = true;
      else dir = joinDir(dir, t);
      continue;
    }
    if (name === "popd") {
      unresolved = true;
      continue;
    }
    if ((name === "bash" || name === "sh" || name === "zsh") && depth < 2) {
      const c = args.indexOf("-c");
      const script = c >= 0 ? args[c + 1] : undefined;
      if (script !== undefined) ops.push(...parseTokens(tokenize(script), home, { dir, unresolved }, new Map(vars), depth + 1));
      continue;
    }
    if (name === "git") ops.push(...gitOps(args, dir, unresolved, vars, home));
    else if (name === "gh") ops.push(...ghOps(args, dir, unresolved));
  }
  return ops;
}

/**
 * @param {string[]} args
 * @param {string | null} dir
 * @param {boolean} unresolved
 * @param {ReadonlyMap<string, string>} vars
 * @param {string | undefined} home
 * @returns {LinkOp[]}
 */
function gitOps(args, dir, unresolved, vars, home) {
  let d = dir;
  let u = unresolved;
  let i = 0;
  while (i < args.length && (args[i] ?? "").startsWith("-")) {
    const a = args[i] ?? "";
    if (a === "-C") {
      const t = expand(args[i + 1] ?? "", vars, home);
      if (t === null) u = true;
      else d = joinDir(d, t);
      i += 2;
    } else if (a === "-c" || a === "--git-dir" || a === "--work-tree" || a === "--namespace" || a === "--exec-path") i += 2;
    else i++;
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === "commit") {
    if (rest.includes("--dry-run")) return [];
    return [{ kind: "commit", dir: d, unresolved: u, remote: null, branch: null, repo: null }];
  }
  if (sub !== "push") return [];
  /** @type {string[]} */
  const positional = [];
  const withValue = new Set(["--repo", "-o", "--push-option", "--receive-pack", "--exec", "--signed", "--force-with-lease"]);
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j] ?? "";
    if (a === "--delete" || a === "-d" || a === "--dry-run" || a === "-n") return [];
    if (a === "--") continue;
    if (a.startsWith("-")) {
      if (withValue.has(a) && !a.includes("=") && a !== "--force-with-lease" && a !== "--signed") j++;
      continue;
    }
    positional.push(a);
  }
  const remote = positional[0] ?? null;
  const spec = positional.at(-1);
  const branch = positional.length >= 2 && spec !== undefined ? refspecBranch(spec) : null;
  return [{ kind: "push", dir: d, unresolved: u, remote, branch, repo: null }];
}

/**
 * @param {string[]} args
 * @param {string | null} dir
 * @param {boolean} unresolved
 * @returns {LinkOp[]}
 */
function ghOps(args, dir, unresolved) {
  let repo = null;
  let branch = null;
  /** @type {string[]} */
  const words = [];
  for (let j = 0; j < args.length; j++) {
    const a = args[j] ?? "";
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    const value = eq > 0 ? a.slice(eq + 1) : args[j + 1];
    if (flag === "-R" || flag === "--repo") {
      repo = value ?? null;
      if (eq < 0) j++;
    } else if (flag === "-H" || flag === "--head") {
      branch = value ?? null;
      if (eq < 0) j++;
    } else if (["-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-a", "--assignee", "-l", "--label", "-r", "--reviewer", "-m", "--milestone", "-p", "--project", "-T", "--template"].includes(flag)) {
      if (eq < 0) j++;
    } else if (!a.startsWith("-")) words.push(a);
  }
  if (words[0] !== "pr" || words[1] !== "create") return [];
  return [{ kind: "pr_create", dir, unresolved, remote: null, branch, repo: repo !== null && /^[^/\s]+\/[^/\s]+$/.test(repo) ? repo : null }];
}

// ---------------------------------------------------------------- repo facts

/**
 * GitHub `owner/name` from a remote URL (`git@github.com:o/n.git`, `https://github.com/o/n`, `ssh://…`);
 * null for any other host.
 * @param {string} url
 * @returns {string | null}
 */
export function githubRepoOf(url) {
  const m = /^(?:(?:https?|ssh|git):\/\/)?(?:[^@/\s]+@)?github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m === null ? null : `${m[1] ?? ""}/${m[2] ?? ""}`;
}

/**
 * The last GitHub pull request URL in a text (`gh pr create` prints it on its last line).
 * @param {string} text
 * @returns {{ repo: string, number: number, url: string } | null}
 */
export function lastPrUrl(text) {
  /** @type {{ repo: string, number: number, url: string } | null} */
  let last = null;
  for (const m of text.matchAll(PR_URL)) last = { repo: `${m[1] ?? ""}/${m[2] ?? ""}`, number: Number(m[3]), url: m[0] };
  return last;
}

/**
 * Runs git, returning stdout or null on any failure. GIT_* variables of the caller are not passed on.
 * @param {string} dir
 * @param {readonly string[]} args
 * @returns {string | null}
 */
export function runGitSync(dir, args) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { GIT_TERMINAL_PROMPT: "0" };
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  try {
    return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"], env });
  } catch {
    return null;
  }
}

/**
 * Repo root, HEAD and branch of a directory, or null when it is not a git checkout (or is gone).
 * @param {string} dir
 * @param {(dir: string, args: readonly string[]) => string | null} git
 * @returns {{ root: string, sha: string | null, branch: string | null } | null}
 */
export function gitHead(dir, git) {
  const out = git(dir, ["rev-parse", "--show-toplevel", "HEAD", "--abbrev-ref", "HEAD"]);
  if (out === null) {
    // A repo without commits has no HEAD: still a checkout.
    const top = git(dir, ["rev-parse", "--show-toplevel"])?.trim();
    return top === undefined || top === "" ? null : { root: top, sha: null, branch: null };
  }
  const [root, sha, branch] = out.split("\n").map((l) => l.trim());
  if (root === undefined || root === "") return null;
  return { root, sha: sha !== undefined && /^[0-9a-f]{7,64}$/.test(sha) ? sha : null, branch: branch === undefined || branch === "" || branch === "HEAD" ? null : branch };
}

/**
 * GitHub `owner/name` of a remote of a checkout (a remote given as a URL is parsed directly).
 * @param {string} root
 * @param {string | null} remote
 * @param {(dir: string, args: readonly string[]) => string | null} git
 * @returns {string | null}
 */
export function remoteRepo(root, remote, git) {
  const r = remote ?? "origin";
  if (r.includes("/") || r.includes(":")) return githubRepoOf(r);
  const url = git(root, ["remote", "get-url", r]);
  return url === null ? null : githubRepoOf(url);
}

// ---------------------------------------------------------------- hook input to events

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isObj(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * @param {unknown} v
 * @returns {string | null}
 */
function str(v) {
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * The text a tool printed: Bash `tool_response.stdout` and `.stderr`, or the response itself as a string.
 * @param {unknown} r
 * @returns {string}
 */
function responseText(r) {
  if (typeof r === "string") return r;
  if (!isObj(r)) return "";
  return [r.stdout, r.stderr].filter((x) => typeof x === "string").join("\n");
}

/**
 * Link events for one Bash call: one per directory its operations ran in.
 * `fallbackToCwd` (the hook): when a directory is not a checkout, try the reported cwd, which a relative
 * `cd` may already have moved. The backfill reads the cwd from before the command and turns it off.
 * @param {{ tool: "claude-code" | "codex", method: "hook" | "backfill", session_id: string, agent_id: string | null, agent_type: string | null, cwd: string | null, command: string, output: string, at: Date, fallbackToCwd?: boolean }} call
 * @param {{ home?: string | undefined, git: (dir: string, args: readonly string[]) => string | null }} deps
 * @returns {LinkEvent[]}
 */
export function linkEventsOf(call, deps) {
  const ops = parseLinkCommand(call.command, { home: deps.home });
  if (ops.length === 0) return [];
  /** @type {Map<string, LinkOp[]>} */
  const byDir = new Map();
  for (const op of ops) {
    /** @type {string | null} */
    let target = call.cwd;
    if (!op.unresolved && op.dir !== null) target = call.cwd !== null ? path.resolve(call.cwd, op.dir) : path.isAbsolute(op.dir) ? op.dir : null;
    const key = target ?? "";
    byDir.set(key, [...(byDir.get(key) ?? []), op]);
  }
  const pr = lastPrUrl(call.output);
  /** @type {LinkEvent[]} */
  const out = [];
  for (const [dir, list] of byDir) {
    // The directory as the command names it; when it is not a checkout (e.g. a relative `cd` the shell
    // already applied to the reported cwd), the reported cwd.
    /** @type {string[]} */
    const candidates = [];
    for (const c of call.fallbackToCwd === false ? [dir] : [dir, call.cwd]) if (c !== null && c !== "" && !candidates.includes(c)) candidates.push(c);
    /** @type {{ root: string, sha: string | null, branch: string | null } | null} */
    let head = null;
    /** @type {string | null} */
    let used = null;
    for (const c of candidates) {
      head = gitHead(c, deps.git);
      if (head !== null) {
        used = c;
        break;
      }
    }
    const kinds = /** @type {LinkKind[]} */ (["commit", "push", "pr_create"]).filter((k) => list.some((o) => o.kind === k));
    const push = list.findLast((o) => o.kind === "push");
    const create = list.findLast((o) => o.kind === "pr_create");
    const repoFromRemote = head === null ? null : remoteRepo(head.root, push?.remote ?? null, deps.git);
    const withPr = create !== undefined ? pr : null;
    out.push({
      v: 1,
      at: call.at.toISOString(),
      method: call.method,
      tool: call.tool,
      session_id: call.session_id,
      agent_id: call.agent_id,
      agent_type: call.agent_type,
      kinds,
      dir: used ?? (dir === "" ? null : dir),
      repo_root: head?.root ?? null,
      repo: withPr?.repo ?? create?.repo ?? repoFromRemote,
      branch: push?.branch ?? create?.branch ?? head?.branch ?? null,
      sha: head?.sha ?? null,
      pr: withPr === null ? null : { number: withPr.number, url: withPr.url },
    });
  }
  return out;
}

/**
 * Link events from a Claude Code PostToolUse hook input.
 * @param {unknown} input
 * @param {{ now: () => Date, home?: string | undefined, git: (dir: string, args: readonly string[]) => string | null }} deps
 * @returns {LinkEvent[]}
 */
export function hookEvents(input, deps) {
  if (!isObj(input) || input.tool_name !== "Bash") return [];
  const command = isObj(input.tool_input) ? str(input.tool_input.command) : null;
  const session = str(input.session_id);
  if (command === null || session === null) return [];
  return linkEventsOf(
    {
      tool: "claude-code",
      method: "hook",
      session_id: session,
      agent_id: str(input.agent_id),
      agent_type: str(input.agent_type),
      cwd: str(input.cwd),
      command,
      output: responseText(input.tool_response),
      at: deps.now(),
    },
    deps,
  );
}

// ---------------------------------------------------------------- CLI

/** Errors logged past this size are dropped, so a broken hook cannot fill the disk. */
const ERROR_LOG_MAX_BYTES = 1024 * 1024;

/**
 * @param {string} linksDir
 * @param {unknown} err
 */
function logError(linksDir, err) {
  try {
    fs.mkdirSync(linksDir, { recursive: true });
    const file = path.join(linksDir, "hook-errors.log");
    if (fs.existsSync(file) && fs.statSync(file).size > ERROR_LOG_MAX_BYTES) return;
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), error: err instanceof Error ? (err.stack ?? err.message) : String(err) })}\n`);
  } catch {
    // Nowhere left to report it; the tool call must not notice.
  }
}

/** @returns {Promise<string>} */
async function readStdin() {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : /** @type {Buffer} */ (c));
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The hook entry point. The state dir is the parent of the folder holding this file.
 * @param {string} hookDir
 */
export async function runHook(hookDir) {
  const linksDir = path.join(hookDir, "..", "links");
  try {
    const text = await readStdin();
    if (!LINK_COMMAND_HINT.test(text)) return;
    const events = hookEvents(JSON.parse(text), { now: () => new Date(), home: process.env.HOME, git: runGitSync });
    if (events.length === 0) return;
    fs.mkdirSync(linksDir, { recursive: true });
    fs.appendFileSync(path.join(linksDir, "claude.jsonl"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  } catch (err) {
    logError(linksDir, err);
  }
}

if (import.meta.main) {
  await runHook(import.meta.dirname);
  process.exitCode = 0;
}
