/** The backends' ClickHouse reader (ch-read.ts) with a fake fetch: request shape, parameters, errors. */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { ChReadError, httpChReader, paramValue } from "../src/ch-read.ts";

interface Sent {
  url: URL;
  headers: Record<string, string>;
  body: string;
}

function fake(respond: (s: Sent) => Response): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const f: typeof fetch = (input, init) => {
    const s: Sent = { url: new URL(input instanceof Request ? input.url : input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: typeof init?.body === "string" ? init.body : "" };
    sent.push(s);
    if (init?.signal?.aborted === true) return Promise.reject(new Error("aborted"));
    return Promise.resolve(respond(s));
  };
  return { fetch: f, sent };
}

const target = () => ({ url: "http://127.0.0.1:9/", user: "devstation", password: "pw" });

describe("httpChReader", () => {
  it("POSTs the SQL read-only, with the server-side time limit, the params bound and the credentials in headers", async () => {
    const f = fake(() => new Response('{"a":1}\n{"a":2}\n'));
    const rows = await httpChReader(target, { fetch: f.fetch, timeoutMs: 15_000 }).query("SELECT {x:String}", { x: "it's", tools: ["a", "b"], days: [1, 2], n: 3 });
    expect(rows).toEqual([{ a: 1 }, { a: 2 }]);
    const s = f.sent[0];
    expect(s?.url.searchParams.get("readonly")).toBe("1");
    expect(s?.url.searchParams.get("max_execution_time")).toBe("15");
    expect(s?.url.searchParams.get("database")).toBe("otel");
    expect(s?.url.searchParams.get("param_x")).toBe("it's");
    expect(s?.url.searchParams.get("param_tools")).toBe("['a','b']");
    expect(s?.url.searchParams.get("param_days")).toBe("[1,2]");
    expect(s?.url.searchParams.get("param_n")).toBe("3");
    expect(s?.url.pathname).toBe("/");
    expect(s?.headers).toMatchObject({ "x-clickhouse-user": "devstation", "x-clickhouse-key": "pw", "x-clickhouse-format": "JSONEachRow" });
    expect(s?.body).toBe("SELECT {x:String}");
  });

  it("formats the output in one thread: with parallel formatting the fold of a 111k-record session failed on the memory cap", async () => {
    const f = fake(() => new Response(""));
    await httpChReader(target, { fetch: f.fetch }).query("SELECT 1", {});
    expect(f.sent[0]?.url.searchParams.get("output_format_parallel_formatting")).toBe("0");
  });

  it("errors: not set up, HTTP errors, the exception header, a mid-stream exception; an aborted signal rejects", async () => {
    await expect(httpChReader(() => null).query("SELECT 1", {})).rejects.toThrow(/not set up/);
    const http = fake(() => new Response("Code: 164. DB::Exception: readonly. (READONLY)\nstack", { status: 500 }));
    const e = await httpChReader(target, { fetch: http.fetch }).query("SELECT 1", {}).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(ChReadError);
    expect(e).toMatchObject({ code: 164, message: "ClickHouse: Code: 164. DB::Exception: readonly. (READONLY)" });
    const header = fake(() => new Response("{}", { headers: { "X-ClickHouse-Exception-Code": "159" } }));
    await expect(httpChReader(target, { fetch: header.fetch }).query("SELECT 1", {})).rejects.toMatchObject({ code: 159 });
    const stream = fake(() => new Response('{"a":1}\n{"__exception__":"Code: 241. DB::Exception: memory"}\n'));
    await expect(httpChReader(target, { fetch: stream.fetch }).query("SELECT 1", {})).rejects.toMatchObject({ code: 241 });
    const marked = fake(() => new Response('{"a":1}\n__exception__\nCode: 241. DB::Exception: memory\n'));
    await expect(httpChReader(target, { fetch: marked.fetch }).query("SELECT 1", {})).rejects.toMatchObject({ code: 241 });
    // Record text that mentions an exception is data (found live: an agent's tool input quoting this file).
    const rows = ['{"a":"text.includes(\\"__exception__\\") Code: 62. DB::Exception: Syntax error"}', '{"a":"\\n__exception__\\nCode: 1."}'];
    const data = fake(() => new Response(`${rows.join("\n")}\n`));
    expect(await httpChReader(target, { fetch: data.fetch }).query("SELECT 1", {})).toEqual([{ a: 'text.includes("__exception__") Code: 62. DB::Exception: Syntax error' }, { a: "\n__exception__\nCode: 1." }]);
    // ClickHouse 26.8's mid-stream exception: a tagged block after the rows sent so far (checked on a server).
    const block = fake(() => new Response('{"a":1}\r\n\r\n__exception__\r\ntaydlrxn\r\nCode: 395. DB::Exception: boom. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)\r\n85 taydlrxn\r\n__exception__\r\n'));
    await expect(httpChReader(target, { fetch: block.fetch }).query("SELECT 1", {})).rejects.toMatchObject({ code: 395, message: "ClickHouse: Code: 395. DB::Exception: boom. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)" });
    const bare = fake(() => new Response("", { status: 502 }));
    await expect(httpChReader(target, { fetch: bare.fetch }).query("SELECT 1", {})).rejects.toMatchObject({ code: null, message: "ClickHouse: HTTP 502" });
    const ok = fake(() => new Response(""));
    await expect(httpChReader(target, { fetch: ok.fetch }).query("SELECT 1", {}, AbortSignal.abort())).rejects.toThrow(/aborted/);
  });
});

/** Reads a string array literal back: '...' with \\ and \' escaped, comma separated. */
const parse = (lit: string): string[] => {
  const out: string[] = [];
  let i = 1;
  while (i < lit.length - 1) {
    if (lit[i] === ",") i += 1;
    let s = "";
    i += 1;
    while (lit[i] !== "'") {
      if (lit[i] === "\\") i += 1;
      s += lit[i] ?? "";
      i += 1;
    }
    i += 1;
    out.push(s);
  }
  return out;
};

// The server reads a scalar String parameter in the escaped (TSV) format: a raw backslash escapes
// the next character (a trailing one fails, code 25; "\\n" would become a newline) and a raw tab or
// newline ends the value (code 457). Checked against ClickHouse 26.8 (STATUS.md M7).
const unescape = (v: string): string => v.replaceAll(/\\(.)/gsu, (_, c: string) => ({ t: "\t", n: "\n", r: "\r", "0": "\0" })[c] ?? c);

describe("paramValue", () => {
  it("property: a string array renders as a ClickHouse array literal that reads back as the same strings", async () => {
    await fc.assert(
      fc.property(fc.array(fc.string({ unit: "grapheme" })), (xs) => {
        expect(parse(paramValue(xs))).toEqual(xs);
      }),
    );
    expect(paramValue("x")).toBe("x");
    expect(paramValue(1.5)).toBe("1.5");
    expect(paramValue([])).toBe("[]");
  });

  it("property: a string renders escaped, so the server reads back the same string", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom("a", "\\", "\t", "\n", "\r", "\0", "'", "n", "t", "ü", "🚀") }), (x) => {
        const v = paramValue(x);
        expect(v).not.toMatch(/[\t\n\r\0]/u);
        expect(unescape(v)).toBe(x);
      }),
    );
    expect(paramValue("trail\\")).toBe("trail\\\\");
    expect(paramValue("a\tb")).toBe("a\\tb");
  });
});
