// Settings & Connect View:
// - <=2 KB Global Primer (`AGENTS.md`) addendum editor with live byte bar + non-duplication warning
// - Optional Session Summaries toggle, tool-breadcrumbs toggle, and retention window
// - Self-hosted OpenAI-compatible / local Marvin titler LLM configuration (zero secrets in SQLite)
// - Full SQLite & JSONL export downloads
// - Connected machines & 10-minute Tailscale/remote pairing codes.

import { DocumentationLink } from "../components/DocumentationLink.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { composePrimer, validatePrimerAddendum } from "@the-librarian/core";
import type { AuthMeResponse, LibrarianApiClient } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { CLI_INSTALL_COMMAND } from "../version.js";

interface SettingsViewProps {
  api: LibrarianApiClient;
  mode: "self-hosted" | "cloud";
  role: AuthMeResponse["role"];
}

function VaultImport({ api }: { api: LibrarianApiClient }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const vaultImport = useMutation({
    mutationFn: (zip: File) => api.importV1Vault(zip),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: ["session-facets"] });
      void qc.invalidateQueries({ queryKey: ["sessions-search"] });
      void qc.invalidateQueries({ queryKey: ["session-read"] });
    },
  });

  return (
    <section className="rr-section" aria-labelledby="vault-import-heading">
      <div className="rr-section-head">
        <h2 id="vault-import-heading" style={{ fontSize: "1.05rem" }}>
          Import 1.x Vault
        </h2>
      </div>
      <p className="rr-muted" style={{ marginTop: 0 }}>
        Choose a 1.x vault ZIP (up to 16 MiB, with up to 32 MiB of Markdown). The server discards
        the ZIP after import and skips unchanged files on repeat uploads. Open Sessions and choose
        the Documents scope to browse or search your imports.
      </p>
      <form
        className="rr-meta-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (file) vaultImport.mutate(file);
        }}
      >
        <label className="rr-field">
          <span className="rr-label">Vault ZIP file</span>
          <input
            type="file"
            className="rr-input"
            accept=".zip,application/zip"
            disabled={vaultImport.isPending}
            onChange={(e) => {
              setFile(e.target.files?.[0] ?? null);
              vaultImport.reset();
            }}
          />
        </label>
        <button
          type="submit"
          className="rr-btn rr-btn-primary"
          style={{ alignSelf: "end" }}
          disabled={!file || vaultImport.isPending}
        >
          {vaultImport.isPending ? "Importing…" : "Import Vault"}
        </button>
      </form>
      {vaultImport.isError ? (
        <div className="rr-notice rr-notice-danger" role="alert" style={{ marginTop: 12 }}>
          {vaultImport.error.message}
        </div>
      ) : null}
      <div role="status">
        {vaultImport.isPending ? (
          <p className="rr-muted" style={{ marginBottom: 0 }}>
            Uploading and importing vault…
          </p>
        ) : vaultImport.data ? (
          <p className="rr-muted" style={{ marginBottom: 0 }}>
            Import complete. {vaultImport.data.imported} imported, {vaultImport.data.skipped}{" "}
            unchanged. Found {vaultImport.data.collections}{" "}
            {vaultImport.data.collections === 1 ? "folder" : "folders"} in the ZIP.
          </p>
        ) : null}
      </div>
    </section>
  );
}

export function SettingsView({ api, mode, role }: SettingsViewProps) {
  const qc = useQueryClient();

  const primerQuery = useQuery({ queryKey: ["primer"], queryFn: () => api.getPrimer() });
  const settingsQuery = useQuery({ queryKey: ["settings"], queryFn: () => api.getSettings() });
  const titlerQuery = useQuery({
    queryKey: ["titler-config"],
    queryFn: () => api.getTitlerConfig(),
    enabled: mode === "self-hosted",
  });
  const devicesQuery = useQuery({
    queryKey: ["devices"],
    queryFn: () => api.getDevices(),
    enabled: mode === "self-hosted",
  });

  // Derived draft states (null = follow server query data, zero cascading effects).
  const [addendumDraft, setAddendumDraft] = useState<string | null>(null);
  const [primerMsg, setPrimerMsg] = useState<string | null>(null);
  const [showComposed, setShowComposed] = useState(false);
  const addendum = addendumDraft ?? primerQuery.data?.addendum ?? "";

  const [summariesDraft, setSummariesDraft] = useState<boolean | null>(null);
  const [breadcrumbsDraft, setBreadcrumbsDraft] = useState<boolean | null>(null);
  const [retentionDraft, setRetentionDraft] = useState<string | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const summariesEnabled = summariesDraft ?? settingsQuery.data?.summaries_enabled ?? false;
  const breadcrumbsEnabled =
    breadcrumbsDraft ?? settingsQuery.data?.tool_breadcrumbs_enabled ?? true;
  const retentionDays =
    retentionDraft ??
    (settingsQuery.data?.retention_days == null ? "" : String(settingsQuery.data.retention_days));

  const [llmBaseUrlDraft, setLlmBaseUrlDraft] = useState<string | null>(null);
  const [llmModelDraft, setLlmModelDraft] = useState<string | null>(null);
  const [llmApiKey, setLlmApiKey] = useState("");
  const [llmMsg, setLlmMsg] = useState<string | null>(null);
  const llmBaseUrl = llmBaseUrlDraft ?? titlerQuery.data?.base_url ?? "";
  const llmModel = llmModelDraft ?? titlerQuery.data?.model ?? "";

  // Pairing code state
  const [latestPairing, setLatestPairing] = useState<{ code: string; expires_at: string } | null>(
    null,
  );

  const primerSave = useMutation({
    mutationFn: (text: string) => api.savePrimer(text),
    onSuccess: (res) => {
      setAddendumDraft(null);
      setPrimerMsg(`Saved Global AGENTS.md (${res.total_bytes} / ${res.max_bytes} bytes).`);
      void qc.invalidateQueries({ queryKey: ["primer"] });
    },
    onError: (err) => setPrimerMsg(err instanceof Error ? err.message : "Failed to save primer."),
  });

  const settingsSave = useMutation({
    mutationFn: () =>
      api.saveSettings({
        summaries_enabled: summariesEnabled,
        tool_breadcrumbs_enabled: breadcrumbsEnabled,
        retention_days: retentionDays ? Number(retentionDays) : null,
      }),
    onSuccess: () => {
      setSummariesDraft(null);
      setBreadcrumbsDraft(null);
      setRetentionDraft(null);
      setSettingsMsg("Shelf settings saved.");
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
    onError: (err) =>
      setSettingsMsg(err instanceof Error ? err.message : "Failed to save settings."),
  });

  const titlerSave = useMutation({
    mutationFn: (clear: boolean) =>
      clear
        ? api.saveTitlerConfig({ clear: true })
        : api.saveTitlerConfig({
            base_url: llmBaseUrl.trim(),
            model: llmModel.trim(),
            ...(llmApiKey.trim() ? { api_key: llmApiKey.trim() } : {}),
          }),
    onSuccess: (res) => {
      setLlmBaseUrlDraft(null);
      setLlmModelDraft(null);
      setLlmApiKey("");
      setLlmMsg(
        res.configured
          ? `Titler configured (${res.model} @ ${res.base_url}).`
          : "Titler cleared (zero-AI mode).",
      );
      void qc.invalidateQueries({ queryKey: ["titler-config"] });
    },
    onError: (err) => setLlmMsg(err instanceof Error ? err.message : "Failed to update titler."),
  });

  const [pairingErr, setPairingErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const pairCommand = latestPairing
    ? `${CLI_INSTALL_COMMAND} --remote ${window.location.origin} --pair-code ${latestPairing.code}`
    : "";

  const pairingCreate = useMutation({
    mutationFn: () => api.createPairingCode(),
    onSuccess: (rec) => {
      setPairingErr(null);
      setLatestPairing(rec);
      setCopied(false);
      void qc.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (err) =>
      setPairingErr(err instanceof Error ? err.message : "Failed to generate pairing code."),
  });

  const deviceRevoke = useMutation({
    mutationFn: (id: string) => api.revokeDevice(id),
    onSuccess: () => {
      setPairingErr(null);
      void qc.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (err) =>
      setPairingErr(err instanceof Error ? err.message : "Failed to revoke device."),
  });

  const primerValidation = validatePrimerAddendum(addendum);
  const overLimit = !primerValidation.ok;
  const pct = Math.min(
    100,
    Math.round((primerValidation.totalBytes / primerValidation.maxBytes) * 100),
  );

  return (
    <div>
      <header className="rr-page-head">
        <div>
          <h1 className="rr-page-title">Settings &amp; Connect</h1>
          <span className="rr-muted">
            Global Primer (AGENTS.md), optional session summaries, retention, exports, and paired
            machines.
          </span>
        </div>
        <DocumentationLink path="/guides/dashboard/#settings--connect" />
      </header>

      {role === "owner" || role === "admin" ? <VaultImport api={api} /> : null}

      <section className="rr-section" aria-labelledby="primer-heading">
        <div className="rr-section-head">
          <div>
            <h2 id="primer-heading" style={{ fontSize: "1.1rem" }}>
              Global Primer (<span className="rr-mono">AGENTS.md</span> Addendum)
            </h2>
            <span className="rr-muted">
              Delivered verbatim via <span className="rr-mono">GET /primer.md</span> and MCP{" "}
              <span className="rr-mono">initialize</span> instructions.
            </span>
          </div>
          <span className={`rr-pill ${overLimit ? "rr-pill-danger" : "rr-pill-copper"}`}>
            {primerValidation.totalBytes} / {primerValidation.maxBytes} UTF-8 bytes
          </span>
        </div>

        <div className="rr-notice">
          <strong>Global scope warning:</strong> This addendum is injected into{" "}
          <em>every wired harness and every repository</em>. Keep it short, timeless, and
          cross-project — do not duplicate or contradict repository-level{" "}
          <span className="rr-mono">AGENTS.md</span> or <span className="rr-mono">CLAUDE.md</span>{" "}
          rules here.
        </div>

        <div className="rr-progress-bar" aria-hidden="true" style={{ marginBottom: 12 }}>
          <div
            className={`rr-progress-fill ${overLimit ? "rr-progress-fill-over" : ""}`}
            style={{ width: `${pct}%` }}
          />
        </div>

        <label className="rr-field">
          <span className="rr-label">Operator Addendum</span>
          <textarea
            className="rr-textarea rr-mono"
            rows={5}
            value={addendum}
            onChange={(e) => setAddendumDraft(e.target.value)}
            placeholder="Optional global preferences (e.g. 'Always prefer pnpm; never push directly to main.')…"
          />
        </label>

        {primerMsg ? (
          <p className="rr-muted" style={{ marginTop: 8, marginBottom: 0 }}>
            {primerMsg}
          </p>
        ) : null}

        <div className="rr-meta-row" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="rr-btn rr-btn-primary"
            disabled={overLimit || primerSave.isPending}
            onClick={() => primerSave.mutate(addendum)}
          >
            {primerSave.isPending ? "Saving…" : "Save Primer Addendum"}
          </button>
          <button type="button" className="rr-btn" onClick={() => setShowComposed((v) => !v)}>
            {showComposed ? "Hide Full /primer.md" : "Preview Full /primer.md"}
          </button>
        </div>

        {showComposed ? (
          <pre className="rr-turn-body rr-turn-body-mono" style={{ marginTop: 12 }}>
            {composePrimer(addendum)}
          </pre>
        ) : null}
      </section>

      <div className="rr-settings-grid">
        <section className="rr-section" aria-labelledby="shelf-settings-heading">
          <div className="rr-section-head">
            <h2 id="shelf-settings-heading" style={{ fontSize: "1.05rem" }}>
              Archive, Summaries &amp; Retention
            </h2>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <label className="rr-checkbox-label">
              <input
                type="checkbox"
                checked={summariesEnabled}
                onChange={(e) => setSummariesDraft(e.target.checked)}
              />
              <span>
                Enable optional session title &amp; 2-line summary (bounded ≤2K-token skeleton)
              </span>
            </label>

            <label className="rr-checkbox-label">
              <input
                type="checkbox"
                checked={breadcrumbsEnabled}
                onChange={(e) => setBreadcrumbsDraft(e.target.checked)}
              />
              <span>Capture failure-aware tool-call breadcrumbs (~2 KB stderr tail on error)</span>
            </label>

            <label className="rr-field" style={{ maxWidth: 260 }}>
              <span className="rr-label">L2 Turn Retention (preserves usage_daily)</span>
              <select
                className="rr-select rr-mono"
                value={retentionDays}
                onChange={(e) => setRetentionDraft(e.target.value)}
              >
                <option value="">Keep indefinitely (default)</option>
                <option value="30">30 days</option>
                <option value="90">90 days</option>
                <option value="180">180 days</option>
                <option value="365">365 days</option>
              </select>
            </label>

            {settingsMsg ? (
              <p className="rr-muted" style={{ margin: 0 }}>
                {settingsMsg}
              </p>
            ) : null}

            <div>
              <button
                type="button"
                className="rr-btn"
                disabled={settingsSave.isPending}
                onClick={() => settingsSave.mutate()}
              >
                {settingsSave.isPending ? "Saving…" : "Save Shelf Settings"}
              </button>
            </div>
          </div>
        </section>

        {mode === "self-hosted" ? (
          <section className="rr-section" aria-labelledby="titler-llm-heading">
            <div className="rr-section-head">
              <div>
                <h2 id="titler-llm-heading" style={{ fontSize: "1.05rem" }}>
                  Optional Session Titler Model
                </h2>
                <span className="rr-muted">
                  Stored in <span className="rr-mono">config.json</span> (0600), never in SQLite.
                </span>
              </div>
              <span className="rr-pill rr-pill-copper">
                {titlerQuery.data?.configured ? "configured" : "zero-AI"}
              </span>
            </div>

            <form
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
              onSubmit={(e) => {
                e.preventDefault();
                titlerSave.mutate(false);
              }}
            >
              <label className="rr-field">
                <span className="rr-label">OpenAI-Compatible Base URL</span>
                <input
                  type="url"
                  className="rr-input rr-mono"
                  value={llmBaseUrl}
                  onChange={(e) => setLlmBaseUrlDraft(e.target.value)}
                  placeholder="http://marvin:8080/v1"
                  required
                />
              </label>

              <label className="rr-field">
                <span className="rr-label">Model Name</span>
                <input
                  type="text"
                  className="rr-input rr-mono"
                  value={llmModel}
                  onChange={(e) => setLlmModelDraft(e.target.value)}
                  placeholder="qwen3.8-flash-next"
                  required
                />
              </label>

              <label className="rr-field">
                <span className="rr-label">
                  API Key (optional for local models
                  {titlerQuery.data?.has_api_key ? " · key stored" : ""})
                </span>
                <input
                  type="password"
                  className="rr-input rr-mono"
                  value={llmApiKey}
                  onChange={(e) => setLlmApiKey(e.target.value)}
                  placeholder={
                    titlerQuery.data?.has_api_key ? "Leave blank to keep existing" : "Optional"
                  }
                />
              </label>

              {llmMsg ? (
                <p className="rr-muted" style={{ margin: 0 }}>
                  {llmMsg}
                </p>
              ) : null}

              <div className="rr-meta-row">
                <button type="submit" className="rr-btn" disabled={titlerSave.isPending}>
                  Save Model
                </button>
                {titlerQuery.data?.configured ? (
                  <button
                    type="button"
                    className="rr-btn rr-btn-danger"
                    disabled={titlerSave.isPending}
                    onClick={() => titlerSave.mutate(true)}
                  >
                    Disable (Zero-AI)
                  </button>
                ) : null}
              </div>
            </form>
          </section>
        ) : null}
      </div>

      {mode === "self-hosted" ? (
        <div className="rr-settings-grid">
          <section className="rr-section" aria-labelledby="pairing-heading">
            <div className="rr-section-head">
              <div>
                <h2 id="pairing-heading" style={{ fontSize: "1.05rem" }}>
                  Connected Machines &amp; Tailscale Pairing
                </h2>
                <span className="rr-muted">
                  Pair another laptop or workstation over Tailscale with a single-use 10-minute
                  code.
                </span>
              </div>
              <button
                type="button"
                className="rr-btn"
                disabled={pairingCreate.isPending}
                onClick={() => pairingCreate.mutate()}
              >
                {pairingCreate.isPending ? "Generating…" : "New Pairing Code"}
              </button>
            </div>

            {pairingErr ? (
              <div className="rr-notice rr-notice-danger" role="alert">
                {pairingErr}
              </div>
            ) : null}

            {latestPairing ? (
              <div className="rr-notice">
                <span className="rr-label">Single-use pairing code</span>
                <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 4 }}>
                  <code className="rr-mono" style={{ fontSize: "1.25rem", fontWeight: 500 }}>
                    {latestPairing.code}
                  </code>
                  <span className="rr-mono rr-muted">
                    Expires {formatDateTime(latestPairing.expires_at)}
                  </span>
                </div>
                <span className="rr-label" style={{ display: "block", marginTop: 12 }}>
                  Run on the machine to pair
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 4 }}>
                  <code id="pair-command" className="rr-mono" style={{ overflowWrap: "anywhere" }}>
                    {pairCommand}
                  </code>
                  <button
                    type="button"
                    className="rr-btn rr-btn-sm"
                    onClick={() => {
                      // The Clipboard API needs a secure origin; over plain http, select the
                      // command so it can be copied by hand.
                      const selectCommand = () => {
                        const el = document.getElementById("pair-command");
                        if (el) window.getSelection()?.selectAllChildren(el);
                      };
                      if (!navigator.clipboard) return selectCommand();
                      navigator.clipboard
                        .writeText(pairCommand)
                        .then(() => setCopied(true), selectCommand);
                    }}
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>
            ) : null}

            {(devicesQuery.data?.devices.length ?? 0) === 0 ? (
              <p className="rr-muted" style={{ margin: 0 }}>
                No remote machines paired yet. Run{" "}
                <span className="rr-mono">{CLI_INSTALL_COMMAND}</span> on another machine and paste
                a pairing code.
              </p>
            ) : (
              <div className="rr-table-wrap">
                <table className="rr-table">
                  <thead>
                    <tr>
                      <th>Machine Label</th>
                      <th>Paired</th>
                      <th>Last Active</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {(devicesQuery.data?.devices ?? []).map((d) => (
                      <tr key={d.id}>
                        <td className="rr-mono">{d.label}</td>
                        <td className="rr-mono">{formatDateTime(d.created_at)}</td>
                        <td className="rr-mono">{formatDateTime(d.last_used_at)}</td>
                        <td className="rr-num">
                          <button
                            type="button"
                            className="rr-btn rr-btn-sm rr-btn-danger"
                            disabled={deviceRevoke.isPending}
                            onClick={() => deviceRevoke.mutate(d.id)}
                          >
                            Revoke
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="rr-section" aria-labelledby="exports-heading">
            <div className="rr-section-head">
              <h2 id="exports-heading" style={{ fontSize: "1.05rem" }}>
                Exports &amp; Local Ignore
              </h2>
            </div>
            <p className="rr-muted" style={{ marginTop: 0 }}>
              Download a full atomic SQLite snapshot or NDJSON/JSONL transcript &amp; rollup export
              at any time. Exports never contain credentials or API keys.
            </p>
            <div className="rr-meta-row" style={{ marginBottom: 14 }}>
              <a
                href={api.exportUrl("sqlite")}
                download="librarian-backup.sqlite"
                className="rr-btn"
              >
                Download SQLite Backup
              </a>
              <a href={api.exportUrl("jsonl")} download="librarian-export.jsonl" className="rr-btn">
                Download JSONL Export
              </a>
            </div>
            <p className="rr-muted" style={{ margin: 0, fontSize: "0.85rem" }}>
              To exclude specific folders from capture on a client machine, place a{" "}
              <span className="rr-mono">.librarianignore</span> file in the repo root (same glob
              syntax as <span className="rr-mono">.gitignore</span>).
            </p>
          </section>
        </div>
      ) : null}
    </div>
  );
}
