/** Read path track: indexer, token normalization, MCP server, storage accounting, worktree activity. */
export const TRACK = "read-path";

export { createReadPathModule, type ReadPath, type ReadPathOptions } from "./module.ts";
export { Indexer, DEFAULT_INDEXER_OPTIONS, type IndexerOptions, type RecentSession } from "./indexer.ts";
export { Queries } from "./queries.ts";
export { StorageAccountant } from "./storage.ts";
export { buildMcpServer, createMcpHttpHandler } from "./mcp.ts";
export { SQL_DOC_MAX_BYTES, SQL_EXAMPLES, SQL_TIMEOUT_MS, SqlError, SqlTool, buildSchemaDoc, checkSql, type SqlTarget } from "./sql.ts";
export { bashClassSql, bashCommandClass } from "./bash-class.ts";
export { CODEX_PRICES, LONG_CONTEXT_THRESHOLD, classify, codexCost, sessionIdOf, tokenRow } from "./normalize.ts";
export { decodeObject } from "./decode.ts";
export { agentLogRoots, homeLocator, logLocator, registryWorktrees, type AgentLogRoots, type SessionLocator } from "./locate.ts";
export { ReadBackends, backendsCheck, SHADOW_TIMEOUT_MS, SERVE_TIMEOUT_MS, UNHEALTHY_MS, PARITY_LOG_MAX_BYTES } from "./backends.ts";
export { ChQueries } from "./ch-queries.ts";
export { httpChReader, ChReadError, type ChReader, type ChReadTarget } from "./ch-read.ts";
export { TOLERANCES, SETTLE_MS, diffAnswers, diffOutputs, normalizeSearch, verdict, type Diff, type Tolerance } from "./parity.ts";
export { LOCATOR_SLACK_MS, comparableGet, projectRawRecord } from "./parity-get.ts";
