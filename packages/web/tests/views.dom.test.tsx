// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { createLibrarianApiClient, LibrarianApp } from "../src/index.js";
import { CLI_INSTALL_COMMAND, WEB_VERSION } from "../src/version.js";

/**
 * Native Node HTTP fetch helper for `happy-dom` tests (avoids happy-dom's `about:blank` CORS
 * block and happy-dom's browser-spec `Response` stripping `Set-Cookie` on same-process servers).
 * Real `HttpOnly; SameSite=Strict` cookie transport is verified in `api-client.integration.test.ts`
 * under Node's real Fetch/HTTP stack.
 */
function createNodeSessionFetch() {
  let activeBearer = "";
  return async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const headers: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
    }
    if (activeBearer && !headers.authorization) {
      headers.authorization = `Bearer ${activeBearer}`;
    }
    const body = init.body;
    const bodyStr = typeof body === "string" ? body : undefined;
    const bodyBytes = body instanceof Blob ? Buffer.from(await body.arrayBuffer()) : undefined;
    const requestBody = bodyBytes ?? bodyStr;
    if (bodyBytes) headers["content-length"] = String(bodyBytes.length);
    return new Promise<Response>((resolve, reject) => {
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: parsed.port,
          path: `${parsed.pathname}${parsed.search}`,
          method: init.method ?? "GET",
          headers,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            if (parsed.pathname === "/api/auth/login" && res.statusCode === 200 && bodyStr) {
              try {
                const parsedBody = JSON.parse(bodyStr) as { token?: string };
                if (typeof parsedBody.token === "string") activeBearer = parsedBody.token;
              } catch {
                // ignore
              }
            } else if (parsed.pathname === "/api/auth/logout" && res.statusCode === 200) {
              activeBearer = "";
            }
            const respHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (k.toLowerCase() === "set-cookie") continue;
              if (Array.isArray(v)) {
                for (const item of v) respHeaders.append(k, item);
              } else if (typeof v === "string") {
                respHeaders.set(k, v);
              }
            }
            resolve(
              new Response(Buffer.concat(chunks).toString("utf8"), {
                status: res.statusCode ?? 200,
                headers: respHeaders,
              }),
            );
          });
        },
      );
      req.on("error", reject);
      if (requestBody !== undefined) req.write(requestBody);
      req.end();
    });
  };
}

/**
 * Layer 2/3 DOM interactive component suite (happy-dom + React Testing Library)
 * wired directly to a REAL `startLibrarianServer` + REAL Node `node:sqlite` via
 * `server.fetch` (in-process, zero mocked API responses, zero Playwright overhead!).
 */
describe("Reading Room interactive dashboard views (happy-dom + real server-node)", () => {
  const servers: RunningLibrarianServer[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, "", "/");
    document.documentElement.removeAttribute("data-theme");
    // Ensure `<meta name="color-scheme">` exists as in `index.html`.
    if (!document.head.querySelector('meta[name="color-scheme"]')) {
      const meta = document.createElement("meta");
      meta.name = "color-scheme";
      meta.content = "light dark";
      document.head.appendChild(meta);
    } else {
      document.head
        .querySelector('meta[name="color-scheme"]')!
        .setAttribute("content", "light dark");
    }
    // Polyfill HTMLDialogElement.showModal/close in happy-dom if missing.
    if (typeof HTMLDialogElement !== "undefined") {
      if (!HTMLDialogElement.prototype.showModal) {
        HTMLDialogElement.prototype.showModal = function showModal() {
          this.setAttribute("open", "");
        };
      }
      if (!HTMLDialogElement.prototype.close) {
        HTMLDialogElement.prototype.close = function close() {
          this.removeAttribute("open");
          this.dispatchEvent(new Event("close"));
        };
      }
    }
  });

  afterEach(async () => {
    cleanup();
    while (servers.length > 0) await servers.pop()!.close();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  async function bootSeededServer() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-web-dom-"));
    tempDirs.push(dataDir);
    const srv = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const adminToken = srv.configStore.getConfig().adminToken;
    const authHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    const seedFetch = createNodeSessionFetch();

    // Session 1: with compaction + failed tool + usage.
    await seedFetch(`${srv.url}/transcript`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        conv_id: "dom-sess-1",
        harness: "claude",
        project: "the-librarian",
        machine: "workstation",
        turns: [
          {
            seq: 1,
            role: "user",
            ts: "2026-12-14T08:00:00.000Z",
            text: "Fix SQLite backup test.",
          },
          {
            seq: 2,
            role: "tool",
            ts: "2026-12-14T08:01:00.000Z",
            text: "bash(pnpm test) -> error (exit 1)\nAssertionError: boom",
            tool_name: "bash",
            tool_ok: false,
          },
          { seq: 3, role: "compaction", ts: "2026-12-14T08:02:00.000Z", text: "Compacted." },
          {
            seq: 4,
            role: "assistant",
            ts: "2026-12-14T08:03:00.000Z",
            text: "Backup test green.",
          },
        ],
        usage: [
          {
            id: "dom-u-1",
            ts: "2026-12-14T08:03:00.000Z",
            model: "claude-opus-4-6",
            input_uncached: 50_000,
            cache_read: 200_000,
            output: 10_000,
          },
        ],
      }),
    });

    // Session 2: transcript-only (NO usage_events) to prove session-derived facets work!
    await seedFetch(`${srv.url}/transcript`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        conv_id: "dom-sess-2",
        harness: "hermes",
        project: "transcript-only-repo",
        machine: "edge-box",
        turns: [
          {
            seq: 1,
            role: "user",
            ts: "2026-12-14T09:00:00.000Z",
            text: "Verify hermes capture.",
          },
        ],
      }),
    });

    // One MCP search call for Tool Usage view.
    await seedFetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: {
        ...authHeaders,
        "x-librarian-harness": "claude",
        "x-librarian-model": "opus-4.6",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_sessions", arguments: { query: "backup" } },
      }),
    });

    // Real HTTP cookie-jar fetch against the live ephemeral `server-node` port.
    const api = createLibrarianApiClient({
      baseUrl: srv.url,
      fetchImpl: createNodeSessionFetch(),
    });

    return { srv, api, adminToken };
  }

  it("drives LoginGate -> Sessions (failed-tools, facets, resume opening_prompts, hard delete) -> Usage (drill-down & built-in pricing edit) -> Tool Usage -> Settings (live primer guard & pairing) -> Theme toggle & Sign Out", async () => {
    const { api, adminToken } = await bootSeededServer();

    render(<LibrarianApp apiClient={api} />);

    // 1. Starts on LoginGate when unauthenticated; invalid token surfaces error, valid token signs in.
    const tokenInput = await screen.findByLabelText(/access token/i);
    fireEvent.change(tokenInput, { target: { value: "bad_token" } });
    fireEvent.click(screen.getByRole("button", { name: /enter reading room/i }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/invalid access token/i);

    fireEvent.change(tokenInput, { target: { value: adminToken } });
    fireEvent.click(screen.getByRole("button", { name: /enter reading room/i }));

    // 2. Sessions view loads both sessions, AND `transcript-only-repo` / `hermes` / `edge-box` appear in dropdowns!
    expect(await screen.findByText("Fix SQLite backup test.")).toBeTruthy();
    expect(screen.getByText("Verify hermes capture.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "transcript-only-repo" })).toBeTruthy();
      expect(screen.getByRole("option", { name: "hermes" })).toBeTruthy();
      expect(screen.getByRole("option", { name: "edge-box" })).toBeTruthy();
    });

    // Toggling "Failed tools only" WITHOUT a query filters down to `dom-sess-1` and disables Scope!
    const failedCheckbox = screen.getByLabelText(/failed tools only/i);
    fireEvent.click(failedCheckbox);
    await waitFor(() => {
      expect(screen.queryByText("Verify hermes capture.")).toBeNull();
      expect(screen.getByText("Fix SQLite backup test.")).toBeTruthy();
    });
    expect((screen.getByLabelText(/^scope$/i) as HTMLSelectElement).disabled).toBe(true);
    fireEvent.click(failedCheckbox);

    // Select `dom-sess-1`, switch to Resume Context, and verify `opening_prompts` + `resumed_from` render!
    fireEvent.click(screen.getByRole("button", { name: /Fix SQLite backup test\./i }));
    expect(await screen.findByText(/Backup test green\./i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /resume context/i }));
    expect(await screen.findByText(/^Opening Prompt\(s\)$/)).toBeTruthy();
    expect(screen.getByText(/last compaction boundary/i)).toBeTruthy();

    // 3. Usage & Spend: platform drill-down + built-in editable pricing table + click-to-edit + top session jump!
    fireEvent.click(screen.getByRole("button", { name: /usage & spend/i }));
    expect(await screen.findByText(/12-month trend/i)).toBeTruthy();

    // Click `claude` platform row to drill down to `opus-4.6`.
    fireEvent.click(screen.getByRole("button", { name: /claude/i }));
    expect(await screen.findByText(/opus-4\.6/i)).toBeTruthy();

    // Open pricing table: built-in defaults render immediately, clicking Edit pre-fills form & saves override.
    fireEvent.click(screen.getByRole("button", { name: /edit model pricing/i }));
    expect(await screen.findByText(/model pricing table/i)).toBeTruthy();
    const editButtons = screen.getAllByRole("button", { name: /^edit$/i });
    expect(editButtons.length).toBeGreaterThan(0);
    fireEvent.click(editButtons[0]!);
    fireEvent.click(screen.getByRole("button", { name: /save rate/i }));
    expect(await screen.findByText(/saved pricing overrides/i)).toBeTruthy();

    // 4. Tool Usage & Search Quality view renders live `search_sessions` telemetry.
    fireEvent.click(screen.getByRole("button", { name: /tool usage/i }));
    expect(await screen.findByText(/sql escape-hatch rate/i)).toBeTruthy();
    expect(screen.getByText("search_sessions")).toBeTruthy();

    // 5. Settings & Connect: live draft primer preview, >2KB disable guard, and pairing code generation.
    fireEvent.click(screen.getByRole("button", { name: /settings & connect/i }));
    const addendumBox = await screen.findByLabelText(/operator addendum/i);
    // With no paired machines, the hint shows the beta's install command (npm `next`, not 1.x).
    expect(await screen.findByText(CLI_INSTALL_COMMAND)).toBeTruthy();
    fireEvent.change(addendumBox, { target: { value: "Prefer strict TypeScript." } });
    fireEvent.click(screen.getByRole("button", { name: /preview full \/primer\.md/i }));
    expect(screen.getAllByText(/Prefer strict TypeScript\./).length).toBeGreaterThanOrEqual(2);

    // Oversized addendum disables Save Primer Addendum button.
    fireEvent.change(addendumBox, { target: { value: "x".repeat(2050) } });
    expect(
      (screen.getByRole("button", { name: /save primer addendum/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.change(addendumBox, { target: { value: "Prefer strict TypeScript." } });
    fireEvent.click(screen.getByRole("button", { name: /save primer addendum/i }));
    expect(await screen.findByText(/saved global agents\.md/i)).toBeTruthy();

    // Generate Tailscale pairing code.
    fireEvent.click(screen.getByRole("button", { name: /new pairing code/i }));
    expect(await screen.findByText(/single-use pairing code/i)).toBeTruthy();
    expect(
      screen.getByText(
        new RegExp(`install --remote ${window.location.origin} --pair-code [A-Z0-9-]+`),
      ),
    ).toBeTruthy();

    // 6. Theme toggle updates `<meta name="color-scheme">` and `data-theme`.
    fireEvent.click(screen.getByRole("button", { name: /switch to dark theme/i }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.head.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe(
      "dark",
    );

    // 7. Hard Delete via native `<dialog>` confirmation removes session cleanly.
    fireEvent.click(screen.getByRole("button", { name: /^sessions$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Verify hermes capture\./i }));
    fireEvent.click(await screen.findByRole("button", { name: /hard delete/i }));
    fireEvent.click(await screen.findByRole("button", { name: /permanently delete/i }));
    await waitFor(() => {
      expect(screen.queryByText("Verify hermes capture.")).toBeNull();
    });

    // 8. Sign Out clears session and returns to LoginGate.
    fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
    expect(await screen.findByLabelText(/access token/i)).toBeTruthy();
  });

  it("imports a vault from Settings and browses and searches its documents in Sessions", async () => {
    const { api, adminToken } = await bootSeededServer();
    await api.loginWithToken(adminToken);
    window.history.replaceState(null, "", "/settings");
    render(<LibrarianApp apiClient={api} />);

    // Two synthetic Markdown files that cannot fit together in one window.
    const zip = Buffer.from(
      "UEsDBBQAAAAIAKJckl3WUaPfNAAAALiIAAAOAAAAbm90ZXMvaW50cm8ubWTtwQENAAAAwqCs71/CHG5AAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAC8GUEsDBBQAAAAIAKJckl2ZSx18XAAAAFx1AAAUAAAAbm90ZXMvZmllbGQtZ3VpZGUubWTt3bEJhEAQAMD8qlgw/y7eyCbUUxGPXxDt/wNbMJxpZLro96XV2O69LqUMmUesecac09iuT5kAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAF7y/dXI9elU/1BLAQIUAxQAAAAIAKJckl3WUaPfNAAAALiIAAAOAAAAAAAAAAAAAACAAQAAAABub3Rlcy9pbnRyby5tZFBLAQIUAxQAAAAIAKJckl2ZSx18XAAAAFx1AAAUAAAAAAAAAAAAAACAAWAAAABub3Rlcy9maWVsZC1ndWlkZS5tZFBLBQYAAAAAAgACAH4AAADuAAAAAAA=",
      "base64",
    );
    const fileInput = await screen.findByLabelText(/vault zip file/i);
    fireEvent.change(fileInput, {
      target: {
        files: [new File([new Uint8Array(zip)], "vault.zip", { type: "application/zip" })],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /^import vault$/i }));
    expect(await screen.findByText(/2 imported, 0 unchanged\. Found 1 folder/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^sessions$/i }));
    expect(await screen.findByText("Fix SQLite backup test.")).toBeTruthy();
    expect(screen.queryByText(/1\.x vault: notes/i)).toBeNull();

    fireEvent.change(screen.getByLabelText(/^scope$/i), { target: { value: "documents" } });
    expect(await screen.findByRole("button", { name: /1\.x vault: notes/i })).toBeTruthy();
    expect(screen.queryByText("Fix SQLite backup test.")).toBeNull();

    fireEvent.change(screen.getByLabelText(/search query/i), { target: { value: "cobalt" } });
    fireEvent.click(screen.getByRole("button", { name: /^search$/i }));
    expect(await screen.findByText(/1 matches \(fts\)/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /1\.x vault: notes.*cobalt/i }));
    expect(await screen.findByText(/End of guide$/)).toBeTruthy();
  });

  it("supports Cloud extension tabs, custom renderAuthGate, mode=cloud panel hiding, and non-401 error state", async () => {
    const { api: realApi, adminToken } = await bootSeededServer();
    // Org shelves attribute usage to members; the self-hosted seed has none, so decorate the
    // real analytics answer with one member to exercise the Spend by Member table + labels.
    const api = {
      ...realApi,
      getUsageAnalytics: async (params?: Parameters<typeof realApi.getUsageAnalytics>[0]) => {
        const r = await realApi.getUsageAnalytics(params);
        return {
          ...r,
          facets: { ...r.facets, members: ["usr_alice"] },
          breakdowns: {
            members: [{ key: "usr_alice", ...r.overview }],
            projects: [
              { key: "the-librarian", ...r.overview },
              { key: "", ...r.overview },
            ],
          },
        };
      },
    };

    // Render with custom Cloud auth gate & extension tab.
    render(
      <LibrarianApp
        apiClient={api}
        mode="cloud"
        brandBadge="Cloud"
        memberLabel={(id) => (id === "usr_alice" ? "alice@example.test" : id)}
        renderAuthGate={({ onAuthenticated }) => (
          <button
            type="button"
            onClick={async () => {
              await api.loginWithToken(adminToken);
              onAuthenticated();
            }}
          >
            Cloud Magic Link Login
          </button>
        )}
        extensions={[
          {
            id: "billing",
            label: "Billing & Plan",
            render: () => <section>Cloud Billing Slot Content</section>,
          },
        ]}
      />,
    );

    const cloudLoginBtn = await screen.findByRole("button", { name: /cloud magic link login/i });
    fireEvent.click(cloudLoginBtn);

    // The header badge says when this is a pre-release (2.0 beta) build.
    expect(
      await screen.findByText(WEB_VERSION.includes("-") ? "Cloud · Beta" : "Cloud"),
    ).toBeTruthy();

    // Cloud extension tab appears in nav and renders its slot.
    const billingTab = await screen.findByRole("button", { name: /billing & plan/i });
    fireEvent.click(billingTab);
    expect(screen.getByText("Cloud Billing Slot Content")).toBeTruthy();

    // Usage & Spend shows spend per member under the member's display label.
    fireEvent.click(screen.getByRole("button", { name: /usage & spend/i }));
    expect(await screen.findByText(/spend by member/i)).toBeTruthy();
    // Spend by Project: private/projectless usage is an inert row; a project row filters.
    expect(await screen.findByText(/spend by project/i)).toBeTruthy();
    expect(screen.getByText("(none or private)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "the-librarian" }));
    await waitFor(() =>
      expect((screen.getByRole("combobox", { name: /project/i }) as HTMLSelectElement).value).toBe(
        "the-librarian",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "alice@example.test" }));
    await waitFor(() =>
      expect((screen.getByRole("combobox", { name: /member/i }) as HTMLSelectElement).value).toBe(
        "usr_alice",
      ),
    );

    // Note: server returns mode: "self-hosted" in /api/auth/me; verify non-401 500 error shows Retry screen (not LoginGate).
    cleanup();
    const brokenApi = createLibrarianApiClient({
      baseUrl: "http://librarian.local",
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "DOWN", message: "Backend unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
    });
    render(<LibrarianApp apiClient={brokenApi} />);
    expect(await screen.findByText(/unable to reach the librarian/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /retry/i })).toBeTruthy();
  });
});
