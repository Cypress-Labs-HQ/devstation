/**
 * Synthetic agent archives for the parity harness: fast-check arbitraries of Claude Code and Codex
 * sessions (requests, prompts, tool calls, errors, rejections, spans), rendered as the raw
 * `agent/<tool>/{logs,traces}/` objects the collector writes, with the attribute names the agents send
 * (the read path's normalize.ts). Covered on purpose: orphans (no session id, joined through their
 * trace), traces that never name a session, Codex `session_task.turn` spans carrying the turn's usage,
 * spans across hours and days, sub-millisecond times, OTel location tags (resource or record) and
 * transcript locations, Codex long-context requests and unpriced models, Claude costs off the 1e-9 grid.
 * For telemetry_get (M6): Claude turns (`prompt.id`, mid-turn prompts), prompt, tool input and output
 * text, and records sharing a millisecond (same-millisecond order differs between the backends).
 * For telemetry_search (M7): search text: prompts, commands in JSON tool parameters and error messages.
 * No real data.
 */
import zlib from "node:zlib";
import * as fc from "fast-check";
import { hourPartition, type AgentTool, type SessionLocation } from "@devstation/contracts";
import { CODEX_PRICES } from "@devstation/read-path";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** The archive's days start here; `NOW` is well after the last record, so everything is settled. */
export const T0 = Date.parse("2026-11-02T00:00:00.000Z");
export const SPAN_DAYS = 12;
export const NOW = T0 + 20 * DAY;

export const REPOS = ["alpha", "beta", "gamma"] as const;
export const WORKTREES = ["wt-1", "wt-2", "wt-3"] as const;
const BRANCHES = ["main", "feat/x"] as const;
const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-6"] as const;
const CODEX_MODELS = [...Object.keys(CODEX_PRICES).slice(0, 2), "gpt-unlisted"] as const;
export const SERVICES: Readonly<Record<AgentTool, readonly string[]>> = { "claude-code": ["claude-code"], codex: ["codex_exec", "codex_cli_rs"] };

type Attr = string | number | boolean;
type Attrs = Record<string, Attr>;

export interface ArchiveObject {
  key: string;
  body: Uint8Array;
}

export type Location = Omit<SessionLocation, "source">;

export interface Archive {
  objects: ArchiveObject[];
  /** `<tool>/<session id>` -> where the agent's own log says it ran. */
  locations: Record<string, Location>;
  /** Counts for the test's own sanity checks. */
  sessions: number;
  /** Each session's tool, id and first event time (for fixtures that refer to sessions: M9's outcome links). */
  refs?: { tool: AgentTool; id: string; start: number }[];
}

interface Rec {
  /** Start, ms since epoch, plus `nanos` below the millisecond. */
  at: number;
  nanos: number;
  /** Spans only. */
  endMs?: number;
  span?: string;
  body?: string;
  attrs: Attrs;
  trace: string | null;
}

// ---------------------------------------------------------------- events

const tokens = fc.integer({ min: 0, max: 4000 });
const claudeCost = fc.oneof(
  fc.integer({ min: 0, max: 5_000_000 }).map((n) => n / 1e6),
  fc.integer({ min: 0, max: 50_000_000_000 }).map((n) => n / 1e11),
  fc.constant(null),
  fc.constant(-1),
);

/**
 * A number as agents send one, and as they might: integers, halves as doubles, decimal text with white
 * space, exponents; and values the index reads as absent (negative, blank, not a number). The insights
 * (M8) read these as JavaScript does (normalize.ts count / num).
 */
const numArb = (max: number): fc.Arbitrary<Attr> =>
  fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: 0, max }) },
    { weight: 2, arbitrary: fc.integer({ min: 0, max: 2 * max }).map((n) => n / 2) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max }).map((n) => ` ${n}\t`) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max }).map((n) => `${n}.5`) },
    { weight: 1, arbitrary: fc.integer({ min: 1, max: 99 }).map((n) => `${n}e2`) },
    { weight: 1, arbitrary: fc.constantFrom<Attr>("-3", "", "abc", "12ms", "-0.4", "0.49999999999999994", "+7", ".5", "1.e1") },
  );
/** Durations, ms: short, long, and near the Bash time limits (120, 180, 300, 600 s within 1.5 s). */
const durArb: fc.Arbitrary<Attr> = fc.oneof(
  { weight: 4, arbitrary: numArb(200_000) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom(120_000, 180_000, 300_000, 600_000), fc.integer({ min: -2000, max: 2000 })).map(([l, d]) => l + d) },
  { weight: 1, arbitrary: fc.integer({ min: 0, max: 50_000_000 }) },
);
const opt = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | null> => fc.option(a, { nil: null });

/** Bash commands of every class (bash-class.ts), with the separators the classifier has to see through. */
const commandPiece = fc.constantFrom(
  "gh run watch 1", "gh pr checks 2", "sleep 4", "sleep 5", "sleep 1m", "until curl x; do sleep 1; done", "pnpm test", "npm run lint", "npx vitest run a.test.ts",
  "pnpm exec playwright test", "pnpm test:e2e", "pnpm install", "pnpm build", "tsc -p .", "eslint .", "git commit -m x", "git -C /r push", "git fetch",
  "docker ps", "curl -s x", "python3 -c 1", "cat a", "rg b", "ls", "echo hi", "cd /x", "export A=b", "nvm use 22", "xsleep 9",
);
const commandSep = fc.constantFrom(" ", " && ", "; ", " | ", "(", "'", "\n", "\u00a0", "");
const commandArb: fc.Arbitrary<string> = fc.oneof(
  { weight: 4, arbitrary: fc.array(fc.tuple(commandSep, commandPiece), { minLength: 1, maxLength: 3 }).map((parts) => parts.map(([x, y]) => x + y).join("")) },
  { weight: 1, arbitrary: fc.constantFrom("", "   ") },
);
const claudeTool = fc.record({
  name: fc.constantFrom("Bash", "Bash", "Read", "Edit", "Skill", "mcp_tool"),
  command: opt(commandArb),
  skill: opt(fc.constantFrom("ponytail", "research", "")),
  mcp: opt(fc.tuple(fc.constantFrom("devstation", "github", ""), fc.constantFrom("telemetry_sql", "get_pr"))),
  /** `tool_parameters` that are not a JSON object (the index reads no parameters from them). */
  garbled: fc.oneof({ weight: 5, arbitrary: fc.constant(null) }, { weight: 1, arbitrary: fc.constantFrom("not json", "[1,2]", '{"full_command": 5}') }),
});

const claudeEvent = fc.oneof(
  {
    // Model calls stay 9 of 20 (as before M8's kinds: 5 of 11), so token_spend's inputs still reach data.
    weight: 9,
    arbitrary: fc.record({
      k: fc.constant("req" as const),
      model: fc.constantFrom(...CLAUDE_MODELS, ""),
      input: tokens,
      output: tokens,
      cr: tokens,
      cw: tokens,
      cost: claudeCost,
      dur: opt(durArb),
      ttft: opt(numArb(20_000)),
      qs: fc.constantFrom(null, "repl_main_thread", "repl_main_thread", "agent:builtin:Explore", "agent:custom:reviewer", "compact", "agent_summary"),
      c5m: opt(numArb(4000)),
      c1h: opt(numArb(4000)),
      outcome: fc.constantFrom(null, "hit", "miss", "cold", "expected"),
      cause: fc.constantFrom(null, "ttl", "model_change"),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("prompt" as const), command: fc.boolean(), midTurn: fc.boolean() }) },
  {
    weight: 3,
    arbitrary: fc.record({
      k: fc.constant("result" as const),
      success: fc.constantFrom<boolean | string | null>(true, false, null, "TRUE", "nope"),
      tool: claudeTool,
      dur: opt(durArb),
      inBytes: opt(numArb(50_000)),
      outBytes: opt(numArb(50_000)),
      sub: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("error" as const), name: fc.constantFrom("api_error", "api_retries_exhausted", "internal_error") }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("decision" as const), decision: fc.constantFrom("accept", "reject", "Deny", "abort"), tool: claudeTool }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("retries" as const), attempts: opt(numArb(10)), ms: opt(numArb(60_000)) }) },
  {
    weight: 1,
    arbitrary: fc.record({ k: fc.constant("compaction" as const), trigger: fc.constantFrom(null, "auto", "manual", "other"), pre: opt(numArb(200_000)), post: opt(numArb(50_000)), dur: opt(durArb) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ k: fc.constant("subagent" as const), type: fc.constantFrom(null, "Explore", "reviewer", ""), tokens: opt(numArb(90_000)), uses: opt(numArb(40)), dur: opt(durArb) }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("other" as const), name: fc.constantFrom("assistant_response", "hook_execution_complete") }) },
);

const turnId = fc.constantFrom<string | null>(null, "turn-1", "turn-2", "turn-3");
const codexEvent = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      k: fc.constant("sse" as const),
      model: fc.constantFrom(...CODEX_MODELS, ""),
      input: fc.oneof({ weight: 4, arbitrary: tokens }, { weight: 1, arbitrary: fc.integer({ min: 260_000, max: 400_000 }) }),
      cached: tokens,
      output: tokens,
      cw: tokens,
      reasoning: tokens,
      tool: tokens,
      turn: turnId,
      viaThread: fc.boolean(),
      ttft: opt(numArb(20_000)),
      dur: opt(durArb),
    }),
  },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("prompt" as const), turn: turnId }) },
  {
    weight: 2,
    arbitrary: fc.record({
      k: fc.constant("result" as const),
      success: fc.constantFrom<boolean | null>(true, false, null),
      exec: fc.boolean(),
      turn: turnId,
      tool: fc.constantFrom("shell", "apply_patch", "read_file"),
      mcp: fc.constantFrom(null, "devstation", ""),
      dur: opt(durArb),
    }),
  },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("failed" as const) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("decision" as const), decision: fc.constantFrom("approved", "denied", "abort") }) },
  // Most codex.api_request records carry no session id, only a trace (live: 983 of 1,051 Codex logs).
  { weight: 2, arbitrary: fc.record({ k: fc.constant("api" as const), success: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("turn_ttft" as const), dur: opt(numArb(30_000)) }) },
);

/**
 * Words for search text: mixed case, digits, punctuation that means something to SQL LIKE or JSON
 * (`%`, `_`, quotes, backslash), and non-ASCII letters, CJK and emoji whose case folding JS and
 * ClickHouse agree on.
 */
export const SEARCH_WORDS = ["git", "Push", "--force", "make", "test", "src/main.ts", "ERROR", "Überprüfung", "café", "日本語", "🚀", "100%", "snake_case", 'say "hi"', "back\\slash", "42", "x1y2"] as const;
export const textArb = fc.array(fc.constantFrom(...SEARCH_WORDS), { minLength: 1, maxLength: 6 }).map((w) => w.join(" "));

const spanArb = fc.record({
  name: fc.constantFrom("session_task.turn", "run_turn", "claude_code.interaction", "claude_code.llm_request", "claude_code.tool.blocked_on_user", "handle_responses"),
  /** Span length: usually short, sometimes across hours or days. */
  durMs: fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 0, max: 20 * MIN }) }, { weight: 1, arbitrary: fc.integer({ min: HOUR, max: 30 * HOUR }) }),
  withSession: fc.boolean(),
  turn: turnId,
  usage: fc.option(fc.record({ input: fc.integer({ min: 0, max: 300_000 }), cached: tokens, output: tokens, reasoning: tokens, nonCached: fc.boolean() }), { nil: null }),
  effort: fc.constantFrom<string | null>(null, "low", "high"),
  /** Claude llm_request spans. */
  stop: fc.constantFrom<string | null>(null, "max_tokens", "end_turn"),
  /** Codex spans waiting on the response stream. */
  wait: opt(numArb(5000)),
});

const sessionArb = fc.record({
  tool: fc.constantFrom<AgentTool>("claude-code", "codex"),
  startMin: fc.integer({ min: 0, max: SPAN_DAYS * 24 * 60 }),
  events: fc.array(
    fc.record({
      /** Minutes after the session start: usually within hours, sometimes days later. */
      offMin: fc.oneof({ weight: 5, arbitrary: fc.integer({ min: 0, max: 180 }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 3 * 24 * 60 }) }),
      ms: fc.integer({ min: 0, max: MIN - 1 }),
      nanos: fc.integer({ min: 0, max: 999_999 }),
      claude: claudeEvent,
      /** Claude `prompt.id`. */
      claudeTurn: turnId,
      codex: codexEvent,
      /** At the previous event's millisecond (another nanosecond). */
      tie: fc.boolean(),
      /** Codex and Claude records without a session id, on the session's trace. */
      orphan: fc.boolean(),
      /** Prompt, command or error text on prompts, tool results and errors (search, M7). */
      text: fc.option(textArb, { nil: null }),
      trace: fc.integer({ min: 0, max: 1 }),
    }),
    { minLength: 1, maxLength: 8 },
  ),
  spans: fc.array(fc.record({ offMin: fc.integer({ min: 0, max: 240 }), ms: fc.integer({ min: 0, max: MIN - 1 }), trace: fc.integer({ min: 0, max: 2 }), span: spanArb }), { maxLength: 4 }),
  tag: fc.record({ worktree: fc.option(fc.constantFrom(...WORKTREES), { nil: null }), repo: fc.option(fc.constantFrom(...REPOS), { nil: null }), onRecord: fc.boolean() }),
  location: fc.option(fc.record({ repo: fc.option(fc.constantFrom(...REPOS), { nil: null }), worktree: fc.option(fc.constantFrom(...WORKTREES), { nil: null }), branch: fc.option(fc.constantFrom(...BRANCHES), { nil: null }) }), { nil: null }),
  service: fc.integer({ min: 0, max: 1 }),
});

type SessionSpec = typeof sessionArb extends fc.Arbitrary<infer T> ? T : never;

// ---------------------------------------------------------------- rendering

const hex = (n: number, len: number): string => n.toString(16).padStart(len, "0");

function anyValue(v: Attr): Record<string, unknown> {
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: v };
}
const kv = (a: Attrs): { key: string; value: Record<string, unknown> }[] => Object.entries(a).map(([key, v]) => ({ key, value: anyValue(v) }));
const nanosOf = (ms: number, nanos: number): string => `${BigInt(ms) * 1_000_000n + BigInt(nanos)}`;

const some = (a: Attrs, k: string, v: Attr | null): Attrs => (v === null ? a : { ...a, [k]: v });

/** Claude `tool_name` and `tool_parameters` of a tool call; `text` (search, M7) goes in as the full command. */
function claudeToolAttrs(t: SessionSpec["events"][number]["claude"] & { k: "result" | "decision" }, text: string | null): Attrs {
  const tool = t.tool;
  const params: Record<string, unknown> = {};
  if (tool.name === "Bash" && tool.command !== null) Object.assign(params, { bash_command: "bash", full_command: tool.command });
  if (tool.name === "Skill" && tool.skill !== null) params.skill_name = tool.skill;
  if (tool.mcp !== null) Object.assign(params, { mcp_server_name: tool.mcp[0], mcp_tool_name: tool.mcp[1] });
  if (text !== null) Object.assign(params, { bash_command: "bash", full_command: text });
  const json = tool.garbled ?? (Object.keys(params).length === 0 ? null : JSON.stringify(params));
  return { tool_name: tool.name, ...(json === null ? {} : { tool_parameters: json }) };
}

function claudeRecord(sid: string | null, e: SessionSpec["events"][number]["claude"], promptId: string | null, n: number, text: string | null): Omit<Rec, "at" | "nanos" | "trace"> {
  const base: Attrs = { ...(sid === null ? {} : { "session.id": sid }), ...(promptId === null ? {} : { "prompt.id": promptId }) };
  const ev = (name: string, attrs: Attrs): Omit<Rec, "at" | "nanos" | "trace"> => ({ body: `claude_code.${name}`, attrs: { ...base, "event.name": name, ...attrs } });
  switch (e.k) {
    case "req": {
      let a: Attrs = {
        ...(e.model === "" ? {} : { model: e.model }),
        input_tokens: e.input,
        output_tokens: e.output,
        cache_read_tokens: e.cr,
        cache_creation_tokens: e.cw,
        ...(e.cost === null ? {} : { cost_usd: e.cost }),
      };
      a = some(a, "duration_ms", e.dur);
      a = some(a, "ttft_ms", e.ttft);
      a = some(a, "query_source", e.qs);
      a = some(a, "cache_creation_5m_tokens", e.c5m);
      a = some(a, "cache_creation_1h_tokens", e.c1h);
      a = some(a, "cache_outcome", e.outcome);
      a = some(a, "cache_miss_cause", e.cause);
      return ev("api_request", a);
    }
    case "prompt":
      return ev("user_prompt", { prompt_length: 12, prompt: `synthetic prompt ${n}`, ...(e.command ? { command_name: "compact" } : {}), ...(e.midTurn ? { "delivery.mode": "mid_turn" } : {}) });
    case "result": {
      let a: Attrs = { ...claudeToolAttrs(e, text), ...(e.success === null ? {} : { success: String(e.success) }), tool_input: `{"command":"echo ${n}"}` };
      a = some(a, "duration_ms", e.dur);
      a = some(a, "tool_input_size_bytes", e.inBytes);
      a = some(a, "tool_result_size_bytes", e.outBytes);
      if (e.sub) a.agent_id = "agent-1";
      return ev("tool_result", a);
    }
    case "error":
      return ev(e.name, { error: "synthetic" });
    case "decision":
      return ev("tool_decision", { ...claudeToolAttrs(e, null), decision: e.decision });
    case "retries":
      return ev("api_retries_exhausted", some(some({ error: "synthetic" }, "total_attempts", e.attempts), "total_retry_duration_ms", e.ms));
    case "compaction":
      return ev("compaction", some(some(some(some({}, "trigger", e.trigger), "pre_tokens", e.pre), "post_tokens", e.post), "duration_ms", e.dur));
    case "subagent":
      return ev("subagent_completed", some(some(some(some({}, "agent_type", e.type), "total_tokens", e.tokens), "total_tool_uses", e.uses), "duration_ms", e.dur));
    case "other":
      return ev(e.name, {});
  }
}

const turn = (t: string | null): Attrs => (t === null ? {} : { "turn.id": t });

function codexRecord(sid: string | null, e: SessionSpec["events"][number]["codex"], n: number): Omit<Rec, "at" | "nanos" | "trace"> {
  const ev = (name: string, attrs: Attrs, session: Attrs = sid === null ? {} : { "conversation.id": sid }): Omit<Rec, "at" | "nanos" | "trace"> => ({ body: name, attrs: { ...session, "event.name": name, ...attrs } });
  switch (e.k) {
    case "sse":
      return ev(
        "codex.sse_event",
        {
          "event.kind": "response.completed",
          ...(e.model === "" ? {} : { model: e.model }),
          input_token_count: e.input + e.cached,
          cached_token_count: e.cached,
          output_token_count: e.output,
          cache_write_token_count: e.cw,
          reasoning_token_count: e.reasoning,
          tool_token_count: e.tool,
          ...turn(e.turn),
          ...(e.ttft === null ? {} : { ttft_ms: e.ttft }),
          ...(e.dur === null ? {} : { duration_ms: e.dur }),
        },
        sid === null ? {} : e.viaThread ? { thread_id: sid } : { "conversation.id": sid },
      );
    case "prompt":
      return ev("codex.user_prompt", { prompt_length: 9, prompt: `synthetic codex prompt ${n}`, ...turn(e.turn) });
    case "result":
      return ev("codex.tool_result", {
        tool_name: e.tool,
        call_id: e.exec ? "exec-1" : "call_1",
        ...(e.success === null ? {} : { success: String(e.success) }),
        output: `out ${n}`,
        ...turn(e.turn),
        ...(e.mcp === null ? {} : { mcp_server: e.mcp }),
        ...(e.dur === null ? {} : { duration_ms: e.dur }),
      });
    case "failed":
      return ev("codex.sse_event", { "event.kind": "response.failed", "error.message": "synthetic" });
    case "decision":
      return ev("codex.tool_decision", { tool_name: "shell", decision: e.decision });
    case "api":
      return ev("codex.api_request", { success: String(e.success), duration_ms: 800 }, {});
    case "turn_ttft":
      return ev("codex.turn_ttft", e.dur === null ? {} : { duration_ms: e.dur });
  }
}

function spanRecord(tool: AgentTool, sid: string, s: SessionSpec["spans"][number]["span"]): Pick<Rec, "span" | "attrs"> {
  const attrs: Attrs = {};
  if (s.withSession) Object.assign(attrs, tool === "claude-code" ? { "session.id": sid } : { "conversation.id": sid });
  // Some Codex spans carry session.id alone: the index does not read it as the session's id.
  else if (tool === "codex" && s.name === "handle_responses") attrs["session.id"] = sid;
  if (s.turn !== null) attrs["turn.id"] = s.turn;
  if (tool === "codex" && s.name === "session_task.turn") {
    attrs.model = CODEX_MODELS[0];
    if (s.usage !== null) {
      attrs["codex.turn.token_usage.input_tokens"] = s.usage.input + s.usage.cached;
      attrs["codex.turn.token_usage.cached_input_tokens"] = s.usage.cached;
      if (s.usage.nonCached) attrs["codex.turn.token_usage.non_cached_input_tokens"] = s.usage.input;
      attrs["codex.turn.token_usage.output_tokens"] = s.usage.output;
      attrs["codex.turn.token_usage.reasoning_output_tokens"] = s.usage.reasoning;
    }
    if (s.effort !== null) attrs["codex.turn.reasoning_effort"] = s.effort;
  }
  if (tool === "claude-code" && s.name === "claude_code.llm_request" && s.stop !== null) attrs.stop_reason = s.stop;
  if (tool === "codex" && s.wait !== null) attrs["codex.response.receive_wait_ms"] = s.wait;
  return { span: tool === "codex" && s.name.startsWith("claude_code.") ? "run_turn" : s.name, attrs };
}

/** When the SDK sends a record: a log at its time, a span when it ends (a turn span can run for hours). */
const sentAt = (r: Rec): number => r.endMs ?? r.at;
/** The event's text where the agent puts it: a prompt, a command inside JSON tool parameters, an error message. */
function textAttrs(tool: AgentTool, e: SessionSpec["events"][number]): Attrs {
  if (e.text === null) return {};
  const k = tool === "claude-code" ? e.claude.k : e.codex.k;
  if (k === "prompt") return { prompt: e.text };
  // Claude: the full command inside tool_parameters (claudeToolAttrs).
  if (k === "result") return tool === "claude-code" ? {} : { arguments: JSON.stringify({ cmd: e.text }) };
  if (k === "error" || k === "failed") return { "error.message": e.text };
  return {};
}

/** The trace of a session's `j`th event: the first is on trace 0, where it names the session. */
const evTrace = (e: SessionSpec["events"][number], j: number): number => (j === 0 ? 0 : e.trace);

function render(specs: readonly SessionSpec[]): Archive {
  const objects = new Map<string, { tool: AgentTool; signal: "logs" | "traces"; resource: Attrs; recs: Rec[] }>();
  const locations: Record<string, Location> = {};
  const refs: Archive["refs"] = [];
  specs.forEach((s, i) => {
    const sid = s.tool === "claude-code" ? `c0ffee00-0000-4000-8000-${hex(i + 1, 12)}` : `019b0000-0000-7000-8000-${hex(i + 1, 12)}`;
    if (s.location !== null) locations[`${s.tool}/${sid}`] = s.location;
    const tags: Attrs = {};
    if (s.tag.worktree !== null) tags["devstation.worktree"] = s.tag.worktree;
    if (s.tag.repo !== null) tags["devstation.repo"] = s.tag.repo;
    const resource: Attrs = { "service.name": SERVICES[s.tool][s.service] ?? s.tool, "devstation.tool": s.tool, "devstation.kind": "agent", ...(s.tag.onRecord ? {} : tags) };
    const recordTags = s.tag.onRecord ? tags : {};
    // Trace 0 and 1 are the session's; trace 2 never names a session.
    const trace = (t: number): string => hex((i + 1) * 16 + t, 32);
    const start = T0 + s.startMin * MIN;
    refs.push({ tool: s.tool, id: sid, start });
    const add = (signal: "logs" | "traces", r: Rec): void => {
      const k = `${s.tool}/${signal}/${i}/${hourPartition(new Date(sentAt(r)))}`;
      const o = objects.get(k) ?? { tool: s.tool, signal, resource, recs: [] };
      o.recs.push(r);
      objects.set(k, o);
    };
    const at0 = (e: SessionSpec["events"][number]): number => start + e.offMin * MIN + e.ms;
    // A tie is at the previous event's millisecond, a nanosecond later: the SDK's times follow its send
    // order, so the file order and the time order agree (ClickHouse orders a millisecond by nanosecond).
    type Ev = SessionSpec["events"][number];
    const prevOf = (e: Ev): Ev | undefined => s.events[s.events.indexOf(e) - 1];
    const evNanos = (e: Ev): number => {
      const prev = prevOf(e);
      return tied(e) && prev !== undefined ? evNanos(prev) + 1 : e.nanos;
    };
    const tied = (e: Ev): boolean => {
      const prev = prevOf(e);
      return e.tie && prev !== undefined && evNanos(prev) < 999_999;
    };
    const evAt = (e: Ev): number => {
      const prev = prevOf(e);
      return tied(e) && prev !== undefined ? evAt(prev) : at0(e);
    };
    const spAt = (sp: SessionSpec["spans"][number]): number => start + sp.offMin * MIN + sp.ms;
    // The index forgets a trace not seen for 48 h of archive time (indexer.ts TRACE_TTL_HOURS), so a
    // record without a session id that far from the rest of its trace is lost there and attributed in
    // ClickHouse (STATUS.md M5; live: none). On a trace longer than 40 h every record names the session
    // or has no usable trace.
    const times = (t: number): number[] => [...s.events.filter((e, j) => evTrace(e, j) === t).map(evAt), ...s.spans.filter((sp) => sp.trace === t).map(spAt)];
    const long = (t: number): boolean => t < 2 && Math.max(...times(t)) - Math.min(...times(t)) > 40 * HOUR;
    /** An attribute the index reads as the record's session id (normalize.ts sessionIdOf). */
    const names = (k: string): boolean => (s.tool === "claude-code" ? k === "session.id" : k === "conversation.id" || k === "thread_id");
    s.events.forEach((e, j) => {
      const t = evTrace(e, j);
      // The first record names the session on its trace, so orphans on the trace resolve to it.
      const orphan = j > 0 && e.orphan && !long(t);
      const text = e.claude.k === "result" ? e.text : null;
      const body = s.tool === "claude-code" ? claudeRecord(orphan ? null : sid, e.claude, e.claudeTurn, j, text) : codexRecord(orphan ? null : sid, e.codex, j);
      const sessionless = !Object.keys(body.attrs).some(names);
      // `event.sequence` (as Claude Code sends it) keeps two records of one instant apart: ClickHouse
      // counts a record repeated to the nanosecond once (the record-hash dedupe), the index each copy.
      add("logs", { ...body, attrs: { ...body.attrs, ...recordTags, ...textAttrs(s.tool, e), "event.sequence": j }, at: evAt(e), nanos: evNanos(e), trace: sessionless && long(t) ? null : trace(t) });
    });
    for (const sp of s.spans) {
      const at = spAt(sp);
      const r = spanRecord(s.tool, sid, sp.span);
      const sessionless = !Object.keys(r.attrs).some(names);
      add("traces", { ...r, attrs: { ...r.attrs, ...recordTags }, at, nanos: 0, endMs: at + sp.span.durMs, trace: trace(sessionless && long(sp.trace) ? 2 : sp.trace) });
    }
  });
  const out: ArchiveObject[] = [];
  let n = 0;
  for (const o of objects.values()) {
    const first = Math.min(...o.recs.map(sentAt));
    const file = `${o.signal}_${hex(first, 12)}_${hex(n++, 4)}`;
    const resource = { attributes: kv(o.resource) };
    const json =
      o.signal === "logs"
        ? {
            resourceLogs: [
              {
                resource,
                scopeLogs: [
                  {
                    scope: { name: "synthetic" },
                    // In time order, as the SDK sends them.
                    logRecords: o.recs.toSorted((a, b) => a.at - b.at || a.nanos - b.nanos).map((r) => ({
                      timeUnixNano: nanosOf(r.at, r.nanos),
                      ...(r.trace === null ? {} : { traceId: r.trace }),
                      ...(r.body === undefined ? {} : { body: { stringValue: r.body } }),
                      attributes: kv(r.attrs),
                    })),
                  },
                ],
              },
            ],
          }
        : {
            resourceSpans: [
              {
                resource,
                scopeSpans: [
                  {
                    scope: { name: "synthetic" },
                    spans: o.recs.map((r, k) => ({
                      traceId: r.trace ?? hex(0, 32),
                      spanId: hex(n * 64 + k + 1, 16),
                      name: r.span ?? "span",
                      kind: 1,
                      startTimeUnixNano: nanosOf(r.at, r.nanos),
                      endTimeUnixNano: nanosOf(r.endMs ?? r.at, 0),
                      attributes: kv(r.attrs),
                    })),
                  },
                ],
              },
            ],
          };
    // Written a minute after its first record was sent, in that hour's partition.
    out.push({ key: `agent/${o.tool}/${o.signal}/${hourPartition(new Date(first + MIN))}/${file}.json.gz`, body: zlib.gzipSync(JSON.stringify(json)) });
  }
  return { objects: out.toSorted((a, b) => a.key.localeCompare(b.key)), locations, sessions: specs.length, refs };
}

/** An archive of 1 to `max` sessions. */
export const archiveArb = (max = 6): fc.Arbitrary<Archive> => fc.array(sessionArb, { minLength: 1, maxLength: max }).map(render);
