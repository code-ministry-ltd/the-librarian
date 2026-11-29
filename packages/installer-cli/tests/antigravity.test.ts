import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRunner, setRunner } from "../src/exec.js";
import {
  antigravity,
  resetAntigravityPluginFetcher,
  setAntigravityPluginFetcher,
} from "../src/harnesses/antigravity.js";
import { FakeRunner } from "./helpers.js";

const CFG = {
  mcpUrl: "https://x.example/mcp",
  token: ["agy", "cli", "tok"].join("-"),
  serverUrl: "https://x.example",
};

const PLUGIN_URL =
  "https://github.com/code-ministry-ltd/the-librarian/tree/main/integrations/antigravity";

let origHome: string | undefined;
let tmpHome = "";

beforeEach(() => {
  origHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-agy-test-"));
  process.env.HOME = tmpHome;
});

afterEach(() => {
  resetRunner();
  resetAntigravityPluginFetcher();
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  tmpHome = "";
});

describe("antigravity harness", () => {
  it("detect: not installed when `agy` is absent from PATH", async () => {
    setRunner(new FakeRunner());
    await expect(antigravity.detect()).resolves.toEqual({ installed: false });
  });

  it("detect: not installed when CLI is present but plugin not listed", async () => {
    setRunner(
      new FakeRunner().withWhich("agy").onRun("agy", ["plugin", "list", "--json"], {
        stdout: JSON.stringify([{ name: "other-plugin", enabled: true, version: "1.0.0" }]),
      }),
    );
    await expect(antigravity.detect()).resolves.toEqual({ installed: false });
  });

  it("detect: installed + version parsed from `agy plugin list --json`", async () => {
    setRunner(
      new FakeRunner().withWhich("agy").onRun("agy", ["plugin", "list", "--json"], {
        stdout: JSON.stringify([
          { name: "the-librarian", enabled: true, version: "1.52.0", source: "antigravity" },
        ]),
      }),
    );
    await expect(antigravity.detect()).resolves.toEqual({ installed: true, version: "1.52.0" });
  });

  it("detect: installed with undefined version when version omitted in JSON", async () => {
    setRunner(
      new FakeRunner().withWhich("agy").onRun("agy", ["plugin", "list", "--json"], {
        stdout: JSON.stringify([{ name: "the-librarian", enabled: false }]),
      }),
    );
    await expect(antigravity.detect()).resolves.toEqual({ installed: true });
  });

  it("detect: returns not installed on non-zero exit or invalid JSON", async () => {
    setRunner(
      new FakeRunner().withWhich("agy").onRun("agy", ["plugin", "list", "--json"], {
        code: 1,
        stderr: "failed",
      }),
    );
    await expect(antigravity.detect()).resolves.toEqual({ installed: false });

    setRunner(
      new FakeRunner().withWhich("agy").onRun("agy", ["plugin", "list", "--json"], {
        stdout: "not-json",
      }),
    );
    await expect(antigravity.detect()).resolves.toEqual({ installed: false });
  });

  it("install: runs `agy plugin install` and prints disabled-until-configured activation hint", async () => {
    const r = new FakeRunner().withWhich("agy");
    setRunner(r);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await antigravity.install(CFG);
      expect(r.ran("agy", ["plugin", "install", PLUGIN_URL])).toBe(true);
      const hint = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(hint).toContain("/plugin");
      expect(hint).toContain("LIBRARIAN_MCP_URL");
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("install: surfaces CLI error on non-zero exit", async () => {
    setRunner(
      new FakeRunner().withWhich("agy").onRun("agy", ["plugin", "install", PLUGIN_URL], {
        code: 1,
        stderr: "network unreachable",
      }),
    );
    await expect(antigravity.install(CFG)).rejects.toThrow(
      /agy plugin install failed: network unreachable/,
    );
  });

  it("update: re-runs `agy plugin install` idempotently", async () => {
    const r = new FakeRunner().withWhich("agy");
    setRunner(r);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await antigravity.update(CFG);
      expect(r.ran("agy", ["plugin", "install", PLUGIN_URL])).toBe(true);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("install/detect/uninstall Desktop fallback when `agy` is not on PATH", async () => {
    setRunner(new FakeRunner());
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-agy-fixture-"));
    try {
      fs.writeFileSync(
        path.join(fixture, "plugin.json"),
        JSON.stringify({ name: "the-librarian", version: "1.54.1" }),
      );
      setAntigravityPluginFetcher(async () => fixture);

      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await antigravity.install(CFG);
        const hint = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
        expect(hint).toContain("Skills & Customizations");
        expect(hint).toContain("LIBRARIAN_MCP_URL");
      } finally {
        stderrSpy.mockRestore();
      }

      const installedManifest = path.join(
        tmpHome,
        ".gemini",
        "config",
        "plugins",
        "the-librarian",
        "plugin.json",
      );
      expect(fs.existsSync(installedManifest)).toBe(true);
      await expect(antigravity.detect()).resolves.toEqual({ installed: true, version: "1.54.1" });

      await antigravity.uninstall();
      expect(fs.existsSync(installedManifest)).toBe(false);
      await expect(antigravity.detect()).resolves.toEqual({ installed: false });
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });

  it("uninstall: runs `agy plugin uninstall the-librarian`; no-op when CLI absent", async () => {
    const r = new FakeRunner().withWhich("agy");
    setRunner(r);
    await antigravity.uninstall();
    expect(r.ran("agy", ["plugin", "uninstall", "the-librarian"])).toBe(true);

    const empty = new FakeRunner();
    setRunner(empty);
    await expect(antigravity.uninstall()).resolves.toBeUndefined();
    expect(empty.calls.filter((c) => c.cmd === "agy")).toHaveLength(0);
  });

  it("never logs or passes the token anywhere", async () => {
    const r = new FakeRunner().withWhich("agy");
    setRunner(r);
    await antigravity.install(CFG);
    expect(JSON.stringify(r.calls)).not.toContain(CFG.token);
  });
});
