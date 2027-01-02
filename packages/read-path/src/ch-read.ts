/**
 * The fixed read tools' ClickHouse client (docs/plans/clickhouse.md section 3): fixed SQL with bound
 * parameters (`{name:Type}`, sent as `param_name`), rows as JSON objects.
 *
 * It runs as the daemon's writer with `readonly=1` on every request, so a statement that writes is
 * refused by the server (error 164). Not agent_ro: its quota (2,000 queries an hour) and 5,000-row
 * result cap are the agents' budget for `telemetry_sql`, which the UI's polling and shadow mode would
 * spend. The plan's separate `devstation_ro` user waits for the users split (STATUS.md, M1).
 *
 * The output is formatted in one thread (`output_format_parallel_formatting=0`): parallel formatting
 * takes 64 MiB chunks for a large result, and the fold of a 111k-record session then failed on the
 * server's memory cap (code 241) where it passes without (STATUS.md "Fix: ClickHouse memory").
 *
 * The time limit is on both sides: the request is aborted after `timeoutMs`, and the server stops the
 * query itself at the same limit (`max_execution_time`), so a query the client gave up on does not go
 * on using the server (an HTTP query is not cancelled when its client goes away).
 */
import { CLICKHOUSE_DATABASE } from "./ch-sql.ts";

export interface ChReadTarget {
  /** e.g. `http://127.0.0.1:8123`. */
  url: string;
  user: string;
  password: string;
}

export type ChParamValue = string | number | readonly string[] | readonly number[];
export type ChParams = Readonly<Record<string, ChParamValue>>;

export interface ChReader {
  /** Rows of a SELECT; throws on an HTTP or ClickHouse error, or when `signal` aborts. */
  query(sql: string, params: ChParams, signal?: AbortSignal): Promise<Record<string, unknown>[]>;
}

export class ChReadError extends Error {
  readonly code: number | null;
  constructor(message: string, code: number | null) {
    super(message);
    this.code = code;
  }
}

const quote = (s: string): string => `'${s.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/** A scalar string in the escaped (TSV) format the server reads a String parameter in. */
const escaped = (s: string): string => s.replaceAll("\\", "\\\\").replaceAll("\t", "\\t").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\0", "\\0");

/**
 * A query parameter's text form: strings escaped (the server reads `\\` as an escape, and a raw tab or
 * newline ends the value), arrays as ClickHouse array literals (strings quoted; the server reads those
 * quoted, not escaped).
 */
export function paramValue(v: ChParamValue): string {
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return escaped(v);
  return `[${v.map((x: string | number) => (typeof x === "number" ? String(x) : quote(x))).join(",")}]`;
}

/** ClickHouse over HTTP, read-only per request. `target` is read per call (null: not set up yet). */
/** ClickHouse's marker of an exception sent after the first rows, or a bare error line. */
const exceptionLine = (l: string): boolean => l.startsWith("__exception__") || l.startsWith('{"__exception__"') || /^Code: \d+\./.test(l);

export function httpChReader(target: () => ChReadTarget | null, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): ChReader {
  const fetchImpl = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  return {
    async query(sql, params, signal) {
      const t = target();
      if (t === null) throw new ChReadError("ClickHouse is not set up (no clickhouse.json; run devstation up with clickhouse.enabled)", null);
      const qs = new URLSearchParams({
        database: CLICKHOUSE_DATABASE,
        readonly: "1",
        max_execution_time: String(Math.max(1, Math.ceil(timeoutMs / 1000))),
        // Parallel formatting takes 64 MiB chunks for a large result (a session's fold); one thread streams it.
        output_format_parallel_formatting: "0",
      });
      for (const [k, v] of Object.entries(params)) qs.set(`param_${k}`, paramValue(v));
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetchImpl(`${t.url.replace(/\/$/, "")}/?${qs.toString()}`, {
        method: "POST",
        headers: { "X-ClickHouse-User": t.user, "X-ClickHouse-Key": t.password, "X-ClickHouse-Format": "JSONEachRow" },
        body: sql,
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
      const text = await res.text();
      const header = res.headers.get("X-ClickHouse-Exception-Code");
      const lines = text.split("\n");
      // An exception after the first rows starts a line of its own; a row is one JSON line, so
      // record text that merely mentions an exception (an agent's tool input, say) is never one.
      const at = lines.findIndex(exceptionLine);
      if (!res.ok || header !== null || at >= 0) {
        const tail = lines.slice(Math.max(at, 0)).join("\n");
        const code = header !== null ? Number(header) : Number(/Code: (\d+)\./.exec(tail)?.[1] ?? Number.NaN);
        const first = /Code: \d+\.[^\r\n]*/.exec(tail)?.[0] ?? `HTTP ${res.status}`;
        throw new ChReadError(`ClickHouse: ${first.slice(0, 300)}`, Number.isFinite(code) ? code : null);
      }
      return lines.filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Record<string, unknown>);
    },
  };
}
