/**
 * Classifies a Bash command by intent, so the index can say where Bash time goes without keeping
 * command text (paths and personal data stay out of the index and MCP results).
 *
 * Setup prefixes (`cd X &&`, `export A=b &&`, `source … &&`, `nvm use … &&`, also with `;`) are
 * stripped first and never decide the class. The rest is scanned whole (compound commands are
 * common) against the classes in priority order; the first that matches wins.
 */

/** Every class, in priority order; `(unrecorded)` is a blank command (or a record without one). */
export const BASH_CLASSES = [
  "ci-watch",
  "sleep-poll",
  "e2e",
  "full-gate",
  "test-targeted",
  "install",
  "build",
  "lint-format",
  "git-commit-push",
  "git-sync",
  "docker",
  "http",
  "script",
  "read-search",
  "other",
  "(unrecorded)",
] as const;
export type BashClass = (typeof BASH_CLASSES)[number];

export const UNRECORDED: BashClass = "(unrecorded)";

/**
 * Pattern sources, shared by the TypeScript rules and their ClickHouse port (`bashClassSql`, the
 * `bash_class` column of `v_tool_calls`), so the two cannot drift apart.
 */
const SRC = {
  /** A leading setup step up to its `&&` or `;`. */
  prefix: String.raw`(?:cd|export|source|nvm\s+use)(?:\s[^&;|]*)?(?:&&|;)`,
  /** What may sit on either side of a whole command word. */
  boundary: String.raw`\s;&|(){}'"\x60`,
  ciWatch: String.raw`gh\s+run\s+(?:watch|list|view)|gh\s+pr\s+checks`,
  sleep: String.raw`sleep\s+(\d+(?:\.\d+)?)([smhd]?)`,
  loop: String.raw`(?:^|[;&|({\n'"]|\bdo\s|\bthen\s|\belse\s)\s*(?:until|while)\s`,
  playwright: "playwright",
  e2eScript: String.raw`test:e2e`,
  e2eScriptEnd: String.raw`\w:-`,
  fullGate: String.raw`(?:pnpm|npm)\s+(?:run\s+)?(?:check|lint|typecheck|test)`,
  vitest: "vitest",
  install: String.raw`npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)`,
  build: String.raw`(?:pnpm|npm)\s+(?:run\s+)?build|vite\s+build|tsc`,
  lint: "eslint|prettier|oxlint",
  git: String.raw`git(?:\s+-[Cc]\s+\S+)*\s+`,
  gitCommit: "commit|push",
  gitSync: "fetch|pull|rebase|merge|worktree",
  docker: "docker(?:-compose)?|colima",
  http: "curl|wget",
  script: String.raw`python3?|node\s+(?:-e|--eval)|tsx`,
} as const;

const PREFIX = new RegExp(`^${SRC.prefix}`);

/** A whole command word: not part of a longer word, path or file name. */
const START = `(?<![^${SRC.boundary}])`;
const END = `(?![^${SRC.boundary}])`;
const word = (body: string): RegExp => new RegExp(`${START}(?:${body})${END}`);
const gitSub = (subs: string): RegExp => word(`${SRC.git}(?:${subs})`);

/** `sleep N` (seconds, or with an s/m/h/d suffix) of at least 5 s. */
function longSleep(s: string): boolean {
  const unit: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };
  for (const m of s.matchAll(new RegExp(`${START}${SRC.sleep}${END}`, "g"))) {
    if (Number(m[1]) * (unit[m[2] ?? ""] ?? 1) >= 5) return true;
  }
  return false;
}

const LOOP = new RegExp(SRC.loop);
const READERS = ["cat", "sed", "grep", "rg", "ls", "find", "head", "tail", "wc"] as const;
const READER_SET: ReadonlySet<string> = new Set(READERS);

const RULES: readonly (readonly [BashClass, (s: string) => boolean])[] = [
  ["ci-watch", (s) => word(SRC.ciWatch).test(s)],
  ["sleep-poll", (s) => longSleep(s) || LOOP.test(s)],
  ["e2e", (s) => word(SRC.playwright).test(s) || new RegExp(`${SRC.e2eScript}(?![${SRC.e2eScriptEnd}])`).test(s)],
  ["full-gate", (s) => word(SRC.fullGate).test(s)],
  ["test-targeted", (s) => word(SRC.vitest).test(s)],
  ["install", (s) => word(SRC.install).test(s)],
  ["build", (s) => word(SRC.build).test(s)],
  ["lint-format", (s) => word(SRC.lint).test(s)],
  ["git-commit-push", (s) => gitSub(SRC.gitCommit).test(s)],
  ["git-sync", (s) => gitSub(SRC.gitSync).test(s)],
  ["docker", (s) => word(SRC.docker).test(s)],
  ["http", (s) => word(SRC.http).test(s)],
  ["script", (s) => word(SRC.script).test(s)],
  ["read-search", (s) => READER_SET.has(s.split(/\s/, 1)[0] ?? "")],
];

/** The command without its leading setup steps. */
export function stripSetup(command: string): string {
  let s = command.trimStart();
  for (let m = PREFIX.exec(s); m !== null; m = PREFIX.exec(s)) s = s.slice(m[0].length).trimStart();
  return s;
}

/** The command's class (see BASH_CLASSES); `(unrecorded)` for a blank command. */
export function bashCommandClass(command: string): BashClass {
  if (command.trim() === "") return UNRECORDED;
  const s = stripSetup(command);
  return RULES.find(([, test]) => test(s))?.[0] ?? "other";
}

// ---------------------------------------------------------------- ClickHouse port

/**
 * JavaScript's `\s` (ECMAScript WhiteSpace and LineTerminator) as an RE2 class body: RE2's own `\s`
 * is ASCII only and lacks `\v`.
 */
export const JS_SPACE = String.raw`\t\n\v\f\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}`;

/** A pattern source in RE2 terms: `\s` and `\S` as JavaScript means them. */
const re2 = (src: string): string => src.replaceAll(String.raw`\s`, `[${JS_SPACE}]`).replaceAll(String.raw`\S`, `[^${JS_SPACE}]`);

/** A ClickHouse string literal. */
const lit = (s: string): string => `'${s.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

/**
 * `bashCommandClass` as a ClickHouse expression over the String expression `cmd`. RE2 has no
 * lookaround: a whole word is `(?:^|[boundary])word(?:$|[boundary])`, which consumes the boundary
 * characters; for the repeated `sleep N` scan every boundary character is doubled first, so two
 * adjacent matches each still find one. An int test checks it against this module on generated commands.
 */
export function bashClassSql(cmd: string): string {
  const b = SRC.boundary.replace(String.raw`\s`, JS_SPACE);
  const w = (body: string) => (s: string): string => `match(${s}, ${lit(`(?:^|[${b}])(?:${re2(body)})(?:$|[${b}])`)})`;
  const sleeps = (s: string): string => `extractAllGroups(replaceRegexpAll(${s}, ${lit(`([${b}])`)}, ${lit(String.raw`\1\1`)}), ${lit(`(?:^|[${b}])${re2(SRC.sleep)}(?:$|[${b}])`)})`;
  const units = "multiIf(x[2] = 'm', 60, x[2] = 'h', 3600, x[2] = 'd', 86400, 1)";
  const tests: Record<Exclude<BashClass, "other" | "(unrecorded)">, (s: string) => string> = {
    "ci-watch": w(SRC.ciWatch),
    "sleep-poll": (s) => `arrayExists(x -> toFloat64(x[1]) * ${units} >= 5, ${sleeps(s)}) OR match(${s}, ${lit(re2(SRC.loop))})`,
    e2e: (s) => `${w(SRC.playwright)(s)} OR match(${s}, ${lit(`${SRC.e2eScript}(?:$|[^${SRC.e2eScriptEnd}])`)})`,
    "full-gate": w(SRC.fullGate),
    "test-targeted": w(SRC.vitest),
    install: w(SRC.install),
    build: w(SRC.build),
    "lint-format": w(SRC.lint),
    "git-commit-push": w(`${SRC.git}(?:${SRC.gitCommit})`),
    "git-sync": w(`${SRC.git}(?:${SRC.gitSync})`),
    docker: w(SRC.docker),
    http: w(SRC.http),
    script: w(SRC.script),
    "read-search": (s) => `extract(${s}, ${lit(`^[^${JS_SPACE}]*`)}) IN (${READERS.map(lit).join(", ")})`,
  };
  const order = BASH_CLASSES.filter((c): c is keyof typeof tests => c in tests);
  // The stripped command is computed once, aliased at its first use (a ClickHouse alias is query-wide).
  const alias = "bash_cmd_stripped";
  const stripped = `(replaceRegexpOne(${cmd}, ${lit(`^[${JS_SPACE}]*(?:${re2(SRC.prefix)}[${JS_SPACE}]*)*`)}, '') AS ${alias})`;
  const arms = order.map((c, i) => `${tests[c](i === 0 ? stripped : alias)}, ${lit(c)}`);
  return `if(match(${cmd}, ${lit(`^[${JS_SPACE}]*$`)}), ${lit(UNRECORDED)}, multiIf(${arms.join(", ")}, 'other'))`;
}
