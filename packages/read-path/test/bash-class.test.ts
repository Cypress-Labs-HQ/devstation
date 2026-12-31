/**
 * The Bash command classifier: one class per command, by intent, first match wins in a fixed
 * priority; setup prefixes (`cd X &&`, `export A=b &&`, `source … && nvm use … &&`) never decide it.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { BASH_CLASSES, bashCommandClass } from "../src/bash-class.ts";

const EXAMPLES: Record<string, readonly string[]> = {
  "ci-watch": ["gh run watch 123 --exit-status", "gh run list --branch feat/x --limit 1", "gh run view 99 --log-failed", "gh pr checks 12 --watch", "for i in 1 2 3; do gh run list --limit 1; sleep 5; done"],
  "sleep-poll": ["sleep 30", "sleep 5 && curl -s localhost:3000/health", "until curl -sf localhost:9000; do sleep 1; done", "while true; do ls; sleep 2; done", "sleep 2m"],
  e2e: ["pnpm exec playwright test", "npx playwright test e2e/login.spec.ts", "pnpm test:e2e", "npm run test:e2e -- --headed"],
  "full-gate": ["npm run check", "pnpm run lint", "npm run typecheck", "pnpm test", "npm test", "pnpm typecheck 2>&1 | tail -40", "pnpm lint && pnpm typecheck && pnpm test"],
  "test-targeted": ["pnpm vitest run packages/read-path/test/bash-class.test.ts", "npx vitest run x.test.ts 2>&1 | tail -40", "vitest --run"],
  install: ["npm ci", "npm install", "npm i -D zod", "pnpm install --frozen-lockfile --offline", "pnpm i"],
  build: ["npm run build", "pnpm build", "pnpm run build", "vite build", "tsc -p tsconfig.json --noEmit", "npx tsc --noEmit"],
  "lint-format": ["npx eslint .", "prettier --write src", "oxlint src"],
  "git-commit-push": ['git commit -m "wip"', "git push -u origin feat/x", "git -C /tmp/repo commit -am x", "git add -A && git commit -m x && git push"],
  "git-sync": ["git fetch origin", "git pull --rebase", "git rebase main", "git merge --ff-only feat/x", "git worktree add ../x -b y", "git -C ../repo fetch"],
  docker: ["docker ps", "docker compose up -d", "docker-compose logs", "colima start"],
  http: ["curl -s localhost:3000/health", "wget https://example.com/x"],
  script: ["python3 -c 'print(1)'", "python script.py", "node -e 'console.log(1)'", "tsx scripts/gen.ts"],
  "read-search": ["cat package.json", "sed -n 1,40p src/a.ts", "grep -rn foo src", "rg needle src", "ls -la", "find . -name '*.ts'", "head -5 a", "tail -40 log", "wc -l src/*.ts", "cat vitest.config.ts"],
  other: ["echo hi", "git status", "git diff --stat main", "mkdir -p x", "cd packages", "pnpm schemas --check", "while_loop_script.sh", "echo sleep 1"],
};

const PREFIXES = ["cd /Users/x/project && ", "export A=b && ", "source ~/.nvm/nvm.sh && nvm use 22 && "];

describe("bashCommandClass", () => {
  for (const [cls, commands] of Object.entries(EXAMPLES)) {
    it(`classifies ${cls}`, () => {
      for (const c of commands) expect([c, bashCommandClass(c)]).toEqual([c, cls]);
    });
  }

  it("lists every class exactly once, in priority order", () => {
    expect(BASH_CLASSES).toEqual([...Object.keys(EXAMPLES), "(unrecorded)"]);
  });

  it("a blank command is (unrecorded)", () => {
    expect(bashCommandClass("")).toBe("(unrecorded)");
    expect(bashCommandClass("   ")).toBe("(unrecorded)");
  });

  it("the first match wins: higher-priority intents beat later ones in a compound command", () => {
    expect(bashCommandClass("pnpm install && pnpm test")).toBe("full-gate");
    expect(bashCommandClass("git push && gh run watch")).toBe("ci-watch");
    expect(bashCommandClass("pnpm build && npx vitest run")).toBe("test-targeted");
    expect(bashCommandClass("sleep 1 && curl -s x")).toBe("http");
    expect(bashCommandClass("sleep 1 && cat x")).toBe("other");
    expect(bashCommandClass("sleep 4")).toBe("other");
  });

  it("setup prefixes do not decide the class, even when their arguments name a tool", () => {
    expect(bashCommandClass("cd ../vitest && ls")).toBe("read-search");
    expect(bashCommandClass("export NODE_OPTIONS=--tsc && git status")).toBe("other");
    expect(bashCommandClass("cd /x; cat y")).toBe("read-search");
  });

  const realistic = fc.constantFrom(...Object.values(EXAMPLES).flat());
  const anyCommand = fc.oneof(realistic, fc.string({ minLength: 1, maxLength: 60 }).filter((s) => s.trim() !== ""));

  it("property: the result is always one of the listed classes", async () => {
    await fc.assert(
      fc.property(fc.oneof(anyCommand, fc.string()), (c) => {
        expect(BASH_CLASSES).toContain(bashCommandClass(c));
      }),
    );
  });

  it("property: prefixing cd <path> &&, export A=b && or source ~/.nvm/nvm.sh && nvm use 22 && never changes the class", async () => {
    const path = fc.stringMatching(/^[A-Za-z0-9._~/-]{1,40}$/);
    const prefix = fc.oneof(
      path.map((p) => `cd ${p} && `),
      fc.constantFrom(...PREFIXES),
    );
    await fc.assert(
      fc.property(fc.array(prefix, { minLength: 1, maxLength: 3 }), anyCommand, (ps, c) => {
        expect(bashCommandClass(`${ps.join("")}${c}`)).toBe(bashCommandClass(c));
      }),
      { numRuns: 500 },
    );
  });

  it("property: classification is deterministic", async () => {
    await fc.assert(
      fc.property(anyCommand, (c) => {
        expect(bashCommandClass(c)).toBe(bashCommandClass(c));
      }),
    );
  });
});
