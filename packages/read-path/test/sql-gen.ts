/**
 * SQL-ish inputs for `telemetry_sql`'s statement check, built from fragments whose kind is known:
 * code words and punctuation, string literals and quoted identifiers, line and (nested) block
 * comments, semicolons. The ground truth (the code tokens) comes from the construction, not from a
 * lexer, so strings and comments that look like SQL test the check instead of repeating it.
 * Shared by the unit test and the int test (which asks ClickHouse itself how it parses them), with
 * `migrationCatalog`, the schema doc's catalog as the migration files declare it.
 */
import fs from "node:fs";
import path from "node:path";
import * as fc from "fast-check";
import { SQL_FORBIDDEN, SQL_VERBS, type CatalogColumn, type CatalogTable } from "../src/sql.ts";

export type Fragment =
  | { kind: "word"; text: string }
  | { kind: "punct"; text: string }
  | { kind: "semicolon" }
  | { kind: "string"; quote: "'" | '"' | "`"; body: string; escape: "double" | "backslash" }
  | { kind: "line"; marker: "--" | "#"; body: string }
  | { kind: "block"; body: string; nested: string | null };

const NEUTRAL = ["count", "a", "b", "otel", "v_requests", "FROM", "WHERE", "AS", "AND", "number", "tool", "LIMIT", "1", "2", "TABLES", "AST"];
/** Text that looks like SQL, for the inside of strings and comments (no newline: a line comment would end). */
const INSIDE = fc.array(
  fc.constantFrom(...SQL_FORBIDDEN, ...SQL_VERBS, ...NEUTRAL, " ", ";", "'", '"', "`", "\\", "--", "#", "/", "*", "$$", "(", ")", "."),
  { maxLength: 8 },
).map((parts) => parts.join(""));

const word = fc.tuple(fc.constantFrom(...SQL_VERBS, ...SQL_FORBIDDEN, ...NEUTRAL), fc.boolean()).map(([text, lower]): Fragment => ({ kind: "word", text: lower ? text.toLowerCase() : text }));
const punct = fc.constantFrom("(", ")", ",", "=", "*", ".").map((text): Fragment => ({ kind: "punct", text }));

export const fragmentArb: fc.Arbitrary<Fragment> = fc.oneof(
  { weight: 6, arbitrary: word },
  { weight: 2, arbitrary: punct },
  { weight: 1, arbitrary: fc.constant<Fragment>({ kind: "semicolon" }) },
  {
    weight: 2,
    arbitrary: fc.record({ quote: fc.constantFrom<"'" | '"' | "`">("'", '"', "`"), body: INSIDE, escape: fc.constantFrom<"double" | "backslash">("double", "backslash") }).map((r): Fragment => ({ kind: "string", ...r })),
  },
  { weight: 1, arbitrary: fc.record({ marker: fc.constantFrom<"--" | "#">("--", "#"), body: INSIDE }).map((r): Fragment => ({ kind: "line", ...r })) },
  {
    weight: 1,
    arbitrary: fc.record({ body: INSIDE, nested: fc.option(INSIDE, { nil: null }) }).map((r): Fragment => ({ kind: "block", ...r })),
  },
);

const w = (text: string): Fragment => ({ kind: "word", text });
const comma: Fragment = { kind: "punct", text: "," };
const commentArb: fc.Arbitrary<Fragment[]> = fc.array(
  fc.oneof(
    fc.record({ marker: fc.constantFrom<"--" | "#">("--", "#"), body: INSIDE }).map((r): Fragment => ({ kind: "line", ...r })),
    fc.record({ body: INSIDE, nested: fc.option(INSIDE, { nil: null }) }).map((r): Fragment => ({ kind: "block", ...r })),
  ),
  { maxLength: 2 },
);
const itemArb: fc.Arbitrary<Fragment[]> = fc.tuple(
  commentArb,
  fc.oneof(
    fc.record({ body: INSIDE, escape: fc.constantFrom<"double" | "backslash">("double", "backslash") }).map((r): Fragment => ({ kind: "string", quote: "'", ...r })),
    fc.constantFrom("1", "number", "count()").map(w),
  ),
  commentArb,
).map(([before, item, after]) => [...before, item, ...after]);

/**
 * Well-formed read statements (`SELECT` items, optionally under EXPLAIN, optionally FROM
 * `system.one`, a trailing `;`) whose strings and comments hold SQL-looking text: random fragments
 * are rarely valid SQL, so these make the ClickHouse parse oracle see real statements.
 */
export const wellFormedArb: fc.Arbitrary<Fragment[]> = fc
  .tuple(
    fc.constantFrom<Fragment[]>([w("SELECT")], [w("EXPLAIN"), w("SELECT")], [w("EXPLAIN"), w("AST"), w("SELECT")], [w("explain"), w("syntax"), w("select")]),
    fc.array(itemArb, { minLength: 1, maxLength: 3 }),
    fc.boolean(),
    fc.boolean(),
  )
  .map(([verb, items, from, semi]) => [
    ...verb,
    ...items.flatMap((it, i) => (i === 0 ? it : [comma, ...it])),
    ...(from ? [w("FROM"), w("system"), { kind: "punct", text: "." } satisfies Fragment, w("one")] : []),
    ...(semi ? [{ kind: "semicolon" } satisfies Fragment] : []),
  ]);

/** A block comment body that cannot close or open a comment by accident. */
const safeComment = (s: string): string => s.replaceAll("*/", "* /").replaceAll("/*", "/ *").replace(/[/*]$/, "$& ").replace(/^[/*]/, " $&");

export function render(f: Fragment): string {
  switch (f.kind) {
    case "word":
    case "punct":
      return f.text;
    case "semicolon":
      return ";";
    case "string": {
      const body = f.body.replaceAll("\\", "\\\\");
      const escaped = f.escape === "double" ? body.replaceAll(f.quote, f.quote + f.quote) : body.replaceAll(f.quote, `\\${f.quote}`);
      return `${f.quote}${escaped}${f.quote}`;
    }
    case "line":
      return `${f.marker}${f.body}\n`;
    case "block": {
      const inner = f.nested === null ? "" : ` /* ${safeComment(f.nested)} */ `;
      return `/* ${safeComment(f.body)}${inner} */`;
    }
  }
}

export const renderAll = (frags: readonly Fragment[]): string => frags.map(render).join(" ");

type CodeToken = { kind: "word"; text: string } | { kind: "punct"; text: string } | { kind: "semicolon" } | { kind: "literal" };

/** What the check must decide for these fragments, from their kinds alone. Comments are not code; literals are. */
export function expectedOk(frags: readonly Fragment[]): boolean {
  const code: CodeToken[] = frags.flatMap((f): CodeToken[] => {
    if (f.kind === "line" || f.kind === "block") return [];
    if (f.kind === "string") return [{ kind: "literal" }];
    return [f];
  });
  const lead = code.findIndex((t) => !(t.kind === "punct" && t.text === "("));
  const first = code[lead];
  if (first?.kind !== "word" || !SQL_VERBS.includes(first.text.toUpperCase())) return false;
  const semis = code.flatMap((t, i) => (t.kind === "semicolon" ? [i] : []));
  if (semis.some((i) => i !== code.length - 1)) return false;
  const isDot = (t: CodeToken | undefined): boolean => t?.kind === "punct" && t.text === ".";
  return !code.some((t, i) => {
    if (t.kind !== "word" || !SQL_FORBIDDEN.includes(t.text.toUpperCase())) return false;
    const next = code[i + 1];
    const prev = code[i - 1];
    const called = next?.kind === "punct" && next.text === "(";
    const showCreate = t.text.toUpperCase() === "CREATE" && prev?.kind === "word" && prev.text.toUpperCase() === "SHOW";
    return !called && !showCreate && !isDot(next) && !isDot(prev);
  });
}

/**
 * The catalog the migrations declare, in the shape of the doc's system.tables / system.columns
 * queries: every table's and view's comment, and the columns of views and dimension tables (file
 * order = position). The int test checks this against the real server's catalog.
 */
const unquote = (s: string): string => s.replaceAll("''", "'");

export function migrationCatalog(dir: string): { tables: CatalogTable[]; columns: CatalogColumn[] } {
  const tables = new Map<string, CatalogTable>();
  const columns = new Map<string, CatalogColumn[]>();
  for (const f of fs.readdirSync(dir).filter((n) => /^\d{3}_[a-z0-9_]+\.sql$/.test(n)).toSorted()) {
    const sql = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS otel\.(\w+)\s*\(([\s\S]*?)\n\)\s*\nENGINE = (\w+)/g)) {
      const [, name = "", cols = "", engine = ""] = m;
      tables.set(name, { name, engine, comment: tables.get(name)?.comment ?? "" });
      columns.set(
        name,
        [...cols.matchAll(/^\s+`([\w.]+)` (\S+(?:\([^)]*\)+)?)/gm)].map(([, c = "", type = ""]) => ({ table: name, name: c, type, comment: "" })),
      );
    }
    for (const m of sql.matchAll(/ALTER TABLE otel\.(\w+) MODIFY COMMENT '((?:[^']|'')*)'/g)) {
      const [, name = "", comment = ""] = m;
      const t = tables.get(name);
      if (t !== undefined) tables.set(name, { ...t, comment: unquote(comment) });
    }
    for (const m of sql.matchAll(/CREATE OR REPLACE VIEW otel\.(\w+)\s*\(([\s\S]*?)\n\) AS\n[\s\S]*?\nCOMMENT '((?:[^']|'')*)';/g)) {
      const [, name = "", cols = "", comment = ""] = m;
      tables.set(name, { name, engine: "View", comment: unquote(comment) });
      columns.set(
        name,
        [...cols.matchAll(/^\s+`(\w+)` (.+?) COMMENT '((?:[^']|'')*)',?$/gm)].map(([, c = "", type = "", cm = ""]) => ({ table: name, name: c, type, comment: unquote(cm) })),
      );
    }
  }
  tables.set("schema_migrations", { name: "schema_migrations", engine: "MergeTree", comment: "" });
  return { tables: [...tables.values()].toSorted((a, b) => a.name.localeCompare(b.name)), columns: [...columns.values()].flat() };
}

