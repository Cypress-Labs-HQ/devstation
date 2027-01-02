/**
 * The ClickHouse backend of `telemetry_get` kind agent (docs/plans/clickhouse.md M6): summary (with
 * `sections`), turns, timeline and raw, with the index's output contracts.
 *
 * A session's records are the index's (`index-core.ts`): the records whose own session id is the id
 * (Claude `session.id`; Codex `conversation.id`, else `thread_id`), in the first tool that has any
 * (claude-code, then codex), plus the records without one on a trace the session owns: the trace's
 * earliest record naming a session names this one (as `ch-sql.ts` attributes orphans for the list).
 * The materialized `session_id` column narrows the scan by the primary key; Codex records whose
 * `session.id` differs from their conversation id are read from the whole Codex table (small).
 *
 * - summary and turns: the session's rows, with only the attributes the fold reads
 *   (`FOLD_ATTRIBUTE_KEYS`), become `DecodedRecord`s (`ch-records.ts`), grouped by hour locator, and
 *   are folded into a `SessionDetail` by the index's own code (`buildDelta`, `applyDelta`,
 *   `summarize`); the views are then `session-views.ts`, shared with the index. One query per call.
 * - timeline and raw: one page of whole rows after the cursor, in `(Timestamp, rec_hash, table)`
 *   order (`get-cursors.ts`), cut to the cap by the same code as the index's.
 *
 * The id is matched as given and in lower case (ids are lowercase UUIDs; the index's key sanitizer
 * folds case). Reads use FINAL. Parameters are bound by ClickHouse; the only text spliced into the
 * SQL is the code's own constants (the attribute keys).
 */
import {
  AGENT_TOOLS,
  NotFoundError,
  RESOURCE_ATTRS,
  SessionLocationSchema,
  TelemetryGetInputSchema,
  sessionDetailKey,
  parseRawKey,
  sessionSummaryKey,
  type AgentTool,
  type Clock,
  type SessionDetail,
  type SessionLocation,
  type TelemetryGetInput,
  type TelemetryGetOutput,
} from "@devstation/contracts";
import { CLICKHOUSE_DATABASE, sidOf, sqlString } from "./ch-sql.ts";
import type { ChReader } from "./ch-read.ts";
import { foldKey, hourLocator, locatorMs, locatorOf, rowToDecodedRecord, sessionRow, type SessionRow } from "./ch-records.ts";
import type { DecodedRecord } from "./decode.ts";
import { decodeChCursor, encodeChCursor, type ChPos } from "./get-cursors.ts";
import { applyDelta, buildDelta, canonicalDetail, partition, summarize } from "./index-core.ts";
import { FOLD_ATTRIBUTE_KEYS, agentIdOf, factsOf, sessionIdOf, tokenRow } from "./normalize.ts";
import { NONE } from "./agg.ts";
import { subagentsPage, type SubagentsPage } from "./ch-subagents.ts";
import { RAW_GATHER, TIMELINE_GATHER, recordsPage, summaryPage, turnsPage, type PageRecord, type TurnSubagents } from "./session-views.ts";
import { hourStartMs } from "./store-json.ts";

const LOGS = `${CLICKHOUSE_DATABASE}.otel_logs`;
const SPANS = `${CLICKHOUSE_DATABASE}.otel_traces`;
const IDS = "{ids:Array(String)}";
const TOOL = "{tool:String}";

/**
 * `FROM t FINAL PREWHERE tool = {tool} AND <pre> [WHERE <where>]`. FINAL turns off the server's own
 * move to PREWHERE, and without it every row of the tool is read with its attribute maps (measured live:
 * 1.2 GB for one session). The cheap conditions (sort key, TraceId, position) go in PREWHERE, so the maps
 * are read only for the rows that pass them. Filtering before FINAL is safe: rows with one sort key
 * (`rec_hash` included) are copies of one record.
 */
const from = (t: string, pre: string, where: string | null): string => `FROM ${t} FINAL PREWHERE tool = ${TOOL} AND ${pre}${where === null ? "" : ` WHERE ${where}`}`;

/**
 * A record's session id as the index reads it. Claude: `session.id`, which the materialized
 * `session_id` column holds (it falls back to `conversation.id` and `thread_id`, which Claude Code
 * never sends: 0 live), so no attribute map is read. Codex: from the attributes (the column takes
 * `session.id` first, the index `conversation.id`).
 */
const sidExpr = (tool: AgentTool, attrs: string): string => (tool === "claude-code" ? "session_id" : sidOf(attrs));

/**
 * A record that may be the session's own: its `session_id` column (the sort key's second column), or
 * for Codex its own id read from the attributes. `[prewhere, where]`.
 */
const candidate = (tool: AgentTool, attrs: string): [string, string | null] =>
  tool === "claude-code" ? [`session_id IN ${IDS}`, null] : ["1", `(session_id IN ${IDS} OR ${sidOf(attrs)} IN ${IDS})`];

const traceRecords = (tool: AgentTool, t: string, attrs: string, pre: string, where: string | null): string =>
  `SELECT TraceId, ${sidExpr(tool, attrs)} AS sid, toUnixTimestamp64Milli(Timestamp) AS at ${from(t, pre, where)}`;

/** `own_traces`: the traces of the session's own records; `mine`: those the session owns. Params: tool, ids. */
function membersSql(tool: AgentTool): string {
  const own = (t: string, attrs: string): string => traceRecords(tool, t, attrs, ...candidate(tool, attrs));
  const onOwn = "TraceId IN (SELECT TraceId FROM own_traces)";
  return `own_traces AS (
  SELECT DISTINCT TraceId FROM (${own(LOGS, "LogAttributes")} UNION ALL ${own(SPANS, "SpanAttributes")})
  WHERE sid IN ${IDS} AND TraceId != ''
),
mine AS (
  SELECT trace FROM (
    SELECT TraceId AS trace, argMin(sid, at) AS owner FROM (
      ${traceRecords(tool, LOGS, "LogAttributes", onOwn, null)}
      UNION ALL
      ${traceRecords(tool, SPANS, "SpanAttributes", onOwn, null)}
    ) WHERE sid != '' GROUP BY trace
  ) WHERE owner IN ${IDS}
)`;
}

const strMap = (expr: string): string => `CAST(${expr}, 'Map(String, String)')`;
const keep = (expr: string, keys: readonly string[]): string => strMap(`mapFilter((k, v) -> has([${keys.map(sqlString).join(", ")}], k), ${expr})`);
const NO_EVENTS = "CAST([], 'Array(Tuple(String, String, Map(String, String)))')";
const NO_LINKS = "CAST([], 'Array(Tuple(String, String, String, Map(String, String)))')";

type Columns = "whole" | "fold";

function logColumns(c: Columns): string {
  const attrs = c === "whole" ? strMap("LogAttributes") : keep("LogAttributes", FOLD_ATTRIBUTE_KEYS);
  const res = c === "whole" ? strMap("ResourceAttributes") : keep("ResourceAttributes", Object.values(RESOURCE_ATTRS));
  return `toUInt8(0) AS sig, Timestamp AS ts, rec_hash AS h, toString(toUnixTimestamp64Nano(Timestamp)) AS ns, toString(rec_hash) AS hash,
    TraceId AS trace, SpanId AS span, '' AS parent, '' AS state, toString(Body) AS name, '' AS kind, ScopeName AS scope, toString(ScopeVersion) AS scope_version,
    toString(SeverityText) AS sev_text, SeverityNumber AS sev_num, TraceFlags AS flags, '0' AS dur, '' AS status, '' AS status_msg,
    ${attrs} AS attrs, ${res} AS res, ${NO_EVENTS} AS events, ${NO_LINKS} AS links`;
}

function spanColumns(c: Columns): string {
  const attrs = c === "whole" ? strMap("SpanAttributes") : keep("SpanAttributes", FOLD_ATTRIBUTE_KEYS);
  const res = c === "whole" ? strMap("ResourceAttributes") : keep("ResourceAttributes", Object.values(RESOURCE_ATTRS));
  const events =
    c === "whole" ? `arrayMap((t, n, a) -> (toString(toUnixTimestamp64Nano(t)), toString(n), ${strMap("a")}), Events.Timestamp, Events.Name, Events.Attributes)` : NO_EVENTS;
  const links = c === "whole" ? `arrayMap((t, s, st, a) -> (t, s, st, ${strMap("a")}), Links.TraceId, Links.SpanId, Links.TraceState, Links.Attributes)` : NO_LINKS;
  return `toUInt8(1) AS sig, Timestamp AS ts, rec_hash AS h, toString(toUnixTimestamp64Nano(Timestamp)) AS ns, toString(rec_hash) AS hash,
    TraceId AS trace, SpanId AS span, ParentSpanId AS parent, TraceState AS state, toString(SpanName) AS name, toString(SpanKind) AS kind, ScopeName AS scope, ScopeVersion AS scope_version,
    '' AS sev_text, toUInt8(0) AS sev_num, toUInt8(0) AS flags, toString(Duration) AS dur, toString(StatusCode) AS status, StatusMessage AS status_msg,
    ${attrs} AS attrs, ${res} AS res, ${events} AS events, ${links} AS links`;
}

/**
 * The session's records of one table: its own (found by the sort key), and the ones without a session
 * id on a trace it owns. `pos`: a position condition (PREWHERE) or ''.
 */
function tableRows(tool: AgentTool, table: string, attrs: string, cols: string, pos: string): string {
  const [pre, where] = candidate(tool, attrs);
  const claude = tool === "claude-code";
  const sid = sidExpr(tool, attrs);
  // Claude: the id is a column, so both conditions are cheap (PREWHERE).
  const own = claude ? from(table, `${pre}${pos}`, null) : from(table, `${pre}${pos}`, `${where ?? "1"} AND ${sid} IN ${IDS}`);
  const orphans = claude ? from(table, `TraceId IN (SELECT trace FROM mine) AND session_id = ''${pos}`, null) : from(table, `TraceId IN (SELECT trace FROM mine)${pos}`, `${sid} = ''`);
  return `SELECT * FROM (
    SELECT ${cols} ${own}
    UNION ALL
    SELECT ${cols} ${orphans})`;
}

/** Every record of the session with the fold's attributes, in `(Timestamp, rec_hash, table)` order. Params: tool, ids. */
export function sessionFoldSql(tool: AgentTool): string {
  return `WITH ${membersSql(tool)}
SELECT * FROM (
  ${tableRows(tool, LOGS, "LogAttributes", logColumns("fold"), "")}
  UNION ALL
  ${tableRows(tool, SPANS, "SpanAttributes", spanColumns("fold"), "")}
) ORDER BY ts, h, sig`;
}

const branch = (sql: string): string => `SELECT * FROM (${sql}\n  ORDER BY ts, h LIMIT {limit:UInt32})`;

/**
 * Up to `{limit}` whole records of the session after a position, in `(Timestamp, rec_hash, table)`
 * order. `after` null: from the first. Params: tool, ids, limit, and with `after` after_ns, after_hash.
 * Each table gives its own first `limit` (so the server reads the wide columns of those rows only).
 */
export function sessionPageSql(tool: AgentTool, after: ChPos | null): string {
  const pos = "(Timestamp, rec_hash)";
  const at = "(fromUnixTimestamp64Nano({after_ns:Int64}), {after_hash:UInt64})";
  // A log row sorts before a span row at the same (Timestamp, rec_hash): after a log position, spans at it still follow.
  const logsAfter = after === null ? "" : `\n    AND ${pos} > ${at}`;
  const spansAfter = after === null ? "" : `\n    AND ${pos} ${after.s === 0 ? ">=" : ">"} ${at}`;
  return `WITH ${membersSql(tool)}
SELECT * FROM (
  ${branch(tableRows(tool, LOGS, "LogAttributes", logColumns("whole"), logsAfter))}
  UNION ALL
  ${branch(tableRows(tool, SPANS, "SpanAttributes", spanColumns("whole"), spansAfter))}
) ORDER BY ts, h, sig LIMIT {limit:UInt32}`;
}

/** The tools in which the id names a session (own records). Params: ids. */
const toolsOf = (t: string, attrs: string): string =>
  `SELECT DISTINCT tool FROM ${t} PREWHERE tool = 'claude-code' AND has({tools:Array(String)}, tool) AND session_id IN ${IDS}
  UNION ALL SELECT DISTINCT tool FROM ${t} PREWHERE tool = 'codex' AND has({tools:Array(String)}, tool) WHERE ${sidOf(attrs)} IN ${IDS}`;

export function sessionToolsSql(): string {
  return `SELECT DISTINCT tool FROM (${toolsOf(LOGS, "LogAttributes")} UNION ALL ${toolsOf(SPANS, "SpanAttributes")})`;
}

/** The session's location row (the least session id among the matched ones). Params: tool, ids. */
export function sessionLocationSql(): string {
  return `SELECT repo, worktree, branch, source FROM ${CLICKHOUSE_DATABASE}.session_location FINAL WHERE tool = ${TOOL} AND session_id IN ${IDS} ORDER BY session_id LIMIT 1`;
}

export interface ChSessionDeps {
  reader: ChReader;
  clock: Clock;
}

const orNull = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

function locationOf(rows: Record<string, unknown>[]): SessionLocation | null {
  const r = rows[0];
  if (r === undefined) return null;
  const source = SessionLocationSchema.shape.source.safeParse(r.source);
  return source.success ? { repo: orNull(r.repo), worktree: orNull(r.worktree), branch: orNull(r.branch), source: source.data } : null;
}

interface Located {
  key: string;
  rec: DecodedRecord;
  row: SessionRow;
}

/** The records per key, in the given (position) order. */
function groupByKey(records: readonly Located[]): Map<string, DecodedRecord[]> {
  const out = new Map<string, DecodedRecord[]>();
  for (const r of records) {
    const list = out.get(r.key);
    if (list === undefined) out.set(r.key, [r.rec]);
    else list.push(r.rec);
  }
  return out;
}

const signalOf = (r: SessionRow): "logs" | "traces" => (r.sig === 0 ? "logs" : "traces");

/**
 * The session detail the index would hold for these records (in position order), folded by the
 * index's code: per hour locator, the records carrying the session id and, per trace, the ones without.
 */
export function foldDetail(tool: AgentTool, records: readonly Located[], location: SessionLocation | null, nowIso: string): SessionDetail | null {
  const byKey = groupByKey(records);
  const own = records.map((r) => sessionIdOf(tool, r.rec)).find((x) => x !== null) ?? null;
  if (own === null) return null;
  let detail: SessionDetail | null = null;
  for (const [key, recs] of byKey) {
    const parsed = parseRawKey(key);
    const fallback = parsed === null ? 0 : hourStartMs(parsed.hour);
    const p = partition(tool, recs);
    for (const [sid, idxs] of p.bySession) detail = applyDelta(detail, buildDelta(key, tool, sid, null, recs, idxs, fallback), nowIso);
    for (const [trace, idxs] of p.orphans) detail = applyDelta(detail, buildDelta(key, tool, own, trace, recs, idxs, fallback), nowIso);
  }
  return detail === null ? null : canonicalDetail({ ...detail, location });
}

/**
 * Per turn: the cost of its subagent records (token rows with an `agent_id`, in nano-dollars as the
 * index rounds a row's cost) and its distinct subagents (M9, `TurnRow`/`TurnListItem` fields).
 */
export function turnSubagents(tool: AgentTool, records: readonly Located[]): TurnSubagents {
  const by = new Map<string, { nanos: number; agents: Set<string> }>();
  for (const { key, rec } of records) {
    const agent = agentIdOf(tool, rec);
    if (agent === null) continue;
    const turn = factsOf(tool, rec).turnId ?? NONE;
    const t = by.get(turn) ?? { nanos: 0, agents: new Set<string>() };
    t.agents.add(agent);
    t.nanos += Math.round((tokenRow(tool, rec, key)?.cost_usd ?? 0) * 1e9);
    by.set(turn, t);
  }
  return new Map([...by].map(([k, v]) => [k, { cost_usd: v.nanos / 1e9, runs: v.agents.size }]));
}

export class ChSessions {
  private readonly d: ChSessionDeps;

  constructor(d: ChSessionDeps) {
    this.d = d;
  }

  private async toolOf(ids: string[], id: string, signal?: AbortSignal): Promise<AgentTool> {
    const rows = await this.d.reader.query(sessionToolsSql(), { ids, tools: [...AGENT_TOOLS] }, signal);
    const found = new Set(rows.map((r) => r.tool));
    const tool = AGENT_TOOLS.find((t) => found.has(t));
    if (tool === undefined) throw new NotFoundError(`no agent session ${id}`);
    return tool;
  }

  async get(raw: TelemetryGetInput, cap: number, signal?: AbortSignal): Promise<TelemetryGetOutput> {
    const input = TelemetryGetInputSchema.parse(raw);
    if (input.kind !== "agent") throw new Error("the ClickHouse backend of telemetry_get serves kind agent only");
    const { id, view } = input;
    const after = view === "timeline" || view === "raw" ? decodeChCursor(input.cursor) : null;
    const ids = [...new Set([id, id.toLowerCase()])];
    const tool = await this.toolOf(ids, id, signal);
    if (view === "subagents") return this.subagents(tool, ids, id, input.cursor, cap, signal);
    const paged = view === "timeline" || view === "raw";
    const locate = (r: SessionRow): Located => {
      const rec = rowToDecodedRecord(r, view === "raw");
      const at = locatorMs(rec);
      return { key: paged ? hourLocator(tool, signalOf(r), at) : foldKey(tool, signalOf(r), at), rec, row: r };
    };
    if (paged) {
      const max = view === "timeline" ? TIMELINE_GATHER : RAW_GATHER;
      const params = { tool, ids, limit: max + 1, ...(after === null ? {} : { after_ns: after.n.toString(), after_hash: after.h.toString() }) };
      const rows = (await this.d.reader.query(sessionPageSql(tool, after), params, signal)).map(sessionRow).map(locate);
      const head = rows.slice(0, max).map(
        (r): PageRecord => ({ key: r.key, at: r.rec.at ?? 0, rec: r.rec, cursor: () => encodeChCursor({ n: BigInt(r.row.ns), h: BigInt(r.row.hash), s: r.row.sig }) }),
      );
      return recordsPage(view, tool, id, head, rows.length > max, cap);
    }
    const [rows, loc] = await Promise.all([
      this.d.reader.query(sessionFoldSql(tool), { tool, ids }, signal),
      this.d.reader.query(sessionLocationSql(), { tool, ids }, signal),
    ]);
    const records = rows.map(sessionRow).map(locate);
    const detail = foldDetail(tool, records, locationOf(loc), this.d.clock.now().toISOString());
    if (detail === null) throw new NotFoundError(`no agent session ${id}`);
    const summary = summarize(detail);
    if (view === "summary") {
      const keys = [sessionSummaryKey(new Date(summary.started_at), tool, summary.session_id), sessionDetailKey(tool, summary.session_id)];
      // Raw keys: the hour locators of the fold keys.
      return summaryPage(summary, { ...detail, entries: detail.entries.map((e) => ({ ...e, k: locatorOf(e.k) })) }, input.sections, keys, cap, turnSubagents(tool, records));
    }
    const byKey = groupByKey(records);
    return turnsPage(id, detail, input.cursor, cap, (k) => Promise.resolve(byKey.get(k) ?? null), turnSubagents(tool, records));
  }

  /** view=subagents (ch-subagents.ts), for the id as given or in lower case, whichever has runs. */
  private async subagents(tool: AgentTool, ids: readonly string[], id: string, cursor: string | undefined, cap: number, signal?: AbortSignal): Promise<TelemetryGetOutput> {
    let page: SubagentsPage | null = null;
    for (const sid of ids) {
      page = await subagentsPage(this.d.reader, tool, sid, cursor, cap, signal);
      if (page.run_count > 0) return { ...page, id };
    }
    if (page === null) throw new NotFoundError(`no agent session ${id}`);
    return { ...page, id };
  }
}
