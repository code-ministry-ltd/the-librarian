// @the-librarian/server-node — Thin self-hosted Node 24 LTS server for The Librarian 2.0.

import { CORE_SCHEMA_VERSION } from "@the-librarian/core";

export {
  CONFIG_FILENAME,
  MAX_ACTIVE_PAIRING_CODES,
  openConfigStore,
  PAIRING_CODE_TTL_MS,
  type ConfigStore,
  type PairedDevice,
  type PairingCodeRecord,
  type PublicDeviceSummary,
  type PublicTitlerConfig,
  type ServerConfig,
  type ServerLlmConfig,
} from "./config.js";
export { buildJsonlExport, buildSqliteBackupBuffer } from "./export.js";
export {
  DEFAULT_MAINTENANCE_INTERVAL_MS,
  DEFAULT_SETTLE_IDLE_MS,
  runMaintenancePass,
  startMaintenanceScheduler,
  type MaintenanceOptions,
  type MaintenancePassResult,
  type MaintenanceScheduler,
} from "./scheduler.js";
export {
  SESSION_COOKIE_NAME,
  startLibrarianServer,
  type RunningLibrarianServer,
  type StartServerOptions,
} from "./server.js";
export { openNodeSqliteDb, type NodeSqliteHandle } from "./sqlite-db.js";
export { V1DataDirError, assertNotV1DataDir, findV1DataDirMarkers } from "./v1-data-dir.js";
export { resolveStaticDir, serveStaticAsset } from "./static.js";
export { createOpenAiCompatibleLlmClient, DEFAULT_LLM_TIMEOUT_MS } from "./titler-client.js";

export function serverSchemaVersion(): number {
  return CORE_SCHEMA_VERSION;
}
