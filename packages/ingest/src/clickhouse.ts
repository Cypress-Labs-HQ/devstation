/**
 * ClickHouse, the derived query store for agent telemetry (docs/plans/clickhouse.md, M1): its
 * server and users config for the Compose stack, the generated passwords, and a minimal client over
 * ClickHouse's HTTP interface (plain `fetch`, no driver dependency).
 *
 * Users: `devstation` (the daemon's writer: DDL, inserts and deletes on `otel`, and SELECT on the
 * system tables that show memory and merges), `otel_writer`
 * (the collector, M3: INSERT into the two raw tables only, so only the collector writes live rows
 * and only the daemon deletes) and `agent_ro` (read-only SELECT on `otel`, the prototype's limits).
 * The default user is removed. Passwords are random, kept in `<state dir>/clickhouse.json` (0600);
 * the users config carries only their SHA-256. The collector's own password is also in the Compose
 * file's collector environment (the collector needs it in plain text; that file is 0600).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STATE_FILES, errorMessage } from "@devstation/contracts";

export const CLICKHOUSE = {
  service: "clickhouse",
  volume: "clickhouse-data",
  database: "otel",
  users: { writer: "devstation", reader: "agent_ro", collector: "otel_writer" },
  /** Container-side ports. Only HTTP is published (on 127.0.0.1); native 9000 stays in the Compose network. */
  http: 8123,
  native: 9000,
  /** The collector's ClickHouse queue (M3), apart from the archive queue's volume. */
  collectorQueueVolume: "collector-clickhouse-queue",
  serverConfigPath: "/etc/clickhouse-server/config.d/devstation.xml",
  usersConfigPath: "/etc/clickhouse-server/users.d/devstation.xml",
} as const;

export interface ClickHouseSecrets {
  writer_password: string;
  agent_ro_password: string;
  /** The collector's `otel_writer` (M3); added to an M1/M2 file at the next `devstation up`. */
  collector_password: string;
}

const newPassword = (): string => crypto.randomBytes(24).toString("base64url");

/**
 * The ClickHouse passwords from `clickhouse.json`; null when the file does not exist yet (the first
 * `devstation up` with ClickHouse on writes it). A file that cannot be read is an error.
 */
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/** The file's passwords; `collector_password` may be missing (written before M3). Throws on a bad file. */
function readSecretsFile(stateDir: string): Partial<ClickHouseSecrets> & Pick<ClickHouseSecrets, "writer_password" | "agent_ro_password"> | null {
  const file = path.join(stateDir, STATE_FILES.clickhouseSecrets);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Record<keyof ClickHouseSecrets, unknown>>;
    if (!nonEmpty(raw.writer_password) || !nonEmpty(raw.agent_ro_password)) throw new Error("missing writer_password or agent_ro_password");
    if (raw.collector_password !== undefined && !nonEmpty(raw.collector_password)) throw new Error("collector_password is not a password");
    return { writer_password: raw.writer_password, agent_ro_password: raw.agent_ro_password, ...(raw.collector_password === undefined ? {} : { collector_password: raw.collector_password }) };
  } catch (err) {
    throw new Error(`${file}: ${errorMessage(err)}; fix or remove it (removing it sets new ClickHouse passwords at the next devstation up)`, { cause: err });
  }
}

/**
 * The ClickHouse passwords from `clickhouse.json`; null when the file does not exist yet, or lacks the
 * collector's password (the next `devstation up` writes them). A file that cannot be read is an error.
 */
export function readClickHouseSecrets(stateDir: string): ClickHouseSecrets | null {
  const s = readSecretsFile(stateDir);
  return s?.collector_password === undefined ? null : { writer_password: s.writer_password, agent_ro_password: s.agent_ro_password, collector_password: s.collector_password };
}

/** Only the daemon's writer password: present since M1 (the CLI and the daemon need no more). */
export function readWriterPassword(stateDir: string): string | null {
  return readSecretsFile(stateDir)?.writer_password ?? null;
}

/** Only agent_ro's password (telemetry_sql): present since M1. */
export function readAgentRoPassword(stateDir: string): string | null {
  return readSecretsFile(stateDir)?.agent_ro_password ?? null;
}

/**
 * The ClickHouse passwords, generated on first use into `clickhouse.json` (0600); a file from before
 * M3 gets the collector's password added, its other passwords kept. An existing file that cannot be
 * read is an error, never silently replaced.
 */
export function loadClickHouseSecrets(stateDir: string): ClickHouseSecrets {
  const existing = readSecretsFile(stateDir);
  if (existing?.collector_password !== undefined) return { writer_password: existing.writer_password, agent_ro_password: existing.agent_ro_password, collector_password: existing.collector_password };
  const secrets: ClickHouseSecrets = {
    writer_password: existing?.writer_password ?? newPassword(),
    agent_ro_password: existing?.agent_ro_password ?? newPassword(),
    collector_password: newPassword(),
  };
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = path.join(stateDir, `.${STATE_FILES.clickhouseSecrets}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, path.join(stateDir, STATE_FILES.clickhouseSecrets));
  return secrets;
}

const sha256 = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");

/** System logs dropped: their merges reserve memory the small container cannot spare. */
const REMOVED_LOGS = [
  "metric_log",
  "asynchronous_metric_log",
  "trace_log",
  "text_log",
  "query_thread_log",
  "query_views_log",
  "processors_profile_log",
  "opentelemetry_span_log",
  "part_log",
  "latency_log",
  "error_log",
  "session_log",
  "query_metric_log",
  "asynchronous_insert_log",
  "backup_log",
  "blob_storage_log",
  "s3queue_log",
  "crash_log",
] as const;

/**
 * Server config (config.d), the prototype's low-memory settings for a 2 GiB container, with the caps
 * and merge settings STATUS.md "Fix: ClickHouse memory" measured (the server sat at its cap, code 241).
 * Sources: clickhouse.com/docs/operations/tips (low memory), server settings "background".
 */
export function clickhouseServerXml(): string {
  return `<clickhouse>
    <!-- 1.5 GiB, below the container's 2 GiB mem_limit, so the server refuses queries before the kernel
         kills it. At 768 MiB (1 GiB container) a second large telemetry_get fold next to the read tools'
         paging failed with code 241 even with the caps below. -->
    <max_server_memory_usage>1610612736</max_server_memory_usage>
    <mark_cache_size>134217728</mark_cache_size>
    <index_mark_cache_size>67108864</index_mark_cache_size>
    <uncompressed_cache_size>0</uncompressed_cache_size>
    <primary_index_cache_size>67108864</primary_index_cache_size>
    <!-- Caches newer than the low-memory guide, 512 MiB (text index) and 100 MiB by default: the text
         index tokens cache (TraceId lookups) held 123 MiB after one sweep of the read tools. -->
    <text_index_tokens_cache_size>16777216</text_index_tokens_cache_size>
    <text_index_header_cache_size>16777216</text_index_header_cache_size>
    <text_index_postings_cache_size>16777216</text_index_postings_cache_size>
    <query_condition_cache_size>16777216</query_condition_cache_size>
    <background_pool_size>4</background_pool_size>
    <background_common_pool_size>2</background_common_pool_size>
    <background_move_pool_size>1</background_move_pool_size>
    <background_fetches_pool_size>1</background_fetches_pool_size>
    <background_schedule_pool_size>8</background_schedule_pool_size>
    <background_buffer_flush_schedule_pool_size>1</background_buffer_flush_schedule_pool_size>
    <background_distributed_schedule_pool_size>1</background_distributed_schedule_pool_size>
    <background_message_broker_schedule_pool_size>1</background_message_broker_schedule_pool_size>
    <max_concurrent_queries>20</max_concurrent_queries>
    <!-- No merge or mutation starts while merges hold 256 MiB (the default, half the RAM, let 8 merges
         take 520-670 MiB). The pool's 8 slots stay (pool 4, ratio 2): the thresholds below count free
         slots, and at 4 slots any running merge would hold back large merges and mutations. -->
    <merges_mutations_memory_usage_soft_limit>268435456</merges_mutations_memory_usage_soft_limit>
    <!-- A pool of 4 fails the server's start-up check with the default thresholds (20), so they scale with it.
         Each written column keeps a buffer of a compress block (1 MiB by default), and a horizontal merge
         writes every column at once: one merge of small parts used 257 MiB and a 100-row insert 63 MiB.
         128 KiB blocks and vertical merges (one column at a time) at every size: under 40 MiB and 22 MiB,
         for about 8 % more compressed bytes. -->
    <merge_tree>
        <max_compress_block_size>131072</max_compress_block_size>
        <vertical_merge_algorithm_min_rows_to_activate>1</vertical_merge_algorithm_min_rows_to_activate>
        <number_of_free_entries_in_pool_to_execute_mutation>4</number_of_free_entries_in_pool_to_execute_mutation>
        <number_of_free_entries_in_pool_to_lower_max_size_of_merge>4</number_of_free_entries_in_pool_to_lower_max_size_of_merge>
        <number_of_free_entries_in_pool_to_execute_optimize_entire_partition>4</number_of_free_entries_in_pool_to_execute_optimize_entire_partition>
    </merge_tree>
    <!-- system.* readable only with a grant; agent_ro has none. -->
    <access_control_improvements>
        <select_from_system_db_requires_grant>true</select_from_system_db_requires_grant>
        <select_from_information_schema_requires_grant>true</select_from_information_schema_requires_grant>
    </access_control_improvements>
${REMOVED_LOGS.map((l) => `    <${l} remove="1"/>`).join("\n")}
    <!-- Kept for per-query duration, bytes read and memory; one day. -->
    <query_log replace="1">
        <database>system</database>
        <table>query_log</table>
        <partition_by>event_date</partition_by>
        <ttl>event_date + INTERVAL 1 DAY DELETE</ttl>
        <flush_interval_milliseconds>7500</flush_interval_milliseconds>
    </query_log>
    <logger>
        <level>warning</level>
        <console>1</console>
    </logger>
</clickhouse>
`;
}

/** The system tables the writer may read, for diagnosing memory (agent_ro reads none). */
const WRITER_SYSTEM_TABLES = ["metrics", "asynchronous_metrics", "merges", "parts", "query_log"] as const;

/**
 * Users config (users.d): the writer, the read-only `agent_ro` with the prototype's limits (it
 * passed 25 lockdown checks) and its quota, and no default user.
 */
export function clickhouseUsersXml(secrets: ClickHouseSecrets): string {
  const { writer, reader, collector } = CLICKHOUSE.users;
  const db = CLICKHOUSE.database;
  return `<clickhouse>
    <profiles>
        <default>
            <max_threads>4</max_threads>
            <max_memory_usage>536870912</max_memory_usage>
        </default>
        <${reader}>
            <readonly>1</readonly>
            <max_threads>2</max_threads>
            <max_execution_time>10</max_execution_time>
            <timeout_overflow_mode>throw</timeout_overflow_mode>
            <max_memory_usage>268435456</max_memory_usage>
            <max_result_rows>5000</max_result_rows>
            <max_result_bytes>5242880</max_result_bytes>
            <result_overflow_mode>throw</result_overflow_mode>
            <max_rows_to_read>500000000</max_rows_to_read>
            <read_overflow_mode>throw</read_overflow_mode>
            <max_query_size>65536</max_query_size>
            <max_concurrent_queries_for_user>4</max_concurrent_queries_for_user>
            <allow_ddl>0</allow_ddl>
            <allow_introspection_functions>0</allow_introspection_functions>
        </${reader}>
    </profiles>
    <users>
        <default remove="1"/>
        <${writer}>
            <password_sha256_hex>${sha256(secrets.writer_password)}</password_sha256_hex>
            <networks><ip>::/0</ip></networks>
            <profile>default</profile>
            <quota>default</quota>
            <!-- And the system tables that show memory, merges and per-query peaks (system.* needs a grant). -->
            <grants>
                <query>GRANT ALL ON ${db}.*</query>
${WRITER_SYSTEM_TABLES.map((t) => `                <query>GRANT SELECT ON system.${t}</query>`).join("\n")}
            </grants>
        </${writer}>
        <${collector}>
            <password_sha256_hex>${sha256(secrets.collector_password)}</password_sha256_hex>
            <networks><ip>::/0</ip></networks>
            <profile>default</profile>
            <quota>default</quota>
            <!-- The exporter runs DESC TABLE at start (its schema-feature check), then only INSERTs. -->
            <grants>
                <query>GRANT INSERT, SHOW COLUMNS ON ${db}.otel_logs</query>
                <query>GRANT INSERT, SHOW COLUMNS ON ${db}.otel_traces</query>
            </grants>
        </${collector}>
        <${reader}>
            <password_sha256_hex>${sha256(secrets.agent_ro_password)}</password_sha256_hex>
            <networks><ip>::/0</ip></networks>
            <profile>${reader}</profile>
            <quota>${reader}</quota>
            <grants><query>GRANT SELECT, SHOW COLUMNS ON ${db}.*</query></grants>
        </${reader}>
    </users>
    <quotas>
        <${reader}>
            <interval>
                <duration>3600</duration>
                <queries>2000</queries>
                <errors>500</errors>
                <execution_time>600</execution_time>
            </interval>
        </${reader}>
    </quotas>
</clickhouse>
`;
}

/** What the migration runner and `doctor` need from ClickHouse. */
export interface ChClient {
  /** `/ping`: the server answers. */
  ping(): Promise<void>;
  /** A statement with no result (DDL, INSERT … VALUES). */
  exec(sql: string): Promise<void>;
  /** A SELECT (no FORMAT clause of its own); rows as JSON objects. */
  query(sql: string): Promise<Record<string, unknown>[]>;
  insert(table: string, rows: Record<string, unknown>[]): Promise<void>;
}

/** A refused request, with ClickHouse's error code when it sent one (e.g. 164 READONLY, 497 ACCESS_DENIED). */
export class ChError extends Error {
  readonly code: number | null;
  constructor(message: string, code: number | null) {
    super(message);
    this.code = code;
  }
}

export interface HttpChOptions {
  /** e.g. `http://127.0.0.1:8123`. */
  url: string;
  user: string;
  password: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** ClickHouse over HTTP: the SQL is the POST body, credentials go in headers, never in the URL. */
export function httpChClient(o: HttpChOptions): ChClient {
  const fetchImpl = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? 30_000;
  const base = o.url.replace(/\/$/, "");

  async function post(sql: string): Promise<string> {
    const res = await fetchImpl(`${base}/`, {
      method: "POST",
      headers: { "X-ClickHouse-User": o.user, "X-ClickHouse-Key": o.password },
      body: sql,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const header = res.headers.get("X-ClickHouse-Exception-Code");
    if (!res.ok || header !== null) {
      const code = header !== null ? Number(header) : Number(/^Code: (\d+)\./.exec(text)?.[1] ?? Number.NaN);
      throw new ChError(`ClickHouse ${o.user}: ${text.trim().split("\n")[0] ?? `HTTP ${res.status}`}`, Number.isFinite(code) ? code : null);
    }
    return text;
  }

  return {
    async ping() {
      const res = await fetchImpl(`${base}/ping`, { signal: AbortSignal.timeout(Math.min(timeoutMs, 5_000)) });
      if (!res.ok) throw new ChError(`ClickHouse /ping answered HTTP ${res.status}`, null);
    },
    async exec(sql) {
      await post(sql);
    },
    async query(sql) {
      // FORMAT in the SQL, not `default_format` in the URL: a readonly user may not change settings.
      const text = await post(`${sql}\nFORMAT JSONEachRow`);
      return text
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    },
    async insert(table, rows) {
      await post(`INSERT INTO ${table} FORMAT JSONEachRow\n${rows.map((r) => JSON.stringify(r)).join("\n")}`);
    },
  };
}
