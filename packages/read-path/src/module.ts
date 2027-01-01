/** `createReadPathModule`: the read path track's implementation of the `ReadPathModule` contract. */
import path from "node:path";
import {
  OutcomesBackfillInputSchema,
  STATE_FILES,
  SessionLinksSchema,
  StorageSnapshotSchema,
  sessionLinksKey,
  storageSnapshotKey,
  type ModuleDeps,
  type OutcomeCheckResult,
  type ReadPathModule,
} from "@devstation/contracts";
import { runGitSync } from "@devstation/contracts/link-hook";
import { worktreeActivity } from "./activity.ts";
import { Indexer, type IndexerOptions } from "./indexer.ts";
import { agentLogRoots, toolCallFolders, type SessionLocator } from "./locate.ts";
import { registeredWorktrees, scanBackfill, writeBackfill } from "./outcome-backfill.ts";
import { OutcomeChecker, noRun, type Run } from "./outcome-checker.ts";
import { createMcpHttpHandler } from "./mcp.ts";
import { ReadBackends, SERVE_TIMEOUT_MS } from "./backends.ts";
import { httpChReader, type ChReadTarget } from "./ch-read.ts";
import { ChQueries } from "./ch-queries.ts";
import { Queries } from "./queries.ts";
import { SqlTool, type SqlTarget } from "./sql.ts";
import { StorageAccountant } from "./storage.ts";
import { getJson } from "./store-json.ts";

export interface ReadPathOptions {
  indexer?: Partial<IndexerOptions>;
  /**
   * Finds session locations in the agents' own logs. None (the default here): locations come from
   * OTel tags only. The daemon passes `logLocator` over the real home (`homeLocator`).
   */
  locator?: SessionLocator | null;
  /**
   * Outcomes (STATUS.md "Outcomes"). `run` runs `gh` for the checker (default: none, so tests never reach
   * GitHub; the daemon passes the real runner). `home`: where the backfill reads the agents' logs for the
   * folder each call ran in (default none). `git`: how the backfill reads checkouts (default real git).
   */
  outcomes?: { run?: Run; home?: string | null; git?: (dir: string, args: readonly string[]) => string | null };
  /**
   * `telemetry_sql`: agent_ro's endpoint and password (the daemon reads `clickhouse.json`). None
   * (the default): no target, so a call says to run devstation up.
   */
  sql?: { target: () => SqlTarget | null; fetch?: typeof fetch };
  /**
   * The ClickHouse read backends (`read_path.backend`): the writer's endpoint and password, used with
   * `readonly=1` (ch-read.ts). None (the default): every tool reads the index.
   */
  clickhouse?: { target: () => ChReadTarget | null; fetch?: typeof fetch };
}

export interface ReadPath extends ReadPathModule {
  /** The query layer, for the stdio entry point and tests. */
  readonly queries: Queries;
}

export function createReadPathModule(deps: ModuleDeps, opts: ReadPathOptions = {}): ReadPath {
  const { store, clock, log, config } = deps;
  const indexer = new Indexer({ store, clock, log, locator: opts.locator ?? null }, opts.indexer);
  const router = new ReadBackends({ config, log, available: opts.clickhouse !== undefined, parityLog: path.join(deps.stateDir, STATE_FILES.parityLog) });
  const reader = httpChReader(opts.clickhouse?.target ?? (() => null), { timeoutMs: SERVE_TIMEOUT_MS, ...(opts.clickhouse?.fetch === undefined ? {} : { fetch: opts.clickhouse.fetch }) });
  const queries = new Queries({ store, clock, config, log, backends: { router, clickhouse: new ChQueries({ reader, clock, config }) } });
  const storage = new StorageAccountant({ store, clock, config });
  const sql = new SqlTool({ config, log, target: opts.sql?.target ?? (() => null), ...(opts.sql?.fetch === undefined ? {} : { fetch: opts.sql.fetch }) });
  const checker = new OutcomeChecker({ store, clock, log, stateDir: deps.stateDir, run: opts.outcomes?.run ?? noRun });
  // The job and a backfill can ask for a pass at once: one at a time.
  let checking: Promise<OutcomeCheckResult> = Promise.resolve({ link_events: 0, sessions_written: 0, prs_refreshed: 0, prs_final: 0, gh_available: true, gh_errors: 0 });
  const checkOutcomes = (): Promise<OutcomeCheckResult> => {
    const next = checking.catch(() => null).then(() => checker.check());
    checking = next;
    return next;
  };

  return {
    queries,
    list: (input) => queries.list(input),
    get: (input) => queries.get(input),
    search: (input) => queries.search(input),
    spend: (input) => queries.spend(input),
    insights: (input) => queries.insights(input),
    outcomes: (input) => queries.outcomes(input),
    sql: (input) => sql.call(input, config.mcp.response_cap_bytes),
    parity: () => router.status(),
    checkOutcomes,

    async backfillOutcomes(raw) {
      const { dry_run } = OutcomesBackfillInputSchema.parse(raw);
      const home = opts.outcomes?.home ?? null;
      const scan = await scanBackfill({
        store,
        git: opts.outcomes?.git ?? runGitSync,
        cwdOf: home === null ? () => Promise.resolve(null) : toolCallFolders(agentLogRoots(home)),
        worktrees: () => registeredWorktrees(deps.stateDir),
        home: home ?? undefined,
      });
      if (dry_run) return { dry_run, ...scan.report, linked_to_pr: null, sessions_linked_to_pr: null, check: null };
      writeBackfill(deps.stateDir, scan.events);
      const check = await checkOutcomes();
      let linked = 0;
      let sessionsLinked = 0;
      for (const k of new Set(scan.events.map((e) => `${e.tool}\0${e.session_id}`))) {
        const [tool, id] = k.split("\0") as ["claude-code" | "codex", string];
        const doc = await getJson(store, sessionLinksKey(tool, id), SessionLinksSchema).catch(() => null);
        const n = doc?.links.filter((l) => l.method === "backfill" && l.pr !== null).length ?? 0;
        linked += n;
        if (n > 0) sessionsLinked++;
      }
      log.info("outcomes backfill", { events: scan.report.events, linked_to_pr: linked });
      return { dry_run, ...scan.report, linked_to_pr: linked, sessions_linked_to_pr: sessionsLinked, check };
    },

    async indexOnce() {
      const res = await indexer.indexOnce();
      if (res.objects_read > 0) deps.emit({ type: "overview.updated", at: clock.now().toISOString() });
      return res;
    },

    rebuildIndex: () => indexer.rebuild(),

    accountStorage: (o) => storage.account(o),
    storage: () => storage.panel(),

    async activity(worktrees) {
      const out = [];
      for (const wt of worktrees) {
        out.push(
          await worktreeActivity(
            {
              store,
              clock,
              log,
              storage,
              recentSessions: () => indexer.recentSessions(),
              snapshotBytes: async (w) => {
                const snap = await getJson(store, storageSnapshotKey(clock.now()), StorageSnapshotSchema).catch(() => null);
                return snap?.app.by_worktree[w]?.bytes ?? null;
              },
            },
            wt,
          ),
        );
      }
      return out;
    },

    async indexerLag() {
      const cp = await indexer.checkpoint();
      if (cp === null) return { checkpoint_at: null, lag_seconds: null };
      return { checkpoint_at: cp.updated_at, lag_seconds: Math.max(0, (clock.now().getTime() - Date.parse(cp.updated_at)) / 1000) };
    },

    mcpHandler: () => createMcpHttpHandler(queries, () => config.mcp.response_cap_bytes, log, sql),
  };
}
