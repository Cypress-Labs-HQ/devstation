/**
 * The ClickHouse backend of `agent_insights` (docs/plans/clickhouse.md M8): the aggregates are summed
 * in SQL, and the answer is built from them by the index's own code (`insights-answer.ts`,
 * `agg.ts toInsights`), so only the fold itself is ported.
 *
 * One query, one pass over each raw table (FINAL). Every log record and span of the tools gets the
 * facts the index's fold reads (`normalize.ts factsOf`, `tokenRow`; attribute values are text, read as
 * JavaScript reads them: see `numSql`) and its session: its own id, else its trace's owner (the trace's
 * earliest own id, as `ch-sql.ts` attributes orphans), from `owners`, a GROUP BY over the narrow key
 * columns of the traces that have orphans. For worktree or repo grouping and filters, `tags` (the
 * least tag of the session's records over its life, the index's summary rule, another narrow GROUP BY)
 * and the location row are joined in. No window functions: over wide rows they sort every record in
 * memory (the first version did, and ran out of the live server's 768 MiB). The records then become
 * cells, `(group key, cell, name, name2, bucket, sums, min, max)`, summed per cell:
 * - in the window: `b` (the scalar counters of `SessionAgg`), `s` (the session, per group key),
 *   `tok` (token sums per model × query source × cost source), `h` (histogram buckets per metric),
 *   `tool` / `skill` / `bash` (per name, or Bash command text, and duration bucket), `co` / `mc` (cache outcomes and miss
 *   causes), `sa` (subagent completions per type);
 * - over the session's whole life: `turn` (per session and turn: first time, row cost, turn-span cost),
 *   for the turn-cost percentiles (turns that started in the window, costed whole; HAVING keeps those).
 * A session with no record in the window gives no cell but turns, and its turns start outside it, so
 * the sessions in scope need no step of their own.
 * A section's cells are in the SQL only when the section is asked for (`cellsFor`); core's always are.
 * Bash commands are classified in TypeScript (`bash-class.ts bashCommandClass`, the index's own code),
 * once per distinct command text of a cell: the SQL port (`bashClassSql`) runs some 16 RE2 patterns with
 * wide Unicode classes on every record, and their automata, which ClickHouse's memory tracker does not
 * see, pushed the live server (768 MiB) over its limit in most runs of a 30-day call.
 * TypeScript puts the cells back into one `SessionAgg` per group key.
 *
 * Histogram buckets are the index's (`agg.ts bucketOf`) exactly: ClickHouse's `log` differs from V8's
 * in the last digits, so its logarithm only estimates the bucket, and the bucket is then counted from
 * the exact integer bounds (`HIST_BOUNDS`, computed with `bucketOf`). Percentiles are `histQuantile`
 * over the summed buckets, the index's code. Reads use FINAL; parameters are bound by ClickHouse.
 */
import {
  AGENT_TOOLS,
  AgentInsightsInputSchema,
  DEFAULT_INSIGHT_SECTIONS,
  type AgentInsightsInput,
  type AgentInsightsOutput,
  type AgentTool,
  type Hist,
  type InsightSection,
  type SessionAgg,
  type TokenTotals,
} from "@devstation/contracts";
import { BASH_LIMITS_MS, HIST_BOUNDS, NONE, emptyAgg, emptyHist, mergeAll } from "./agg.ts";
import { JS_SPACE, bashCommandClass } from "./bash-class.ts";
import { decodeCursor } from "./cap.ts";
import type { ChParams, ChReader } from "./ch-read.ts";
import { CLICKHOUSE_DATABASE, sidOf, sqlString as lit } from "./ch-sql.ts";
import { insightsAnswer, splitSections, type InsightsGroup } from "./insights-answer.ts";
import { chOnlySections } from "./ch-subagents.ts";
import { CODEX_PRICES, LONG_CONTEXT_THRESHOLD } from "./normalize.ts";
import { addTotals, combineCostSource, type CostSource } from "./totals.ts";

const DAY = 86_400_000;
const IN_WINDOW = "at BETWEEN {from:Int64} AND {to:Int64}";
const REJECTED = "('reject', 'rejected', 'deny', 'denied', 'abort')";
const UNKNOWN = "(unknown)";

// ---------------------------------------------------------------- attribute values as JavaScript reads them

/**
 * `Number(text)` for the text the agents send (normalize.ts `num`): a decimal number (sign, digits,
 * point, exponent) with JavaScript white space around it, finite; anything else is null. (JavaScript
 * also reads `0x…`, `0o…`, `0b…`; no agent sends them, and they read null here.)
 */
const NUM_RE = `^[${JS_SPACE}]*([+-]?(?:[0-9]+(?:[.][0-9]*)?|[.][0-9]+)(?:[eE][+-]?[0-9]+)?)[${JS_SPACE}]*$`;

/**
 * normalize.ts `toolParameters(rec)?.[key]` as a string, '' when it is not one: the JSON text must be
 * an object and the value a JSON string (`JSONExtractString` alone reads a number's digits). Two
 * differences are left, neither written by `JSON.stringify` (Claude's writer): a repeated key (the
 * first value here, the last for JSON.parse) and a lone surrogate escape (`"\ud800"`, which ClickHouse
 * refuses with the whole document). Reading every key and raw value once instead costs a Bash query
 * some 0.45 s on 30 days of live records, copying each command.
 */
export const jsonStr = (doc: string, key: string): string => `if(JSONType(${doc}, ${lit(key)}) = 'String', JSONExtractString(${doc}, ${lit(key)}), '')`;

/** `Math.round(x)`: half up, exact for every double (`x - floor(x)` is exact). */
export const jsRound = (x: string): string => `if(${x} - floor(${x}) >= 0.5, ceil(${x}), floor(${x}))`;

/** normalize.ts `num` of an attribute: Nullable(Float64). */
export function numSql(v: string): string {
  const p = `toFloat64OrNull(extract(${v}, ${lit(NUM_RE)}))`;
  // An absent attribute ('', most of them on most records) skips the regular expression.
  return `if(${v} = '', NULL, if(isFinite(ifNull(${p}, nan)), ${p}, NULL))`;
}

/** normalize.ts `count`: a non-negative number, rounded half up; else null. */
export function countSql(v: string): string {
  const n = numSql(v);
  return `if(${n} >= 0, ${jsRound(n)}, NULL)`;
}

/** agg.ts `ms`: null as 0, else rounded and at least 0. */
const msSql = (x: string): string => `if(${x} IS NULL, 0, greatest(0, ${jsRound(`assumeNotNull(${x})`)}))`;

/** normalize.ts `bool`: 1, 0, or null. */
const boolSql = (v: string): string => `multiIf(lower(${v}) = 'true', 1, lower(${v}) = 'false', 0, NULL)`;

/**
 * A duration's histogram bucket (agg.ts `bucketOf`) for a value `v` already rounded and at least 0:
 * ClickHouse's logarithm estimates it within one, and the exact bounds `hb` (HIST_BOUNDS, a WITH
 * constant) count it among the four around the estimate (agg.ts `bucketFromBounds`, the same arithmetic).
 */
export function bucketSql(v: string): string {
  const k0 = `toInt32(ceil(log(${v}) / log(1.1)))`;
  return `toInt32(multiIf(${v} <= 1, 0, ${v} > ${HIST_BOUNDS.at(-1) ?? 0}, ${k0}, greatest(0, ${k0} - 2) + arrayCount(x -> x < ${v}, arraySlice(hb, greatest(1, ${k0} - 1), 4))))`;
}

// ---------------------------------------------------------------- facts per record

/** `CODEX_PRICES` as parallel arrays, indexed by `indexOf(models, model)` (0: unpriced). */
function priceArrays(): { models: string; rate: (k: keyof typeof RATE_KEYS) => string } {
  const rows = Object.entries(CODEX_PRICES).toSorted(([a], [b]) => (a < b ? -1 : 1));
  const arr = (f: (p: (typeof rows)[number][1]) => number): string => `[${rows.map(([, p]) => String(f(p))).join(", ")}]`;
  const table: Record<keyof typeof RATE_KEYS, string> = {
    input: arr((p) => p.input),
    cached: arr((p) => p.cached_input),
    cache_write: arr((p) => p.cache_write),
    output: arr((p) => p.output),
    long_input: arr((p) => p.long?.input ?? 0),
    long_cached: arr((p) => p.long?.cached_input ?? 0),
    long_cache_write: arr((p) => p.long?.cache_write ?? 0),
    long_output: arr((p) => p.long?.output ?? 0),
  };
  return { models: `[${rows.map(([m]) => lit(m)).join(", ")}]`, rate: (k) => table[k] };
}
const RATE_KEYS = { input: 0, cached: 0, cache_write: 0, output: 0, long_input: 0, long_cached: 0, long_cache_write: 0, long_output: 0 } as const;

/**
 * normalize.ts `codexCost` in nano-dollars (rounded half up, the index's 1e-9 grid), 0 for a model not
 * in the table. The arithmetic is the index's, in its order, so the doubles are the same. It reads the
 * fact columns `k_i` (the model's price row), `k_in`, `k_cached`, `k_cw`, `k_out` and `k_total`, so the
 * price lookup is written once (inlined, the expressions made the query some 110 KB and its analysis
 * most of a call's time).
 */
function codexCostColumns(): { raw: string; nanos: string } {
  const p = priceArrays();
  const long = `(k_total > ${LONG_CONTEXT_THRESHOLD} AND ${p.rate("long_input")}[k_i] > 0)`;
  const r = (k: "input" | "cached" | "cache_write" | "output"): string => `if(${long}, ${p.rate(`long_${k}`)}[k_i], ${p.rate(k)}[k_i])`;
  return {
    raw: `((k_in * ${r("input")} + k_cached * ${r("cached")} + k_cw * ${r("cache_write")} + k_out * ${r("output")}) / 1e6 * 1e9)`,
    nanos: `if(k_i = 0, 0, ${jsRound("k_raw")})`,
  };
}

/** A stage-1 column name for an attribute key: `a_` (text) or `n_` (number) + the key, `.` as `__`. */
const ident = (prefix: "a" | "n", k: string): string => `${prefix}_${k.replaceAll(".", "__")}`;
const str = (k: string): string => ident("a", k);
/** normalize.ts `count` of a stage-1 number: at least 0, rounded half up; else null. */
const cnt = (k: string): string => `if(${ident("n", k)} >= 0, ${jsRound(ident("n", k))}, NULL)`;

export const LOG_TEXT = [
  "conversation.id", "thread_id", "event.kind", "command_name", "success", "decision", "call_id",
  "agent_id", "query_source", "tool_name", "mcp_server", "tool_parameters", "cache_outcome", "cache_miss_cause", "trigger", "agent_type", "prompt.id",
  "turn.id", "turn_id", "model",
] as const;
export const LOG_NUMBERS = [
  "duration_ms", "ttft_ms", "cache_creation_5m_tokens", "cache_creation_1h_tokens", "total_attempts", "total_retry_duration_ms", "pre_tokens", "post_tokens",
  "total_tokens", "total_tool_uses", "tool_input_size_bytes", "tool_result_size_bytes", "input_tokens", "output_tokens", "cache_read_tokens",
  "cache_creation_tokens", "cost_usd", "input_token_count", "cached_token_count", "output_token_count", "cache_write_token_count", "reasoning_token_count",
  "tool_token_count",
] as const;
export const SPAN_TEXT = ["conversation.id", "thread_id", "prompt.id", "turn.id", "turn_id", "model", "stop_reason"] as const;
const USAGE = "codex.turn.token_usage.";
export const SPAN_NUMBERS = [
  "codex.response.receive_wait_ms",
  `${USAGE}input_tokens`,
  `${USAGE}cached_input_tokens`,
  `${USAGE}non_cached_input_tokens`,
  `${USAGE}cache_write_input_tokens`,
  `${USAGE}output_tokens`,
] as const;

/** Stage 1 of a table: its own columns, and each attribute the facts read, as text (`a_…`) and numbers (`n_…`). */
export function rawColumns(attrs: "LogAttributes" | "SpanAttributes", text: readonly string[], numbers: readonly string[], own: readonly string[]): string {
  return [
    ...own,
    ...text.map((k) => `${attrs}[${lit(k)}] AS ${str(k)}`),
    ...numbers.map((k) => `${numSql(`${attrs}[${lit(k)}]`)} AS ${ident("n", k)}`),
  ].join(",\n      ");
}

export interface FactColumn {
  name: string;
  logs: string;
  spans: string;
}
const f = (name: string, logs: string, spans: string): FactColumn => ({ name, logs, spans });
const zero = "toFloat64(0)";
/** `v` (null as 0) where `cond` holds, else 0. */
const when = (cond: string, v: string): string => `toFloat64(if(${cond}, ifNull(${v}, 0), 0))`;

const NULL_F = "CAST(NULL, 'Nullable(Float64)')";
/** The `tool_parameters` keys the facts read (normalize.ts toolLabel, skillOf, bashClassOf). */
const PARAM_KEYS = ["mcp_server_name", "mcp_tool_name", "skill_name", "full_command", "bash_command"] as const;

/**
 * Stage 2: the facts of one record by name (both tables give every column, in this order). The tool
 * label, skill and Bash class (JSON and regular expressions) are computed for records in the window only.
 */
export function factColumns(bash: boolean): FactColumn[] {
  const claude = "tool = 'claude-code'";
  const ev = `if(${claude}, if(event_name = '', substring(Body, 13), if(startsWith(event_name, 'claude_code.'), substring(event_name, 13), event_name)), if(event_name = '', Body, event_name))`;
  const logKind = `multiIf(
      ${claude} AND ev = 'user_prompt', if(${str("command_name")} != '', 'command', 'prompt'),
      ${claude} AND ev = 'api_request', 'api_request',
      ${claude} AND ev = 'api_error', 'api_error',
      ${claude} AND ev = 'tool_decision', 'tool_decision',
      ${claude} AND ev = 'tool_result', 'tool_result',
      ${claude} AND ev = 'api_retries_exhausted', 'retries_exhausted',
      ${claude} AND ev = 'internal_error', 'internal_error',
      ${claude} AND ev = 'compaction', 'compaction',
      ${claude} AND ev = 'subagent_completed', 'subagent',
      ${claude}, 'other',
      ev = 'codex.user_prompt', 'prompt',
      ev = 'codex.sse_event' AND ${str("event.kind")} = 'response.completed', 'api_request',
      ev = 'codex.sse_event' AND ${str("event.kind")} = 'response.failed', 'api_error',
      ev = 'codex.api_request' AND lower(${str("success")}) = 'false', 'api_error',
      ev = 'codex.tool_decision', 'tool_decision',
      ev = 'codex.tool_result', 'tool_result',
      ev = 'codex.turn_ttft', 'turn_ttft',
      'other')`;
  const wait = cnt("codex.response.receive_wait_ms");
  const spanKind = `multiIf(
      NOT ${claude} AND SpanName = 'session_task.turn', 'turn_span',
      ${claude} AND SpanName = 'claude_code.llm_request', 'llm_span',
      ${claude} AND SpanName = 'claude_code.tool.blocked_on_user', 'blocked_span',
      ${claude} AND SpanName = 'claude_code.interaction', 'interaction_span',
      NOT ${claude} AND ${wait} IS NOT NULL, 'receive_wait_span',
      'other')`;
  // decode.ts / ch-records.ts: end ms minus start ms, at least 0; none when the stored end wraps to 0.
  const endNs = "(toUInt64(start_ns) + Duration)";
  const spanDur = `if(${endNs} = 0, ${NULL_F}, toFloat64(greatest(0, toInt64(intDiv(${endNs}, 1000000)) - intDiv(start_ns, 1000000))))`;
  const tp = str("tool_parameters");
  /** A `tool_parameters` key's column (`p_…`, below: read once, for the Claude tool records in the window). */
  const jx = (k: (typeof PARAM_KEYS)[number]): string => `p_${k}`;
  const inTool = `(kind IN ('tool_result', 'tool_decision') AND at BETWEEN {from:Int64} AND {to:Int64})`;
  const tn = str("tool_name");
  const claudeLabel = `if(${jx("mcp_server_name")} != '' AND ${jx("mcp_tool_name")} != '', concat('mcp__', ${jx("mcp_server_name")}, '__', ${jx("mcp_tool_name")}), ${tn})`;
  const codexLabel = `if(${str("mcp_server")} != '' AND ${tn} != '', concat('mcp__', ${str("mcp_server")}, '__', ${tn}), ${tn})`;
  const label = `if(${inTool}, if(tl = '', '${UNKNOWN}', tl), '')`;
  const skill = `if(${inTool} AND ${claude} AND ${tn} = 'Skill', if(${jx("skill_name")} != '', ${jx("skill_name")}, '${UNKNOWN}'), '')`;
  const command = `if(${jx("full_command")} != '', ${jx("full_command")}, ${jx("bash_command")})`;
  // A Bash call's command text (classified in TypeScript, once per distinct text: see the module comment).
  const isBash = bash ? `toUInt8(${inTool} AND ${claude} AND ${tn} = 'Bash')` : "toUInt8(0)";
  const bashText = bash ? `if(${inTool} AND ${claude} AND ${tn} = 'Bash', ${command}, '')` : "''";
  // Token rows (normalize.ts tokenRow): Claude reports tokens and cost; Codex input includes the cached tokens.
  const cTotal = cnt("input_token_count");
  const cCached = cnt("cached_token_count");
  const tIn = `if(${claude}, ifNull(${cnt("input_tokens")}, 0), if(${cTotal} IS NULL, 0, greatest(0, ${cTotal} - ifNull(${cCached}, 0))))`;
  const tCr = `if(${claude}, ifNull(${cnt("cache_read_tokens")}, 0), ifNull(${cCached}, 0))`;
  const tCw = `if(${claude}, ifNull(${cnt("cache_creation_tokens")}, 0), ifNull(${cnt("cache_write_token_count")}, 0))`;
  const tOut = `if(${claude}, ifNull(${cnt("output_tokens")}, 0), ifNull(${cnt("output_token_count")}, 0))`;
  const model = `if(${str("model")} = '', '${UNKNOWN}', ${str("model")})`;
  const reported = ident("n", "cost_usd");
  const src = `if(${claude}, if(${reported} IS NULL OR ${reported} < 0, 'unknown', 'reported'), if(k_i > 0, 'computed', 'unknown'))`;
  const cost = codexCostColumns();
  const nanos = `if(${claude}, if(${reported} IS NULL OR ${reported} < 0, 0, ${jsRound(`assumeNotNull(${reported}) * 1e9`)}), ${cost.nanos})`;
  // A Codex turn span's usage (normalize.ts codexTurnTotals), costed as a Codex row.
  const u = (k: string): string => cnt(`${USAGE}${k}`);
  const uCached = `ifNull(${u("cached_input_tokens")}, 0)`;
  const uIn = `ifNull(${u("non_cached_input_tokens")}, greatest(0, ifNull(${u("input_tokens")}, 0) - ${uCached}))`;
  const spanNanos = `if(kind != 'turn_span' OR (${u("input_tokens")} IS NULL AND ${u("output_tokens")} IS NULL), 0, ${cost.nanos})`;
  // Claude: the materialized session_id column, as the keys (keysSql) read it.
  const sid = `multiIf(${claude}, session_id, ${str("conversation.id")} != '', ${str("conversation.id")}, ${str("thread_id")})`;
  const turn = `if(${claude}, ${str("prompt.id")}, if(${str("turn.id")} != '', ${str("turn.id")}, ${str("turn_id")}))`;
  const logDur = `if(kind IN ('api_request', 'api_error', 'tool_result', 'compaction', 'subagent'), ${ident("n", "duration_ms")}, ${NULL_F})`;
  const same = (name: string, expr: string): FactColumn => f(name, expr, expr);
  const isReq = `${claude} AND kind = 'api_request'`;
  return [
    same("tool", "tool"),
    same("sid", sid),
    same("trace", "trace"),
    same("at", "at"),
    f("ev", ev, "''"),
    f("kind", logKind, spanKind),
    f("dur", logDur, spanDur),
    f("ttft", `multiIf(kind = 'api_request', ${cnt("ttft_ms")}, kind = 'turn_ttft', ${cnt("duration_ms")}, ${NULL_F})`, NULL_F),
    f("cw5m", when(isReq, cnt("cache_creation_5m_tokens")), zero),
    f("cw1h", when(isReq, cnt("cache_creation_1h_tokens")), zero),
    f("co", `if(${isReq}, ${str("cache_outcome")}, '')`, "''"),
    f("mc", `if(${isReq}, ${str("cache_miss_cause")}, '')`, "''"),
    f("attempts", when("kind = 'retries_exhausted'", cnt("total_attempts")), zero),
    f("retry_ms", when("kind = 'retries_exhausted'", cnt("total_retry_duration_ms")), zero),
    f("comp_trigger", `if(kind = 'compaction', ${str("trigger")}, '')`, "''"),
    f("comp_pre", when("kind = 'compaction'", cnt("pre_tokens")), zero),
    f("comp_post", when("kind = 'compaction'", cnt("post_tokens")), zero),
    f("sa_type", `if(kind = 'subagent', if(${str("agent_type")} = '', '${UNKNOWN}', ${str("agent_type")}), '')`, "''"),
    f("sa_tokens", when("kind = 'subagent'", cnt("total_tokens")), zero),
    f("sa_uses", when("kind = 'subagent'", cnt("total_tool_uses")), zero),
    f("failed", `toUInt8(kind = 'tool_result' AND ifNull(${boolSql(str("success"))} = 0, 0))`, "toUInt8(0)"),
    f("rejected", `toUInt8(kind = 'tool_decision' AND lower(${str("decision")}) IN ${REJECTED})`, "toUInt8(0)"),
    f("nested", `toUInt8(NOT ${claude} AND kind = 'tool_result' AND startsWith(${str("call_id")}, 'exec-'))`, "toUInt8(0)"),
    f("sub", `toUInt8(${claude} AND ${str("agent_id")} != '')`, "toUInt8(0)"),
    f("in_b", `if(${claude} AND kind = 'tool_result', ${cnt("tool_input_size_bytes")}, ${NULL_F})`, NULL_F),
    f("out_b", `if(${claude} AND kind = 'tool_result', ${cnt("tool_result_size_bytes")}, ${NULL_F})`, NULL_F),
    f("qs", `if(${claude} AND ${str("query_source")} != '', ${str("query_source")}, '${NONE}')`, `'${NONE}'`),
    ...PARAM_KEYS.map((k) => f(jx(k), `if(${inTool} AND ${claude} AND ${tp} != '', ${jsonStr(tp, k)}, '')`, "''")),
    f("tl", `if(${inTool}, if(${claude}, ${claudeLabel}, ${codexLabel}), '')`, "''"),
    f("label", label, "''"),
    f("skill", skill, "''"),
    f("is_bash", isBash, "toUInt8(0)"),
    f("bash", bashText, "''"),
    same("turn", turn),
    f("f_row", `toUInt8(kind = 'api_request' AND sid != '')`, "toUInt8(0)"),
    f("mdl", model, "''"),
    // A Codex cost's inputs, each written once (codexCostColumns): a token row's, or a turn span's usage.
    same("k_i", `indexOf(${priceArrays().models}, ${model})`),
    f("k_in", tIn, uIn),
    f("k_cached", tCr, uCached),
    f("k_cw", tCw, `ifNull(${u("cache_write_input_tokens")}, 0)`),
    f("k_out", tOut, `ifNull(${u("output_tokens")}, 0)`),
    f("k_total", `ifNull(${cTotal}, 0)`, `ifNull(${u("input_tokens")}, k_in + k_cached)`),
    same("k_raw", cost.raw),
    f("src", src, "''"),
    f("t_in", "toFloat64(k_in)", zero),
    f("t_out", "toFloat64(k_out)", zero),
    f("t_cr", "toFloat64(k_cached)", zero),
    f("t_cw", "toFloat64(k_cw)", zero),
    f("t_rs", `toFloat64(if(${claude}, 0, ifNull(${cnt("reasoning_token_count")}, 0)))`, zero),
    f("t_tt", `toFloat64(if(${claude}, 0, ifNull(${cnt("tool_token_count")}, 0)))`, zero),
    f("nanos", `toFloat64(${nanos})`, zero),
    f("stop_max", "toUInt8(0)", `toUInt8(kind = 'llm_span' AND ${str("stop_reason")} = 'max_tokens')`),
    f("wait", NULL_F, wait),
    f("span_nanos", zero, `toFloat64(${spanNanos})`),
  ];
}

// ---------------------------------------------------------------- cells

const NO_CELL = "tuple('', '', '', '', toInt32(0), CAST([], 'Array(Float64)'), toFloat64(0), toFloat64(0))";
const fl = (x: string): string => `ifNull(toFloat64(${x}), 0)`;
const cell = (cond: string, g: string, c: string, n1: string, n2: string, b: string, v: readonly string[], mn = "0", mx = "0"): string =>
  `if(${cond}, tuple(${g}, ${lit(c)}, toString(${n1}), toString(${n2}), toInt32(${b}), [${v.map(fl).join(", ")}], ${fl(mn)}, ${fl(mx)}), ${NO_CELL})`;

/** Rounded and at least 0, as `histAdd` adds a value (the value itself non-null). */
const hv = (x: string): string => `greatest(0, ${jsRound(`assumeNotNull(${x})`)})`;

/** A record's cells (see the module comment), for the sections asked for. */
function cellsFor(sections: ReadonlySet<InsightSection>): string[] {
  const inWin = IN_WINDOW;
  const g = "gkey";
  const has = (s: InsightSection): boolean => sections.has(s);
  const d = "dur";
  const dv = hv(d);
  const toolVals = (extra: readonly string[]): string[] => [
    "kind = 'tool_result'",
    "failed",
    "rejected",
    `kind = 'tool_result' AND ${d} IS NOT NULL`,
    `if(kind = 'tool_result' AND ${d} IS NOT NULL, ${dv}, 0)`,
    "in_b IS NOT NULL",
    "ifNull(in_b, 0)",
    "out_b IS NOT NULL",
    "ifNull(out_b, 0)",
    ...extra,
  ];
  const toolBucket = `if(kind = 'tool_result' AND ${d} IS NOT NULL, ${bucketSql(dv)}, -1)`;
  const toolMax = `if(kind = 'tool_result' AND ${d} IS NOT NULL, ${dv}, 0)`;
  const toolish = `${inWin} AND (kind = 'tool_result' OR rejected = 1)`;
  const limits = `arrayExists(l -> abs(assumeNotNull(${d}) - l) <= 1500, [${BASH_LIMITS_MS.join(", ")}])`;
  const out = [
    cell(inWin, g, "b", "''", "''", "0", [
      "1",
      "kind = 'prompt'",
      "kind = 'command'",
      "kind = 'tool_result' AND nested = 0",
      "kind = 'api_error'",
      "kind = 'retries_exhausted'",
      "kind = 'internal_error'",
      "failed",
      "rejected",
      "attempts",
      "retry_ms",
      "stop_max",
      "kind = 'compaction'",
      "kind = 'compaction' AND comp_trigger = 'auto'",
      "kind = 'compaction' AND comp_trigger = 'manual'",
      "comp_pre",
      "comp_post",
      `if(kind = 'compaction', ${msSql(d)}, 0)`,
      "cw5m",
      "cw1h",
      `if(kind = 'api_request', ${msSql(d)}, 0)`,
      `if(kind = 'tool_result', ${msSql(d)}, 0)`,
      `if(kind = 'blocked_span', ${msSql(d)}, 0)`,
      `if(kind = 'interaction_span', ${msSql(d)}, 0)`,
      `if(kind = 'receive_wait_span', ${msSql("wait")}, 0)`,
    ], "at", "at"),
    cell(inWin, g, "s", "concat(tool, '/', esid)", "''", "0", ["1"]),
    cell(`${inWin} AND f_row = 1`, g, "tok", "mdl", "qs", "multiIf(src = 'reported', 0, src = 'computed', 1, 2)", ["1", "t_in", "t_out", "t_cr", "t_cw", "t_rs", "t_tt", "nanos"]),
    cell(`${inWin} AND kind = 'api_request' AND ttft IS NOT NULL`, g, "h", "'ttft'", "''", bucketSql(hv("ttft")), ["1", hv("ttft")], "0", hv("ttft")),
    cell(toolish, g, "tool", "label", "''", toolBucket, toolVals([]), "0", toolMax),
    // Over the session's life: the turns, for the turn-cost percentiles.
    cell(
      `turn != '' AND (f_row = 1 OR kind IN ('prompt', 'command', 'tool_result', 'turn_span', 'api_error', 'retries_exhausted', 'internal_error') OR rejected = 1)`,
      "''",
      "turn",
      "concat(tool, '/', esid)",
      "turn",
      "0",
      ["if(f_row = 1, nanos, 0)", "kind = 'turn_span'", "span_nanos"],
      "at",
      "at",
    ),
  ];
  if (has("latency")) {
    out.push(cell(`${inWin} AND kind = 'api_request' AND ${d} IS NOT NULL`, g, "h", "'api'", "''", bucketSql(dv), ["1", dv], "0", dv));
    out.push(cell(`${inWin} AND kind = 'turn_ttft' AND ttft IS NOT NULL`, g, "h", "'turn_ttft'", "''", bucketSql(hv("ttft")), ["1", hv("ttft")], "0", hv("ttft")));
  }
  if (has("cache")) {
    out.push(cell(`${inWin} AND kind = 'api_request' AND co != ''`, g, "co", "co", "''", "0", ["1"]));
    out.push(cell(`${inWin} AND kind = 'api_request' AND mc != ''`, g, "mc", "mc", "''", "0", ["1"]));
  }
  if (has("subagents")) out.push(cell(`${inWin} AND kind = 'subagent'`, g, "sa", "sa_type", "''", "0", ["1", "sa_tokens", "sa_uses", msSql(d)]));
  if (has("skills")) out.push(cell(`${toolish} AND skill != ''`, g, "skill", "skill", "''", toolBucket, toolVals([]), "0", toolMax));
  if (has("bash_commands")) {
    out.push(
      cell(`${toolish} AND is_bash = 1`, g, "bash", "bash", "''", toolBucket, toolVals([`kind = 'tool_result' AND ${d} IS NOT NULL AND ${limits}`, "kind = 'tool_result' AND sub = 1"]), "0", toolMax),
    );
  }
  return out;
}

export const LOG_OWN = ["tool", "session_id", "TraceId AS trace", "toUnixTimestamp64Milli(Timestamp) AS at", "event_name", "toString(Body) AS Body"];
export const SPAN_OWN = ["tool", "session_id", "TraceId AS trace", "toUnixTimestamp64Milli(Timestamp) AS at", "toUnixTimestamp64Nano(Timestamp) AS start_ns", "Duration", "toString(SpanName) AS SpanName"];

export interface Side {
  table: string;
  attrs: "LogAttributes" | "SpanAttributes";
}
export const SIDES: Readonly<Record<"logs" | "spans", Side>> = {
  logs: { table: `${CLICKHOUSE_DATABASE}.otel_logs`, attrs: "LogAttributes" },
  spans: { table: `${CLICKHOUSE_DATABASE}.otel_traces`, attrs: "SpanAttributes" },
};

/**
 * A record's own session id as the index reads it (ch-session.ts `sidExpr`): Claude's is the materialized
 * `session_id` column (no attribute map read); Codex's is read from the attributes.
 */
const sidOfTool = (tool: AgentTool, attrs: string): string => (tool === "claude-code" ? "session_id" : sidOf(attrs));

/** `FROM t FINAL PREWHERE tool = …` (FINAL turns off the server's own move to PREWHERE, ch-session.ts). */
const rows = (tool: AgentTool, side: Side, cols: string): string => `SELECT ${cols} FROM ${side.table} FINAL PREWHERE tool = ${lit(tool)}`;

/** Every record's (tool, trace, time, own session id), and with `tags` its worktree and repo tags. */
/** A record's worktree or repo tag: its own value when not empty, else its resource's (the index's rule). */
const tag = (side: Side, k: "worktree" | "repo"): string =>
  `if(${side.attrs}['devstation.${k}'] != '', ${side.attrs}['devstation.${k}'], ResourceAttributes['devstation.${k}']) AS ${k === "worktree" ? "wt" : "rp"}`;

export function keysSql(tools: readonly AgentTool[], tags: boolean): string {
  return tools
    .flatMap((tool) =>
      [SIDES.logs, SIDES.spans].map((side) =>
        rows(tool, side, `tool, TraceId AS trace, toUnixTimestamp64Milli(Timestamp) AS at, ${sidOfTool(tool, side.attrs)} AS sid${tags ? `, ${tag(side, "worktree")}, ${tag(side, "repo")}` : ""}`),
      ),
    )
    .join("\n    UNION ALL\n    ");
}

export interface InsightsSqlOptions {
  tools: readonly AgentTool[];
  group_by: AgentInsightsOutput["group_by"];
  sections: readonly InsightSection[];
  worktree: boolean;
  repo: boolean;
  session: boolean;
}

/** An expression's text outside its string literals (what names it reads). */
const codeOf = (expr: string): string => expr.replaceAll(/'(?:[^'\\]|\\.)*'/g, "''");
const reads = (expr: string, name: string): boolean => new RegExp(String.raw`\b${name}\b`).test(codeOf(expr));

/** The fact columns named, and every fact they read on either side, in `cols` order (a narrower pass, M9). */
export function pickFacts(cols: readonly FactColumn[], names: readonly string[]): FactColumn[] {
  const want = new Set<string>();
  const visit = (name: string): void => {
    if (want.has(name)) return;
    const c = cols.find((x) => x.name === name);
    if (c === undefined) throw new Error(`insights facts: no fact ${name}`);
    want.add(name);
    for (const d of cols) if (d !== c && (reads(c.logs, d.name) || reads(c.spans, d.name))) visit(d.name);
  };
  for (const n of names) visit(n);
  return cols.filter((c) => want.has(c.name));
}

/**
 * A side's facts over its stage-1 `raw` query, every fact column once, in `cols` order (both sides
 * alike, for the UNION ALL). A fact that reads other facts (`kind` reads `ev`; most read `kind`) is
 * computed a level above them, one nested SELECT per level, so each reads the others as columns: as
 * aliases of one SELECT, the analyzer resolved a copy of an alias's expression at each use, which
 * took 0.9-1.5 s a query whatever the data.
 */
export function factsSelect(cols: readonly FactColumn[], side: "logs" | "spans", raw: string): string {
  const own = new Set(cols.filter((c) => c[side] === c.name).map((c) => c.name));
  const computed = cols.filter((c) => !own.has(c.name));
  // Names in the expression outside its string literals.
  const code = (c: FactColumn): string => c[side].replaceAll(/'(?:[^'\\]|\\.)*'/g, "''");
  const uses = new Map(computed.map((c) => [c.name, computed.filter((d) => d !== c && new RegExp(String.raw`\b${d.name}\b`).test(code(c))).map((d) => d.name)]));
  const level = new Map<string, number>();
  const levelOf = (name: string, seen: readonly string[]): number => {
    const known = level.get(name);
    if (known !== undefined) return known;
    if (seen.includes(name)) throw new Error(`insights facts: ${[...seen, name].join(" -> ")} read each other`);
    const l = Math.max(-1, ...(uses.get(name) ?? []).map((d) => levelOf(d, [...seen, name]))) + 1;
    level.set(name, l);
    return l;
  };
  for (const c of computed) levelOf(c.name, []);
  const depth = Math.max(0, ...level.values()) + 1;
  let sql = raw;
  for (let l = 0; l < depth; l++) {
    const here = computed.filter((c) => level.get(c.name) === l);
    sql = `SELECT *, ${here.map((c) => `${c[side]} AS ${c.name}`).join(",\n    ")}\n  FROM (${sql})`;
  }
  return `SELECT ${cols.map((c) => c.name).join(", ")}\n  FROM (${sql})`;
}

/** The owner of each trace that has records without a session id: its earliest record's own id (M5's orphan rule). */
export function ownersSql(tools: readonly AgentTool[]): string {
  return `
  SELECT tool, trace, argMinIf(sid, at, sid != '') AS owner FROM (
    ${keysSql(tools, false)}
  ) WHERE trace != '' GROUP BY tool, trace HAVING countIf(sid = '') > 0 AND owner != ''
`;
}

/**
 * The cells of `agent_insights` (see the module comment). Params: from, to (epoch ms), and with the
 * filters `worktree`, `repos`, `session`.
 */
export function insightsSql(o: InsightsSqlOptions): string {
  const cols = factColumns(o.sections.includes("bash_commands"));
  const gkey =
    o.group_by === "session" ? "esid"
    : o.group_by === "tool" ? "tool"
    : o.group_by === "worktree" ? `if(s_wt = '', '${NONE}', s_wt)`
    : o.group_by === "repo" ? `if(s_rp = '', '${NONE}', s_rp)`
    : "toString(intDiv(at, 86400000))";
  const filters = [
    ...(o.worktree ? ["s_wt != '' AND s_wt = {worktree:String}"] : []),
    ...(o.repo ? ["s_rp != '' AND has({repos:Array(String)}, s_rp)"] : []),
    ...(o.session ? ["esid = {session:String}"] : []),
  ];
  const tools = `(${o.tools.map(lit).join(", ")})`;
  // The session's tags and location are read only for what needs them: worktree or repo grouping and filters.
  const located = o.group_by === "worktree" || o.group_by === "repo" || o.worktree || o.repo;
  const tagsCte = located ? `tags AS (
  SELECT k.tool AS tool, if(k.sid != '', k.sid, o.owner) AS esid, minIf(k.wt, k.wt != '') AS tag_wt, minIf(k.rp, k.rp != '') AS tag_rp FROM (
    ${keysSql(o.tools, true)}
  ) AS k LEFT JOIN owners AS o ON o.tool = k.tool AND o.trace = k.trace
  GROUP BY tool, esid HAVING esid != ''${o.session ? " AND esid = {session:String}" : ""}
),
` : "";
  const records = `FROM (SELECT * FROM logs UNION ALL SELECT * FROM spans) AS r
  LEFT JOIN owners AS o ON o.tool = r.tool AND o.trace = r.trace`;
  const scoped = located
    ? `
  SELECT r.* EXCEPT (tool), r.tool AS tool, t.esid AS esid, if(t.tag_wt != '', t.tag_wt, loc.worktree) AS s_wt, if(t.tag_rp != '', t.tag_rp, loc.repo) AS s_rp
  ${records}
  INNER JOIN tags AS t ON t.tool = r.tool AND t.esid = if(r.sid != '', r.sid, o.owner)
  LEFT JOIN (SELECT tool, session_id, repo, worktree FROM ${CLICKHOUSE_DATABASE}.session_location FINAL) AS loc ON loc.tool = r.tool AND loc.session_id = t.esid`
    : `
  SELECT * FROM (SELECT r.* EXCEPT (tool), r.tool AS tool, if(r.sid != '', r.sid, o.owner) AS esid
  ${records}) WHERE esid != ''`;
  return `WITH CAST([${HIST_BOUNDS.join(", ")}], 'Array(Float64)') AS hb,
owners AS (${ownersSql(o.tools)}),
${tagsCte}logs AS (
  ${factsSelect(cols, "logs", `SELECT ${rawColumns("LogAttributes", LOG_TEXT, LOG_NUMBERS, LOG_OWN)} FROM ${SIDES.logs.table} FINAL PREWHERE tool IN ${tools}`)}
),
spans AS (
  ${factsSelect(cols, "spans", `SELECT ${rawColumns("SpanAttributes", SPAN_TEXT, SPAN_NUMBERS, SPAN_OWN)} FROM ${SIDES.spans.table} FINAL PREWHERE tool IN ${tools}`)}
),
scoped AS (${scoped}
)
SELECT cell.1 AS g, cell.2 AS c, cell.3 AS n1, cell.4 AS n2, cell.5 AS b, sumForEach(cell.6) AS v, min(cell.7) AS mn, max(cell.8) AS mx
FROM (
  SELECT arrayJoin(arrayFilter(x -> x.2 != '', [
    ${cellsFor(new Set(o.sections)).join(",\n    ")}
  ])) AS cell
  FROM (SELECT *, ${gkey} AS gkey FROM scoped${filters.length === 0 ? "" : ` WHERE ${filters.join(" AND ")}`})
)
GROUP BY g, c, n1, n2, b
HAVING c != 'turn' OR mn BETWEEN {from:Int64} AND {to:Int64}`;
}

// ---------------------------------------------------------------- back to aggregates

interface Cell {
  g: string;
  c: string;
  n1: string;
  n2: string;
  b: number;
  v: number[];
  mn: number;
  mx: number;
}

const num = (x: unknown): number => {
  const n = typeof x === "number" ? x : Number(x);
  if (!Number.isFinite(n)) throw new Error(`ClickHouse returned a non-number: ${String(x).slice(0, 40)}`);
  return n;
};
const text = (x: unknown): string => (typeof x === "string" ? x : typeof x === "number" ? String(x) : "");

function cellOf(r: Record<string, unknown>): Cell {
  return { g: text(r.g), c: text(r.c), n1: text(r.n1), n2: text(r.n2), b: num(r.b), v: Array.isArray(r.v) ? r.v.map(num) : [], mn: num(r.mn), mx: num(r.mx) };
}

const at = (v: readonly number[], i: number): number => v[i] ?? 0;
const SOURCES: readonly CostSource[] = ["reported", "computed", "unknown"];

function totalsOfCell(v: readonly number[]): TokenTotals {
  return {
    requests: at(v, 0),
    input_tokens: at(v, 1),
    output_tokens: at(v, 2),
    cache_read_tokens: at(v, 3),
    cache_write_tokens: at(v, 4),
    reasoning_tokens: at(v, 5),
    tool_tokens: at(v, 6),
    cost_usd: at(v, 7) / 1e9,
  };
}

function addBucket(h: Hist, bucket: number, n: number, sum: number, max: number): void {
  h.n += n;
  h.sum += sum;
  h.max = Math.max(h.max, max);
  const k = String(bucket);
  h.b[k] = (h.b[k] ?? 0) + n;
}

type ToolStat = SessionAgg["tools"][string];
type BashStat = SessionAgg["bash"][string];

function addTool(t: ToolStat, x: Cell): void {
  t.calls += at(x.v, 0);
  t.failures += at(x.v, 1);
  t.rejections += at(x.v, 2);
  if (x.b >= 0) addBucket(t.ms, x.b, at(x.v, 3), at(x.v, 4), x.mx);
  t.sized_in += at(x.v, 5);
  t.input_bytes += at(x.v, 6);
  t.sized_out += at(x.v, 7);
  t.result_bytes += at(x.v, 8);
}

const freshTool = (): ToolStat => ({ calls: 0, failures: 0, rejections: 0, ms: emptyHist(), sized_in: 0, input_bytes: 0, sized_out: 0, result_bytes: 0 });

/** Folds one summed cell into its group's aggregate (mutates). */
function foldCell(a: SessionAgg, sessions: Set<string>, x: Cell): void {
  const v = x.v;
  switch (x.c) {
    case "b": {
      // One `b` cell per group key.
      a.records = at(v, 0);
      a.min_at = x.mn;
      a.max_at = x.mx;
      a.prompts += at(v, 1);
      a.commands += at(v, 2);
      a.tool_calls += at(v, 3);
      a.errors.api_error += at(v, 4);
      a.errors.api_retries_exhausted += at(v, 5);
      a.errors.internal_error += at(v, 6);
      a.errors.tool_failure += at(v, 7);
      a.errors.tool_rejected += at(v, 8);
      a.retry_attempts += at(v, 9);
      a.retry_ms += at(v, 10);
      a.max_tokens_stops += at(v, 11);
      const c = a.compactions;
      c.count += at(v, 12);
      c.auto += at(v, 13);
      c.manual += at(v, 14);
      c.pre_tokens += at(v, 15);
      c.post_tokens += at(v, 16);
      c.duration_ms += at(v, 17);
      a.cache.write_5m += at(v, 18);
      a.cache.write_1h += at(v, 19);
      a.time_ms.api += at(v, 20);
      a.time_ms.tool += at(v, 21);
      a.time_ms.blocked_on_user += at(v, 22);
      a.time_ms.interaction += at(v, 23);
      a.time_ms.receive_wait += at(v, 24);
      return;
    }
    case "s":
      sessions.add(x.n1);
      return;
    case "tok": {
      const t = totalsOfCell(v);
      a.by_model[x.n1] = addTotals(a.by_model[x.n1] ?? totalsOfCell([]), t);
      a.cost_source[x.n1] = combineCostSource(a.cost_source[x.n1] ?? null, SOURCES[x.b] ?? "unknown");
      a.by_source[x.n2] = addTotals(a.by_source[x.n2] ?? totalsOfCell([]), t);
      return;
    }
    case "h": {
      const h = x.n1 === "ttft" ? a.ttft_ms : x.n1 === "api" ? a.api_ms : a.turn_ttft_ms;
      addBucket(h, x.b, at(v, 0), at(v, 1), x.mx);
      return;
    }
    case "tool":
    case "skill": {
      const m = x.c === "tool" ? a.tools : a.skills;
      const t = m[x.n1] ?? freshTool();
      m[x.n1] = t;
      addTool(t, x);
      return;
    }
    case "bash": {
      // n1 is the command text: the index's classifier, once per distinct command ('' is unrecorded).
      const k = bashCommandClass(x.n1);
      const t: BashStat = a.bash[k] ?? { ...freshTool(), limit_hits: 0, subagent_calls: 0 };
      a.bash[k] = t;
      addTool(t, x);
      t.limit_hits += at(v, 9);
      t.subagent_calls += at(v, 10);
      return;
    }
    case "co":
      a.cache.outcomes[x.n1] = (a.cache.outcomes[x.n1] ?? 0) + at(v, 0);
      return;
    case "mc":
      a.cache.miss_causes[x.n1] = (a.cache.miss_causes[x.n1] ?? 0) + at(v, 0);
      return;
    case "sa": {
      const s = a.subagents[x.n1] ?? { count: 0, total_tokens: 0, tool_uses: 0, duration_ms: 0 };
      a.subagents[x.n1] = { count: s.count + at(v, 0), total_tokens: s.total_tokens + at(v, 1), tool_uses: s.tool_uses + at(v, 2), duration_ms: s.duration_ms + at(v, 3) };
      return;
    }
    default:
      throw new Error(`ClickHouse returned an unknown insights cell: ${x.c.slice(0, 20)}`);
  }
}

export interface ChInsightsDeps {
  reader: ChReader;
  /** The window's default end (now), epoch ms. */
  now: () => number;
  defaultWindowHours: number;
}

/** `agent_insights` on ClickHouse: the same answer as `Queries.insights` (see the module comment). */
export async function chInsights(d: ChInsightsDeps, raw: AgentInsightsInput, capBytes: number, signal?: AbortSignal): Promise<AgentInsightsOutput> {
  const input = AgentInsightsInputSchema.parse(raw);
  const to = input.to === undefined ? d.now() : Date.parse(input.to);
  const from = input.from === undefined ? to - d.defaultWindowHours * 3_600_000 : Date.parse(input.from);
  const sections = splitSections(input.sections);
  const tools = input.tool === undefined ? AGENT_TOOLS : [input.tool];
  const sql = insightsSql({
    tools,
    group_by: input.group_by,
    sections: sections.index ?? DEFAULT_INSIGHT_SECTIONS,
    worktree: input.worktree !== undefined,
    repo: input.repo !== undefined,
    session: input.session !== undefined,
  });
  const params: ChParams = {
    from,
    to,
    ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
    ...(input.repo === undefined ? {} : { repos: typeof input.repo === "string" ? [input.repo] : input.repo }),
    ...(input.session === undefined ? {} : { session: input.session }),
  };
  const cells = (await d.reader.query(sql, params, signal)).map(cellOf);
  // The ClickHouse-only sections (M9, ch-subagents.ts), their own queries.
  const extra =
    sections.ch.length === 0
      ? undefined
      : await chOnlySections(
          d.reader,
          { sections: sections.ch, tools, from, to, scope: { worktree: input.worktree, repos: typeof input.repo === "string" ? [input.repo] : input.repo, session: input.session } },
          signal,
        );
  const groups = new Map<string, { agg: SessionAgg; sessions: Set<string> }>();
  const all = new Set<string>();
  const turnCosts: number[] = [];
  for (const x of cells) {
    if (x.c === "turn") {
      // Whole turns (the index's turnTokens): a turn span's usage when the turn has one, else its rows.
      if (x.mn >= from && x.mn <= to) turnCosts.push((at(x.v, 1) > 0 ? at(x.v, 2) : at(x.v, 0)) / 1e9);
      continue;
    }
    const key = input.group_by === "day" ? new Date(Number(x.g) * DAY).toISOString().slice(0, 10) : x.g;
    const grp = groups.get(key) ?? { agg: emptyAgg(), sessions: new Set<string>() };
    groups.set(key, grp);
    foldCell(grp.agg, grp.sessions, x);
    if (x.c === "s") all.add(x.n1);
  }
  const out = new Map<string, InsightsGroup>(groups);
  return insightsAnswer(
    { group_by: input.group_by, from, to, groups: out, overall: mergeAll([...groups.values()].map((x) => x.agg)), sessions: all.size, turnCosts, extra },
    { sections: sections.index, row_insights: input.row_insights, limit: input.limit, offset: decodeCursor(input.cursor) },
    capBytes,
  );
}
