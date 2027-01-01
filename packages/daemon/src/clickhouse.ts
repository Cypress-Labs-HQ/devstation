/**
 * The daemon's ClickHouse dimension writers (docs/plans/clickhouse.md M2, STATUS.md "ClickHouse M2").
 * Best-effort like the rest of ClickHouse: a down server, missing passwords or a schema older than the
 * code skips the pass (warned once per cause), never fails a job.
 *
 * - Location: every `jobs.indexer_seconds` (30 s), for sessions seen in the last hour without a
 *   `session_location` row. Once an hour (and first after start) the pass covers every session
 *   without one, so sessions a rebuild brought in are located too; a session whose log is gone is
 *   then asked again, a lookup in the locator's cached listing. The first pass after start also
 *   replaces `codex_prices` from `CODEX_PRICES`.
 * - Outcomes: after each outcome-checker pass (`jobs.outcomes_minutes`), when the outcome objects'
 *   listing changed since the last refresh (checker, backfill or purge), or none was made yet.
 */
import { errorMessage, type AgentTool, type Logger, type StoreClient } from "@devstation/contracts";
import { MIGRATIONS_DIR, codexPriceRows, latestVersion, loadMigrations, locateSessions, refreshOutcomeDims, schemaVersion, syncCodexPrices, type ChClient, type CodexPriceInput } from "@devstation/ingest";

/** Sessions looked up per pass, newest first: a recent pass, and a full pass. */
export const LOCATE_LIMIT = { recent: 500, full: 100_000 } as const;
const HOUR_MS = 3_600_000;

export interface ClickHouseDimsDeps {
  /** The writer, or null while `clickhouse.json` does not exist (before the first `devstation up`). */
  client: () => ChClient | null;
  store: StoreClient;
  locate: (tool: AgentTool, sessionId: string) => Promise<{ repo: string | null; worktree: string | null; branch: string | null; source: string } | null>;
  prices: { table: Readonly<Record<string, CodexPriceInput>>; longContextThreshold: number };
  log: Logger;
  now: () => Date;
}

export type DimsPass = { skipped: string } | Record<string, unknown>;

export class ClickHouseDims {
  private readonly d: ClickHouseDimsDeps;
  private readonly required = latestVersion(loadMigrations(MIGRATIONS_DIR));
  private pricesSynced = false;
  private lastFullPass: number | null = null;
  private outcomesFingerprint: string | null = null;
  private lastSkip: string | null = null;

  constructor(d: ClickHouseDimsDeps) {
    this.d = d;
  }

  /** The writer when ClickHouse answers at this code's schema version; else why not (logged once per reason). */
  private async ready(): Promise<ChClient | { skipped: string }> {
    let reason: string;
    try {
      const client = this.d.client();
      if (client === null) reason = "no ClickHouse passwords yet (run devstation up)";
      else {
        const v = await schemaVersion(client);
        if (v === this.required) {
          if (this.lastSkip !== null) this.d.log.info("clickhouse dimensions: writing again");
          this.lastSkip = null;
          return client;
        }
        reason = `schema version ${v}, this code needs ${this.required} (run devstation up)`;
      }
    } catch (err) {
      reason = `ClickHouse not answering: ${errorMessage(err)}`;
    }
    if (reason !== this.lastSkip) this.d.log.warn("clickhouse dimensions skipped", { reason });
    this.lastSkip = reason;
    return { skipped: reason };
  }

  /** The location job: see the module comment. Never throws. */
  async locate(): Promise<DimsPass> {
    const client = await this.ready();
    if (!("exec" in client)) return client;
    try {
      const now = this.d.now();
      let prices: number | null = null;
      if (!this.pricesSynced) {
        const rows = codexPriceRows(this.d.prices.table, this.d.prices.longContextThreshold);
        await syncCodexPrices(client, rows);
        this.pricesSynced = true;
        prices = rows.length;
      }
      const full = this.lastFullPass === null || now.getTime() - this.lastFullPass >= HOUR_MS;
      const since = full ? null : new Date(now.getTime() - HOUR_MS);
      const r = await locateSessions(client, this.d.locate, { since, limit: full ? LOCATE_LIMIT.full : LOCATE_LIMIT.recent, now });
      if (full) this.lastFullPass = now.getTime();
      if (r.located > 0 || prices !== null) this.d.log.info("clickhouse session locations", { ...r, full, codex_prices: prices });
      return { ...r, full, codex_prices: prices };
    } catch (err) {
      this.d.log.warn("clickhouse session locations failed", { error: errorMessage(err) });
      return { skipped: errorMessage(err) };
    }
  }

  /** After an outcome-checker pass: see the module comment. Never throws. */
  async outcomes(): Promise<DimsPass> {
    const client = await this.ready();
    if (!("exec" in client)) return client;
    try {
      const r = await refreshOutcomeDims(client, this.d.store, this.outcomesFingerprint);
      this.outcomesFingerprint = r.fingerprint;
      if (r.refreshed) this.d.log.info("clickhouse outcome dimensions", { ...r.rows });
      return { refreshed: r.refreshed, ...r.rows };
    } catch (err) {
      this.d.log.warn("clickhouse outcome dimensions failed", { error: errorMessage(err) });
      return { skipped: errorMessage(err) };
    }
  }
}
