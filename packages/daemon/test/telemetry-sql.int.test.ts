/**
 * ClickHouse M4 against a real, throwaway ClickHouse (docs/plans/clickhouse.md): the pinned image
 * under the stack's own server and users config (agent_ro's profile), on a free port, removed
 * afterwards. Migration 004 applies; the views return the fixture rows (deduped); bash_class equals
 * bash-class.ts on generated commands; `telemetry_sql` truncates a one-block result larger than the
 * cap, caps rows, holds the lockdown, serves the schema doc, runs its examples, and everything it
 * accepts parses in ClickHouse as a read-only statement.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { BadRequestError, ConfigSchema, IMAGES, MCP_PATH, SqlResultSchema, type DevstationConfig, type Logger } from "@devstation/contracts";
import {
  CLICKHOUSE,
  MIGRATIONS_DIR,
  clickhouseServerXml,
  clickhouseUsersXml,
  codexPriceRows,
  execFileRunner,
  httpChClient,
  isPortFree,
  loadMigrations,
  migrate,
  syncCodexPrices,
  type ChClient,
} from "@devstation/ingest";
import { CODEX_PRICES, LONG_CONTEXT_THRESHOLD, SQL_DOC_MAX_BYTES, SQL_EXAMPLES, SqlTool, bashClassSql, bashCommandClass, buildSchemaDoc, checkSql, codexCost, createReadPathModule } from "@devstation/read-path";
import { MemoryStore } from "@devstation/store";
import { expectedOk, fragmentArb, migrationCatalog, renderAll, wellFormedArb } from "../../read-path/test/sql-gen.ts";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const name = `ds-m4-test-${crypto.randomBytes(4).toString("hex")}`;
const secret = (): string => crypto.randomBytes(18).toString("base64url");
const secrets = { writer_password: secret(), agent_ro_password: secret(), collector_password: secret() };
let url = "";
let writer: ChClient;
let tool: SqlTool;
let config: DevstationConfig;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ds-m4-"));

async function freePort(): Promise<number> {
  for (;;) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const { port: p } = srv.address() as AddressInfo;
        srv.close(() => {
          resolve(p);
        });
      });
    });
    if (await isPortFree(port)) return port;
  }
}

/** A ClickHouse string literal. */
const lit = (s: string): string => `'${s.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

const docker = (args: string[]): Promise<{ stdout: string }> => execFileRunner("docker", args);

const NOW = Date.now();
const at = (msAgo: number): string => new Date(NOW - msAgo).toISOString().replace("T", " ").replace("Z", "");
const claude = (msAgo: number, attrs: Record<string, string>): Record<string, unknown> => ({
  Timestamp: at(msAgo),
  ResourceAttributes: { "devstation.tool": "claude-code" },
  LogAttributes: { "session.id": "s-claude", ...attrs },
  Body: `claude_code.${attrs["event.name"] ?? ""}`,
});

beforeAll(async () => {
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  fs.writeFileSync(path.join(tmp, "server.xml"), clickhouseServerXml());
  fs.writeFileSync(path.join(tmp, "users.xml"), clickhouseUsersXml(secrets));
  await docker(["create", "--name", name, "-p", `127.0.0.1:${port}:${CLICKHOUSE.http}`, "--memory", "2g", "--cpus", "2", "-e", "CLICKHOUSE_SKIP_USER_SETUP=1", IMAGES.clickhouse]);
  await docker(["cp", path.join(tmp, "server.xml"), `${name}:${CLICKHOUSE.serverConfigPath}`]);
  await docker(["cp", path.join(tmp, "users.xml"), `${name}:${CLICKHOUSE.usersConfigPath}`]);
  await docker(["start", name]);
  writer = httpChClient({ url, user: CLICKHOUSE.users.writer, password: secrets.writer_password });
  for (let i = 0; ; i++) {
    try {
      await writer.ping();
      await writer.query("SELECT 1");
      break;
    } catch (err) {
      if (i > 120) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  config = ConfigSchema.parse({ clickhouse: { enabled: true } });
  tool = new SqlTool({ config, log: quiet, target: () => ({ url, user: CLICKHOUSE.users.reader, password: secrets.agent_ro_password }) });
}, 300_000);

afterAll(async () => {
  await docker(["rm", "-f", "-v", name]).catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
}, 120_000);

const result = async (sql: string, opts: { max_rows?: number; params?: Record<string, string | number> } = {}, cap = 1024 * 1024) => SqlResultSchema.parse(await tool.call({ sql, ...opts }, cap));

describe("migration 004 and the views", () => {
  it("applies over a fresh database (1, 2, 4), then re-runs as a no-op", async () => {
    const shipped = loadMigrations(MIGRATIONS_DIR);
    const r = await migrate(writer, shipped, new Date());
    expect(r.applied).toEqual(shipped.map((m) => m.version));
    expect((await migrate(writer, shipped, new Date())).applied).toEqual([]);
    const views = await writer.query("SELECT name FROM system.tables WHERE database = 'otel' AND engine = 'View' ORDER BY name");
    expect(views.map((v) => v.name)).toEqual(["v_codex_turns", "v_requests", "v_sessions", "v_tool_calls"]);
  }, 120_000);

  it("the views return the fixture rows, deduped, with Codex cost computed and the location joined", async () => {
    await syncCodexPrices(writer, codexPriceRows(CODEX_PRICES, LONG_CONTEXT_THRESHOLD));
    await writer.insert("otel.session_location", [{ tool: "claude-code", session_id: "s-claude", repo: "repo-a", worktree: "wt-a", branch: "feat/x", source: "log", updated_at: at(0) }]);
    const request = claude(3_600_000, { "event.name": "api_request", "prompt.id": "p1", model: "claude-opus-5-5", input_tokens: "10", output_tokens: "20", cache_read_tokens: "30", cache_creation_tokens: "40", cost_usd: "0.25", duration_ms: "1500", query_source: "repl_main_thread" });
    const rows = [
      request,
      request, // an exporter retry: the same record twice
      claude(3_599_000, { "event.name": "tool_result", "prompt.id": "p1", tool_name: "Bash", success: "true", duration_ms: "65000", tool_use_id: "t1", tool_parameters: JSON.stringify({ full_command: "cd x && gh run watch 12 --exit-status", bash_command: "cd" }) }),
      claude(3_598_000, { "event.name": "tool_result", "prompt.id": "p1", tool_name: "mcp_tool", success: "false", error: "boom", tool_use_id: "t2", tool_parameters: JSON.stringify({ mcp_server_name: "devstation", mcp_tool_name: "telemetry_sql" }) }),
      claude(3_597_000, { "event.name": "tool_result", "prompt.id": "p1", tool_name: "Skill", success: "true", tool_use_id: "t3", tool_parameters: JSON.stringify({ skill_name: "ponytail" }) }),
      claude(3_596_000, { "event.name": "tool_decision", tool_name: "Bash", decision: "reject", source: "hook" }),
      claude(3_595_000, { "event.name": "user_prompt", prompt: "hello" }),
      {
        Timestamp: at(1_800_000),
        ResourceAttributes: { "devstation.tool": "codex", "devstation.repo": "repo-b" },
        LogAttributes: { "event.name": "codex.sse_event", "event.kind": "response.completed", "conversation.id": "s-codex", model: "gpt-5.3-codex", input_token_count: "300000", cached_token_count: "1000", output_token_count: "500", reasoning_token_count: "100", cache_write_token_count: "0" },
        Body: "codex.sse_event",
      },
    ];
    await writer.insert("otel.otel_logs", rows);

    const req = await result("SELECT tool, session_id, turn_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, cost_source, repo, worktree FROM v_requests ORDER BY tool");
    const codex = codexCost("gpt-5.3-codex", { input: 299_000, cached: 1000, cacheWrite: 0, output: 500, totalInput: 300_000 });
    expect(req.rows).toEqual([
      ["claude-code", "s-claude", "p1", "claude-opus-5-5", 10, 20, 30, 40, null, 0.25, "reported", "repo-a", "wt-a"],
      ["codex", "s-codex", "", "gpt-5.3-codex", 299_000, 500, 1000, 0, 100, codex, "computed", "repo-b", ""],
    ]);
    const calls = await result("SELECT tool_use_id, tool_name, success, duration_ms, error, bash_class, command, skill, nested, repo FROM v_tool_calls ORDER BY tool_use_id");
    expect(calls.rows).toEqual([
      ["t1", "Bash", true, 65_000, "", "ci-watch", "cd x && gh run watch 12 --exit-status", "", false, "repo-a"],
      ["t2", "mcp__devstation__telemetry_sql", false, 0, "boom", "", "", "", false, "repo-a"],
      ["t3", "Skill", true, 0, "", "", "", "ponytail", false, "repo-a"],
    ]);
    const sessions = await result("SELECT tool, session_id, records, prompts, requests, cost_usd, models, tool_calls, tool_failures, repo, worktree, branch, location_source FROM v_sessions ORDER BY tool");
    expect(sessions.rows).toEqual([
      ["claude-code", "s-claude", 6, 1, 1, 0.25, ["claude-opus-5-5"], 3, 1, "repo-a", "wt-a", "feat/x", "log"],
      ["codex", "s-codex", 1, 0, 1, codex, ["gpt-5.3-codex"], 0, 0, "repo-b", "", "", "tag"],
    ]);
  });

  it("property: bash_class equals bashCommandClass (bash-class.ts) on generated commands", async () => {
    const piece = fc.constantFrom(
      "gh run watch 1", "gh pr checks 2", "sleep 4", "sleep 5", "sleep 1m", "sleep 0.5h", "until curl x; do sleep 1; done", "while true; do ls; done",
      "pnpm test", "npm run lint", "pnpm run typecheck", "npx vitest run a.test.ts", "pnpm exec playwright test", "pnpm test:e2e", "test:e2e:ci",
      "pnpm install", "npm i", "pnpm build", "vite build", "tsc -p .", "eslint .", "oxlint", "git commit -m x", "git -C /r push", "git fetch",
      "git worktree add x", "docker ps", "colima start", "curl -s x", "wget y", "python3 -c 1", "node -e 1", "tsx a.ts", "cat a", "rg b", "ls",
      "echo hi", "cd /x", "export A=b", "source ~/.nvm/nvm.sh", "nvm use 22", "vitest-like", "xsleep 9", "sleep 9s", "do", "then", "else",
    );
    const sep = fc.constantFrom(" ", "  ", "\t", "\n", " && ", "; ", " | ", " || ", "(", ")", "{", "}", "'", '"', "`", "\u00a0", "\u2003", "\u3000", "\v", "");
    const command = fc.oneof(
      fc.array(fc.tuple(sep, piece), { maxLength: 5 }).map((parts) => parts.map(([s, p]) => s + p).join("")),
      fc.string({ maxLength: 40 }),
    );
    await fc.assert(
      fc.property(fc.array(command, { minLength: 1, maxLength: 60 }), async (cmds) => {
        const rows = await writer.query(`SELECT c, ${bashClassSql("c")} AS k FROM (SELECT arrayJoin([${cmds.map(lit).join(", ")}]) AS c)`);
        const got = new Map(rows.map((r) => [String(r.c), String(r.k)]));
        for (const c of cmds) expect([c, got.get(c)]).toEqual([c, bashCommandClass(c)]);
      }),
      { numRuns: 40 },
    );
  }, 120_000);
});

describe("telemetry_sql on the real server", () => {
  it("byte cap: a one-block result larger than the cap (and than max_result_bytes) is truncated at the cap", async () => {
    const CAP = 50 * 1024;
    // 30 rows of 1 MB in a single block: 30 MB, past the server's 5 MiB max_result_bytes, which lets one block through.
    const started = Date.now();
    const out = SqlResultSchema.parse(await tool.call({ sql: "SELECT number, repeat('x', 1000000) AS s FROM numbers(30)" }, CAP));
    expect(out).toMatchObject({ rows: [], row_count: 0, truncated: true, truncated_by: "bytes", columns: [{ name: "number", type: "UInt64" }, { name: "s", type: "String" }] });
    expect(Date.now() - started).toBeLessThan(10_000);
    // Rows small enough to keep: a prefix, under the cap.
    const some = SqlResultSchema.parse(await tool.call({ sql: "SELECT number, repeat('y', 1000) AS s FROM numbers(1000)", max_rows: 5000 }, CAP));
    expect(some.truncated_by).toBe("bytes");
    expect(some.row_count).toBeGreaterThan(10);
    expect(some.rows.map((r) => r[0])).toEqual(Array.from({ length: some.row_count }, (_, i) => i));
    expect(Buffer.byteLength(JSON.stringify(some))).toBeLessThanOrEqual(CAP);
    // The server still answers (the aborted queries left no slot taken: 4 per user).
    for (let i = 0; i < 6; i++) await tool.call({ sql: "SELECT repeat('x', 1000000) AS s FROM numbers(30)" }, CAP);
    expect((await result("SELECT 1 AS one")).rows).toEqual([[1]]);
  }, 60_000);

  it("the same through MCP (cappedResult): the tool result stays under the response cap", async () => {
    const store = new MemoryStore();
    const clock = { now: () => new Date() };
    const rp = createReadPathModule({ config, stateDir: tmp, store, clock, log: quiet, notify: () => undefined, emit: () => undefined }, { sql: { target: () => ({ url, user: CLICKHOUSE.users.reader, password: secrets.agent_ro_password }) } });
    const handler = rp.mcpHandler();
    const server = http.createServer((req, res) => {
      handler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new Client({ name: "m4-int", version: "1.0.0" });
    try {
      const { port } = server.address() as AddressInfo;
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MCP_PATH}`)));
      expect((await client.listTools()).tools.map((t) => t.name)).toContain("telemetry_sql");
      const res = await client.callTool({ name: "telemetry_sql", arguments: { sql: "SELECT number, repeat('z', 500) AS s FROM numbers(100000)", max_rows: 5000 } });
      expect(res.isError ?? false).toBe(false);
      expect(SqlResultSchema.parse(res.structuredContent)).toMatchObject({ truncated: true, truncated_by: "bytes" });
      expect(Buffer.byteLength(JSON.stringify(res))).toBeLessThanOrEqual(config.mcp.response_cap_bytes);
      const denied = await client.callTool({ name: "telemetry_sql", arguments: { sql: "SELECT name FROM system.users" } });
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toMatch(/ClickHouse error 497 \(ACCESS_DENIED\)/);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  }, 60_000);

  it("row cap: max_rows rows of a query without LIMIT (the server alone would refuse past 5000 rows)", async () => {
    const out = await result("SELECT number FROM numbers(100000)", { max_rows: 100 });
    expect(out).toMatchObject({ row_count: 100, truncated: true, truncated_by: "rows" });
    expect(out.rows).toEqual(Array.from({ length: 100 }, (_, i) => [i]));
    const all = await result("SELECT number FROM numbers(100000)", { max_rows: 5000 });
    expect(all).toMatchObject({ row_count: 5000, truncated: true, truncated_by: "rows" });
    const exact = await result("SELECT number FROM numbers(7)", { max_rows: 7 });
    expect(exact).toMatchObject({ row_count: 7, truncated: false, truncated_by: null });
    expect((await result("SHOW TABLES", { max_rows: 2 })).row_count).toBe(2);
  });

  it("lockdown through the tool: INSERT, DROP and SET are refused before sending; system.users, query_log and url() are denied by ClickHouse", async () => {
    for (const sql of ["INSERT INTO otel.otel_logs (Body) VALUES ('x')", "DROP TABLE otel.otel_logs", "SET max_threads = 16", "SELECT 1 SETTINGS max_threads = 16", "TRUNCATE TABLE otel.otel_logs", "ALTER TABLE otel.otel_logs DELETE WHERE 1"]) {
      await expect(tool.call({ sql }, 50_000), sql).rejects.toThrow(/^refused before sending/);
    }
    for (const sql of ["SELECT name FROM system.users", "SELECT count() FROM system.processes", "SELECT * FROM url('http://127.0.0.1:1/', CSV, 'a String')", "SELECT * FROM file('/etc/passwd', CSV, 'a String')"]) {
      const err = await tool.call({ sql }, 50_000).catch((e: unknown) => e);
      expect(err, sql).toBeInstanceOf(BadRequestError);
      expect((err as BadRequestError).details, sql).toMatchObject({ code: 497, name: "ACCESS_DENIED" });
    }
    expect((await writer.query("SELECT count() AS n FROM otel.otel_logs WHERE Body = 'x'"))[0]?.n).toBe(0);
  });

  it("params bind {name:Type} placeholders; errors carry the code and first line only", async () => {
    expect((await result("SELECT count() AS n FROM v_tool_calls WHERE session_id = {s:String} AND duration_ms > {ms:Float64}", { params: { s: "s-claude", ms: 1000 } })).rows).toEqual([[1]]);
    const err = await tool.call({ sql: "SELECT * FROM no_such_table" }, 50_000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect((err as Error).message).toMatch(/^ClickHouse error 60 \(UNKNOWN_TABLE\): /);
    expect((err as Error).message).not.toMatch(/version|\n/);
    const slow = await tool.call({ sql: "SELECT count() FROM numbers(400000000) WHERE cityHash64(repeat(toString(number), 50)) = 0" }, 50_000).catch((e: unknown) => e);
    expect((slow as Error).message).toMatch(/^ClickHouse error 159 \(TIMEOUT_EXCEEDED\)/);
  }, 60_000);

  it("the schema doc comes from the server's comments, equals the one the migrations declare, and stays under its cap", async () => {
    const out = await tool.call({}, 50_000);
    const catalog = migrationCatalog(MIGRATIONS_DIR);
    expect(out).toEqual({ doc: buildSchemaDoc(catalog.tables, catalog.columns) });
    expect("doc" in out && Buffer.byteLength(out.doc)).toBeLessThanOrEqual(SQL_DOC_MAX_BYTES);
  });

  it("the doc's examples run and return rows on the fixtures", async () => {
    for (const e of SQL_EXAMPLES) {
      const out = await result(e.sql);
      expect(out.row_count, e.what).toBeGreaterThan(0);
    }
  });

  it("property: whatever the check accepts, ClickHouse parses as one read-only statement (or not at all)", async () => {
    const WRITE_NODE = /^\s*(Insert|Alter|Create|Drop|Delete|Update|Rename|Optimize|System|Kill|Set|Grant|Revoke|Use|Truncate|Backup|Restore|Attach|Detach|Undrop|Exchange|Move|Watch)/;
    const READ_ROOT = /^(SelectWithUnionQuery|SelectIntersectExceptQuery|Show|DescribeQuery|Explain )/;
    let parsed = 0;
    await fc.assert(
      fc.property(fc.oneof(fc.array(fragmentArb, { maxLength: 14 }), wellFormedArb), async (frags) => {
        const sql = renderAll(frags);
        const check = checkSql(sql);
        expect(check.ok, sql).toBe(expectedOk(frags));
        if (!check.ok) return;
        // EXPLAIN AST only parses: an error here is ClickHouse refusing the text, nothing run.
        const ast = await tool.call({ sql: `EXPLAIN AST ${check.statement}` }, 1024 * 1024).catch((e: unknown) => e);
        if (ast instanceof BadRequestError) return;
        const lines = SqlResultSchema.parse(ast).rows.map((r) => String(r[0]));
        // The first line of `EXPLAIN AST x` is x's root node.
        const root = lines[0] ?? "";
        expect(root, sql).toMatch(READ_ROOT);
        expect(lines.filter((l) => WRITE_NODE.test(l)), sql).toEqual([]);
        parsed += 1;
      }),
      { numRuns: 400 },
    );
    // About half the runs are well-formed; most of those parse.
    expect(parsed).toBeGreaterThan(50);
  }, 120_000);
});
