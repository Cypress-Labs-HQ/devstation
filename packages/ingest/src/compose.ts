/**
 * Compose stack (DESIGN.md "Architecture"): collector, RustFS and Postgres, pinned images,
 * ports from config, bound to 127.0.0.1 only.
 *
 * Colima shares only `/tmp/colima` and `~/Documents/projects` with containers, so data lives in
 * named volumes (owner approved) and the collector config is inlined with `configs: content:`.
 */
import { stringify } from "yaml";
import { IMAGES, endpointPort, isLocalEndpoint, type DevstationConfig } from "@devstation/contracts";
import { CLICKHOUSE, clickhouseServerXml, clickhouseUsersXml, type ClickHouseSecrets } from "./clickhouse.ts";
import { CH_PASSWORD_ENV, CONTAINER, renderCollectorConfig, usesLocalStore } from "./collector.ts";

export const DEFAULT_PROJECT = "devstation";

export const SERVICES = { collector: "collector", store: "rustfs", postgres: "postgres", queue: "elasticmq", clickhouse: CLICKHOUSE.service } as const;

export const VOLUMES = { store: "rustfs-data", postgres: "postgres-data", queue: "collector-queue", elasticmq: "elasticmq-data" } as const;

/** The services the stack runs for this config, in start order (the collector last). */
export function expectedServices(config: DevstationConfig): string[] {
  return [
    ...(usesLocalStore(config) ? [SERVICES.store] : []),
    SERVICES.postgres,
    ...(usesLocalQueue(config) ? [SERVICES.queue] : []),
    ...(config.clickhouse.enabled ? [SERVICES.clickhouse] : []),
    SERVICES.collector,
  ];
}

/**
 * The services the archive path needs: all but ClickHouse. `up` waits on these, the stack counts as
 * running when these run, and the supervisor restarts only these. ClickHouse is best-effort.
 */
export function archiveServices(config: DevstationConfig): string[] {
  return expectedServices(config).filter((s) => s !== SERVICES.clickhouse);
}

/**
 * The ClickHouse service (docs/plans/clickhouse.md): HTTP on 127.0.0.1 only (the native port stays
 * inside the Compose network), 2 GiB, configs inlined like the collector's. No service depends on
 * it, so a broken ClickHouse never stops the archive.
 */
function clickhouseService(config: DevstationConfig): Record<string, unknown> {
  return {
    image: IMAGES.clickhouse,
    restart: "unless-stopped",
    mem_limit: "2g",
    cpus: 2,
    // The image's entrypoint would otherwise write its own default-user file; users come from ours.
    environment: { CLICKHOUSE_SKIP_USER_SETUP: "1" },
    ulimits: { nofile: { soft: 262144, hard: 262144 } },
    configs: [
      { source: "clickhouse_server", target: CLICKHOUSE.serverConfigPath },
      { source: "clickhouse_users", target: CLICKHOUSE.usersConfigPath },
    ],
    ports: [loopback(config.ports.clickhouse_http, CLICKHOUSE.http)],
    volumes: [`${CLICKHOUSE.volume}:/var/lib/clickhouse`],
    healthcheck: {
      test: ["CMD", "wget", "-qO-", `http://127.0.0.1:${CLICKHOUSE.http}/ping`],
      interval: "2s",
      timeout: "3s",
      retries: 60,
    },
  };
}

/** True when `queue.endpoint` names this machine, i.e. the stack's own shared ElasticMQ. */
export function usesLocalQueue(config: DevstationConfig): boolean {
  return isLocalEndpoint(config.queue.endpoint);
}

/**
 * ElasticMQ config (HOCON), as bookbuilder runs it: queue URLs advertise the host-side endpoint,
 * and queue definitions and messages persist under `/data` (the named volume).
 */
export function renderElasticMqConfig(config: DevstationConfig): string {
  const u = new URL(config.queue.endpoint);
  return [
    'include classpath("application.conf")',
    `node-address { protocol = ${u.protocol.replace(":", "")}, host = "${u.hostname}", port = ${endpointPort(config.queue.endpoint)}, context-path = "" }`,
    `rest-sqs { enabled = true, bind-port = ${CONTAINER.queue}, bind-hostname = "0.0.0.0", sqs-limits = strict }`,
    "rest-stats { enabled = false }",
    'queues-storage { enabled = true, path = "/data/queues.conf" }',
    "messages-storage.enabled = true",
    "",
  ].join("\n");
}

/** Compose interpolates `$` in every string; `$$` is a literal dollar. */
function escapeDollars(v: unknown): unknown {
  if (typeof v === "string") return v.replaceAll("$", () => "$$");
  if (Array.isArray(v)) return v.map(escapeDollars);
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, escapeDollars(x)]));
  return v;
}

const loopback = (host: number, container: number): string => `127.0.0.1:${host}:${container}`;

/** `clickhouse`: the ClickHouse passwords, required when `clickhouse.enabled` (only their hashes are rendered). */
export function composeObject(config: DevstationConfig, project: string, clickhouse?: ClickHouseSecrets): Record<string, unknown> {
  const { ports, store, postgres } = config;
  const ch = config.clickhouse.enabled;
  if (ch && clickhouse === undefined) throw new Error("clickhouse.enabled: the compose file needs the ClickHouse credentials (clickhouse.json)");
  const local = usesLocalStore(config);
  const services: Record<string, unknown> = {};

  if (store.endpoint !== null && local) {
    services[SERVICES.store] = {
      image: IMAGES.rustfs,
      restart: "unless-stopped",
      environment: {
        RUSTFS_ACCESS_KEY: store.access_key_id,
        RUSTFS_SECRET_KEY: store.secret_access_key,
        RUSTFS_CONSOLE_ENABLE: "true",
      },
      ports: [loopback(endpointPort(store.endpoint), CONTAINER.store), loopback(ports.store_console, CONTAINER.storeConsole)],
      volumes: [`${VOLUMES.store}:/data`],
      healthcheck: {
        test: ["CMD", "curl", "-fsS", `http://127.0.0.1:${CONTAINER.store}/health`],
        interval: "2s",
        timeout: "3s",
        retries: 30,
      },
    };
  }

  services[SERVICES.postgres] = {
    image: IMAGES.postgres,
    restart: "unless-stopped",
    environment: { POSTGRES_USER: postgres.user, POSTGRES_PASSWORD: postgres.password, POSTGRES_DB: "postgres" },
    ports: [loopback(ports.postgres, CONTAINER.postgres)],
    // Postgres 18 images keep PGDATA under /var/lib/postgresql/<major>/docker.
    volumes: [`${VOLUMES.postgres}:/var/lib/postgresql`],
    healthcheck: {
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", postgres.user, "-d", "postgres"],
      interval: "2s",
      timeout: "3s",
      retries: 30,
    },
  };

  if (usesLocalQueue(config)) {
    services[SERVICES.queue] = {
      image: IMAGES.elasticmq,
      restart: "unless-stopped",
      // The named volume is root-owned when fresh; ElasticMQ writes its queue and message stores there.
      user: "0:0",
      configs: [{ source: "elasticmq", target: CONTAINER.elasticmqConfigPath }],
      ports: [loopback(endpointPort(config.queue.endpoint), CONTAINER.queue)],
      volumes: [`${VOLUMES.elasticmq}:/data`],
      healthcheck: {
        test: ["CMD", "wget", "-qO-", `http://127.0.0.1:${CONTAINER.queue}/?Action=ListQueues`],
        interval: "2s",
        timeout: "3s",
        retries: 30,
      },
    };
  }

  if (ch) services[SERVICES.clickhouse] = clickhouseService(config);

  const collector: Record<string, unknown> = {
    image: IMAGES.collector,
    restart: "unless-stopped",
    // The image runs as uid 10001; a fresh named volume is root-owned, so the queue needs root.
    user: "0:0",
    command: ["--config", CONTAINER.configPath],
    configs: [{ source: "collector", target: CONTAINER.configPath }],
    ports: [loopback(ports.otlp_http, CONTAINER.otlpHttp), loopback(ports.otlp_grpc, CONTAINER.otlpGrpc), `127.0.0.1::${CONTAINER.metrics}`],
    volumes: [`${VOLUMES.queue}:${CONTAINER.queueDir}`, ...(ch ? [`${CLICKHOUSE.collectorQueueVolume}:${CONTAINER.chQueueDir}`] : [])],
  };
  const env: Record<string, string> = {
    ...(store.endpoint !== null ? { AWS_ACCESS_KEY_ID: store.access_key_id, AWS_SECRET_ACCESS_KEY: store.secret_access_key } : {}),
    // The collector's ClickHouse user (INSERT on the two raw tables only); the collector needs it in plain text.
    ...(ch && clickhouse !== undefined ? { [CH_PASSWORD_ENV]: clickhouse.collector_password } : {}),
  };
  if (Object.keys(env).length > 0) collector.environment = env;
  if (local) collector.depends_on = { [SERVICES.store]: { condition: "service_healthy" } };
  services[SERVICES.collector] = collector;

  return escapeDollars({
    name: project,
    services,
    configs: {
      collector: { content: renderCollectorConfig(config) },
      ...(usesLocalQueue(config) ? { elasticmq: { content: renderElasticMqConfig(config) } } : {}),
      ...(ch && clickhouse !== undefined ? { clickhouse_server: { content: clickhouseServerXml() }, clickhouse_users: { content: clickhouseUsersXml(clickhouse) } } : {}),
    },
    volumes: {
      [VOLUMES.store]: {},
      [VOLUMES.postgres]: {},
      [VOLUMES.queue]: {},
      [VOLUMES.elasticmq]: {},
      ...(ch ? { [CLICKHOUSE.volume]: {}, [CLICKHOUSE.collectorQueueVolume]: {} } : {}),
    },
  }) as Record<string, unknown>;
}

export function renderCompose(config: DevstationConfig, project: string = DEFAULT_PROJECT, clickhouse?: ClickHouseSecrets): string {
  return stringify(composeObject(config, project, clickhouse), { lineWidth: 0 });
}
