import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigSchema, defaultConfig } from "@devstation/contracts";
import { LINK_HOOK_FILE } from "@devstation/contracts/link-hook";
import {
  agentsSetup,
  checkClaude,
  checkCodex,
  claudeEnv,
  codexOtel,
  mcpUrl,
  mergeClaudeJson,
  mergeClaudeSettings,
  mergeCodexConfig,
} from "../src/agents.ts";

type Obj = Record<string, unknown>;
const config = defaultConfig();

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-agents-"));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const read = (rel: string): string => fs.readFileSync(path.join(home, rel), "utf8");
const json = (rel: string): Obj => JSON.parse(read(rel)) as Obj;

// JSON-safe values that survive a JSON round trip, for "preserves other keys" properties.
const jsonValue = fc.jsonValue({ maxDepth: 2 }).map((v) => JSON.parse(JSON.stringify(v)) as unknown);
const userKey = fc.string({ minLength: 1, maxLength: 8 }).filter((k) => !["__proto__", "constructor", "prototype"].includes(k));

describe("Claude Code settings", () => {
  it("env block is the DESIGN.md block with the configured OTLP port and no resource attributes", () => {
    const env = claudeEnv(ConfigSchema.parse({ ports: { otlp_http: 14318 } }));
    expect(env).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_METRICS_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:14318",
      OTEL_LOG_USER_PROMPTS: "1",
      OTEL_LOG_TOOL_DETAILS: "1",
      OTEL_LOG_TOOL_CONTENT: "1",
    });
  });

  it("property: merging keeps every unrelated top-level key and env var, and is idempotent", async () => {
    await fc.assert(
      fc.property(fc.dictionary(userKey, jsonValue), fc.dictionary(fc.stringMatching(/^[A-Z][A-Z_]{0,8}$/), fc.string()), (top, env) => {
        const original = { ...top, env };
        const first = mergeClaudeSettings(JSON.stringify(original), config);
        const merged = JSON.parse(first.content) as Obj;
        for (const [k, v] of Object.entries(top)) if (k !== "env") expect(merged[k]).toEqual(v);
        const mergedEnv = merged.env as Record<string, string>;
        for (const [k, v] of Object.entries(env)) {
          if (k in claudeEnv(config) || first.removed.includes(k)) continue;
          expect(mergedEnv[k]).toBe(v);
        }
        expect(mergedEnv).toMatchObject(claudeEnv(config));
        expect(mergeClaudeSettings(first.content, config).changed).toBe(false);
      }),
    );
  });

  it("removes env keys that would override the shell hook or redirect a signal, and reports them", () => {
    const r = mergeClaudeSettings(
      JSON.stringify({ env: { OTEL_RESOURCE_ATTRIBUTES: "a=b", OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://x", KEEP: "1" } }),
      config,
    );
    expect(r.removed.toSorted()).toEqual(["OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "OTEL_RESOURCE_ATTRIBUTES"]);
    const env = (JSON.parse(r.content) as { env: Obj }).env;
    expect(env).not.toHaveProperty("OTEL_RESOURCE_ATTRIBUTES");
    expect(env.KEEP).toBe("1");
  });

  it("registers the daemon MCP endpoint as a user-scoped HTTP server in ~/.claude.json, keeping other servers", () => {
    const r = mergeClaudeJson(JSON.stringify({ numStartups: 3, mcpServers: { other: { type: "stdio", command: "x" } } }), config);
    expect(JSON.parse(r.content)).toEqual({
      numStartups: 3,
      mcpServers: { other: { type: "stdio", command: "x" }, devstation: { type: "http", url: "http://127.0.0.1:4700/mcp" } },
    });
    expect(mergeClaudeJson(r.content, config).changed).toBe(false);
  });

  it("rejects a settings file that is not a JSON object rather than overwriting it", () => {
    expect(() => mergeClaudeSettings("{ nope", config)).toThrow(/settings/);
    expect(() => mergeClaudeSettings("[]", config)).toThrow(/object/);
  });
});

describe("Codex config", () => {
  it("writes the DESIGN.md [otel] tables, one exporter table per signal with its full path, and the MCP server", () => {
    const c = ConfigSchema.parse({ ports: { otlp_http: 14318, daemon: 14700 } });
    const doc = parseToml(mergeCodexConfig(null, c).content) as Obj;
    expect(doc.otel).toEqual({
      environment: "local",
      log_user_prompt: true,
      exporter: { "otlp-http": { endpoint: "http://localhost:14318/v1/logs", protocol: "binary" } },
      trace_exporter: { "otlp-http": { endpoint: "http://localhost:14318/v1/traces", protocol: "binary" } },
      metrics_exporter: { "otlp-http": { endpoint: "http://localhost:14318/v1/metrics", protocol: "binary" } },
    });
    expect(doc.mcp_servers).toEqual({ devstation: { url: "http://127.0.0.1:14700/mcp" } });
    expect(codexOtel(c)).toEqual(doc.otel);
    expect(mcpUrl(c)).toBe("http://127.0.0.1:14700/mcp");
  });

  it("replaces a conflicting exporter but keeps the user's other otel keys and MCP servers", () => {
    const original = [
      'model = "gpt"',
      "[otel]",
      'exporter = { otlp-grpc = { endpoint = "http://x:4317" } }',
      "log_sse_deltas = false",
      "[mcp_servers.figma]",
      'url = "https://figma"',
      "[projects.\"/a b\"]",
      'trust_level = "trusted"',
    ].join("\n");
    const doc = parseToml(mergeCodexConfig(original, config).content) as Obj;
    expect(doc.model).toBe("gpt");
    expect((doc.otel as Obj).log_sse_deltas).toBe(false);
    expect((doc.otel as Obj).exporter).toEqual({ "otlp-http": { endpoint: "http://localhost:4318/v1/logs", protocol: "binary" } });
    expect((doc.mcp_servers as Obj).figma).toEqual({ url: "https://figma" });
    expect(doc.projects).toEqual({ "/a b": { trust_level: "trusted" } });
  });

  it("property: merging keeps every unrelated key and is idempotent", async () => {
    const tomlValue = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.array(fc.integer(), { maxLength: 3 }));
    await fc.assert(
      fc.property(fc.dictionary(userKey, fc.oneof(tomlValue, fc.dictionary(userKey, tomlValue))), (top) => {
        const original = stringifyToml(top);
        const first = mergeCodexConfig(original, config);
        const merged = parseToml(first.content) as Obj;
        for (const [k, v] of Object.entries(top)) {
          if (k === "otel" || k === "mcp_servers") continue;
          expect(merged[k]).toEqual(v);
        }
        expect(mergeCodexConfig(first.content, config).changed).toBe(false);
      }),
    );
  });
});

describe("prompt logging toggle (agents.log_user_prompts)", () => {
  const off = ConfigSchema.parse({ agents: { log_user_prompts: false } });

  it("defaults to on: Claude OTEL_LOG_USER_PROMPTS=1 and Codex log_user_prompt = true", () => {
    expect(config.agents.log_user_prompts).toBe(true);
    expect(claudeEnv(config).OTEL_LOG_USER_PROMPTS).toBe("1");
    expect(codexOtel(config).log_user_prompt).toBe(true);
  });

  it("off: Claude's env drops OTEL_LOG_USER_PROMPTS (reported as removed) and Codex gets log_user_prompt = false", () => {
    const on = mergeClaudeSettings(null, config).content;
    const r = mergeClaudeSettings(on, off);
    expect(r.changed).toBe(true);
    expect(r.removed).toEqual(["OTEL_LOG_USER_PROMPTS"]);
    expect((JSON.parse(r.content) as { env: Obj }).env).not.toHaveProperty("OTEL_LOG_USER_PROMPTS");
    expect(claudeEnv(off)).not.toHaveProperty("OTEL_LOG_USER_PROMPTS");
    const doc = parseToml(mergeCodexConfig(mergeCodexConfig(null, config).content, off).content) as Obj;
    expect((doc.otel as Obj).log_user_prompt).toBe(false);
  });

  it("property: for either setting, setup over any earlier setup state writes the setting and a rerun changes nothing", async () => {
    await fc.assert(
      fc.property(fc.boolean(), fc.option(fc.boolean(), { nil: undefined }), (wanted, before) => {
        const c = ConfigSchema.parse({ agents: { log_user_prompts: wanted } });
        const prior = before === undefined ? null : ConfigSchema.parse({ agents: { log_user_prompts: before } });
        const claude = mergeClaudeSettings(prior === null ? null : mergeClaudeSettings(null, prior).content, c);
        const env = (JSON.parse(claude.content) as { env: Obj }).env;
        expect(env.OTEL_LOG_USER_PROMPTS).toBe(wanted ? "1" : undefined);
        expect(mergeClaudeSettings(claude.content, c).changed).toBe(false);
        const codex = mergeCodexConfig(prior === null ? null : mergeCodexConfig(null, prior).content, c);
        expect(((parseToml(codex.content) as Obj).otel as Obj).log_user_prompt).toBe(wanted);
        expect(mergeCodexConfig(codex.content, c).changed).toBe(false);
      }),
    );
  });

  it("doctor checks follow the setting", async () => {
    await agentsSetup({ home, dryRun: false, config });
    expect(checkClaude(home, off)).toMatchObject({ ok: false });
    expect(checkClaude(home, off).detail).toMatch(/OTEL_LOG_USER_PROMPTS/);
    expect(checkCodex(home, off).detail).toMatch(/log_user_prompt/);
    await agentsSetup({ home, dryRun: false, config: off });
    expect(checkClaude(home, off)).toMatchObject({ ok: true });
    expect(checkCodex(home, off)).toMatchObject({ ok: true });
    expect(checkClaude(home, config).ok).toBe(false);
  });

  it("a dry run with the setting off shows the change and writes nothing", async () => {
    await agentsSetup({ home, dryRun: false, config });
    const before = read(".claude/settings.json");
    const r = await agentsSetup({ home, dryRun: true, config: off });
    expect(r.changes.map((ch) => ch.action)).toEqual(["update", "unchanged", "update"]);
    expect(r.changes[0]?.removed).toEqual(["OTEL_LOG_USER_PROMPTS"]);
    expect(read(".claude/settings.json")).toBe(before);
  });
});

describe("agentsSetup", () => {
  it("dry run writes nothing and reports what it would create", async () => {
    const r = await agentsSetup({ home, dryRun: true, config });
    expect(r.changes.map((c) => [path.relative(home, c.file), c.action])).toEqual([
      [".claude/settings.json", "create"],
      [".claude.json", "create"],
      [".codex/config.toml", "create"],
    ]);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("writes all three files, backs up the originals once, and is idempotent", async () => {
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ model: "opus", env: { FOO: "1" } }));
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), '# my comment\nmodel = "gpt"\n');

    const first = await agentsSetup({ home, dryRun: false, config, now: () => new Date("2026-12-17T10:00:00Z") });
    expect(first.changes.map((c) => c.action)).toEqual(["update", "create", "update"]);
    const settings = json(".claude/settings.json");
    expect(settings.model).toBe("opus");
    expect((settings.env as Obj).FOO).toBe("1");
    expect((json(".claude.json").mcpServers as Obj).devstation).toEqual({ type: "http", url: "http://127.0.0.1:4700/mcp" });
    expect((parseToml(read(".codex/config.toml")) as Obj).model).toBe("gpt");

    const backups = first.changes.map((c) => c.backup).filter((b): b is string => b !== null);
    expect(backups).toHaveLength(2);
    expect(fs.readFileSync(backups[1] ?? "", "utf8")).toBe('# my comment\nmodel = "gpt"\n');

    const second = await agentsSetup({ home, dryRun: false, config });
    expect(second.changes.map((c) => c.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(second.changes.every((c) => c.backup === null)).toBe(true);
    expect(fs.readdirSync(path.join(home, ".claude")).filter((f) => f.includes("devstation-backup"))).toHaveLength(1);
  });

  it("checks report present settings only after setup", async () => {
    expect(checkClaude(home, config).ok).toBe(false);
    expect(checkCodex(home, config).ok).toBe(false);
    await agentsSetup({ home, dryRun: false, config });
    expect(checkClaude(home, config)).toMatchObject({ ok: true });
    expect(checkCodex(home, config)).toMatchObject({ ok: true });
    expect(checkClaude(home, ConfigSchema.parse({ ports: { otlp_http: 1 } })).ok).toBe(false);
  });
});

const isOurs = (cmd: unknown): boolean => typeof cmd === "string" && cmd.endsWith('/hooks/link-hook.mjs"');

/** PostToolUse groups without link-hook handlers (a group left empty by that dropped). */
const foreign = (gs: readonly { matcher: string; hooks: { command: string }[] }[] | undefined): unknown[] =>
  (gs ?? []).map((g) => ({ ...g, hooks: g.hooks.filter((h) => !isOurs(h.command)) })).filter((g, i) => g.hooks.length > 0 || (gs?.[i]?.hooks.length ?? 0) === 0);

describe("link hook (agents.link_outcomes)", () => {
  const off = ConfigSchema.parse({ agents: { link_outcomes: false } });
  const node = process.execPath;
  let state: string;
  beforeEach(() => {
    state = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-agents-state-"));
  });
  afterEach(() => {
    fs.rmSync(state, { recursive: true, force: true });
  });
  const hookFile = (): string => path.join(state, "hooks", "link-hook.mjs");
  const ours = (): Obj => ({ matcher: "Bash", hooks: [{ type: "command", command: `"${node}" "${hookFile()}"`, timeout: 10 }] });
  const existing: Obj = {
    model: "opus",
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/guard-worktree.sh" }] },
        { matcher: "Edit|Write", hooks: [{ type: "command", command: "/usr/local/bin/guard-edit.sh", timeout: 5 }] },
      ],
      PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "prettier --write" }] }],
    },
  };

  it("defaults to on", () => {
    expect(config.agents.link_outcomes).toBe(true);
  });

  it("copies the hook into the state dir and registers it under PostToolUse, keeping every other hook", async () => {
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify(existing));
    const r = await agentsSetup({ home, stateDir: state, nodePath: node, dryRun: false, config });
    expect(r.changes.map((c) => [path.basename(c.file), c.action])).toEqual([
      ["settings.json", "update"],
      [".claude.json", "create"],
      ["config.toml", "create"],
      ["link-hook.mjs", "create"],
    ]);
    expect(fs.readFileSync(hookFile(), "utf8")).toBe(fs.readFileSync(LINK_HOOK_FILE, "utf8"));
    const s = json(".claude/settings.json");
    const hooks = s.hooks as Obj;
    expect(s.model).toBe("opus");
    expect(hooks.PreToolUse).toEqual((existing.hooks as Obj).PreToolUse);
    expect(hooks.PostToolUse).toEqual([...((existing.hooks as Obj).PostToolUse as unknown[]), ours()]);
    const again = await agentsSetup({ home, stateDir: state, nodePath: node, dryRun: false, config });
    expect(again.changes.map((c) => c.action)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged"]);
    expect(checkClaude(home, config, state)).toMatchObject({ ok: true });
  });

  it("off: setup removes its own entry (reported as removed) and keeps the rest", async () => {
    await agentsSetup({ home, stateDir: state, nodePath: node, dryRun: false, config });
    const r = await agentsSetup({ home, stateDir: state, nodePath: node, dryRun: false, config: off });
    expect(r.changes[0]).toMatchObject({ action: "update", removed: ["hooks.PostToolUse: link-hook"] });
    expect(json(".claude/settings.json").hooks).toBeUndefined();
    expect(checkClaude(home, off, state)).toMatchObject({ ok: true });
    expect(checkClaude(home, config, state)).toMatchObject({ ok: false });
    expect(checkClaude(home, config, state).detail).toMatch(/link hook/);
  });

  it("doctor: a missing or stale hook copy fails the check", async () => {
    await agentsSetup({ home, stateDir: state, nodePath: node, dryRun: false, config });
    fs.writeFileSync(hookFile(), "// old\n");
    expect(checkClaude(home, config, state).detail).toMatch(/link hook copy .* differs/);
    fs.rmSync(hookFile());
    expect(checkClaude(home, config, state).detail).toMatch(/link hook copy .* missing/);
  });

  it("dry run writes nothing", async () => {
    const r = await agentsSetup({ home, stateDir: state, nodePath: node, dryRun: true, config });
    expect(r.changes.at(-1)).toMatchObject({ action: "create" });
    expect(fs.readdirSync(home)).toEqual([]);
    expect(fs.readdirSync(state)).toEqual([]);
  });

  it("without a state dir nothing about the hook changes (callers that only set telemetry)", async () => {
    const r = await agentsSetup({ home, dryRun: false, config });
    expect(r.changes).toHaveLength(3);
    expect(json(".claude/settings.json").hooks).toBeUndefined();
  });

  it("property: over any prior hooks and either setting, foreign hooks survive exactly, ours is there iff on, a rerun changes nothing", async () => {
    const handler = fc.record({ type: fc.constant("command"), command: fc.constantFrom("a.sh", "b --x", "/bin/lint", `"${node}" "/old/state/hooks/link-hook.mjs"`) });
    const group = fc.record({ matcher: fc.constantFrom("Bash", "Edit", "Write|Edit", ""), hooks: fc.array(handler, { maxLength: 3 }) });
    const hooksArb = fc.record({ PreToolUse: fc.array(group, { maxLength: 3 }), PostToolUse: fc.array(group, { maxLength: 3 }) }, { requiredKeys: [] });
    await fc.assert(
      fc.property(fc.option(hooksArb, { nil: undefined }), fc.boolean(), (prior, on) => {
        const c = ConfigSchema.parse({ agents: { link_outcomes: on } });
        const hook = { command: `"${node}" "${hookFile()}"` };
        const text = prior === undefined ? null : JSON.stringify({ hooks: prior });
        const merged = mergeClaudeSettings(text, c, hook);
        const out = (JSON.parse(merged.content) as { hooks?: { PreToolUse?: unknown; PostToolUse?: Obj[] } }).hooks;
        expect(out?.PreToolUse ?? []).toEqual(prior?.PreToolUse ?? []);
        const post = out?.PostToolUse ?? [];
        expect(post.filter((g) => !isOurs(((g.hooks as Obj[] | undefined) ?? [])[0]?.command) || g.matcher !== "Bash")).toEqual(foreign(prior?.PostToolUse));
        expect(post.filter((g) => JSON.stringify(g) === JSON.stringify(ours()))).toHaveLength(on ? 1 : 0);
        expect(mergeClaudeSettings(merged.content, c, hook).changed).toBe(false);
      }),
    );
  });
});

describe("link hook doctor: node binary", () => {
  it("fails when the registered node binary is gone", async () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "ingest-agents-state-"));
    try {
      await agentsSetup({ home, stateDir: state, nodePath: "/nonexistent/node", dryRun: false, config });
      expect(checkClaude(home, config, state).detail).toMatch(/runs \/nonexistent\/node, which no longer exists/);
    } finally {
      fs.rmSync(state, { recursive: true, force: true });
    }
  });
});
