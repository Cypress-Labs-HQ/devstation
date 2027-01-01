/**
 * `devstation agents setup` (DESIGN.md "Telemetry sources"): user-level telemetry and MCP
 * registration for Claude Code and Codex. Both tools ignore telemetry settings in a repository,
 * so everything here is written under the user's home directory.
 *
 * Checked against the live docs on 2026-12-17; prompt logging re-checked on 2026-12-31
 * (code.claude.com/docs/en/monitoring-usage: `OTEL_LOG_USER_PROMPTS=1`, text in the `user_prompt`
 * event's `prompt`; learn.chatgpt.com/docs/config-file/config-reference: `otel.log_user_prompt`,
 * "Opt in to exporting raw user prompts"):
 * - Claude Code: `env` block of `~/.claude/settings.json` (code.claude.com monitoring-usage,
 *   env-vars). User-scoped MCP servers live in `~/.claude.json` under `mcpServers`, as
 *   `{ "type": "http", "url": ... }` (code.claude.com mcp; `claude mcp add --transport http
 *   --scope user` writes the same entry).
 * - Codex: `[otel]` with one exporter table per signal and full `/v1/<signal>` endpoints, and
 *   `[mcp_servers.<name>] url = ...` for streamable HTTP (developers.openai.com codex
 *   config-advanced and config-reference).
 *
 * Every merge preserves unrelated keys, backs the original up before writing, and is idempotent:
 * a file whose parsed content already matches is not rewritten. Codex's TOML is re-serialized,
 * so comments in `config.toml` survive only in the backup.
 */
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { LINK_FILES, defaultConfig, type DevstationConfig } from "@devstation/contracts";
import { LINK_HOOK_FILE } from "@devstation/contracts/link-hook";

export const MCP_SERVER_NAME = "devstation";

export const AGENT_FILES = {
  claudeSettings: ".claude/settings.json",
  claudeState: ".claude.json",
  codexConfig: ".codex/config.toml",
} as const;

const otlpBase = (config: DevstationConfig): string => `http://localhost:${config.ports.otlp_http}`;

export function mcpUrl(config: DevstationConfig): string {
  return `http://127.0.0.1:${config.ports.daemon}/mcp`;
}

/** Claude Code's prompt-text switch, written only while `agents.log_user_prompts` is on. */
const CLAUDE_PROMPTS_ENV = "OTEL_LOG_USER_PROMPTS";

/**
 * The Claude Code `env` block (DESIGN.md "Claude Code"). No `OTEL_RESOURCE_ATTRIBUTES`: the shell hook
 * sets it. Without `agents.log_user_prompts`, no `OTEL_LOG_USER_PROMPTS` (prompts stay redacted).
 */
export function claudeEnv(config: DevstationConfig): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
    OTEL_METRICS_EXPORTER: "otlp",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_TRACES_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_ENDPOINT: otlpBase(config),
    ...(config.agents.log_user_prompts ? { [CLAUDE_PROMPTS_ENV]: "1" } : {}),
    OTEL_LOG_TOOL_DETAILS: "1",
    OTEL_LOG_TOOL_CONTENT: "1",
  };
}

/**
 * Env keys removed from the Claude Code `env` block. A settings `env` value replaces the shell's,
 * so `OTEL_RESOURCE_ATTRIBUTES` there would hide the worktree tag, and a per-signal endpoint or
 * protocol would send that signal somewhere other than the collector.
 */
export const CLAUDE_CONFLICTING_ENV = [
  "OTEL_RESOURCE_ATTRIBUTES",
  ...["LOGS", "METRICS", "TRACES"].flatMap((s) => [`OTEL_EXPORTER_OTLP_${s}_ENDPOINT`, `OTEL_EXPORTER_OTLP_${s}_PROTOCOL`]),
];

/** The keys setup removes from the `env` block: the conflicting ones, and prompt logging when it is off. */
export function claudeRemovedEnv(config: DevstationConfig): string[] {
  return config.agents.log_user_prompts ? CLAUDE_CONFLICTING_ENV : [...CLAUDE_CONFLICTING_ENV, CLAUDE_PROMPTS_ENV];
}

export function claudeMcpEntry(config: DevstationConfig): { type: "http"; url: string } {
  return { type: "http", url: mcpUrl(config) };
}

/** The Codex `[otel]` keys devstation owns (DESIGN.md "Codex"). */
export function codexOtel(config: DevstationConfig): Record<string, unknown> {
  const exporter = (signal: string): Record<string, unknown> => ({
    "otlp-http": { endpoint: `${otlpBase(config)}/v1/${signal}`, protocol: "binary" },
  });
  return {
    environment: "local",
    log_user_prompt: config.agents.log_user_prompts,
    exporter: exporter("logs"),
    trace_exporter: exporter("traces"),
    metrics_exporter: exporter("metrics"),
  };
}

// ---------------------------------------------------------------- pure merges

export interface Merge {
  content: string;
  changed: boolean;
  /** Keys removed because they conflict with the setup. */
  removed: string[];
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonObject(text: string | null, what: string): Obj {
  if (text === null || text.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (err) {
    throw new Error(`${what}: invalid JSON (${err instanceof Error ? err.message : String(err)}); not modified`, { cause: err });
  }
  if (!isObj(v)) throw new Error(`${what}: expected a JSON object; not modified`);
  return v;
}

function jsonMerge(before: Obj, after: Obj, removed: string[] = []): Merge {
  return { content: `${JSON.stringify(after, null, 2)}\n`, changed: !isDeepStrictEqual(before, after), removed };
}

// ---------------------------------------------------------------- link hook (STATUS.md "Outcomes")

/**
 * The link hook as registered (code.claude.com/docs/en/hooks: `hooks.PostToolUse[]` groups of
 * `{ matcher, hooks: [{ type: "command", command, timeout }] }`, timeout in seconds). Synchronous, not
 * `async: true`: the docs say a `claude -p` run kills async hooks still running at teardown, and the hook
 * takes milliseconds.
 */
export interface LinkHook {
  command: string;
}

export const LINK_HOOK_TIMEOUT_SECONDS = 10;
/** How `removed` names setup's own PostToolUse entry when it takes it out. */
export const LINK_HOOK_REMOVED = "hooks.PostToolUse: link-hook";

/** The hook command: this Node binary (absolute, so a shell without nvm on PATH still finds it) on the installed copy. */
export function linkHookCommand(stateDir: string, nodePath: string): LinkHook {
  return { command: `"${nodePath}" "${path.join(stateDir, LINK_FILES.hook)}"` };
}

/** True for a handler command that runs an installed link hook (any state dir). */
function isLinkHookCommand(cmd: unknown): boolean {
  return typeof cmd === "string" && /[/\\]hooks[/\\]link-hook\.mjs"?\s*$/.test(cmd);
}

function linkHookGroup(hook: LinkHook): Obj {
  return { matcher: "Bash", hooks: [{ type: "command", command: hook.command, timeout: LINK_HOOK_TIMEOUT_SECONDS }] };
}

/**
 * `hooks` with every link-hook handler taken out of PostToolUse (a group left empty by that goes too)
 * and, when `hook` is given, setup's own group appended. Every other hook, group and event is kept as is.
 */
function withLinkHook(hooks: unknown, hook: LinkHook | null): { hooks: Obj; removedOurs: boolean } {
  const all: Obj = isObj(hooks) ? { ...hooks } : {};
  const groups = Array.isArray(all.PostToolUse) ? (all.PostToolUse as unknown[]) : [];
  let removedOurs = false;
  const kept: unknown[] = [];
  for (const g of groups) {
    if (!isObj(g) || !Array.isArray(g.hooks)) {
      kept.push(g);
      continue;
    }
    const handlers = (g.hooks as unknown[]).filter((h) => !(isObj(h) && isLinkHookCommand(h.command)));
    if (handlers.length === g.hooks.length) kept.push(g);
    else {
      removedOurs = true;
      if (handlers.length > 0) kept.push({ ...g, hooks: handlers });
    }
  }
  if (hook !== null) kept.push(linkHookGroup(hook));
  if (kept.length > 0) all.PostToolUse = kept;
  else delete all.PostToolUse;
  return { hooks: all, removedOurs };
}

/**
 * `hook` null: leave hooks alone (callers without a state dir). Given: with `agents.link_outcomes` the
 * entry is present exactly once; without it setup's own entry is removed (`removed` says so).
 */
export function mergeClaudeSettings(text: string | null, config: DevstationConfig, hook: LinkHook | null = null): Merge {
  const before = parseJsonObject(text, "Claude Code settings");
  const oldEnv = isObj(before.env) ? before.env : {};
  const removed = claudeRemovedEnv(config).filter((k) => k in oldEnv);
  const env = Object.fromEntries(Object.entries(oldEnv).filter(([k]) => !removed.includes(k)));
  const after: Obj = { ...before, env: { ...env, ...claudeEnv(config) } };
  if (hook !== null) {
    const on = config.agents.link_outcomes;
    const h = withLinkHook(before.hooks, on ? hook : null);
    // An emptied `hooks` goes when setup emptied it (or there was none); a user's own `{}` stays.
    if (Object.keys(h.hooks).length > 0) after.hooks = h.hooks;
    else if (!isObj(before.hooks) || h.removedOurs) delete after.hooks;
    if (!on && h.removedOurs) removed.push(LINK_HOOK_REMOVED);
  }
  return jsonMerge(before, after, removed);
}

export function mergeClaudeJson(text: string | null, config: DevstationConfig): Merge {
  const before = parseJsonObject(text, "Claude Code state (~/.claude.json)");
  const servers = isObj(before.mcpServers) ? before.mcpServers : {};
  return jsonMerge(before, { ...before, mcpServers: { ...servers, [MCP_SERVER_NAME]: claudeMcpEntry(config) } });
}

/** smol-toml returns null-prototype tables; copy them into plain objects so deep equality is structural. */
function toPlain(v: Obj): Obj {
  const conv = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(conv);
    if (typeof x === "object" && x !== null && Object.getPrototypeOf(x) === null) {
      return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, conv(y)]));
    }
    return x;
  };
  return conv(v) as Obj;
}

export function mergeCodexConfig(text: string | null, config: DevstationConfig): Merge {
  let before: Obj;
  try {
    before = text === null ? {} : toPlain(parseToml(text));
  } catch (err) {
    throw new Error(`Codex config: invalid TOML (${err instanceof Error ? err.message : String(err)}); not modified`, { cause: err });
  }
  const otel = isObj(before.otel) ? before.otel : {};
  const servers = isObj(before.mcp_servers) ? before.mcp_servers : {};
  const after: Obj = {
    ...before,
    otel: { ...otel, ...codexOtel(config) },
    mcp_servers: { ...servers, [MCP_SERVER_NAME]: { url: mcpUrl(config) } },
  };
  const changed = !isDeepStrictEqual(before, after);
  return { content: changed || text === null ? `${stringifyToml(after)}\n` : text, changed, removed: [] };
}

// ---------------------------------------------------------------- setup

export interface FileChange {
  file: string;
  action: "create" | "update" | "unchanged";
  /** Copy of the previous file, written before the update. */
  backup: string | null;
  removed: string[];
  content: string;
}

export interface AgentsSetupOptions {
  home: string;
  dryRun: boolean;
  config?: DevstationConfig;
  now?: () => Date;
  /**
   * The Devstation state dir. Given: the link hook is copied to `<stateDir>/hooks/link-hook.mjs` and
   * registered (or, with `agents.link_outcomes` off, unregistered). Omitted: hooks are left alone.
   */
  stateDir?: string;
  /** Node binary the hook command runs (default: the one running setup). */
  nodePath?: string;
}

export interface AgentsSetupResult {
  dryRun: boolean;
  changes: FileChange[];
}

function readOrNull(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.devstation-${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600 });
  fs.renameSync(tmp, file);
}

export async function agentsSetup(opts: AgentsSetupOptions): Promise<AgentsSetupResult> {
  const config = opts.config ?? defaultConfig();
  const stamp = (opts.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const hook = opts.stateDir === undefined ? null : linkHookCommand(opts.stateDir, opts.nodePath ?? process.execPath);
  const plan: [string, (t: string | null, c: DevstationConfig) => Merge][] = [
    [path.join(opts.home, AGENT_FILES.claudeSettings), (t, c) => mergeClaudeSettings(t, c, hook)],
    [path.join(opts.home, AGENT_FILES.claudeState), mergeClaudeJson],
    [path.join(opts.home, AGENT_FILES.codexConfig), mergeCodexConfig],
  ];
  // The hook copy, while the hook is on (turning it off leaves the file; nothing runs it then).
  if (opts.stateDir !== undefined && config.agents.link_outcomes) {
    const source = fs.readFileSync(LINK_HOOK_FILE, "utf8");
    plan.push([path.join(opts.stateDir, LINK_FILES.hook), (t) => ({ content: source, changed: t !== source, removed: [] })]);
  }
  // Plan everything first so a parse error in one file leaves all of them untouched.
  const planned = plan.map(([file, merge]) => {
    const text = readOrNull(file);
    return { file, text, merge: merge(text, config) };
  });
  const changes: FileChange[] = [];
  for (const { file, text, merge } of planned) {
    const action = text === null ? "create" : merge.changed ? "update" : "unchanged";
    let backup: string | null = null;
    if (!opts.dryRun && action !== "unchanged") {
      if (text !== null) {
        backup = `${file}.devstation-backup-${stamp}`;
        fs.copyFileSync(file, backup);
      }
      writeAtomic(file, merge.content);
    }
    changes.push({ file, action, backup, removed: merge.removed, content: merge.content });
  }
  return Promise.resolve({ dryRun: opts.dryRun, changes });
}

// ---------------------------------------------------------------- doctor checks

export interface SettingsCheck {
  ok: boolean;
  detail: string;
}

function safe<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

/** Problems with the link hook: settings entry and installed copy (empty when it is set up as configured). */
function linkHookProblems(settings: Obj | null, config: DevstationConfig, stateDir: string): string[] {
  const groups = isObj(settings?.hooks) && Array.isArray(settings.hooks.PostToolUse) ? (settings.hooks.PostToolUse as unknown[]) : [];
  const commands = groups.flatMap((g) => (isObj(g) && Array.isArray(g.hooks) ? (g.hooks as unknown[]) : [])).flatMap((h) => (isObj(h) && isLinkHookCommand(h.command) ? [h.command] : []));
  const file = path.join(stateDir, LINK_FILES.hook);
  if (!config.agents.link_outcomes) return commands.length > 0 ? ["link hook registered although agents.link_outcomes is off"] : [];
  const problems: string[] = [];
  const mine = commands.filter((c) => typeof c === "string" && c.endsWith(`"${file}"`));
  if (mine.length !== 1) problems.push(`link hook not registered under hooks.PostToolUse (matcher Bash) for ${file}`);
  const node = /^"([^"]+)"/.exec(typeof mine[0] === "string" ? mine[0] : "")?.[1];
  if (node !== undefined && !fs.existsSync(node)) problems.push(`link hook runs ${node}, which no longer exists`);
  const copy = readOrNull(file);
  if (copy === null) problems.push(`link hook copy ${file} missing`);
  else if (copy !== fs.readFileSync(LINK_HOOK_FILE, "utf8")) problems.push(`link hook copy ${file} differs from this version`);
  return problems;
}

/** `stateDir` given: the link hook is checked too (as `agents setup` with that state dir writes it). */
export function checkClaude(home: string, config: DevstationConfig, stateDir?: string): SettingsCheck {
  const settings = safe(() => parseJsonObject(readOrNull(path.join(home, AGENT_FILES.claudeSettings)), "settings"));
  const state = safe(() => parseJsonObject(readOrNull(path.join(home, AGENT_FILES.claudeState)), "state"));
  const env = isObj(settings?.env) ? settings.env : {};
  const missing = Object.entries(claudeEnv(config))
    .filter(([k, v]) => env[k] !== v)
    .map(([k]) => k);
  const conflicting = claudeRemovedEnv(config).filter((k) => k in env);
  const servers = isObj(state?.mcpServers) ? state.mcpServers : {};
  const mcpOk = isDeepStrictEqual(servers[MCP_SERVER_NAME], claudeMcpEntry(config));
  const problems = [
    ...(missing.length > 0 ? [`env missing or different: ${missing.join(", ")}`] : []),
    ...(conflicting.length > 0 ? [`env has conflicting keys: ${conflicting.join(", ")}`] : []),
    ...(mcpOk ? [] : [`MCP server "${MCP_SERVER_NAME}" not registered in ~/.claude.json`]),
    ...(stateDir === undefined ? [] : linkHookProblems(settings, config, stateDir)),
  ];
  const hookNote = stateDir !== undefined && config.agents.link_outcomes ? ", link hook installed" : "";
  return problems.length === 0
    ? { ok: true, detail: `telemetry env and MCP server present${hookNote} (${AGENT_FILES.claudeSettings}, ${AGENT_FILES.claudeState})` }
    : { ok: false, detail: problems.join("; ") };
}

export function checkCodex(home: string, config: DevstationConfig): SettingsCheck {
  const text = readOrNull(path.join(home, AGENT_FILES.codexConfig));
  const doc = text === null ? null : safe(() => toPlain(parseToml(text)));
  if (doc === null) return { ok: false, detail: `${AGENT_FILES.codexConfig} missing or unreadable` };
  const otel = isObj(doc.otel) ? doc.otel : {};
  const want = codexOtel(config);
  const missing = Object.keys(want).filter((k) => !isDeepStrictEqual(otel[k], want[k]));
  const servers = isObj(doc.mcp_servers) ? doc.mcp_servers : {};
  const mcpOk = isDeepStrictEqual(servers[MCP_SERVER_NAME], { url: mcpUrl(config) });
  const problems = [
    ...(missing.length > 0 ? [`[otel] missing or different: ${missing.join(", ")}`] : []),
    ...(mcpOk ? [] : [`[mcp_servers.${MCP_SERVER_NAME}] missing`]),
  ];
  return problems.length === 0
    ? { ok: true, detail: `[otel] exporters and MCP server present (${AGENT_FILES.codexConfig})` }
    : { ok: false, detail: problems.join("; ") };
}
