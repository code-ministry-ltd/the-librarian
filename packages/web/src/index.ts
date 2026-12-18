/**
 * @the-librarian/web — Shared Reading Room Vite + React SPA for The Librarian 2.0.
 * Consumed directly by self-hosted `@the-librarian/server-node` and mounted with
 * pluggable Cloud extension tabs by `the-librarian-cloud`.
 */

export { DailyStackedChart, MonthlyTrendChart } from "./components/Charts.js";
export { ConfirmDialog, type ConfirmDialogProps } from "./components/ConfirmDialog.js";
export { EmptyState, type EmptyStateProps } from "./components/EmptyState.js";
export { LoginGate, type LoginGateProps } from "./components/LoginGate.js";
export { LibrarianApp, type LibrarianAppProps, type WebExtensionTab } from "./LibrarianApp.js";
export {
  ApiError,
  createLibrarianApiClient,
  type AuthMeResponse,
  type DevicesResponse,
  type LibrarianApiClient,
  type McpParams,
  type PairingCodeResponse,
  type PricingResponse,
  type PrimerResponse,
  type PublicTitlerConfigResponse,
  type SessionListParams,
  type SessionSearchParams,
  type UsageParams,
  type V1VaultImportResponse,
} from "./lib/api.js";
export {
  formatDateTime,
  formatPercent,
  formatShortDate,
  formatTokens,
  formatUsd,
} from "./lib/format.js";
export {
  applyColorSchemeToDocument,
  COLOR_SCHEME_STORAGE_KEY,
  computeNextStoredScheme,
  persistColorScheme,
  readStoredColorScheme,
  resolveRenderedScheme,
  type ColorScheme,
  type StorageLike,
  type StoredColorScheme,
} from "./lib/theme.js";

export const WEB_THEME_NAME = "reading-room" as const;
