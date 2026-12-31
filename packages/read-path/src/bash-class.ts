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

/** A leading setup step up to its `&&` or `;`. */
const PREFIX = /^(?:cd|export|source|nvm\s+use)(?:\s[^&;|]*)?(?:&&|;)/;

/** A whole command word: not part of a longer word, path or file name. */
const START = String.raw`(?<![^\s;&|(){}'"\x60])`;
const END = String.raw`(?![^\s;&|(){}'"\x60])`;
const word = (body: string): RegExp => new RegExp(`${START}(?:${body})${END}`);
const gitSub = (subs: string): RegExp => word(String.raw`git(?:\s+-[Cc]\s+\S+)*\s+(?:${subs})`);

/** `sleep N` (seconds, or with an s/m/h/d suffix) of at least 5 s. */
function longSleep(s: string): boolean {
  const unit: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };
  for (const m of s.matchAll(new RegExp(`${START}sleep\\s+(\\d+(?:\\.\\d+)?)([smhd]?)${END}`, "g"))) {
    if (Number(m[1]) * (unit[m[2] ?? ""] ?? 1) >= 5) return true;
  }
  return false;
}

const LOOP = /(?:^|[;&|({\n'"]|\bdo\s|\bthen\s|\belse\s)\s*(?:until|while)\s/;
const READERS = new Set(["cat", "sed", "grep", "rg", "ls", "find", "head", "tail", "wc"]);

const RULES: readonly (readonly [BashClass, (s: string) => boolean])[] = [
  ["ci-watch", (s) => word(String.raw`gh\s+run\s+(?:watch|list|view)|gh\s+pr\s+checks`).test(s)],
  ["sleep-poll", (s) => longSleep(s) || LOOP.test(s)],
  ["e2e", (s) => word("playwright").test(s) || /test:e2e(?![\w:-])/.test(s)],
  ["full-gate", (s) => word(String.raw`(?:pnpm|npm)\s+(?:run\s+)?(?:check|lint|typecheck|test)`).test(s)],
  ["test-targeted", (s) => word("vitest").test(s)],
  ["install", (s) => word(String.raw`npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)`).test(s)],
  ["build", (s) => word(String.raw`(?:pnpm|npm)\s+(?:run\s+)?build|vite\s+build|tsc`).test(s)],
  ["lint-format", (s) => word("eslint|prettier|oxlint").test(s)],
  ["git-commit-push", (s) => gitSub("commit|push").test(s)],
  ["git-sync", (s) => gitSub("fetch|pull|rebase|merge|worktree").test(s)],
  ["docker", (s) => word("docker(?:-compose)?|colima").test(s)],
  ["http", (s) => word("curl|wget").test(s)],
  ["script", (s) => word(String.raw`python3?|node\s+(?:-e|--eval)|tsx`).test(s)],
  ["read-search", (s) => READERS.has(s.split(/\s/, 1)[0] ?? "")],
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
