/** Generated telemetry_search inputs for the M7 parity suite (search.int.test.ts). */
import * as fc from "fast-check";
import type { AgentTool, TelemetrySearchInput } from "@devstation/contracts";
import { DAY, HOUR, SEARCH_WORDS, SERVICES, SPAN_DAYS, T0, WORKTREES } from "./archive.ts";

const iso = (ms: number): string => new Date(ms).toISOString();
const timeArb = fc.oneof(
  fc.integer({ min: T0 - DAY, max: T0 + (SPAN_DAYS + 2) * DAY }),
  fc.tuple(fc.integer({ min: 0, max: SPAN_DAYS + 1 }), fc.constantFrom(0, -1, 1, HOUR)).map(([d, off]) => T0 + d * DAY + off),
);
/** Windows up to 7 days (the index's bound), mostly a whole 7 days, and some longer, which both cut to their last 7 days. */
const windowArb = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: -1, max: SPAN_DAYS - 2 }).map((d) => ({ from: iso(T0 + d * DAY), to: iso(T0 + (d + 7) * DAY) })) },
  { weight: 2, arbitrary: fc.tuple(timeArb, fc.integer({ min: 0, max: 7 * DAY })).map(([a, len]) => ({ from: iso(a), to: iso(a + len) })) },
  { weight: 1, arbitrary: fc.tuple(timeArb, timeArb).map(([a, b]) => ({ from: iso(Math.min(a, b)), to: iso(Math.max(a, b)) })) },
  { weight: 1, arbitrary: timeArb.map((b) => ({ to: iso(b) })) },
);
const some = <T>(a: fc.Arbitrary<T>, absent = 3): fc.Arbitrary<T | undefined> => fc.oneof({ weight: absent, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: a });
const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/**
 * Queries: text of most records (event and span names, tool names, numbers and booleans as text,
 * single letters), words of the generated text (any case) and pieces of them, and characters SQL or
 * JSON treat specially.
 */
const queryArb = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom("claude_code.", "CODEX.", "api_request", "tool_result", "session_task", "turn-1", "bash", "Shell", "1200", "30", "true", "FALSE", "a", "e", "4000", "synthetic") },
  { weight: 2, arbitrary: fc.constantFrom(...SEARCH_WORDS) },
  { weight: 1, arbitrary: fc.constantFrom(...SEARCH_WORDS).chain((w) => fc.tuple(fc.nat({ max: Math.max(0, w.length - 1) }), fc.integer({ min: 1, max: 4 })).map(([i, n]) => w.slice(i, i + n) || w)) },
  { weight: 1, arbitrary: fc.constantFrom("PUSH --FORCE", "CAFÉ", "überprüfung", "\\", '"hi"', "%", "_case", '{"', "c0ffee00") },
);
const attrsArb = fc.constantFrom<Record<string, string | number | boolean>>(
  { "event.name": "api_request" },
  { "event.name": "codex.tool_result", success: "false" },
  { tool_name: "Bash" },
  { success: true },
  { duration_ms: 30 },
  { "service.name": "codex_exec" },
  { decision: "reject" },
);
export const searchArb: fc.Arbitrary<TelemetrySearchInput> = fc
  .record({
    q: some(queryArb, 1),
    attributes: some(attrsArb),
    w: windowArb,
    tool: some(fc.constantFrom<AgentTool>("claude-code", "codex")),
    worktree: some(fc.constantFrom<string>(...WORKTREES, "nope"), 6),
    service: some(fc.constantFrom<string>(...SERVICES["claude-code"], ...SERVICES.codex), 6),
    limit: fc.oneof(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 30 })),
    verbose: fc.boolean(),
    fields: some(fc.constantFrom<string[]>(["prompt"], ["tool_parameters", "success"])),
  })
  .map(({ q, w, attributes, ...r }) => defined({ kind: "agent" as const, query: q ?? (attributes === undefined ? "a" : undefined), attributes, ...r, ...w }));
