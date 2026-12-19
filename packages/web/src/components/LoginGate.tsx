// Self-hosted access-token sign-in gate (`POST /api/auth/login` -> HttpOnly SameSite=Strict cookie).

import { useState, type FormEvent } from "react";
import type { LibrarianApiClient } from "../lib/api.js";
import { DocumentationLink } from "./DocumentationLink.js";
import { CLI_COMMAND } from "../version.js";
import type { ColorScheme } from "../lib/theme.js";

export interface LoginGateProps {
  api: LibrarianApiClient;
  theme: ColorScheme;
  onAuthenticated: () => void;
}

export function LoginGate({ api, theme, onAuthenticated }: LoginGateProps) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const markSrc =
    theme === "dark" ? "/brand/librarian-mark-teal.svg" : "/brand/librarian-mark-light.svg";

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmed = token.trim();
    if (!trimmed) {
      setError("Enter your access token from config.json.");
      return;
    }
    setSubmitting(true);
    try {
      await api.loginWithToken(trimmed);
      setToken("");
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="rr-login-wrap">
      <section className="rr-login-card" aria-labelledby="login-heading">
        <div className="rr-login-inner">
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <img src={markSrc} alt="" aria-hidden="true" className="rr-brand-mark" />
            <div>
              <h1 id="login-heading" style={{ fontSize: "1.3rem" }}>
                The Librarian
              </h1>
              <span className="rr-label">Reading Room · Self-Hosted</span>
            </div>
          </div>

          <p className="rr-muted" style={{ margin: 0, fontSize: "0.9rem" }}>
            Sign in with the admin token the installer showed you. To see it again, run{" "}
            <span className="rr-mono">{CLI_COMMAND} admin-token</span> on the server. Your browser
            keeps an <span className="rr-mono">HttpOnly</span> cookie and never stores the token
            itself.
          </p>

          <DocumentationLink label="Sign-in help" path="/start-here/install/#1-set-up-the-server" />

          {error ? (
            <div className="rr-notice rr-notice-danger" role="alert" style={{ marginBottom: 0 }}>
              {error}
            </div>
          ) : null}

          <form
            onSubmit={handleSubmit}
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
          >
            <label className="rr-field">
              <span className="rr-label">Access Token</span>
              <input
                type="password"
                className="rr-input rr-mono"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="lib_…"
                autoComplete="current-password"
                required
              />
            </label>
            <div>
              <button type="submit" className="rr-btn rr-btn-primary" disabled={submitting}>
                {submitting ? "Signing in…" : "Enter Reading Room"}
              </button>
            </div>
          </form>
        </div>
      </section>
    </main>
  );
}
