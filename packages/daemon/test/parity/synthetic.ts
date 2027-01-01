/**
 * Synthetic volume for the search timing test (M7): log records and spans written straight into a
 * throwaway ClickHouse with INSERT … SELECT FROM numbers(), shaped like the live tables in aggregate
 * (live, 2027-01-01: ≈ 8,800 logs and 5,800 spans a day; about 22 attributes a record, ≈ 890 (logs) and
 * 950 (spans) bytes of attribute map text; a JSON `tool_parameters` with a command on a fifth of the logs, prompt text on 1 %).
 * The text is pseudo-words from a fixed syllable table, so it is reproducible and holds no real data.
 *
 * `plant` puts a known needle into a few records at known times, so the test knows the answer.
 */
import type { ChClient } from "@devstation/ingest";

const DAY_NS = 86_400n * 1_000_000_000n;

export interface SyntheticSpec {
  /** Newest record time, epoch ms. */
  endMs: number;
  days: number;
  logsPerDay: number;
  spansPerDay: number;
}

const SYLLABLES = ["ka", "ro", "mi", "tun", "se", "la", "vor", "pe", "di", "an", "shu", "ne", "ol", "bri", "ta", "gen", "fo", "xi", "qua", "lem", "zo", "pri", "ud", "cal", "te", "rin", "sol", "ma", "vi", "ek", "nor", "bu", "ha", "ji", "wes", "cro", "pla", "dun", "ix", "yo"];

/** `WITH` expressions: w, a 4,800-word vocabulary; text(k, seed) picks k words. */
const VOCAB = `(SELECT arrayMap(j -> concat(S[1 + j % 40], S[1 + intDiv(j, 40) % 40], if(j % 3 = 0, S[1 + intDiv(j, 1600) % 40], '')), range(4800))
  FROM (SELECT [${SYLLABLES.map((s) => `'${s}'`).join(", ")}] AS S)) AS w`;
const text = (k: string, seed: string): string => `arrayStringConcat(arrayMap(j -> w[1 + cityHash64(${seed}, j) % 4800], range(${k})), ' ')`;
const uuid = (seed: string): string => `toString(reinterpretAsUUID(reverse(unhex(concat(hex(cityHash64(${seed}, 11)), hex(cityHash64(${seed}, 12)))))))`;

function logsSql(s: SyntheticSpec, n: number, offset: number): string {
  const total = BigInt(s.days) * DAY_NS;
  const endNs = BigInt(s.endMs) * 1_000_000n;
  const count = s.days * s.logsPerDay;
  return `INSERT INTO otel.otel_logs (Timestamp, TraceId, SpanId, ServiceName, Body, ResourceAttributes, ScopeName, LogAttributes)
WITH ${VOCAB}
SELECT
  fromUnixTimestamp64Nano(toInt64(${endNs}) - toInt64(intDiv(toUInt128(i) * ${total}, ${count})) - toInt64(cityHash64(i, 1) % 1000000)) AS ts,
  lower(concat(hex(cityHash64(intDiv(i, 40), 2)), hex(cityHash64(intDiv(i, 40), 3)))) AS trace,
  lower(hex(cityHash64(i, 4))) AS span,
  if(i % 10 = 0, 'codex_exec', 'claude-code') AS svc,
  ['claude_code.hook_execution_start', 'claude_code.hook_execution_complete', 'claude_code.api_request', 'claude_code.tool_decision',
   'claude_code.tool_result', 'claude_code.assistant_response', 'claude_code.user_prompt', 'claude_code.mcp_server_connection'][1 + cityHash64(i, 5) % 8] AS ev,
  map('service.name', svc, 'devstation.tool', if(i % 10 = 0, 'codex', 'claude-code'), 'devstation.kind', 'agent', 'host.arch', 'arm64', 'os.type', 'darwin',
      'service.version', '2.9.1', 'devstation.worktree', concat('wt-', toString(cityHash64(intDiv(i, 2000), 6) % 7))),
  'synthetic',
  mapConcat(
    map('session.id', ${uuid("intDiv(i, 700)")}, 'event.name', substring(ev, 13), 'event.sequence', toString(i % 1000),
        'event.timestamp', toString(ts), 'prompt.id', ${uuid("intDiv(i, 60)")}, 'anthropic.provider', 'firstParty', 'anthropic.plan', 'max',
        'terminal.type', 'tmux', 'agent_id', lower(hex(cityHash64(intDiv(i, 300), 7))), 'request_id', concat('req_', lower(hex(cityHash64(i, 8)))),
        'model', 'claude-opus-5-5', 'duration_ms', toString(cityHash64(i, 9) % 9000), 'hook_name', concat('PreToolUse:', ${text("1", "i, 10")}),
        'input_tokens', toString(cityHash64(i, 13) % 5000), 'output_tokens', toString(cityHash64(i, 14) % 2000), 'cost_usd', toString((cityHash64(i, 15) % 100000) / 1e6),
        'tool_use_id', concat('toolu_', lower(hex(cityHash64(i, 16)))), 'query_source', 'repl_main_thread', 'safe_mode', 'false',
        'user.id', lower(concat(hex(cityHash64(7, 51)), hex(cityHash64(7, 52)), hex(cityHash64(7, 53)), hex(cityHash64(7, 54)))),
        'organization.id', ${uuid("7")}, 'app.entrypoint', 'cli'),
    if(cityHash64(i, 17) % 5 = 0,
      map('tool_name', 'Bash', 'tool_parameters', concat('{"bash_command":"', ${text("2", "i, 18")}, '","full_command":"', ${text("toUInt32(12 + cityHash64(i, 19) % 50)", "i, 20")},
          ' --', lower(hex(cityHash64(i, 21))), '","description":"', ${text("toUInt32(10 + cityHash64(i, 22) % 40)", "i, 23")}, '","timeout":120000}')),
      map('tool_name', 'Read')),
    if(cityHash64(i, 24) % 100 = 0, map('prompt', ${text("toUInt32(20 + cityHash64(i, 25) % 120)", "i, 26")}, 'prompt_length', '412'), map()))
FROM (SELECT number + ${offset} AS i FROM numbers(${n}))`;
}

function spansSql(s: SyntheticSpec, n: number, offset: number): string {
  const total = BigInt(s.days) * DAY_NS;
  const endNs = BigInt(s.endMs) * 1_000_000n;
  const count = s.days * s.spansPerDay;
  return `INSERT INTO otel.otel_traces (Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, ResourceAttributes, ScopeName, SpanAttributes, Duration, StatusCode)
WITH ${VOCAB}
SELECT
  fromUnixTimestamp64Nano(toInt64(${endNs}) - toInt64(intDiv(toUInt128(i) * ${total}, ${count})) - toInt64(cityHash64(i, 31) % 1000000)) AS ts,
  lower(concat(hex(cityHash64(intDiv(i, 30), 32)), hex(cityHash64(intDiv(i, 30), 33)))),
  lower(hex(cityHash64(i, 34))), lower(hex(cityHash64(i - 1, 34))),
  ['claude_code.llm_request', 'claude_code.tool', 'claude_code.tool.blocked_on_user', 'claude_code.tool.execution', 'fs.read_file', 'auth',
   'claude_code.interaction', 'handle_responses'][1 + cityHash64(i, 35) % 8] AS name,
  'Internal',
  if(i % 5 = 0, 'codex_exec', 'claude-code') AS svc,
  map('service.name', svc, 'devstation.tool', if(i % 5 = 0, 'codex', 'claude-code'), 'devstation.kind', 'agent', 'host.arch', 'arm64', 'os.type', 'darwin', 'service.version', '2.9.1'),
  'synthetic',
  mapConcat(
    map('session.id', ${uuid("intDiv(i, 470)")}, 'span.type', name, 'anthropic.custom_base_url', 'false', 'duration_ms', toString(cityHash64(i, 36) % 9000),
        'gen_ai.request.model', 'claude-opus-5-5', 'gen_ai.usage.input_tokens', toString(cityHash64(i, 37) % 5000), 'gen_ai.usage.output_tokens', toString(cityHash64(i, 38) % 900),
        'gen_ai.response.finish_reasons', '["end_turn"]', 'server.port', '443', 'attempt', '1', 'success', 'true', 'ttft_ms', toString(cityHash64(i, 39) % 3000),
        'query_source_safe', 'repl_main_thread', 'gen_ai.response.id', concat('msg_', lower(hex(cityHash64(i, 40)))), 'interaction.sequence', toString(i % 50),
        'code.file.path', concat('src/', ${text("2", "i, 41")}, '.rs'), 'busy_ns', toString(cityHash64(i, 42) % 100000000), 'idle_ns', toString(cityHash64(i, 43) % 100000000),
        'user.id', lower(concat(hex(cityHash64(7, 51)), hex(cityHash64(7, 52)), hex(cityHash64(7, 53)), hex(cityHash64(7, 54)))),
        'organization.id', ${uuid("7")}, 'gen_ai.system', 'anthropic', 'code.function', ${text("toUInt32(2 + cityHash64(i, 55) % 6)", "i, 56")}),
    if(cityHash64(i, 44) % 3 = 0, map('tool_input', concat('{"command":"', ${text("toUInt32(20 + cityHash64(i, 45) % 80)", "i, 46")}, '"}'), 'tool_name', 'Bash'), map()),
    if(cityHash64(i, 47) % 60 = 0, map('user_prompt', ${text("toUInt32(20 + cityHash64(i, 48) % 100)", "i, 49")}), map())),
  toUInt64(cityHash64(i, 50) % 5000000000),
  'Unset'
FROM (SELECT number + ${offset} AS i FROM numbers(${n}))`;
}

// Each text() call expands the vocabulary per row: 10,000 rows of the longer texts hit the 512 MiB query cap.
const BATCH = 4_000;

/** Inserts `days × logsPerDay` logs and `days × spansPerDay` spans ending at `endMs`. */
export async function insertSynthetic(writer: ChClient, s: SyntheticSpec): Promise<{ logs: number; spans: number }> {
  const logs = s.days * s.logsPerDay;
  const spans = s.days * s.spansPerDay;
  for (let o = 0; o < logs; o += BATCH) await writer.exec(logsSql(s, Math.min(BATCH, logs - o), o));
  for (let o = 0; o < spans; o += BATCH) await writer.exec(spansSql(s, Math.min(BATCH, spans - o), o));
  return { logs, spans };
}

/** Records carrying `needle` in a command or a span attribute, and session id `<needle>-<k>`, at the given times (epoch ms). */
export async function plant(writer: ChClient, needle: string, times: readonly number[]): Promise<void> {
  const esc = needle.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  for (const [k, at] of times.entries()) {
    const ts = `fromUnixTimestamp64Nano(toInt64(${BigInt(at) * 1_000_000n}))`;
    if (k % 2 === 0) {
      await writer.exec(`INSERT INTO otel.otel_logs (Timestamp, TraceId, ServiceName, Body, ResourceAttributes, ScopeName, LogAttributes)
SELECT ${ts}, 'planted${k}', 'claude-code', 'claude_code.tool_result', map('service.name', 'claude-code', 'devstation.tool', 'claude-code', 'devstation.kind', 'agent'), 'synthetic',
  map('session.id', '${esc}-${k}', 'event.name', 'tool_result', 'tool_name', 'Bash', 'tool_parameters', '{"full_command":"make it ${esc} now"}')`);
    } else {
      await writer.exec(`INSERT INTO otel.otel_traces (Timestamp, TraceId, SpanId, SpanName, SpanKind, ServiceName, ResourceAttributes, ScopeName, SpanAttributes, Duration, StatusCode)
SELECT ${ts}, 'planted${k}', 'p${k}', 'claude_code.tool', 'Internal', 'claude-code', map('service.name', 'claude-code', 'devstation.tool', 'claude-code', 'devstation.kind', 'agent'), 'synthetic',
  map('session.id', '${esc}-${k}', 'tool_input', '{"command":"run ${esc}"}'), 1000, 'Unset'`);
    }
  }
}
