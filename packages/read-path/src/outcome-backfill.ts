/**
 * Outcomes backfill (STATUS.md "Outcomes"): link events for history, from the raw agent logs, best effort.
 *
 * - Claude Code: `tool_result` records of Bash that succeeded; the command is `tool_input.command` (else
 *   `tool_parameters.full_command`), never truncated. Tool output is not logged, so no PR URLs.
 * - Codex: `codex.tool_result` of `exec_command` (or `shell`) that succeeded; `arguments.cmd` (a string,
 *   or an argv whose `-c`/`-lc` script is taken), `arguments.workdir`, and the logged `output`, from
 *   which a `gh pr create` URL is read.
 *
 * Commands are parsed as the link hook parses them (`cd X &&`, `git -C X`, `VAR=path; cd $VAR`). The
 * directory they start in: Codex `workdir`, else the folder the agent's own log records for that tool
 * call (Claude transcripts carry a `cwd` on every entry) or for the session's start. Repo and branch come
 * from the command (push refspec, `gh pr create --head/--repo`), else from git on that directory as it
 * is now; a removed Devstation worktree falls back to its registry entry (repo root and branch). HEAD is
 * not recorded (today's HEAD is not the one pushed then). The PR lookup is the outcome checker's.
 */
import fs from "node:fs";
import path from "node:path";
import { AGENT_TOOLS, LINK_FILES, RegistrySchema, STATE_FILES, agentSignalPrefix, type AgentTool, type LinkEvent, type OutcomesBackfillResult, type StoreClient } from "@devstation/contracts";
import { gitHead, linkEventsOf, remoteRepo, LINK_COMMAND_HINT } from "@devstation/contracts/link-hook";
import { decodeObject, strAttr, type DecodedRecord } from "./decode.ts";
import { eventNameOf, sessionIdOf } from "./normalize.ts";

export interface RegisteredWorktree {
  path: string;
  repo_root: string;
  branch: string;
}

export interface BackfillDeps {
  store: StoreClient;
  git: (dir: string, args: readonly string[]) => string | null;
  /** The folder a tool call started in (per call when the log has it, else the session's start); null when unknown. */
  cwdOf: (tool: AgentTool, sessionId: string, callId: string | null) => Promise<string | null>;
  /** Devstation worktrees as the registry records them, reaped ones included. */
  worktrees: () => Promise<readonly RegisteredWorktree[]>;
  home?: string | undefined;
}

export type BackfillReport = Omit<OutcomesBackfillResult, "dry_run" | "linked_to_pr" | "sessions_linked_to_pr" | "check">;

interface Call {
  tool: AgentTool;
  session: string;
  agentId: string | null;
  callId: string | null;
  at: number;
  command: string;
  workdir: string | null;
  output: string;
  ok: boolean;
}

function parseJson(s: string | null): unknown {
  if (s === null) return null;
  try {
    return JSON.parse(s) as unknown;
  } catch {
    return null;
  }
}

function field(o: unknown, k: string): unknown {
  return typeof o === "object" && o !== null && !Array.isArray(o) ? (o as Record<string, unknown>)[k] : undefined;
}

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** A Codex argv as one command: the script after `-c`/`-lc`, else the words joined. */
function argvCommand(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return null;
  const words = v.filter((x): x is string => typeof x === "string");
  if (words.length !== v.length) return null;
  const i = words.findIndex((w) => w === "-c" || w === "-lc");
  return i >= 0 ? (words[i + 1] ?? null) : words.join(" ");
}

/** The Bash call a record holds, or null for any other record. */
function callOf(tool: AgentTool, rec: DecodedRecord): Call | null {
  if (rec.signal !== "logs") return null;
  const name = eventNameOf(tool, rec);
  const session = sessionIdOf(tool, rec);
  if (session === null) return null;
  const ok = strAttr(rec, "success") === "true" || rec.attributes.success === true;
  const at = rec.at ?? 0;
  if (tool === "claude-code") {
    if (name !== "claude_code.tool_result" || strAttr(rec, "tool_name") !== "Bash") return null;
    const command = text(field(parseJson(strAttr(rec, "tool_input")), "command")) ?? text(field(parseJson(strAttr(rec, "tool_parameters")), "full_command"));
    if (command === null) return null;
    return { tool, session, agentId: strAttr(rec, "agent_id"), callId: strAttr(rec, "tool_use_id"), at, command, workdir: null, output: "", ok };
  }
  const toolName = strAttr(rec, "tool_name");
  if (name !== "codex.tool_result" || (toolName !== "exec_command" && toolName !== "shell" && toolName !== "local_shell")) return null;
  const args = parseJson(strAttr(rec, "arguments"));
  const command = argvCommand(field(args, "cmd")) ?? argvCommand(field(args, "command"));
  if (command === null) return null;
  return { tool, session, agentId: null, callId: strAttr(rec, "call_id"), at, command, workdir: text(field(args, "workdir")), output: strAttr(rec, "output") ?? "", ok };
}

function within(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`);
}

/** Scans every raw agent log object (read-only). */
export async function scanBackfill(deps: BackfillDeps): Promise<{ events: LinkEvent[]; report: BackfillReport }> {
  // git answers are the same for the whole scan; many calls share a folder.
  const cache = new Map<string, string | null>();
  const git = (dir: string, args: readonly string[]): string | null => {
    const k = `${dir}\0${args.join("\0")}`;
    if (!cache.has(k)) cache.set(k, deps.git(dir, args));
    return cache.get(k) ?? null;
  };
  const worktrees = await deps.worktrees();
  const gaps = { no_directory: 0, directory_gone: 0, not_a_checkout: 0, no_github_remote: 0, no_branch: 0 };
  let objects = 0;
  let scanned = 0;
  let matched = 0;
  const events: LinkEvent[] = [];
  for (const tool of AGENT_TOOLS) {
    const keys = (await deps.store.list(agentSignalPrefix(tool, "logs"))).map((o) => o.key).toSorted();
    for (const key of keys) {
      const bytes = await deps.store.get(key);
      if (bytes === null) continue;
      objects++;
      let records: DecodedRecord[];
      try {
        records = decodeObject(bytes).records;
      } catch {
        continue;
      }
      for (const rec of records) {
        const call = callOf(tool, rec);
        if (call === null) continue;
        scanned++;
        if (!call.ok || !LINK_COMMAND_HINT.test(call.command)) continue;
        const cwd = call.workdir ?? (await deps.cwdOf(tool, call.session, call.callId));
        const found = linkEventsOf(
          { tool, method: "backfill", session_id: call.session, agent_id: call.agentId, agent_type: null, cwd, command: call.command, output: call.output, at: new Date(call.at), fallbackToCwd: false },
          { home: deps.home, git },
        );
        if (found.length > 0) matched++;
        for (const e of found) events.push(resolveGone({ ...e, sha: null }, worktrees, git));
      }
    }
  }
  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || (a.session_id < b.session_id ? -1 : 1));
  const byTool: Record<string, { events: number; sessions: number }> = {};
  for (const tool of AGENT_TOOLS) {
    const mine = events.filter((e) => e.tool === tool);
    if (mine.length > 0) byTool[tool] = { events: mine.length, sessions: new Set(mine.map((e) => e.session_id)).size };
  }
  let resolved = 0;
  for (const e of events) {
    if (e.repo !== null && e.branch !== null) resolved++;
    else if (e.dir === null) gaps.no_directory++;
    else if (e.repo_root === null) gaps[fs.existsSync(e.dir) ? "not_a_checkout" : "directory_gone"]++;
    else if (e.repo === null) gaps.no_github_remote++;
    else gaps.no_branch++;
  }
  return {
    events,
    report: {
      objects_scanned: objects,
      commands_scanned: scanned,
      commands_matched: matched,
      events: events.length,
      sessions: new Set(events.map((e) => `${e.tool}/${e.session_id}`)).size,
      by_tool: byTool,
      resolved,
      with_pr_url: events.filter((e) => e.pr !== null).length,
      gaps,
    },
  };
}

/** A folder that is no longer a checkout, inside a registered worktree: that worktree's repo and branch. */
function resolveGone(e: LinkEvent, worktrees: readonly RegisteredWorktree[], git: (dir: string, args: readonly string[]) => string | null): LinkEvent {
  if (e.repo_root !== null || e.dir === null) return e;
  const dir = e.dir;
  const wt = worktrees.filter((w) => within(dir, w.path)).toSorted((a, b) => b.path.length - a.path.length)[0];
  if (wt === undefined) return e;
  const main = gitHead(wt.repo_root, git);
  if (main === null) return e;
  return { ...e, repo_root: null, repo: e.repo ?? remoteRepo(main.root, null, git), branch: e.branch ?? wt.branch };
}

/** Replaces `<stateDir>/links/backfill.jsonl` (temp file + rename). */
export function writeBackfill(stateDir: string, events: readonly LinkEvent[]): string {
  const file = path.join(stateDir, LINK_FILES.backfill);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  fs.renameSync(tmp, file);
  return file;
}

/** Registry worktrees with their branch (reaped entries included); none when the registry is missing. */
export function registeredWorktrees(stateDir: string): Promise<RegisteredWorktree[]> {
  try {
    const reg = RegistrySchema.parse(JSON.parse(fs.readFileSync(path.join(stateDir, STATE_FILES.registry), "utf8")));
    return Promise.resolve(reg.worktrees.map((w) => ({ path: w.path, repo_root: w.repo_root, branch: w.branch })));
  } catch {
    return Promise.resolve([]);
  }
}
