/**
 * The report of `devstation clickhouse parity`: per tool, how many cases were equal, unsettled, differed,
 * errored or not compared to the end (capped), with the median and p95 time of each side; then every case
 * that was not equal, by its input and the paths of its differences. Never a value from an answer: the
 * records hold prompts and commands.
 */
import type { BackendTool } from "@devstation/contracts";

/**
 * - `equal`, `unsettled`, `differed`: the shadow verdicts (read-path parity.ts), worst over the case's pages.
 * - `errored`: a side failed twice (asked again once; not an input error: both sides' input errors are
 *   compared as answers). A failure that passed when asked again counts in `retried`, with its error.
 * - `capped`: equal as far as compared, but the paging stopped at the page cap before the end.
 */
export type Outcome = "equal" | "unsettled" | "differed" | "errored" | "capped";

export interface CaseResult {
  tool: BackendTool;
  label: string;
  /** The case's first input (no cursor). */
  input: unknown;
  outcome: Outcome;
  /** Where the answers differ (at most `MAX_PATHS`), page-prefixed when the case has several parts. */
  paths: string[];
  /** The failing side's error (`errored`). */
  error: string | null;
  /** Each side's time over the case's calls. */
  ms: { index: number; clickhouse: number };
  /** Calls per side. */
  pages: { index: number; clickhouse: number };
  /** Calls that failed and were asked again (the case is compared when the second try answers). */
  retried: number;
  /** Their first errors (at most 3). */
  retry_errors: string[];
}

export const MAX_PATHS = 20;

export interface Timings {
  p50_ms: number | null;
  p95_ms: number | null;
}

export interface ToolSummary {
  tool: BackendTool;
  cases: number;
  equal: number;
  unsettled: number;
  differed: number;
  errored: number;
  capped: number;
  /** Calls asked again after a failure. */
  retried: number;
  pages: { index: number; clickhouse: number };
  index: Timings;
  clickhouse: Timings;
}

export interface SweepReport {
  started_at: string;
  finished_at: string;
  seed: number;
  tools: ToolSummary[];
  /** Every case that was not equal or was asked again. */
  cases: CaseResult[];
}

/** The nearest-rank percentile (`q` in (0, 1]) of `xs`; null for none. */
export function percentile(xs: readonly number[], q: number): number | null {
  if (xs.length === 0) return null;
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] ?? null;
}

const timings = (xs: readonly number[]): Timings => ({ p50_ms: percentile(xs, 0.5), p95_ms: percentile(xs, 0.95) });

export function summarize(results: readonly CaseResult[], tools: readonly BackendTool[]): ToolSummary[] {
  return tools.map((tool) => {
    const rs = results.filter((r) => r.tool === tool);
    const n = (o: Outcome): number => rs.filter((r) => r.outcome === o).length;
    const sum = (f: (r: CaseResult) => number): number => rs.reduce((a, r) => a + f(r), 0);
    return {
      tool,
      cases: rs.length,
      equal: n("equal"),
      unsettled: n("unsettled"),
      differed: n("differed"),
      errored: n("errored"),
      capped: n("capped"),
      retried: sum((r) => r.retried),
      pages: { index: sum((r) => r.pages.index), clickhouse: sum((r) => r.pages.clickhouse) },
      index: timings(rs.map((r) => r.ms.index)),
      clickhouse: timings(rs.map((r) => r.ms.clickhouse)),
    };
  });
}

export function sweepReport(results: readonly CaseResult[], meta: { started_at: string; finished_at: string; seed: number; tools: readonly BackendTool[] }): SweepReport {
  return { started_at: meta.started_at, finished_at: meta.finished_at, seed: meta.seed, tools: summarize(results, meta.tools), cases: results.filter((r) => r.outcome !== "equal" || r.retried > 0) };
}

const ms = (v: number | null): string => (v === null ? "-" : `${Math.round(v)}`);
const HEAD = ["tool", "cases", "equal", "unsettled", "differed", "errored", "capped", "retried", "index p50", "index p95", "ch p50", "ch p95", "calls index/ch"];

/** The report as text: the table (times in ms), then each case that was not equal. */
export function formatReport(r: SweepReport): string {
  const rows = r.tools.map((t) => [t.tool, t.cases, t.equal, t.unsettled, t.differed, t.errored, t.capped, t.retried, ms(t.index.p50_ms), ms(t.index.p95_ms), ms(t.clickhouse.p50_ms), ms(t.clickhouse.p95_ms), `${t.pages.index}/${t.pages.clickhouse}`].map(String));
  const widths = HEAD.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]?.length ?? 0)));
  const line = (cells: readonly string[]): string => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join("  ");
  const out = [`live parity ${r.started_at} → ${r.finished_at}, seed ${r.seed} (times in ms, per case)`, line(HEAD), ...rows.map(line)];
  if (r.cases.length === 0) out.push("", "every case equal, none asked again");
  else out.push("", `${r.cases.length} case(s) not equal or asked again:`);
  for (const c of r.cases) {
    out.push(`${c.outcome === "equal" ? "retried" : c.outcome} ${c.tool} ${c.label}: ${JSON.stringify(c.input)}`);
    if (c.error !== null) out.push(`  error: ${c.error}`);
    for (const e of c.retry_errors) out.push(`  asked again after: ${e}`);
    for (const p of c.paths) out.push(`  ${p}`);
  }
  return out.join("\n");
}
