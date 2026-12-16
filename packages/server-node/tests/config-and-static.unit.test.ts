import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_ACTIVE_PAIRING_CODES,
  openConfigStore,
  PAIRING_CODE_TTL_MS,
  resolveStaticDir,
  serveStaticAsset,
} from "../src/index.js";

describe("config.ts & static.ts invariants (Layer 1 unit tests)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("persists config across reloads and tightens pre-existing loose config.json permissions to 0600", () => {
    const dir = makeTempDir("librarian-cfg-reload-");
    const store1 = openConfigStore(dir);
    const firstToken = store1.getConfig().adminToken;
    const code = store1.createPairingCode(1_000).code;
    const paired = store1.exchangePairingCode(code, "laptop-1", 1_500);
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    store1.setTitlerLlm({ baseUrl: "http://marvin:8080/v1/", model: "qwen3.8-flash-next" });

    // Loosen permissions to simulate a manually edited file, then reload.
    fs.chmodSync(store1.configPath, 0o644);
    const store2 = openConfigStore(dir);
    expect(fs.statSync(store2.configPath).mode & 0o777).toBe(0o600);
    expect(store2.getConfig().adminToken).toBe(firstToken);
    expect(store2.verifyToken(paired.token)).toMatchObject({ valid: true, kind: "device" });
    expect(store2.getPublicTitlerConfig()).toEqual({
      configured: true,
      base_url: "http://marvin:8080/v1",
      model: "qwen3.8-flash-next",
      has_api_key: false,
    });
  });

  it("createDevice mints a persisted member token (never admin), trims labels and refuses blank ones", () => {
    const dir = makeTempDir("librarian-create-device-");
    const store = openConfigStore(dir);
    const { token, device } = store.createDevice(`  ${"m".repeat(100)}  `);
    expect(device.label).toBe("m".repeat(80));
    expect(token).not.toBe(store.getConfig().adminToken);
    expect(store.verifyToken(token)).toMatchObject({ valid: true, kind: "device" });
    // Survives a reload (the running server reads it on restart).
    expect(openConfigStore(dir).verifyToken(token)).toMatchObject({ valid: true, kind: "device" });
    expect(fs.readFileSync(path.join(dir, "config.json"), "utf8")).not.toContain(token);
    expect(() => store.createDevice("   ")).toThrow(/label is required/);
  });

  it("enforces pairing code TTL expiry, active-code cap eviction, and blank-label validation", () => {
    const dir = makeTempDir("librarian-cfg-pair-");
    const store = openConfigStore(dir);
    const t0 = 1_700_000_000_000;

    // Generate MAX + 2 codes; oldest codes must be evicted cleanly.
    const issued: string[] = [];
    for (let i = 0; i < MAX_ACTIVE_PAIRING_CODES + 2; i++) {
      issued.push(store.createPairingCode(t0 + i * 1000).code);
    }
    expect(store.activePairingCodeCount(t0 + 10_000)).toBe(MAX_ACTIVE_PAIRING_CODES);

    // First (evicted) code fails.
    expect(store.exchangePairingCode(issued[0]!, "box-a", t0 + 10_000)).toMatchObject({
      ok: false,
      code: "INVALID_CODE",
    });

    // Blank label returns INVALID_LABEL without consuming the valid code.
    const latest = issued[issued.length - 1]!;
    expect(store.exchangePairingCode(latest, "   ", t0 + 10_000)).toMatchObject({
      ok: false,
      code: "INVALID_LABEL",
    });

    // After PAIRING_CODE_TTL_MS, remaining codes expire.
    expect(
      store.exchangePairingCode(
        latest,
        "box-b",
        t0 + (MAX_ACTIVE_PAIRING_CODES + 2) * 1000 + PAIRING_CODE_TTL_MS,
      ),
    ).toMatchObject({
      ok: false,
      code: "INVALID_CODE",
    });
  });

  it("rejects invalid titler baseUrl schemes and embedded credentials", () => {
    const dir = makeTempDir("librarian-cfg-llm-");
    const store = openConfigStore(dir);
    expect(() => store.setTitlerLlm({ baseUrl: "file:///etc/passwd", model: "x" })).toThrow(
      /http/i,
    );
    expect(() =>
      store.setTitlerLlm({ baseUrl: "https://user:pass@example.com/v1", model: "x" }),
    ).toThrow(/credentials/i);
  });

  it("blocks extensionless traversal, null bytes, and symlinks pointing outside staticDir", () => {
    const outer = makeTempDir("librarian-static-outer-");
    const staticDir = path.join(outer, "public");
    fs.mkdirSync(staticDir, { recursive: true });
    fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html>ok");
    const secretFile = path.join(outer, "secret.txt");
    fs.writeFileSync(secretFile, "TOP_SECRET_VALUE");
    fs.symlinkSync(secretFile, path.join(staticDir, "escape.txt"));

    // Extensionless traversal (encoded slash `%2f` survives WHATWG URL normalization) returns 404,
    // NOT 200 index.html fallback.
    const extlessTraversal = serveStaticAsset(
      new Request("http://librarian.local/%2e%2e%2fetc%2fpasswd"),
      staticDir,
    );
    expect(extlessTraversal?.status).toBe(404);

    // Null byte returns 400.
    const nullByte = serveStaticAsset(
      new Request("http://librarian.local/index.html%00.js"),
      staticDir,
    );
    expect(nullByte?.status).toBe(400);

    // Symlink pointing outside staticDir is refused with 404.
    const symlinkEscape = serveStaticAsset(
      new Request("http://librarian.local/escape.txt"),
      staticDir,
    );
    expect(symlinkEscape?.status).toBe(404);

    // Missing asset with file extension returns 404 (not index.html).
    const missingPng = serveStaticAsset(
      new Request("http://librarian.local/missing.png"),
      staticDir,
    );
    expect(missingPng?.status).toBe(404);
  });

  it("resolves --static-dir overrides, opt-out sentinels, and sibling dist-app auto-discovery", () => {
    const fakeRepo = makeTempDir("librarian-resolve-static-");
    const fakeServerDist = path.join(fakeRepo, "packages", "server-node", "dist");
    const fakeWebDist = path.join(fakeRepo, "packages", "web", "dist-app");
    fs.mkdirSync(fakeServerDist, { recursive: true });
    fs.mkdirSync(fakeWebDist, { recursive: true });

    // Without sibling index.html, does not return the empty fakeWebDist directory.
    expect(resolveStaticDir(undefined, fakeServerDist)).not.toBe(fakeWebDist);

    // With index.html in sibling packages/web/dist-app, auto-discovers it ahead of node_modules.
    fs.writeFileSync(path.join(fakeWebDist, "index.html"), "<!doctype html>ok");
    expect(resolveStaticDir(undefined, fakeServerDist)).toBe(fakeWebDist);

    // An explicit folder wins; "none" / "off" explicitly disable static serving.
    expect(resolveStaticDir("/custom/ui", fakeServerDist)).toBe("/custom/ui");
    expect(resolveStaticDir("none", fakeServerDist)).toBeNull();
    expect(resolveStaticDir("OFF", fakeServerDist)).toBeNull();

    // Installed-package resolution via `node_modules/@the-librarian/web` (using real package.json exports).
    const realWebPkg = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, "../../web/package.json"), "utf8"),
    ) as { name: string; exports?: Record<string, unknown> };
    const installedApp = makeTempDir("librarian-installed-pkg-");
    const installedServerDist = path.join(installedApp, "dist");
    const installedWebDir = path.join(installedApp, "node_modules", "@the-librarian", "web");
    const installedWebDist = path.join(installedWebDir, "dist-app");
    fs.mkdirSync(installedServerDist, { recursive: true });
    fs.mkdirSync(installedWebDist, { recursive: true });
    fs.writeFileSync(path.join(installedWebDir, "package.json"), JSON.stringify(realWebPkg));
    fs.writeFileSync(path.join(installedWebDist, "index.html"), "<!doctype html>installed");
    expect(resolveStaticDir(undefined, installedServerDist)).toBe(installedWebDist);
  });
});
