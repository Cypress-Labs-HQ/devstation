/**
 * `telemetry_sql` (docs/plans/clickhouse.md section 4, milestone M4) with a fake ClickHouse: the
 * statement check (fast-check over SQL-ish inputs whose code tokens are known by construction), the
 * byte cap on a streamed one-block body larger than the cap, the row cap, errors, the time limit, the
 * `mcp.sql_enabled` toggle, and the schema doc's size cap. The real server: daemon/test/telemetry-sql.int.test.ts.
 */
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  BadRequestError,
  ConfigSchema,
  MCP_PATH,
  MCP_TOOLS,
  MIN_RESPONSE_CAP_BYTES,
  NotFoundError,
  SQL_MAX_ROWS,
  SqlResultSchema,
  TelemetrySqlOutputSchema,
  type DevstationConfig,
  type Logger,
} from "@devstation/contracts";
import { z } from "zod";
import { bashClassSql } from "../src/bash-class.ts";
import { cappedResult, createMcpHttpHandler } from "../src/mcp.ts";
import { createReadPathModule } from "../src/module.ts";
import { Queries } from "../src/queries.ts";
import { SQL_DOC_MAX_BYTES, SQL_EXAMPLES, SqlTool, buildSchemaDoc, checkSql } from "../src/sql.ts";
import { FixedClock, makeDeps, memStore, quietLog } from "./helpers.ts";
import { expectedOk, fragmentArb, migrationCatalog, renderAll } from "./sql-gen.ts";

const MIGRATIONS = path.join(import.meta.dirname, "..", "..", "ingest", "clickhouse", "migrations");
const enc = new TextEncoder();

const config = (over: Record<string, unknown> = {}): DevstationConfig => ConfigSchema.parse({ clickhouse: { enabled: true }, ...over });
const TARGET = { url: "http://127.0.0.1:1", user: "agent_ro", password: "pw" };

interface Sent {
  url: URL;
  sql: string;
  headers: Headers;
}

/** A fake ClickHouse: `respond` builds the response for each request; every request is recorded. */
function fakeClickHouse(respond: (sent: Sent, signal: AbortSignal | null) => Response | Promise<Response>): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const f: typeof fetch = (input, init) => {
    const s: Sent = { url: new URL(input instanceof Request ? input.url : String(input)), sql: typeof init?.body === "string" ? init.body : "", headers: new Headers(init?.headers) };
    sent.push(s);
    return Promise.resolve(respond(s, init?.signal ?? null));
  };
  return { fetch: f, sent };
}

/** JSONCompactEachRowWithNamesAndTypes text. */
const body = (names: string[], types: string[], rows: unknown[][]): string => [names, types, ...rows].map((r) => JSON.stringify(r)).join("\n") + "\n";
const okResponse = (text: string, summary = { read_rows: "7" }): Response =>
  new Response(text, { status: 200, headers: { "X-ClickHouse-Summary": JSON.stringify(summary), "X-ClickHouse-Format": "JSONCompactEachRowWithNamesAndTypes" } });

function tool(f: typeof fetch, over: { config?: DevstationConfig; log?: Logger; timeoutMs?: number; target?: typeof TARGET | null } = {}): SqlTool {
  const target = over.target === undefined ? TARGET : over.target;
  return new SqlTool({ config: over.config ?? config(), log: over.log ?? quietLog, target: () => target, fetch: f, ...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }) });
}

const result = (out: unknown): z.infer<typeof SqlResultSchema> => SqlResultSchema.parse(out);

describe("checkSql: one read-only statement", () => {
  it.each([
    "SELECT 1",
    "select count() from otel.v_requests",
    "WITH 1 AS x SELECT x",
    "SHOW TABLES",
    "DESCRIBE otel.v_requests",
    "desc otel.v_tool_calls",
    "EXPLAIN SELECT 1",
    "SELECT 1;",
    "SELECT 1 ;  -- trailing comment",
    "  -- leading comment\nSELECT 1",
    "/* a /* nested DROP */ comment */ SELECT 1",
    "# hash comment\nSELECT 1",
    "(SELECT 1) UNION ALL (SELECT 2)",
    "SELECT 'DROP TABLE x; INSERT INTO y' AS s",
    "SELECT 'it''s', 'a\\'b', \"col\", `drop` FROM t",
    "SELECT format('{}-{}', 1, 2), replace('a', 'a', 'b')",
    "SELECT name FROM system.columns WHERE database = 'otel'",
    "SELECT count() FROM otel.otel_logs FINAL WHERE LogAttributes['decision'] = 'reject'",
    "SHOW CREATE TABLE otel.v_requests",
  ])("accepts %j", (sql) => {
    expect(checkSql(sql)).toMatchObject({ ok: true });
  });

  it.each([
    ["", /empty/],
    ["-- only a comment", /empty/],
    ["INSERT INTO otel.otel_logs (Body) VALUES ('x')", /SELECT, WITH, SHOW, DESCRIBE or EXPLAIN/],
    ["DROP TABLE otel.otel_logs", /SELECT, WITH, SHOW, DESCRIBE or EXPLAIN/],
    ["SET max_threads = 16", /SELECT, WITH, SHOW, DESCRIBE or EXPLAIN/],
    ["SELECT 1; SELECT 2", /one statement/],
    ["SELECT 1; DROP TABLE x", /one statement/],
    ["SELECT 1;;", /one statement/],
    ["SELECT 1 SETTINGS max_threads = 16", /SETTINGS/],
    ["SELECT 1 FORMAT JSON", /FORMAT/],
    ["SELECT 1 INTO OUTFILE 'x'", /INTO/],
    ["EXPLAIN AST DROP TABLE x", /DROP/],
    ["EXPLAIN CREATE TABLE t (a UInt8) ENGINE = Memory", /CREATE/],
    ["WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", /INSERT/],
    ["SELECT $$abc$$", /\$/],
    ["SELECT 'unterminated", /unterminated/],
    ["SELECT 1 /* unterminated", /unterminated/],
    ["SELECT `unterminated", /unterminated/],
  ])("refuses %j", (sql, reason) => {
    const r = checkSql(sql);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(reason);
  });

  it("wraps SELECT and WITH in a row limit, never SHOW, DESCRIBE or EXPLAIN", () => {
    expect(checkSql("select 1;")).toEqual({ ok: true, statement: "select 1", wrap: true });
    expect(checkSql("WITH 1 AS x SELECT x")).toMatchObject({ wrap: true });
    expect(checkSql("(SELECT 1)")).toMatchObject({ wrap: true });
    expect(checkSql("SHOW TABLES")).toMatchObject({ wrap: false });
    expect(checkSql("EXPLAIN SELECT 1")).toMatchObject({ wrap: false });
  });

  it("property: the decision equals the one the fragments' kinds dictate (strings and comments never fool it)", async () => {
    await fc.assert(
      fc.property(fc.array(fragmentArb, { maxLength: 14 }), (frags) => {
        const sql = renderAll(frags);
        expect(checkSql(sql).ok, sql).toBe(expectedOk(frags));
      }),
      { numRuns: 3000 },
    );
  });

  it("property: nothing refused reaches ClickHouse; what is sent is one allowed statement in the tool's format", async () => {
    const ch = fakeClickHouse(() => okResponse(body(["x"], ["UInt8"], [[1]])));
    const t = tool(ch.fetch);
    await fc.assert(
      fc.property(fc.array(fragmentArb, { maxLength: 14 }), async (frags) => {
        const sql = renderAll(frags);
        const before = ch.sent.length;
        const out = await t.call({ sql }, 50_000).then(
          () => "sent",
          (err: unknown) => (err instanceof BadRequestError ? "refused" : String(err)),
        );
        expect(out, sql).toBe(expectedOk(frags) ? "sent" : "refused");
        if (out === "refused") expect(ch.sent.length).toBe(before);
        else {
          const last = ch.sent.at(-1)?.sql ?? "";
          expect(ch.sent.at(-1)?.headers.get("X-ClickHouse-Format")).toBe("JSONCompactEachRowWithNamesAndTypes");
          expect(checkSql(last).ok).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe("telemetry_sql execution (fake ClickHouse)", () => {
  it("sends the statement as agent_ro with credentials in headers, the database and params in the URL", async () => {
    const ch = fakeClickHouse(() => okResponse(body(["n"], ["UInt64"], [[3]])));
    const out = result(await tool(ch.fetch).call({ sql: "SELECT count() AS n FROM v_requests WHERE session_id = {id:String}", params: { id: "s1", k: 2 } }, 50_000));
    expect(out).toMatchObject({ columns: [{ name: "n", type: "UInt64" }], rows: [[3]], row_count: 1, truncated: false, truncated_by: null, read_rows: 7 });
    const [s] = ch.sent;
    expect(s?.headers.get("X-ClickHouse-User")).toBe("agent_ro");
    expect(s?.headers.get("X-ClickHouse-Key")).toBe("pw");
    expect(s?.url.searchParams.get("database")).toBe("otel");
    expect(s?.url.searchParams.get("param_id")).toBe("s1");
    expect(s?.url.searchParams.get("param_k")).toBe("2");
    expect(s?.url.toString()).not.toContain("pw");
    expect(s?.sql).toBe("SELECT * FROM (SELECT count() AS n FROM v_requests WHERE session_id = {id:String}\n) LIMIT 201");
    expect(s?.headers.get("X-ClickHouse-Format")).toBe("JSONCompactEachRowWithNamesAndTypes");
  });

  it("byte cap: a one-block result far larger than the cap is read only up to the cap, then the request is aborted", async () => {
    const CAP = 50 * 1024;
    let pulled = 0;
    let cancelled = false;
    const chunk = enc.encode("x".repeat(64 * 1024));
    const huge = (signal: AbortSignal | null): Response => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(enc.encode('["s"]\n["String"]\n["'));
        },
        pull(c) {
          if (signal?.aborted === true) return;
          pulled += chunk.byteLength;
          // One row of 1 GiB: ClickHouse sends a single block whatever max_result_bytes says.
          if (pulled > 1024 ** 3) c.close();
          else c.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    };
    const ch = fakeClickHouse((_s, signal) => huge(signal));
    const out = result(await tool(ch.fetch).call({ sql: "SELECT repeat('x', 1073741824) AS s" }, CAP));
    expect(out).toMatchObject({ rows: [], row_count: 0, truncated: true, truncated_by: "bytes", columns: [{ name: "s", type: "String" }] });
    expect(pulled).toBeLessThanOrEqual(CAP + 4 * chunk.byteLength);
    expect(cancelled).toBe(true);
  });

  it("byte cap over many rows: the rows that fit, and the output under the cap", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => [i, `row ${i} ${"y".repeat(40)}`]);
    const ch = fakeClickHouse(() => okResponse(body(["i", "s"], ["UInt32", "String"], rows)));
    const CAP = 8_192;
    const out = result(await tool(ch.fetch).call({ sql: "SELECT * FROM t", max_rows: 5000 }, CAP));
    expect(out.truncated_by).toBe("bytes");
    expect(out.row_count).toBeGreaterThan(10);
    expect(out.rows).toEqual(rows.slice(0, out.row_count));
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(CAP);
  });

  it("row cap: max_rows rows, the rest flagged; the sent LIMIT is max_rows + 1, at most the server's 5000", async () => {
    const rows = Array.from({ length: 10_000 }, (_, i) => [i]);
    const ch = fakeClickHouse(() => okResponse(body(["i"], ["UInt32"], rows)));
    const t = tool(ch.fetch);
    const out = result(await t.call({ sql: "SELECT number AS i FROM numbers(10000)", max_rows: 50 }, 1_000_000));
    expect(out).toMatchObject({ row_count: 50, truncated: true, truncated_by: "rows" });
    expect(out.rows).toEqual(rows.slice(0, 50));
    expect(ch.sent[0]?.sql).toMatch(/\) LIMIT 51$/);
    const full = result(await t.call({ sql: "SELECT number AS i FROM numbers(10000)", max_rows: SQL_MAX_ROWS }, 10_000_000));
    expect(ch.sent[1]?.sql).toMatch(new RegExp(String.raw`\) LIMIT ${SQL_MAX_ROWS}$`));
    expect(full).toMatchObject({ row_count: SQL_MAX_ROWS, truncated: true, truncated_by: "rows" });
    // SHOW is not wrapped: the client stops reading after max_rows.
    const shown = result(await t.call({ sql: "SHOW TABLES", max_rows: 3 }, 1_000_000));
    expect(shown).toMatchObject({ row_count: 3, truncated_by: "rows" });
    expect(ch.sent[2]?.sql).toBe("SHOW TABLES");
  });

  it("property: the output always fits the cap and holds a prefix of the server's rows", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer(), fc.string({ maxLength: 300 })), { maxLength: 400 }),
        fc.integer({ min: 1, max: SQL_MAX_ROWS }),
        fc.integer({ min: 2_000, max: 60_000 }),
        async (rows, maxRows, cap) => {
          const ch = fakeClickHouse(() => okResponse(body(["i", "s"], ["Int64", "String"], rows)));
          const out = result(await tool(ch.fetch).call({ sql: "SELECT i, s FROM t", max_rows: maxRows }, cap));
          expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(cap);
          expect(out.rows).toEqual(rows.slice(0, out.row_count));
          const all = Math.min(rows.length, maxRows);
          expect(out.truncated).toBe(out.row_count < rows.length);
          if (out.row_count < all) expect(out.truncated_by).toBe("bytes");
        },
      ),
      { numRuns: 150 },
    );
  });

  it("64-bit integers beyond 2^53 keep every digit (as strings)", async () => {
    const ch = fakeClickHouse(() => okResponse('["h","n","f"]\n["UInt64","UInt64","Float64"]\n[18446738083608062950, 5, 1.5]\n'));
    const out = result(await tool(ch.fetch).call({ sql: "SELECT h, n, f FROM t" }, 50_000));
    expect(out.rows).toEqual([["18446738083608062950", 5, 1.5]]);
  });

  it("a ClickHouse error is its code, name and first line: no version, no query echo beyond the cap", async () => {
    const text = `Code: 62. DB::Exception: Syntax error: failed at position 21 (TABLES): TABLES FROM otel) ${"x".repeat(2000)}. Expected one of: token. (SYNTAX_ERROR) (version 26.8.82.12 (official build))\nsecond line\n`;
    const ch = fakeClickHouse(() => new Response(text, { status: 500, headers: { "X-ClickHouse-Exception-Code": "62" } }));
    const err = await tool(ch.fetch).call({ sql: "SELECT * FROM (SHOW TABLES)" }, 50_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    const msg = err instanceof Error ? err.message : "";
    expect(msg).toMatch(/^ClickHouse error 62 \(SYNTAX_ERROR\): Syntax error: failed at position 21/);
    expect(msg).not.toMatch(/version|DB::Exception|second line/);
    expect(msg.length).toBeLessThanOrEqual(600);
    expect((err as BadRequestError).details).toEqual({ code: 62, name: "SYNTAX_ERROR" });
  });

  it("an answer in another format (an EXPLAIN whose FORMAT bound to the inner query) is a tool error, not 'not answering'", async () => {
    const ch = fakeClickHouse(() => okResponse("SelectWithUnionQuery (children 1)\n ExpressionList (children 1)\n"));
    const err = await tool(ch.fetch).call({ sql: "EXPLAIN AST SELECT 1" }, 50_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect((err as Error).message).toMatch(/^ClickHouse answered in another format than JSONCompactEachRowWithNamesAndTypes/);
  });

  it("an exception after the first rows (HTTP 200, then ClickHouse's exception block) is an error, not a short result", async () => {
    const text = '["n"]\n["UInt64"]\n[0]\n[1]\n\r\n__exception__\r\nabcdefghij\r\nCode: 395. DB::Exception: boom: while executing. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.8.82.12 (official build))\n259 abcdefghij\r\n__exception__\r\n';
    const ch = fakeClickHouse(() => new Response(text, { status: 200, headers: { "X-ClickHouse-Exception-Tag": "abcdefghij" } }));
    await expect(tool(ch.fetch).call({ sql: "SELECT n FROM t" }, 50_000)).rejects.toThrow(/^ClickHouse error 395 \(FUNCTION_THROW_IF_VALUE_IS_NON_ZERO\): boom: while executing$/);
  });

  it("time limit: a server that never answers is aborted after the timeout", async () => {
    const ch = fakeClickHouse(
      (_s, signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
          });
        }),
    );
    const started = Date.now();
    await expect(tool(ch.fetch, { timeoutMs: 50 }).call({ sql: "SELECT sleep(3)" }, 50_000)).rejects.toThrow(/timed out after 0\.05 s/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("without ClickHouse passwords it says to run devstation up, and sends nothing", async () => {
    const ch = fakeClickHouse(() => okResponse(body(["x"], ["UInt8"], [[1]])));
    await expect(tool(ch.fetch, { target: null }).call({ sql: "SELECT 1" }, 50_000)).rejects.toThrow(/devstation up/);
    expect(ch.sent).toEqual([]);
  });

  it("logs the SQL's hash, duration and size, never its text or rows", async () => {
    const lines: [string, Record<string, unknown> | undefined][] = [];
    const log: Logger = { info: (m, f) => lines.push([m, f]), warn: (m, f) => lines.push([m, f]), error: (m, f) => lines.push([m, f]) };
    const ch = fakeClickHouse(() => okResponse(body(["secret_col"], ["String"], [["secret value"]])));
    await tool(ch.fetch, { log }).call({ sql: "SELECT 'secret literal' AS secret_col" }, 50_000);
    const err = fakeClickHouse(() => new Response("Code: 60. DB::Exception: Unknown table secret_table. (UNKNOWN_TABLE) (version 1)", { status: 404 }));
    await tool(err.fetch, { log }).call({ sql: "SELECT * FROM secret_table" }, 50_000).catch(() => null);
    await tool(err.fetch, { log }).call({ sql: "DROP TABLE secret_table" }, 50_000).catch(() => null);
    const text = JSON.stringify(lines);
    expect(text).not.toMatch(/secret/);
    expect(lines).toHaveLength(3);
    expect(lines.map(([m]) => m)).toEqual(["telemetry_sql", "telemetry_sql", "telemetry_sql"]);
    expect(lines[0]?.[1]).toMatchObject({ rows: 1, truncated_by: null });
    expect(String(lines[0]?.[1]?.sql_sha256)).toMatch(/^[0-9a-f]{16}$/);
    expect(lines[1]?.[1]).toMatchObject({ error_code: 60 });
    expect(lines[2]?.[1]).toMatchObject({ refused: true });
  });
});

// ---------------------------------------------------------------- the toggle

async function listTools(cfg: DevstationConfig, sql: SqlTool): Promise<{ names: string[]; client: Client; close: () => Promise<void> }> {
  const clock = new FixedClock("2027-01-01T00:00:00Z");
  const queries = new Queries({ store: memStore(clock), clock, config: cfg, log: quietLog });
  const handler = createMcpHttpHandler(queries, () => cfg.mcp.response_cap_bytes, quietLog, sql);
  const server = http.createServer((req, res) => {
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const client = new Client({ name: "sql-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MCP_PATH}`)));
  const names = (await client.listTools()).tools.map((t) => t.name);
  return {
    names,
    client,
    close: async () => {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}

describe("mcp.sql_enabled", () => {
  it("lists telemetry_sql only while mcp.sql_enabled and clickhouse.enabled are on, read per request", async () => {
    const cfg = config();
    const ch = fakeClickHouse(() => okResponse(body(["x"], ["UInt8"], [[1]])));
    const on = await listTools(cfg, tool(ch.fetch, { config: cfg }));
    try {
      expect(on.names).toContain("telemetry_sql");
      const res = await on.client.callTool({ name: "telemetry_sql", arguments: { sql: "SELECT 1 AS x" } });
      expect(res.isError ?? false).toBe(false);
      expect(TelemetrySqlOutputSchema.parse(res.structuredContent)).toMatchObject({ rows: [[1]] });
      const refused = await on.client.callTool({ name: "telemetry_sql", arguments: { sql: "DROP TABLE x" } });
      expect(refused.isError).toBe(true);
      cfg.mcp.sql_enabled = false;
      expect((await on.client.listTools()).tools.map((t) => t.name)).not.toContain("telemetry_sql");
      cfg.mcp.sql_enabled = true;
      cfg.clickhouse.enabled = false;
      expect((await on.client.listTools()).tools.map((t) => t.name)).not.toContain("telemetry_sql");
    } finally {
      await on.close();
    }
    const offConfig = config({ mcp: { sql_enabled: false } });
    const off = await listTools(offConfig, tool(ch.fetch, { config: offConfig }));
    try {
      expect(off.names).not.toContain("telemetry_sql");
      expect(off.names).toHaveLength(Object.keys(MCP_TOOLS).length - 1);
    } finally {
      await off.close();
    }
    expect(ch.sent).toHaveLength(1);
  });

  it("the module's API method refuses with not-found while it is off", async () => {
    const clock = new FixedClock("2027-01-01T00:00:00Z");
    const ch = fakeClickHouse(() => okResponse(body(["x"], ["UInt8"], [[1]])));
    const cfg = config({ mcp: { sql_enabled: false } });
    const rp = createReadPathModule(makeDeps(memStore(clock), clock, cfg), { sql: { target: () => TARGET, fetch: ch.fetch } });
    await expect(rp.sql({ sql: "SELECT 1" })).rejects.toBeInstanceOf(NotFoundError);
    cfg.mcp.sql_enabled = true;
    expect(await rp.sql({ sql: "SELECT 1" })).toMatchObject({ rows: [[1]] });
    expect(ch.sent).toHaveLength(1);
  });

  it("defaults to on", () => {
    expect(ConfigSchema.parse({}).mcp.sql_enabled).toBe(true);
  });
});

// ---------------------------------------------------------------- the schema doc

describe("schema doc", () => {
  const catalog = migrationCatalog(MIGRATIONS);
  const doc = buildSchemaDoc(catalog.tables, catalog.columns);

  it("every view column has a comment", () => {
    const views = catalog.tables.filter((t) => t.engine === "View").map((t) => t.name);
    expect(views.toSorted()).toEqual(["v_codex_turns", "v_requests", "v_sessions", "v_tool_calls"]);
    const viewCols = catalog.columns.filter((c) => views.includes(c.table));
    expect(viewCols.length).toBeGreaterThan(50);
    expect(viewCols.filter((c) => c.comment === "")).toEqual([]);
  });

  it("names every view column, every table, and carries the examples", () => {
    for (const col of catalog.columns.filter((c) => c.table.startsWith("v_"))) expect(doc).toMatch(new RegExp(String.raw`(^| |, )${col.name}[ :,]`, "m"));
    for (const table of catalog.tables.filter((t) => t.name !== "schema_migrations")) expect(doc).toContain(table.name);
    expect(doc).not.toContain("schema_migrations");
    expect(SQL_EXAMPLES.length).toBeGreaterThanOrEqual(3);
    expect(SQL_EXAMPLES.length).toBeLessThanOrEqual(5);
    for (const e of SQL_EXAMPLES) {
      expect(doc).toContain(e.sql);
      expect(checkSql(e.sql)).toMatchObject({ ok: true });
    }
  });

  it(`stays under its size cap (${SQL_DOC_MAX_BYTES} bytes, a ratchet) and fits the smallest response cap`, async () => {
    expect(Buffer.byteLength(doc)).toBeLessThanOrEqual(SQL_DOC_MAX_BYTES);
    const r = await cappedResult(MIN_RESPONSE_CAP_BYTES, () => Promise.resolve({ doc }));
    expect(r.isError ?? false).toBe(false);
  });

  it("is what a call without sql returns, from the server's catalog", async () => {
    const ch = fakeClickHouse((s) => {
      if (s.sql.includes("system.tables")) return okResponse(body(["name", "engine", "comment"], ["String", "String", "String"], catalog.tables.map((t) => [t.name, t.engine, t.comment])));
      return okResponse(body(["table", "name", "type", "comment"], ["String", "String", "String", "String"], catalog.columns.map((c) => [c.table, c.name, c.type, c.comment])));
    });
    expect(await tool(ch.fetch).call({}, 50_000)).toEqual({ doc });
  });

  it("the tool description stays under 80 words and points to the doc", () => {
    const d = MCP_TOOLS.telemetry_sql.description;
    expect(d.split(/\s+/).length).toBeLessThan(80);
    expect(d).toMatch(/no sql/);
    expect(d).toMatch(/untrusted/);
  });

  it("migration 004's bash_class is bashClassSql, generated from bash-class.ts", () => {
    const sql = fs.readFileSync(path.join(MIGRATIONS, "004_views.sql"), "utf8");
    expect(sql).toContain(`if(c.tool = 'claude-code' AND c.tool_name = 'Bash', ${bashClassSql("c.command")}, '') AS bash_class`);
  });
});
