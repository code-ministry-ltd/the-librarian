/**
 * @the-librarian/core — Pure Web-Standard TypeScript engine for The Librarian 2.0.
 * Zero Node.js or Cloudflare runtime imports; runs identically on Node 24 LTS and workerd.
 */
import { LATEST_SCHEMA_VERSION } from "./db/migrate.js";

export {
  getSchemaVersion,
  LATEST_SCHEMA_VERSION,
  migrate,
  MIGRATIONS,
  type MigrateOptions,
  type Migration,
} from "./db/migrate.js";
export type { SqlDb, SqlParam, SqlQueryResult, SqlRow } from "./db/types.js";
export {
  deleteSession,
  ingestTranscriptDelta,
  IngestValidationError,
  MAX_FIRST_PROMPT_CHARS,
  MAX_TURN_TEXT_CHARS,
  MAX_TURNS_PER_DELTA,
  MAX_USAGE_PER_DELTA,
  PRIVATE_OFF_MARKER,
  PRIVATE_ON_MARKER,
  type DeleteSessionResult,
  type IngestOptions,
  type IngestResult,
  type SessionSource,
  type TranscriptDeltaInput,
  type TranscriptTurnInput,
  type TurnRole,
  type UsageEventInput,
} from "./ingest.js";
export {
  CONSECUTIVE_SEARCH_WINDOW_MS,
  recordMcpEvent,
  type McpCallerContext,
  type McpToolName,
  type RecordedMcpEvent,
  type RecordMcpEventInput,
} from "./mcp-events.js";
export {
  DEFAULT_AROUND_WINDOW,
  DEFAULT_LIST_LIMIT,
  DEFAULT_READ_MAX_CHARS,
  DEFAULT_SEARCH_LIMIT,
  listSessions,
  MAX_AROUND_WINDOW,
  MAX_CONTEXT_TURN_CHARS,
  MAX_CONTEXT_TURNS,
  MAX_LIST_LIMIT,
  MAX_READ_BATCH,
  MAX_READ_BATCH_CHARS,
  MAX_READ_ITEM_CHARS,
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_QUERY_CHARS,
  MAX_WINDOW_TURNS,
  querySessions,
  readSession,
  RetrievalError,
  searchSessions,
  type ContextTurnItem,
  type ListSessionsInput,
  type ListSessionsResult,
  type QuerySessionsInput,
  type ReadSessionInput,
  type ReadSessionItemResult,
  type ReadSessionRequestItem,
  type ReadSessionResult,
  type RetrievalExecutionOptions,
  type SearchMatchItem,
  type SearchSessionsInput,
  type SearchSessionsResult,
  type SessionSummaryItem,
  type SessionTurnRecord,
} from "./retrieval.js";
export {
  canonicalizeModel,
  DEFAULT_MODEL_PRICING,
  estimateUsageCost,
  MODEL_PRICING_TABLE,
  MODEL_PRICING_VERSION,
  normalizeProviderUsage,
  resolveModelPrice,
  type ModelPrice,
  type TokenUsageCounts,
  type UsageCostEstimate,
  type VersionedPricingTable,
} from "./model-pricing.js";
export {
  composePrimer,
  DEFAULT_PRIMER,
  PRIMER_MAX_BYTES,
  PRIMER_META_KEY,
  readPrimer,
  readPrimerAddendum,
  utf8ByteLength,
  validatePrimerAddendum,
  writePrimerAddendum,
  type PrimerValidationResult,
} from "./primer.js";
export { isSecretKeyName, redactSecrets, type RedactionResult } from "./redact.js";
export {
  ALLOWED_SQL_TABLES,
  assertSafeQueryPlan,
  DEFAULT_HOURLY_ROWS_READ_BUDGET,
  executeGuardedSql,
  HourlyRowsReadBudget,
  MAX_LIKE_PATTERN_BYTES,
  MAX_SQL_LENGTH_BYTES,
  MAX_SQL_OUTPUT_BYTES,
  MAX_SQL_ROWS,
  SqlGuardError,
  validateReadOnlySql,
  type ExecuteGuardedSqlOptions,
  type GuardedSqlResult,
  type RowsReadBudget,
  type RowsReadBudgetState,
  type SqlGuardErrorCode,
  type ValidatedSql,
} from "./sql-guard.js";
export {
  formatToolBreadcrumb,
  MAX_TOOL_ARGS_CHARS,
  MAX_TOOL_FAILURE_DETAIL_CHARS,
  MAX_TOOL_SUCCESS_DETAIL_CHARS,
  type FormattedToolBreadcrumb,
  type ToolCallInput,
} from "./tool-breadcrumb.js";

export const CORE_SCHEMA_VERSION = LATEST_SCHEMA_VERSION;
