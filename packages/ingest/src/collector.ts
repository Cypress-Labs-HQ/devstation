/**
 * Collector config, rendered from `config.json` (DESIGN.md "Collector pipeline").
 * Checked against otel/opentelemetry-collector-contrib 0.167.0 by `test/stack.int.test.ts`.
 *
 * With `clickhouse.enabled` (docs/plans/clickhouse.md M3, "live dual-write") the OTLP receiver also
 * feeds a second pipeline per raw signal, `logs/clickhouse` and `traces/clickhouse`: the same routing,
 * then agent records only, identity keys dropped, the log time fix, and the `clickhouse` exporter with
 * its own persistent queue. The archive pipelines are unchanged: the receiver's fan-out hands each
 * pipeline its own copy (the processors mutate), and the two exporters have separate queues and
 * retries, so a down ClickHouse never stalls or drops the archive path. Metrics stay archive-only (D3).
 */
import { stringify } from "yaml";
import { SIGNALS, UNROUTED_PREFIX, isLocalEndpoint, type DevstationConfig, type Signal } from "@devstation/contracts";
import { clickhouseRedactProcessor, clickhouseTimeProcessor } from "./ch-rows.ts";
import { CLICKHOUSE } from "./clickhouse.ts";
import { ATTR, renderOttl, routingSteps } from "./routing.ts";

/** Ports and paths inside the Compose network. Host ports come from config. */
export const CONTAINER = {
  otlpHttp: 4318,
  otlpGrpc: 4317,
  metrics: 8888,
  store: 9000,
  storeConsole: 9001,
  postgres: 5432,
  queue: 9324,
  elasticmqConfigPath: "/opt/elasticmq.conf",
  queueDir: "/var/lib/otelcol/queue",
  /** The ClickHouse exporter's queue: its own volume, so it can never fill the archive queue's disk. */
  chQueueDir: "/var/lib/otelcol/ch_queue",
  configPath: "/etc/otelcol-contrib/config.yaml",
} as const;

/** True when `store.endpoint` names this machine, i.e. the stack's own RustFS. */
export function usesLocalStore(config: DevstationConfig): boolean {
  return config.store.endpoint !== null && isLocalEndpoint(config.store.endpoint);
}

/** The S3 endpoint as the collector sees it, or null for the SDK default (AWS S3). */
export function collectorStoreEndpoint(config: DevstationConfig): string | null {
  if (config.store.endpoint === null) return null;
  return usesLocalStore(config) ? `http://rustfs:${CONTAINER.store}` : config.store.endpoint;
}

const STATEMENTS_KEY: Record<Signal, string> = { logs: "log_statements", traces: "trace_statements", metrics: "metric_statements" };

/** The environment variable that carries the collector's ClickHouse password (Compose `environment`). */
export const CH_PASSWORD_ENV = "CLICKHOUSE_COLLECTOR_PASSWORD";

/** The signals the ClickHouse branch carries: logs and traces (metrics stay in the archive, plan D3). */
export const CH_SIGNALS = ["logs", "traces"] as const;

/**
 * The ClickHouse branch's queue and retry (exporterhelper at collector 0.167.0):
 * - `storage`: persistent, in its own directory, so a collector restart keeps what is waiting;
 * - `block_on_overflow: false`: a full queue rejects new data (counted in
 *   `otelcol_exporter_enqueue_failed_*`) instead of back-pressuring the receiver, which would starve
 *   the archive pipeline fed by the same receiver;
 * - 1 GiB by bytes (the plan's bound), batched like the archive exporter;
 * - retry bounded to an hour per batch, so a batch ClickHouse keeps refusing is dropped
 *   (`otelcol_exporter_send_failed_*`) instead of holding a consumer forever. An outage longer than
 *   that loses batches from ClickHouse only; `devstation up` fills the gap from the archive.
 */
export const CH_QUEUE = { sizer: "bytes", queueBytes: 1024 ** 3, maxElapsed: "1h" } as const;

function clickhouseBranch(config: DevstationConfig): { extension: Record<string, unknown>; processors: Record<string, unknown>; exporter: Record<string, unknown> } {
  const kind = `resource.attributes["${ATTR.kind}"] != "agent"`;
  return {
    extension: {
      directory: CONTAINER.chQueueDir,
      create_directory: true,
      compaction: { on_start: true, on_rebound: true, directory: CONTAINER.chQueueDir },
    },
    processors: {
      // App telemetry stays on the S3 scan path (plan D2): only agent records reach ClickHouse.
      "filter/clickhouse_agent": { error_mode: "ignore", logs: { log_record: [kind] }, traces: { span: [kind] } },
      "transform/clickhouse_redact": clickhouseRedactProcessor(),
      "transform/clickhouse_time": clickhouseTimeProcessor(),
    },
    exporter: {
      endpoint: `tcp://${CLICKHOUSE.service}:${CLICKHOUSE.native}?dial_timeout=10s`,
      database: CLICKHOUSE.database,
      username: CLICKHOUSE.users.collector,
      password: `\${env:${CH_PASSWORD_ENV}}`,
      // The daemon owns the DDL (migrations); the exporter only INSERTs into the M2 tables.
      create_schema: false,
      logs_table_name: "otel_logs",
      traces_table_name: "otel_traces",
      async_insert: false,
      timeout: "30s",
      sending_queue: {
        enabled: true,
        storage: "file_storage/clickhouse_queue",
        block_on_overflow: false,
        sizer: CH_QUEUE.sizer,
        queue_size: CH_QUEUE.queueBytes,
        batch: { flush_timeout: `${config.collector.batch_seconds}s` },
      },
      retry_on_failure: { enabled: true, initial_interval: "5s", max_interval: "30s", max_elapsed_time: CH_QUEUE.maxElapsed },
    },
  };
}

export function collectorConfigObject(config: DevstationConfig): Record<string, unknown> {
  const endpoint = collectorStoreEndpoint(config);
  const uploader: Record<string, unknown> = {
    region: config.store.region,
    s3_bucket: config.store.bucket,
    s3_prefix: UNROUTED_PREFIX.replace(/\/$/, ""),
    s3_partition_format: "%Y/%m/%d/%H",
    s3_partition_timezone: "UTC",
    compression: "gzip",
    // Explicit: 0.167.0's factory defaults the level to 0 (gzip.NoCompression), so `compression: gzip`
    // alone writes gzip framing around uncompressed deflate blocks (ratio ~1.0). 6 is zlib's default.
    compression_settings: { level: 6 },
    unique_key_func_name: "uuidv7",
  };
  if (endpoint !== null) {
    uploader.endpoint = endpoint;
    uploader.s3_force_path_style = config.store.force_path_style;
    uploader.disable_ssl = endpoint.startsWith("http://");
    uploader.access_key = "${env:AWS_ACCESS_KEY_ID}";
    uploader.secret_key = "${env:AWS_SECRET_ACCESS_KEY}";
  }

  const processors: Record<string, unknown> = {};
  const pipelines: Record<string, unknown> = {};
  for (const signal of SIGNALS) {
    const name = `transform/route_${signal}`;
    processors[name] = {
      error_mode: "ignore",
      [STATEMENTS_KEY[signal]]: [
        { context: "resource", statements: routingSteps(config.collector.agent_service_patterns, signal).map(renderOttl) },
      ],
    };
    pipelines[signal] = { receivers: ["otlp"], processors: [name], exporters: ["awss3"] };
  }

  const extensions: Record<string, unknown> = {
    "file_storage/queue": {
      directory: CONTAINER.queueDir,
      create_directory: true,
      compaction: { on_start: true, on_rebound: true, directory: CONTAINER.queueDir },
    },
  };
  const exporters: Record<string, unknown> = {
    awss3: {
      s3uploader: uploader,
      marshaler: "otlp_json",
      resource_attrs_to_s3: { s3_prefix: "devstation.s3_prefix" },
      timeout: "30s",
      sending_queue: {
        enabled: true,
        storage: "file_storage/queue",
        batch: { flush_timeout: `${config.collector.batch_seconds}s` },
      },
      // Retry until the store is back: with a file-backed queue a store outage loses nothing.
      retry_on_failure: { enabled: true, initial_interval: "1s", max_interval: "30s", max_elapsed_time: "0s" },
    },
  };
  if (config.clickhouse.enabled) {
    const ch = clickhouseBranch(config);
    extensions["file_storage/clickhouse_queue"] = ch.extension;
    Object.assign(processors, ch.processors);
    exporters.clickhouse = ch.exporter;
    for (const signal of CH_SIGNALS) {
      pipelines[`${signal}/clickhouse`] = {
        receivers: ["otlp"],
        processors: [
          `transform/route_${signal}`,
          "filter/clickhouse_agent",
          "transform/clickhouse_redact",
          ...(signal === "logs" ? ["transform/clickhouse_time"] : []),
        ],
        exporters: ["clickhouse"],
      };
    }
  }

  return {
    extensions,
    receivers: {
      otlp: {
        protocols: {
          grpc: { endpoint: `0.0.0.0:${CONTAINER.otlpGrpc}` },
          http: { endpoint: `0.0.0.0:${CONTAINER.otlpHttp}` },
        },
      },
    },
    processors,
    exporters,
    service: {
      extensions: Object.keys(extensions),
      pipelines,
      telemetry: {
        metrics: { level: "normal", readers: [{ pull: { exporter: { prometheus: { host: "0.0.0.0", port: CONTAINER.metrics } } } }] },
      },
    },
  };
}

export function renderCollectorConfig(config: DevstationConfig): string {
  return stringify(collectorConfigObject(config), { lineWidth: 0 });
}
