/**
 * Read backends (docs/plans/clickhouse.md section 3): what the read path reports about
 * `read_path.backend.<tool>` and shadow mode, for `doctor`.
 */
import type { BackendTool, ReadBackend } from "./config.ts";

export interface Timing {
  n: number;
  p50_ms: number | null;
  max_ms: number | null;
}

export interface ToolParity {
  tool: BackendTool;
  /** The backend in effect (`index` while clickhouse.enabled is off). */
  backend: ReadBackend;
  configured: ReadBackend;
  compared: number;
  equal: number;
  /** Differences on settled data: each is in parity.log. */
  differed: number;
  /** Differences explained by records newer than SETTLE_MS (also logged). */
  unsettled: number;
  /** ClickHouse errors and timeouts (shadow), swallowed. */
  failed: number;
  timed_out: number;
  skipped_busy: number;
  skipped_unhealthy: number;
  /**
   * Calls continuing a cursor only one backend can read (telemetry_get timeline and raw, telemetry_search):
   * answered by the backend that issued the cursor, whatever the flag, and not compared in shadow mode.
   */
  skipped_cursor: number;
  /**
   * telemetry_search: first pages not compared because more pages follow (the two backends cut pages
   * differently; the parity harness compares whole answers).
   */
  skipped_paged: number;
  /** Backend `clickhouse`: answers the index gave instead. */
  fallbacks: number;
  last_differed_at: string | null;
  /** Paths of the last settled difference (array indexes dropped), at most 5. */
  last_differed_paths: string[];
  last_error: string | null;
  index: Timing;
  clickhouse: Timing;
}

export interface ParityStatus {
  clickhouse_enabled: boolean;
  parity_log: string | null;
  tools: ToolParity[];
}

