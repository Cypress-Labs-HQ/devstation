/**
 * The parity harness (docs/plans/clickhouse.md M5, reused by M6-M9): one archive goes into a
 * MemoryStore and is indexed (the index backend), and into a throwaway ClickHouse through M2's
 * `rebuildFromArchive` with `session_location` filled by M3's `locateSessions` from the same locator
 * (the ClickHouse backend). A tool's two answers are then compared with the tolerances shadow mode
 * uses (read-path parity.ts).
 *
 *   const h = await ParityHarness.start();          // beforeAll
 *   const loaded = await h.load(archive);           // per fast-check run
 *   expect(loaded.diff("token_spend", await loaded.index.spend(i), await loaded.clickhouse.spend(i))).toEqual([]);
 *   await h.stop();                                 // afterAll
 *
 * A new tool's backend joins by adding its ClickHouse class to `Loaded` (and its tolerances to
 * `TOLERANCES`, its normalization to `diffAnswers`); the archive generator (archive.ts) grows with the
 * records the tool reads. M6 (`telemetry_get`) needed neither a new class (`ChQueries.get`) nor new records.
 */
import { ConfigSchema, prOutcomeKey, sessionLinksKey, type AgentTool, type BackendTool, type DevstationConfig, type Logger, type PrOutcome, type SessionLinks } from "@devstation/contracts";
import { CLICKHOUSE, DIM_TABLES, RAW_TABLES, codexPriceRows, locateSessions, rebuildFromArchive, refreshOutcomeDims, syncCodexPrices, type ChClient } from "@devstation/ingest";
import { CODEX_PRICES, ChQueries, Indexer, LONG_CONTEXT_THRESHOLD, Queries, diffAnswers, httpChReader, type ChReader, type Diff, type SessionLocator } from "@devstation/read-path";
import { MemoryStore } from "@devstation/store";
import type { Archive } from "./archive.ts";
import { startClickHouse, type ThrowawayClickHouse } from "./clickhouse.ts";

const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

class FixedClock {
  private readonly t: number;
  constructor(t: number) {
    this.t = t;
  }
  now(): Date {
    return new Date(this.t);
  }
}

/**
 * The outcome checker's objects (M9): session links and PR checks, each PR stored under the link
 * spellings that name it (`prOutcomeKey(spelling, number)`), as the checker stores them.
 */
export interface OutcomeObjects {
  sessions: readonly SessionLinks[];
  prs: readonly { spelling: string; pr: PrOutcome }[];
}

export interface Loaded {
  config: DevstationConfig;
  clock: { now(): Date };
  log: Logger;
  store: MemoryStore;
  /** The index backend over the indexed archive. */
  index: Queries;
  /** The ClickHouse backend over the rebuilt tables. */
  clickhouse: ChQueries;
  /** The writer, for views and ad hoc SELECTs. */
  writer: ChClient;
  reader: ChReader;
  /** The differences between two answers of `tool` after its normalization and under its documented tolerances (read-path parity.ts). */
  diff(tool: BackendTool, index: unknown, clickhouse: unknown): Diff[];
}

function tableLocator(table: Archive["locations"]): SessionLocator {
  return {
    locate: (tool: AgentTool, sessionId: string) => {
      const l = table[`${tool}/${sessionId}`];
      return Promise.resolve(l === undefined ? null : { ...l, source: tool === "claude-code" ? "claude-code-log" : "codex-log" });
    },
  };
}

export class ParityHarness {
  private readonly ch: ThrowawayClickHouse;
  private constructor(ch: ThrowawayClickHouse) {
    this.ch = ch;
  }

  static async start(): Promise<ParityHarness> {
    const ch = await startClickHouse("parity");
    await syncCodexPrices(ch.writer, codexPriceRows(CODEX_PRICES, LONG_CONTEXT_THRESHOLD));
    // Every load truncates, inserts and OPTIMIZEs: thousands of parts in a few minutes of shrinking. Outdated
    // parts stay loaded for old_parts_lifetime (8 min by default), which took the server to its 768 MiB cap
    // (M7's search suite, code 241). This throwaway drops them within seconds.
    for (const t of [RAW_TABLES.logs, RAW_TABLES.traces, DIM_TABLES.sessionLocation]) await ch.writer.exec(`ALTER TABLE ${t} MODIFY SETTING old_parts_lifetime = 1`);
    return new ParityHarness(ch);
  }

  get writer(): ChClient {
    return this.ch.writer;
  }

  /** Replaces both stores' contents with `archive`, as of `now`. */
  async load(archive: Archive, now: number, config: DevstationConfig = ConfigSchema.parse({ clickhouse: { enabled: true } }), outcomes: OutcomeObjects = { sessions: [], prs: [] }): Promise<Loaded> {
    const clock = new FixedClock(now);
    const store = new MemoryStore("devstation-telemetry", () => clock.now());
    for (const o of archive.objects) await store.put(o.key, o.body);
    for (const d of outcomes.sessions) await store.put(sessionLinksKey(d.tool, d.session_id), JSON.stringify(d));
    for (const { spelling, pr } of outcomes.prs) await store.put(prOutcomeKey(spelling, pr.number), JSON.stringify(pr));
    const locator = tableLocator(archive.locations);
    await new Indexer({ store, clock, log: quiet, locator }, { settleMs: 0 }).rebuild();

    const writer = this.ch.writer;
    for (const t of [RAW_TABLES.logs, RAW_TABLES.traces, DIM_TABLES.sessionLocation]) await writer.exec(`TRUNCATE TABLE ${t}`);
    const r = await rebuildFromArchive({ store, client: writer, dryRun: false, from: null, to: null, progressFile: null });
    if (r.unreadable > 0) throw new Error(`rebuild: ${r.unreadable} unreadable objects`);
    await locateSessions(writer, (tool, id) => locator.locate(tool, id), { since: null, limit: 100_000, now: clock.now() });
    // M2's dimension writer, as the daemon runs it after each checker pass (a full replace).
    await refreshOutcomeDims(writer, store, null);

    const target = { url: this.ch.url, user: CLICKHOUSE.users.writer, password: this.ch.secrets.writer_password };
    const reader = httpChReader(() => target, { timeoutMs: 10_000 });
    return {
      config,
      clock,
      log: quiet,
      store,
      index: new Queries({ store, clock, config, log: quiet }),
      clickhouse: new ChQueries({ reader, clock, config }),
      writer,
      reader,
      diff: (tool, a, b) => diffAnswers(tool, a, b),
    };
  }

  async stop(): Promise<void> {
    await this.ch.stop();
  }
}
