/**
 * `~/.devstation/config.json` (DESIGN.md "Architecture", "Defaults to confirm").
 *
 * Every field has a default, so an empty file (or no file) is a valid config.
 * `DEVSTATION_HOME` overrides the `~/.devstation` location; tests always set it.
 */
import { z } from "zod";
import { AGENT_TOOLS, DEFAULT_AGENT_PATTERNS, DEFAULT_BUCKET } from "./keys.ts";

/** Smallest allowed `mcp.response_cap_bytes`. */
export const MIN_RESPONSE_CAP_BYTES = 8 * 1024;

const port = z.number().int().min(1).max(65535);

/** Where a migrated read tool is answered from (`read_path.backend.<tool>`). */
export const READ_BACKENDS = ["index", "clickhouse", "shadow"] as const;
export const ReadBackendSchema = z.enum(READ_BACKENDS);
export type ReadBackend = z.infer<typeof ReadBackendSchema>;
/** The tools with a ClickHouse implementation (M5, M6 `telemetry_get`, M7 `telemetry_search`); later milestones add theirs. */
export const BACKEND_TOOLS = ["telemetry_list", "token_spend", "telemetry_get", "telemetry_search"] as const;
export type BackendTool = (typeof BACKEND_TOOLS)[number];

function compileRegex(s: string): RegExp | null {
  try {
    return new RegExp(s);
  } catch {
    return null;
  }
}

export const ConfigSchema = z
  .object({
    ports: z
      .object({
        otlp_http: port.default(4318),
        otlp_grpc: port.default(4317),
        daemon: port.default(4700),
        postgres: port.default(5432),
        store_console: port.default(9001),
        /** ClickHouse HTTP, published on 127.0.0.1 only when `clickhouse.enabled`; the native port never is. */
        clickhouse_http: port.default(8123),
      })
      // Strict: the store and queue ports live in their endpoints; a leftover `ports.store` must not be ignored.
      .strict()
      .prefault({}),
    store: z
      .object({
        /**
         * S3 endpoint as seen from the host. null means AWS S3 with default SDK resolution. A local
         * endpoint (localhost) means the stack runs RustFS and publishes it on this endpoint's port.
         */
        endpoint: z.url().nullable().default("http://localhost:9000"),
        bucket: z.string().min(3).default(DEFAULT_BUCKET),
        region: z.string().default("us-east-1"),
        access_key_id: z.string().default("devstation"),
        secret_access_key: z.string().default("devstation-local-secret"),
        force_path_style: z.boolean().default(true),
      })
      .prefault({}),
    /**
     * Shared local SQS endpoint (ElasticMQ). A local endpoint means the stack runs ElasticMQ and
     * publishes it on this endpoint's port. ElasticMQ ignores credentials; the SDK still needs some.
     */
    queue: z
      .object({
        endpoint: z.url().default("http://localhost:9324"),
        region: z.string().default("us-east-1"),
        access_key_id: z.string().default("local"),
        secret_access_key: z.string().default("local"),
      })
      .prefault({}),
    postgres: z
      .object({
        host: z.string().default("localhost"),
        user: z.string().default("devstation"),
        password: z.string().default("devstation"),
      })
      .prefault({}),
    collector: z
      .object({
        batch_seconds: z.number().positive().default(10),
        /**
         * `service.name` regexes, each mapped to a known agent tool; a match makes the resource
         * `agent` telemetry of that tool, keyed `agent/<tool>/`. First match wins. Another coding
         * agent's service name can only be mapped to an existing tool (see `AgentPattern`).
         */
        agent_service_patterns: z
          .array(z.object({ pattern: z.string().min(1).refine((s) => compileRegex(s) !== null, "pattern: not a valid regular expression"), tool: z.enum(AGENT_TOOLS) }).strict())
          .default(() => DEFAULT_AGENT_PATTERNS.map((p) => ({ ...p }))),
      })
      .prefault({}),
    retention: z
      .object({
        agent_days: z.number().int().positive().default(365),
        index_days: z.number().int().positive().default(365),
        app_days: z.number().int().positive().default(14),
        tombstone_days: z.number().int().positive().default(30),
      })
      .prefault({}),
    reaper: z
      .object({
        /** false = report-only mode: decide, log and notify, delete nothing. */
        enabled: z.boolean().default(false),
        idle_hours: z.number().positive().default(48),
        quiet_minutes: z.number().nonnegative().default(15),
        orphan_grace_minutes: z.number().nonnegative().default(60),
        interval_minutes: z.number().positive().default(60),
      })
      .prefault({}),
    jobs: z
      .object({
        indexer_seconds: z.number().positive().default(30),
        health_seconds: z.number().positive().default(30),
        storage_accounting_minutes: z.number().positive().default(5),
        reconcile_minutes: z.number().positive().default(5),
        template_check_minutes: z.number().positive().default(5),
        /** The outcome checker: links to PRs, PR state and CI through `gh` (STATUS.md "Outcomes"). */
        outcomes_minutes: z.number().positive().default(15),
      })
      .prefault({}),
    worktree_ports: z
      .object({
        start: port.default(41000),
        end: port.default(41999),
        block_size: z.number().int().positive().default(10),
      })
      .prefault({}),
    warnings: z
      .object({
        bucket_gb: z.number().positive().default(20),
        free_disk_gb: z.number().positive().default(10),
        indexer_lag_minutes: z.number().positive().default(5),
        reaper_stale_hours: z.number().positive().default(2),
        silent_service_minutes: z.number().positive().default(5),
      })
      .prefault({}),
    mcp: z
      .object({
        /** At least 8 KB: a compact session summary with insights must fit, twice, in one MCP result. */
        response_cap_bytes: z.number().int().min(MIN_RESPONSE_CAP_BYTES).default(50 * 1024),
        default_window_hours: z.number().positive().default(24),
        /**
         * The widest window `telemetry_search` and the app trace lookup scan. Null (the default): 7 days,
         * except an agent search whose backend in effect is `clickhouse`, which may span the agent
         * retention (`retention.agent_days`). A number applies to every search (`searchWindowDays`).
         */
        max_search_window_days: z.number().positive().nullable().default(null),
        /**
         * The `telemetry_sql` tool (docs/plans/clickhouse.md section 4), served only while
         * `clickhouse.enabled` is on too. Off: the tool is not listed and the API route refuses.
         */
        sql_enabled: z.boolean().default(true),
      })
      .prefault({}),
    /**
     * What `devstation agents setup` writes. `log_user_prompts`: prompt text in the agents' telemetry
     * (Claude Code `OTEL_LOG_USER_PROMPTS=1`, Codex `[otel] log_user_prompt = true`); off removes the
     * Claude variable and writes `log_user_prompt = false`. Takes effect when setup runs again.
     * `link_outcomes`: the Claude Code link hook (a PostToolUse hook on Bash that records commits, pushes
     * and PRs per session, STATUS.md "Outcomes"); off removes setup's own hook entry.
     */
    agents: z
      .object({
        log_user_prompts: z.boolean().default(true),
        link_outcomes: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    /**
     * Which store answers each migrated read tool (docs/plans/clickhouse.md section 3), applied live:
     * `index` (the derived index, the default), `clickhouse` (ClickHouse; falls back to the index when
     * ClickHouse fails), or `shadow` (the index answers; ClickHouse runs alongside and differences go to
     * `parity.log`). ClickHouse needs `clickhouse.enabled` too; without it every tool reads the index.
     * `telemetry_list`, `telemetry_get` and `telemetry_search` cover kind `agent` only: app telemetry is not in ClickHouse.
     */
    read_path: z
      .object({
        backend: z
          .object({
            telemetry_list: ReadBackendSchema.default("index"),
            token_spend: ReadBackendSchema.default("index"),
            telemetry_get: ReadBackendSchema.default("index"),
            telemetry_search: ReadBackendSchema.default("index"),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    /**
     * ClickHouse, the derived query store for agent telemetry (docs/plans/clickhouse.md). Off by
     * default. On: the stack runs it and `devstation up` applies its migrations. The S3 archive stays
     * the source of truth. Its passwords live in `clickhouse.json` in the state dir, never here.
     */
    clickhouse: z
      .object({
        enabled: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    /**
     * In-app toasts and macOS notification banners for new warnings. Off by default (owner
     * decision, a deviation from DESIGN.md): warnings always show on the overview.
     */
    notifications: z
      .object({
        enabled: z.boolean().default(false),
      })
      .prefault({}),
  })
  .strict();

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True when an endpoint URL names this machine, i.e. a service of the local Compose stack. */
export function isLocalEndpoint(endpoint: string): boolean {
  return LOCAL_HOSTS.has(new URL(endpoint).hostname);
}

/**
 * The port an endpoint dials. For a local endpoint this is also the port the Compose stack
 * publishes on 127.0.0.1: the endpoint is the single setting for the store and queue ports.
 */
export function endpointPort(endpoint: string): number {
  const u = new URL(endpoint);
  if (u.port !== "") return Number(u.port);
  return u.protocol === "https:" ? 443 : 80;
}

export type DevstationConfig = z.infer<typeof ConfigSchema>;
export type DevstationConfigInput = z.input<typeof ConfigSchema>;

export function defaultConfig(): DevstationConfig {
  return ConfigSchema.parse({});
}

/** The search window while `mcp.max_search_window_days` is unset, except agent searches on ClickHouse. */
export const DEFAULT_SEARCH_WINDOW_DAYS = 7;

/**
 * The widest search window in days: `mcp.max_search_window_days` when set; else the agent retention
 * for an agent search answered by ClickHouse (docs/plans/clickhouse.md section 5, "Search window
 * lifted"), else 7. The index scans raw objects, so it keeps the 7-day bound by default.
 */
export function searchWindowDays(c: Pick<DevstationConfig, "mcp" | "retention">, onClickHouse: boolean): number {
  return c.mcp.max_search_window_days ?? (onClickHouse ? c.retention.agent_days : DEFAULT_SEARCH_WINDOW_DAYS);
}

/** Layout of the state directory, relative to `DEVSTATION_HOME` (default `~/.devstation`). */
export const STATE_FILES = {
  config: "config.json",
  registry: "registry.json",
  reaperLog: "reaper.log",
  auditLog: "audit.log",
  daemonLog: "devstationd.log",
  compose: "compose/compose.yaml",
  collectorConfig: "compose/collector.yaml",
  rustfsData: "data/rustfs",
  postgresData: "data/postgres",
  collectorQueue: "data/collector-queue",
  /** ClickHouse user passwords (0600), generated when ClickHouse is first enabled. */
  clickhouseSecrets: "clickhouse.json",
  /** Progress of an interrupted `devstation clickhouse rebuild`, for its resume; removed when a run finishes. */
  clickhouseRebuild: "clickhouse-rebuild.json",
  /**
   * A replay from the archive that ClickHouse still needs (M3): written before a migration that loses
   * live rows (a rebuild's copy) or changes how rows are mapped, removed when a catch-up covered it.
   */
  clickhouseReplay: "clickhouse-replay.json",
  /** Shadow-mode differences between the index and ClickHouse answers (read_path.backend); rolls over to `.1` at 5 MB. */
  parityLog: "parity.log",
} as const;
