// Shared Reading Room application shell for BOTH self-hosted (`@the-librarian/server-node`)
// and hosted Cloud (`the-librarian-cloud`, which mounts extra nav/route extension tabs).

import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { LoginGate } from "./components/LoginGate.js";
import { ApiError, createLibrarianApiClient, type LibrarianApiClient } from "./lib/api.js";
import {
  applyColorSchemeToDocument,
  COLOR_SCHEME_STORAGE_KEY,
  computeNextStoredScheme,
  persistColorScheme,
  readStoredColorScheme,
  resolveRenderedScheme,
  type ColorScheme,
  type StoredColorScheme,
} from "./lib/theme.js";
import { McpAnalyticsView } from "./views/McpAnalyticsView.js";
import { SessionsView } from "./views/SessionsView.js";
import { SettingsView } from "./views/SettingsView.js";
import { UsageView } from "./views/UsageView.js";
import { IS_PRERELEASE } from "./version.js";

export interface WebExtensionTab {
  id: string;
  label: string;
  render: (ctx: { api: LibrarianApiClient; theme: ColorScheme }) => ReactNode;
}

export interface LibrarianAppProps {
  /** Base API URL (defaults to same-origin `""`). */
  apiBaseUrl?: string | undefined;
  /** Optional custom API client override (useful in Cloud or tests). */
  apiClient?: LibrarianApiClient | undefined;
  /** Runtime product mode (`self-hosted` default, `cloud` hides self-hosted pairing/titler panels). */
  mode?: "self-hosted" | "cloud" | undefined;
  /** Optional pluggable Cloud extension tabs (e.g. Security/Passkeys, Billing, Org Teams). */
  extensions?: readonly WebExtensionTab[] | undefined;
  /** Optional custom sign-in gate (Cloud replaces token login with Magic Link + Passkey). */
  renderAuthGate?:
    ((ctx: { theme: ColorScheme; onAuthenticated: () => void }) => ReactNode) | undefined;
  /** Optional badge label beside the brand title (e.g. "v2.0" or "Cloud"). */
  brandBadge?: string | undefined;
  /** Optional display name for a member id in Usage & Spend (Cloud org shelves). */
  memberLabel?: ((memberId: string) => string) | undefined;
}

type CoreTabId = "sessions" | "usage" | "tools" | "settings";

const CORE_TABS: readonly { id: CoreTabId; label: string }[] = [
  { id: "sessions", label: "Sessions" },
  { id: "usage", label: "Usage & Spend" },
  { id: "tools", label: "Tool Usage" },
  { id: "settings", label: "Settings & Connect" },
];

function readInitialTabFromUrl(validIds: readonly string[]): string {
  if (typeof window === "undefined") return "sessions";
  const path = window.location.pathname.replace(/^\/+|\/+$/g, "");
  if (path && validIds.includes(path)) return path;
  return "sessions";
}

function useReadingRoomTheme(): {
  rendered: ColorScheme;
  toggle: () => void;
} {
  const [stored, setStored] = useState<StoredColorScheme>(() =>
    typeof window !== "undefined" ? readStoredColorScheme(window.localStorage) : null,
  );
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    applyColorSchemeToDocument(stored, document);
  }, [stored]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);

    const onStorage = (e: StorageEvent) => {
      if (e.key === COLOR_SCHEME_STORAGE_KEY || e.key === null) {
        setStored(readStoredColorScheme(window.localStorage));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      mq.removeEventListener("change", onChange);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const rendered = resolveRenderedScheme(stored, systemDark);

  const toggle = () => {
    const next = computeNextStoredScheme(stored, systemDark);
    setStored(next);
    if (typeof window !== "undefined") {
      persistColorScheme(next, window.localStorage);
      applyColorSchemeToDocument(next, document);
    }
  };

  return { rendered, toggle };
}

function LibrarianAppInner({
  api,
  mode,
  extensions,
  renderAuthGate,
  brandBadge,
  memberLabel,
}: {
  api: LibrarianApiClient;
  mode: "self-hosted" | "cloud";
  extensions: readonly WebExtensionTab[];
  renderAuthGate?: LibrarianAppProps["renderAuthGate"];
  brandBadge: string;
  memberLabel?: LibrarianAppProps["memberLabel"];
}) {
  const qc = useQueryClient();
  const { rendered: theme, toggle: toggleTheme } = useReadingRoomTheme();

  const allTabIds = useMemo(
    () => [...CORE_TABS.map((t) => t.id), ...extensions.map((e) => e.id)],
    [extensions],
  );

  const [activeTab, setActiveTab] = useState<string>(() => readInitialTabFromUrl(allTabIds));
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  const authQuery = useQuery({
    queryKey: ["auth-me"],
    queryFn: () => api.getAuthMe(),
    retry: false,
  });

  const navigateTab = (tabId: string) => {
    setActiveTab(tabId);
    if (typeof window !== "undefined" && window.history?.pushState) {
      const targetPath = tabId === "sessions" ? "/" : `/${tabId}`;
      if (window.location.pathname !== targetPath) {
        window.history.pushState(null, "", targetPath);
      }
    }
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPop = () => setActiveTab(readInitialTabFromUrl(allTabIds));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [allTabIds]);

  const isUnauthenticated =
    (authQuery.isError && authQuery.error instanceof ApiError && authQuery.error.status === 401) ||
    (authQuery.isSuccess && !authQuery.data.authenticated);

  if (authQuery.isLoading) {
    return (
      <main className="rr-login-wrap">
        <p className="rr-muted">Opening the Reading Room…</p>
      </main>
    );
  }

  if (authQuery.isError && !isUnauthenticated) {
    return (
      <main className="rr-login-wrap">
        <section className="rr-login-card" aria-labelledby="auth-error-heading">
          <div className="rr-login-inner">
            <h1 id="auth-error-heading" style={{ fontSize: "1.2rem" }}>
              Unable to reach The Librarian
            </h1>
            <div className="rr-notice rr-notice-danger" role="alert" style={{ marginBottom: 0 }}>
              {authQuery.error instanceof Error
                ? authQuery.error.message
                : "Unexpected server error."}
            </div>
            <div>
              <button
                type="button"
                className="rr-btn rr-btn-primary"
                onClick={() => void authQuery.refetch()}
              >
                Retry
              </button>
            </div>
          </div>
        </section>
      </main>
    );
  }

  if (isUnauthenticated || !authQuery.data) {
    const onAuthed = () => {
      void qc.resetQueries();
    };
    if (renderAuthGate) {
      return <>{renderAuthGate({ theme, onAuthenticated: onAuthed })}</>;
    }
    return <LoginGate api={api} theme={theme} onAuthenticated={onAuthed} />;
  }

  const resolvedMode = authQuery.data.mode ?? mode;
  const markSrc =
    theme === "dark" ? "/brand/librarian-mark-teal.svg" : "/brand/librarian-mark-light.svg";
  const activeExt = extensions.find((e) => e.id === activeTab);

  return (
    <div className="rr-shell">
      <header className="rr-topbar">
        <a
          href="/"
          className="rr-brand"
          onClick={(e) => {
            e.preventDefault();
            navigateTab("sessions");
          }}
        >
          <img src={markSrc} alt="" aria-hidden="true" className="rr-brand-mark" />
          <span className="rr-brand-title">The Librarian</span>
          <span className="rr-brand-badge">
            {IS_PRERELEASE ? `${brandBadge} · Beta` : brandBadge}
          </span>
        </a>

        <nav className="rr-nav" aria-label="Primary">
          {CORE_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className="rr-nav-btn"
              aria-current={activeTab === tab.id ? "page" : undefined}
              onClick={() => navigateTab(tab.id)}
            >
              <span className="rr-nav-marker" aria-hidden="true" />
              {tab.label}
            </button>
          ))}
          {extensions.map((ext) => (
            <button
              key={ext.id}
              type="button"
              className="rr-nav-btn"
              aria-current={activeTab === ext.id ? "page" : undefined}
              onClick={() => navigateTab(ext.id)}
            >
              <span className="rr-nav-marker" aria-hidden="true" />
              {ext.label}
            </button>
          ))}
        </nav>

        <div className="rr-topbar-actions">
          <button
            type="button"
            className="rr-btn rr-btn-sm rr-btn-icon"
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            title={theme === "dark" ? "Light theme" : "Dark theme"}
            onClick={toggleTheme}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              aria-hidden="true"
            >
              {theme === "dark" ? (
                <>
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
                </>
              ) : (
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
              )}
            </svg>
          </button>
          <button
            type="button"
            className="rr-btn rr-btn-sm rr-btn-ghost"
            onClick={() => {
              setSelectedSessionId(null);
              void api.logout().finally(() => {
                qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "auth-me" });
                qc.setQueryData(["auth-me"], { authenticated: false, mode: resolvedMode });
                void qc.invalidateQueries({ queryKey: ["auth-me"] });
              });
            }}
          >
            Sign Out
          </button>
        </div>
      </header>

      <main className="rr-main">
        {activeTab === "sessions" ? (
          <SessionsView
            api={api}
            theme={theme}
            selectedSessionId={selectedSessionId}
            onSelectSession={setSelectedSessionId}
          />
        ) : activeTab === "usage" ? (
          <UsageView
            api={api}
            theme={theme}
            memberLabel={memberLabel}
            onOpenSession={(sessionId) => {
              setSelectedSessionId(sessionId);
              navigateTab("sessions");
            }}
          />
        ) : activeTab === "tools" ? (
          <McpAnalyticsView api={api} theme={theme} />
        ) : activeTab === "settings" ? (
          <SettingsView api={api} mode={resolvedMode} role={authQuery.data.role} />
        ) : activeExt ? (
          activeExt.render({ api, theme })
        ) : null}
      </main>
    </div>
  );
}

export function LibrarianApp({
  apiBaseUrl,
  apiClient,
  mode = "self-hosted",
  extensions = [],
  renderAuthGate,
  brandBadge = "v2.0",
  memberLabel,
}: LibrarianAppProps) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 15_000,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  const api = useMemo(
    () => apiClient ?? createLibrarianApiClient({ baseUrl: apiBaseUrl }),
    [apiClient, apiBaseUrl],
  );

  return (
    <QueryClientProvider client={queryClient}>
      <LibrarianAppInner
        api={api}
        mode={mode}
        extensions={extensions}
        renderAuthGate={renderAuthGate}
        brandBadge={brandBadge}
        memberLabel={memberLabel}
      />
    </QueryClientProvider>
  );
}
