/**
 * ClickHouse's session fold reads only `FOLD_ATTRIBUTE_KEYS` of each record (ch-session.ts): keeping
 * only those attributes (and the resource's location and service) must not change the fold, nor the
 * prompt the turns view shows.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { RESOURCE_ATTRS, type AgentTool, type JsValue } from "@devstation/contracts";
import type { DecodedRecord } from "../src/decode.ts";
import { buildDelta } from "../src/index-core.ts";
import { FOLD_ATTRIBUTE_KEYS, userPromptOf } from "../src/normalize.ts";

const T0 = Date.parse("2026-11-02T00:00:00.000Z");
const keep = (m: Record<string, JsValue>, keys: readonly string[]): Record<string, JsValue> => Object.fromEntries(Object.entries(m).filter(([k]) => keys.includes(k)));

const value = fc.oneof(
  fc.constantFrom<JsValue>("claude_code.api_request", "api_request", "user_prompt", "tool_result", "tool_decision", "compaction", "subagent_completed", "codex.sse_event", "codex.user_prompt", "codex.tool_result", "response.completed", "Bash", "Skill", "reject", "true", "false", "s-1", "t-1", '{"skill_name":"x","full_command":"git push"}'),
  fc.integer({ min: 0, max: 5000 }),
  fc.double({ min: 0, max: 10, noNaN: true }),
  fc.boolean(),
  fc.string({ maxLength: 6 }),
);
const attrs = fc.dictionary(fc.oneof(fc.constantFrom(...FOLD_ATTRIBUTE_KEYS, "response", "tool_input", "output", "error", "error.message"), fc.string({ maxLength: 6 })), value, { maxKeys: 14 });

const recordArb = fc.record({
  signal: fc.constantFrom<"logs" | "traces">("logs", "traces"),
  at: fc.integer({ min: T0, max: T0 + 3_600_000 }),
  dur: fc.option(fc.integer({ min: 0, max: 100_000 }), { nil: null }),
  name: fc.constantFrom("claude_code.api_request", "codex.sse_event", "session_task.turn", "claude_code.llm_request", "claude_code.interaction", "other"),
  attributes: attrs,
  resource: fc.dictionary(fc.constantFrom(...Object.values(RESOURCE_ATTRS), "host.name", "os.type"), fc.constantFrom<JsValue>("a", "b", "claude-code")),
  trace: fc.option(fc.constantFrom("t1", "t2"), { nil: null }),
});

type Spec = typeof recordArb extends fc.Arbitrary<infer T> ? T : never;

const decoded = (r: Spec): DecodedRecord => ({
  signal: r.signal,
  resource: r.resource,
  scope: null,
  raw: {},
  attributes: r.attributes,
  at: r.at,
  durationMs: r.signal === "traces" ? r.dur : null,
  name: r.name,
  body: r.signal === "logs" ? r.name : null,
  traceId: r.trace,
  spanId: null,
  parentSpanId: null,
  statusCode: r.signal === "traces" ? 0 : null,
  statusMessage: null,
});

describe("FOLD_ATTRIBUTE_KEYS", () => {
  it("property: the fold (hours, turns, token rows, tags, times) and the prompts are the same over the kept attributes", async () => {
    await fc.assert(
      fc.property(fc.constantFrom<AgentTool>("claude-code", "codex"), fc.array(recordArb, { minLength: 1, maxLength: 12 }), (tool, specs) => {
        const full = specs.map(decoded);
        const kept = full.map((r) => ({ ...r, attributes: keep(r.attributes, FOLD_ATTRIBUTE_KEYS), resource: keep(r.resource, Object.values(RESOURCE_ATTRS)) }));
        const idxs = full.map((_, i) => i);
        expect(buildDelta("k", tool, "s", null, kept, idxs, T0)).toEqual(buildDelta("k", tool, "s", null, full, idxs, T0));
        expect(kept.map((r) => userPromptOf(tool, r))).toEqual(full.map((r) => userPromptOf(tool, r)));
      }),
      { numRuns: 300 },
    );
  });

  it("holds every field name normalize reads and none of the display-only text", () => {
    for (const k of ["session.id", "conversation.id", "thread_id", "prompt.id", "turn.id", "turn_id", "tool_parameters", "prompt", "prompt_text", "delivery.mode", "codex.turn.token_usage.input_tokens", "devstation.worktree", "service.name"]) {
      expect(FOLD_ATTRIBUTE_KEYS).toContain(k);
    }
    for (const k of ["response", "tool_input", "output", "error", "error.message"]) expect(FOLD_ATTRIBUTE_KEYS).not.toContain(k);
  });
});
