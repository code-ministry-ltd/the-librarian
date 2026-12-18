// Sessions (L2) View — FTS5 / exact search, filters (project/harness/machine/date/failed tools),
// title + 2-line summary + token badge, verbatim turn + tool-call Reading Inspector (`window` with
// `from_seq`/`next_seq` paging + `resume` with `opening_prompts` & `resumed_from`), on-demand title
// generation, and one-click hard delete with native `<dialog>` confirmation.

import { DocumentationLink } from "../components/DocumentationLink.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionTurnRecord } from "@the-librarian/core";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { EmptyState } from "../components/EmptyState.js";
import type { LibrarianApiClient, SessionSearchParams } from "../lib/api.js";
import { formatDateTime, formatShortDate, formatTokens } from "../lib/format.js";
import type { ColorScheme } from "../lib/theme.js";

interface SessionsViewProps {
  api: LibrarianApiClient;
  theme: ColorScheme;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string | null) => void;
}

const PAGE_LIMIT = 50;

function mergeSortedUnique(
  a: readonly string[],
  b: readonly (string | null | undefined)[],
): string[] {
  const set = new Set<string>(a);
  for (const item of b) {
    if (item) set.add(item);
  }
  return Array.from(set).sort((x, y) => x.localeCompare(y));
}

function TurnCard({ turn }: { turn: SessionTurnRecord }) {
  const isTool = turn.role === "tool";
  const isFail = isTool && turn.tool_ok === 0;
  return (
    <article className={`rr-turn ${isFail ? "rr-turn-tool-fail" : ""}`}>
      <div className="rr-meta-row">
        <span className="rr-pill">#{turn.seq}</span>
        <span className="rr-pill rr-pill-copper">{turn.role}</span>
        {turn.tool_name ? <span className="rr-pill">{turn.tool_name}</span> : null}
        {isTool ? (
          <span className={`rr-pill ${isFail ? "rr-pill-danger" : "rr-pill-accent"}`}>
            {isFail ? "error" : "ok"}
          </span>
        ) : null}
        <span className="rr-mono rr-muted" style={{ marginLeft: "auto" }}>
          {formatDateTime(turn.ts)}
        </span>
      </div>
      <pre
        className={`rr-turn-body ${isTool || turn.role === "compaction" ? "rr-turn-body-mono" : ""}`}
      >
        {turn.text}
      </pre>
    </article>
  );
}

export function SessionsView({
  api,
  theme,
  selectedSessionId,
  onSelectSession,
}: SessionsViewProps) {
  const qc = useQueryClient();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [queryInput, setQueryInput] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [mode, setMode] = useState<"fts" | "exact">("fts");
  const [scope, setScope] = useState<NonNullable<SessionSearchParams["scope"]>>("all");
  const [failedToolsOnly, setFailedToolsOnly] = useState(false);
  const [project, setProject] = useState("");
  const [harness, setHarness] = useState("");
  const [machine, setMachine] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [listOffset, setListOffset] = useState(0);

  const [readMode, setReadMode] = useState<"window" | "resume">("window");
  // Stack of `from_seq` window starts keyed per session so changing session resets cleanly.
  const [windowPaging, setWindowPaging] = useState<{
    sessionId: string | null;
    history: number[];
  }>({ sessionId: null, history: [1] });
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const selectedId = selectedSessionId;
  const selectSession = onSelectSession;
  const browseDocuments = scope === "documents";
  const listScope = browseDocuments ? "documents" : undefined;

  const activeWindowHistory = windowPaging.sessionId === selectedId ? windowPaging.history : [1];
  const currentFromSeq = activeWindowHistory[activeWindowHistory.length - 1] ?? 1;

  // Facets come from BOTH `usage_daily` AND unfiltered recent sessions so transcript-only
  // sessions without token usage rows still populate project/harness/machine filter dropdowns.
  const facetsQuery = useQuery({
    queryKey: ["usage-facets"],
    queryFn: () => api.getUsageAnalytics(),
    staleTime: 60_000,
  });

  const sessionFacetsQuery = useQuery({
    queryKey: ["session-facets", listScope],
    queryFn: () => api.listSessions({ scope: listScope, limit: 100 }),
    staleTime: 60_000,
  });

  const isSearching = activeQuery.trim().length > 0;

  const listQuery = useQuery({
    queryKey: [
      "sessions",
      { project, harness, machine, fromDate, toDate, failedToolsOnly, listOffset, listScope },
    ],
    queryFn: () =>
      api.listSessions({
        scope: listScope,
        project: project || undefined,
        harness: harness || undefined,
        machine: machine || undefined,
        from: fromDate || undefined,
        to: toDate || undefined,
        has_failed_tools: failedToolsOnly ? true : undefined,
        limit: PAGE_LIMIT,
        offset: listOffset,
      }),
    enabled: !isSearching,
  });

  const searchQuery = useQuery({
    queryKey: [
      "sessions-search",
      { activeQuery, mode, scope, failedToolsOnly, project, harness, machine, fromDate, toDate },
    ],
    queryFn: () =>
      api.searchSessions({
        q: activeQuery,
        mode,
        scope: failedToolsOnly ? "tools" : scope,
        tool_ok: failedToolsOnly ? false : undefined,
        project: project || undefined,
        harness: harness || undefined,
        machine: machine || undefined,
        from: fromDate || undefined,
        to: toDate || undefined,
      }),
    enabled: isSearching,
    retry: false,
  });

  const readQuery = useQuery({
    queryKey: ["session-read", selectedId, readMode, readMode === "window" ? currentFromSeq : 0],
    queryFn: () =>
      api.readSession(
        selectedId!,
        readMode === "window" ? { mode: "window", from_seq: currentFromSeq } : { mode: "resume" },
      ),
    enabled: Boolean(selectedId),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteSession(id),
    onSuccess: (_res, deletedId) => {
      setConfirmDeleteId(null);
      if (selectedId === deletedId) selectSession(null);
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: ["session-facets"] });
      void qc.invalidateQueries({ queryKey: ["sessions-search"] });
      void qc.invalidateQueries({ queryKey: ["usage-analytics"] });
      void qc.invalidateQueries({ queryKey: ["usage-facets"] });
    },
  });

  const titleMutation = useMutation({
    mutationFn: (id: string) => api.titleSession(id),
    onSuccess: (_res, titledId) => {
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: ["sessions-search"] });
      void qc.invalidateQueries({ queryKey: ["session-read", titledId] });
    },
  });

  const visibleSessionIds = useMemo(
    () =>
      isSearching
        ? Array.from(new Set((searchQuery.data?.matches ?? []).map((m) => m.session_id)))
        : (listQuery.data?.sessions ?? []).map((s) => s.session_id),
    [isSearching, searchQuery.data?.matches, listQuery.data?.sessions],
  );

  // Keyboard navigation (`/` focuses search, `j`/`k` walks sessions).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);
      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if ((e.key === "j" || e.key === "k") && visibleSessionIds.length > 0) {
        e.preventDefault();
        const curIdx = selectedId ? visibleSessionIds.indexOf(selectedId) : -1;
        const nextIdx =
          e.key === "j"
            ? Math.min(visibleSessionIds.length - 1, curIdx + 1)
            : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
        const nextId = visibleSessionIds[nextIdx];
        if (nextId) selectSession(nextId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visibleSessionIds, selectedId, selectSession]);

  const usageFacets = browseDocuments ? undefined : facetsQuery.data?.facets;
  const sessionListForFacets = sessionFacetsQuery.data?.sessions;
  const projectOptions = useMemo(
    () =>
      mergeSortedUnique(
        usageFacets?.projects ?? [],
        (sessionListForFacets ?? []).map((s) => s.project),
      ),
    [usageFacets?.projects, sessionListForFacets],
  );
  const harnessOptions = useMemo(
    () =>
      mergeSortedUnique(
        usageFacets?.harnesses ?? [],
        (sessionListForFacets ?? []).map((s) => s.harness),
      ),
    [usageFacets?.harnesses, sessionListForFacets],
  );
  const machineOptions = useMemo(
    () =>
      mergeSortedUnique(
        usageFacets?.machines ?? [],
        (sessionListForFacets ?? []).map((s) => s.machine),
      ),
    [usageFacets?.machines, sessionListForFacets],
  );

  const primaryError = isSearching
    ? searchQuery.isError
      ? searchQuery.error
      : null
    : listQuery.isError
      ? listQuery.error
      : null;

  return (
    <div>
      <header className="rr-page-head">
        <div>
          <h1 className="rr-page-title">Sessions Archive (L2)</h1>
          <span className="rr-muted">
            Lossless redacted transcripts, failure-aware tool breadcrumbs, and instant FTS5 / exact
            search.
          </span>
        </div>
        <div className="rr-meta-row">
          <span className="rr-kbd">/</span>
          <span className="rr-muted" style={{ fontSize: "0.8rem" }}>
            Search
          </span>
          <span className="rr-kbd">j/k</span>
          <span className="rr-muted" style={{ fontSize: "0.8rem" }}>
            Navigate
          </span>
          <DocumentationLink path="/guides/dashboard/#sessions--search" />
        </div>
      </header>

      <form
        className="rr-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          setListOffset(0);
          setActiveQuery(queryInput.trim());
        }}
      >
        <label className="rr-field" style={{ flex: "2 1 240px" }}>
          <span className="rr-label">Search Query</span>
          <input
            ref={searchInputRef}
            type="search"
            className="rr-input"
            value={queryInput}
            onChange={(e) => {
              setQueryInput(e.target.value);
              if (e.target.value.trim() === "") setActiveQuery("");
            }}
            placeholder='FTS5 terms, "exact phrase", or error string…'
          />
        </label>

        <label className="rr-field">
          <span className="rr-label">Mode</span>
          <select
            className="rr-select rr-mono"
            value={mode}
            onChange={(e) => setMode(e.target.value === "exact" ? "exact" : "fts")}
          >
            <option value="fts">FTS5</option>
            <option value="exact">Exact</option>
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">Scope</span>
          <select
            className="rr-select rr-mono"
            value={failedToolsOnly ? "tools" : scope}
            disabled={failedToolsOnly}
            onChange={(e) => {
              const v = e.target.value;
              const nextScope = v === "turns" || v === "tools" || v === "documents" ? v : "all";
              if ((nextScope === "documents") !== browseDocuments) {
                setProject("");
                setHarness("");
                setMachine("");
                setListOffset(0);
                selectSession(null);
                setReadMode("window");
              }
              setScope(nextScope);
            }}
          >
            <option value="all">All</option>
            <option value="turns">Turns</option>
            <option value="tools">Tool calls</option>
            <option value="documents">Documents</option>
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">Project</span>
          <select
            className="rr-select rr-mono"
            value={project}
            onChange={(e) => {
              setProject(e.target.value);
              setListOffset(0);
            }}
          >
            <option value="">All projects</option>
            {projectOptions.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">Harness</span>
          <select
            className="rr-select rr-mono"
            value={harness}
            onChange={(e) => {
              setHarness(e.target.value);
              setListOffset(0);
            }}
          >
            <option value="">All harnesses</option>
            {harnessOptions.map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">Machine</span>
          <select
            className="rr-select rr-mono"
            value={machine}
            onChange={(e) => {
              setMachine(e.target.value);
              setListOffset(0);
            }}
          >
            <option value="">All machines</option>
            {machineOptions.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">From</span>
          <input
            type="date"
            className="rr-input rr-mono"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setListOffset(0);
            }}
          />
        </label>

        <label className="rr-field">
          <span className="rr-label">To</span>
          <input
            type="date"
            className="rr-input rr-mono"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setListOffset(0);
            }}
          />
        </label>

        <label className="rr-checkbox-label">
          <input
            type="checkbox"
            checked={failedToolsOnly}
            disabled={browseDocuments}
            onChange={(e) => {
              setFailedToolsOnly(e.target.checked);
              setListOffset(0);
            }}
          />
          <span>Failed tools only</span>
        </label>

        <div style={{ display: "flex", gap: 8 }}>
          <button type="submit" className="rr-btn rr-btn-primary">
            Search
          </button>
          {activeQuery || project || harness || machine || fromDate || toDate || failedToolsOnly ? (
            <button
              type="button"
              className="rr-btn"
              onClick={() => {
                setQueryInput("");
                setActiveQuery("");
                setProject("");
                setHarness("");
                setMachine("");
                setFromDate("");
                setToDate("");
                setFailedToolsOnly(false);
                setListOffset(0);
              }}
            >
              Clear
            </button>
          ) : null}
        </div>
      </form>

      {primaryError ? (
        <div className="rr-notice rr-notice-danger" role="alert">
          {primaryError instanceof Error ? primaryError.message : "Failed to load sessions."}
        </div>
      ) : null}

      {deleteMutation.isError ? (
        <div className="rr-notice rr-notice-danger" role="alert">
          {deleteMutation.error instanceof Error
            ? deleteMutation.error.message
            : "Failed to delete session."}
        </div>
      ) : null}

      {titleMutation.isError ? (
        <div className="rr-notice rr-notice-danger" role="alert">
          {titleMutation.error instanceof Error
            ? titleMutation.error.message
            : "Failed to refresh title."}
        </div>
      ) : null}

      {!isSearching &&
      !listQuery.isLoading &&
      !listQuery.isError &&
      (listQuery.data?.sessions.length ?? 0) === 0 ? (
        <EmptyState
          theme={theme}
          title={browseDocuments ? "No document collections" : "The archive is quiet"}
          body={
            browseDocuments
              ? "No document collections match these filters. Import a 1.x vault ZIP in Settings & Connect to add documents."
              : "No captured sessions match these filters yet. Wire a coding harness or run `librarian import` to populate your Reading Room."
          }
        />
      ) : (
        <div className="rr-split">
          <section className="rr-list-pane" aria-label="Session results">
            {isSearching ? (
              <div>
                <div
                  style={{
                    padding: "8px 14px",
                    borderBottom: "1px solid var(--rr-hairline)",
                    display: "flex",
                    justifyContent: "space-between",
                  }}
                >
                  <span className="rr-label">
                    {searchQuery.isLoading
                      ? "Searching…"
                      : `${searchQuery.data?.total_matches ?? 0} matches (${mode})`}
                  </span>
                </div>
                {(searchQuery.data?.matches ?? []).map((m) => (
                  <button
                    key={`${m.session_id}-${m.seq}`}
                    type="button"
                    className="rr-session-row"
                    aria-current={selectedId === m.session_id ? "true" : undefined}
                    onClick={() => {
                      const seq = Math.max(1, m.seq ?? 1);
                      setReadMode("window");
                      setWindowPaging({
                        sessionId: m.session_id,
                        history: seq > 1 ? [1, seq] : [1],
                      });
                      selectSession(m.session_id);
                    }}
                  >
                    <div className="rr-meta-row">
                      <span className="rr-pill rr-pill-copper">{m.harness}</span>
                      {m.project ? <span className="rr-pill">{m.project}</span> : null}
                      <span className="rr-pill">
                        #{m.seq} · {m.role}
                      </span>
                      {m.tool_ok === 0 ? (
                        <span className="rr-pill rr-pill-danger">tool error</span>
                      ) : null}
                      <span className="rr-mono rr-muted">{formatShortDate(m.ts)}</span>
                    </div>
                    <div className="rr-session-title">{m.title ?? m.session_id}</div>
                    <div className="rr-session-summary">{m.snippet}</div>
                  </button>
                ))}
              </div>
            ) : (
              <div>
                <div
                  style={{
                    padding: "8px 14px",
                    borderBottom: "1px solid var(--rr-hairline)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <span className="rr-label">
                    {listQuery.isLoading
                      ? "Consulting archive…"
                      : `${listQuery.data?.total_count ?? 0} ${browseDocuments ? "collections" : "sessions"}${failedToolsOnly ? " (with failed tools)" : ""}`}
                  </span>
                  {listOffset > 0 || listQuery.data?.has_more ? (
                    <div className="rr-meta-row">
                      <button
                        type="button"
                        className="rr-btn rr-btn-sm"
                        disabled={listOffset === 0}
                        onClick={() => setListOffset((o) => Math.max(0, o - PAGE_LIMIT))}
                      >
                        Prev
                      </button>
                      <button
                        type="button"
                        className="rr-btn rr-btn-sm"
                        disabled={!listQuery.data?.has_more}
                        onClick={() => setListOffset((o) => o + PAGE_LIMIT)}
                      >
                        Next
                      </button>
                    </div>
                  ) : null}
                </div>
                {(listQuery.data?.sessions ?? []).map((s) => (
                  <button
                    key={s.session_id}
                    type="button"
                    className="rr-session-row"
                    aria-current={selectedId === s.session_id ? "true" : undefined}
                    onClick={() => selectSession(s.session_id)}
                  >
                    <div className="rr-meta-row">
                      <span className="rr-pill rr-pill-copper">{s.harness}</span>
                      {s.project ? <span className="rr-pill">{s.project}</span> : null}
                      {s.machine ? <span className="rr-pill">{s.machine}</span> : null}
                      <span className="rr-mono rr-muted">{formatShortDate(s.started_at)}</span>
                      {browseDocuments ? null : (
                        <span className="rr-mono rr-muted" style={{ marginLeft: "auto" }}>
                          {s.turn_count} turns · {formatTokens(s.total_tokens)} tok
                        </span>
                      )}
                    </div>
                    <div className="rr-session-title">{s.title ?? s.session_id}</div>
                    {s.summary ? <div className="rr-session-summary">{s.summary}</div> : null}
                  </button>
                ))}
              </div>
            )}
          </section>

          <aside className="rr-inspector" aria-label="Session transcript inspector">
            {!selectedId ? (
              <div className="rr-muted" style={{ padding: "24px 8px" }}>
                <span className="rr-label">Reading Inspector</span>
                <p>
                  {browseDocuments
                    ? "Select a result on the left to read the imported Markdown."
                    : "Select a session on the left to inspect verbatim turns and tool calls."}
                </p>
              </div>
            ) : readQuery.isLoading ? (
              <p className="rr-muted">Consulting session…</p>
            ) : readQuery.isError || !readQuery.data?.session ? (
              <p className="rr-muted">Unable to load session.</p>
            ) : (
              <>
                <div
                  style={{
                    borderBottom: "1px solid var(--rr-hairline)",
                    paddingBottom: 12,
                    display: "flex",
                    flexDirection: "column",
                    gap: 8,
                  }}
                >
                  <div className="rr-meta-row">
                    <span className="rr-pill rr-pill-copper">{readQuery.data.session.harness}</span>
                    {readQuery.data.session.project ? (
                      <span className="rr-pill">{readQuery.data.session.project}</span>
                    ) : null}
                    {readQuery.data.session.machine ? (
                      <span className="rr-pill">{readQuery.data.session.machine}</span>
                    ) : null}
                    <span className="rr-mono rr-muted">
                      {formatDateTime(readQuery.data.session.started_at)}
                    </span>
                  </div>
                  <h2 style={{ fontSize: "1.2rem" }}>
                    {readQuery.data.session.title ?? readQuery.data.session_id}
                  </h2>
                  {readQuery.data.session.summary ? (
                    <p className="rr-muted" style={{ margin: 0 }}>
                      {readQuery.data.session.summary}
                    </p>
                  ) : null}

                  <div className="rr-meta-row" style={{ marginTop: 4 }}>
                    <button
                      type="button"
                      className={`rr-btn rr-btn-sm ${readMode === "window" ? "rr-btn-primary" : ""}`}
                      onClick={() => {
                        setReadMode("window");
                        setWindowPaging({ sessionId: selectedId, history: [1] });
                      }}
                    >
                      Verbatim Window
                    </button>
                    <button
                      type="button"
                      className={`rr-btn rr-btn-sm ${readMode === "resume" ? "rr-btn-primary" : ""}`}
                      onClick={() => setReadMode("resume")}
                    >
                      Resume Context
                    </button>
                    <button
                      type="button"
                      className="rr-btn rr-btn-sm"
                      disabled={titleMutation.isPending}
                      onClick={() => titleMutation.mutate(selectedId)}
                    >
                      {titleMutation.isPending ? "Titling…" : "Refresh Title"}
                    </button>
                    <button
                      type="button"
                      className="rr-btn rr-btn-sm rr-btn-danger"
                      style={{ marginLeft: "auto" }}
                      onClick={() => setConfirmDeleteId(selectedId)}
                    >
                      Hard Delete
                    </button>
                  </div>
                </div>

                {readMode === "resume" && readQuery.data.resumed_from ? (
                  <div className="rr-notice" style={{ marginBottom: 0 }}>
                    <span className="rr-label">Resume anchor</span>
                    <span>
                      {readQuery.data.resumed_from === "compaction"
                        ? "Showing opening prompt(s) plus every turn since the last compaction boundary."
                        : readQuery.data.resumed_from === "tail"
                          ? "Showing opening prompt(s) plus the trailing ~25 KB of this session."
                          : "Full session fits within resume context."}
                    </span>
                  </div>
                ) : null}

                {readMode === "resume" && (readQuery.data.opening_prompts?.length ?? 0) > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span className="rr-label">Opening Prompt(s)</span>
                    {readQuery.data.opening_prompts!.map((turn) => (
                      <TurnCard key={`open-${turn.seq}`} turn={turn} />
                    ))}
                    <span className="rr-label" style={{ marginTop: 4 }}>
                      Resumed Tail
                    </span>
                  </div>
                ) : null}

                {readMode === "window" && (readQuery.data.truncated || readQuery.data.has_more) ? (
                  <div className="rr-notice" style={{ marginBottom: 0 }}>
                    Showing turns starting at <span className="rr-mono">#{currentFromSeq}</span>{" "}
                    (window size limited). Use Next Window to read further turns.
                  </div>
                ) : null}

                {readQuery.data.turns.map((turn) => (
                  <TurnCard key={turn.seq} turn={turn} />
                ))}

                {readMode === "window" &&
                (activeWindowHistory.length > 1 ||
                  (readQuery.data.has_more && readQuery.data.next_seq !== null)) ? (
                  <div className="rr-meta-row" style={{ justifyContent: "space-between" }}>
                    <button
                      type="button"
                      className="rr-btn rr-btn-sm"
                      disabled={activeWindowHistory.length <= 1}
                      onClick={() =>
                        setWindowPaging({
                          sessionId: selectedId,
                          history: activeWindowHistory.slice(0, -1),
                        })
                      }
                    >
                      Previous Window
                    </button>
                    <button
                      type="button"
                      className="rr-btn rr-btn-sm"
                      disabled={!readQuery.data.has_more || readQuery.data.next_seq === null}
                      onClick={() => {
                        const next = readQuery.data?.next_seq;
                        if (next !== null && next !== undefined) {
                          setWindowPaging({
                            sessionId: selectedId,
                            history: [...activeWindowHistory, next],
                          });
                        }
                      }}
                    >
                      Next Window (#{readQuery.data.next_seq ?? "—"})
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </aside>
        </div>
      )}

      <ConfirmDialog
        open={confirmDeleteId !== null}
        title="Hard delete this session?"
        description="This permanently removes the session, every verbatim turn, its FTS5 index entries, and non-private usage events. This cannot be undone."
        confirmLabel="Permanently Delete"
        destructive
        busy={deleteMutation.isPending}
        onCancel={() => setConfirmDeleteId(null)}
        onConfirm={() => {
          if (confirmDeleteId) deleteMutation.mutate(confirmDeleteId);
        }}
      />
    </div>
  );
}
