// Antigravity `SessionStart` hooks — banner builder, injectSteps JSON formatting,
// byte-identical journal.mjs copy check, and fail-soft entry behaviour.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempDir, makeTempDir } from "./helpers.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = path.join(REPO_ROOT, "integrations", "antigravity", "scripts");
const LIB = path.join(SCRIPTS, "lib");

const banner = await import(path.join(LIB, "banner.mjs"));
const journal = await import(path.join(LIB, "journal.mjs"));

function runScript(
  scriptPath: string,
  env: Record<string, string | undefined>,
  stdin = "{}",
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

describe("antigravity SessionStart banner and injectSteps formatting", () => {
  it("ships a byte-identical copy of integrations/claude/scripts/lib/journal.mjs", () => {
    const claudeJournal = fs.readFileSync(
      path.join(REPO_ROOT, "integrations", "claude", "scripts", "lib", "journal.mjs"),
      "utf8",
    );
    const agyJournal = fs.readFileSync(path.join(LIB, "journal.mjs"), "utf8");
    expect(agyJournal).toBe(claudeJournal);
    expect(journal.JOURNAL_MAX_CHARS).toBe(9_500);
  });

  it("formats Antigravity injectSteps JSON and falls back to {} when empty", () => {
    expect(JSON.parse(banner.formatInjectSteps("Hello world"))).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: "Hello world" } }],
    });
    expect(JSON.parse(banner.formatInjectSteps(""))).toEqual({});
    expect(JSON.parse(banner.formatInjectSteps(null))).toEqual({});
  });

  it("covers every capture-gate state in buildBanner with Antigravity wording", () => {
    const offLocal = banner.buildBanner({
      status: { reachable: true, captureEnabled: true, intakeEnabled: true },
      env: { LIBRARIAN_AUTO_SAVE: "false" },
    });
    expect(offLocal).toContain("LIBRARIAN_AUTO_SAVE=false");
    expect(offLocal).toContain("Antigravity");

    const unreachable = banner.buildBanner({
      status: { reachable: false },
      env: {},
    });
    expect(unreachable).toBe(banner.AWARENESS_LINE);

    const journalOnly = banner.buildBanner({
      status: { reachable: true, captureEnabled: true, intakeEnabled: false },
      env: {},
    });
    expect(journalOnly).toContain("journal only");

    const neverShipped = banner.buildBanner({
      status: { reachable: true, captureEnabled: true, intakeEnabled: true },
      env: {},
      shipping: { everShipped: false },
    });
    expect(neverShipped).toContain("$PLUGIN_DATA");

    const active = banner.buildBanner({
      status: { reachable: true, captureEnabled: true, intakeEnabled: true },
      env: {},
      shipping: { everShipped: true },
    });
    expect(active).toContain("Automatic capture is active");

    const offServer = banner.buildBanner({
      status: { reachable: true, captureEnabled: false, intakeEnabled: false },
      env: {},
    });
    expect(offServer).toContain("OFF server-side");
  });
});

describe("antigravity SessionStart entry scripts (fail-soft)", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = makeTempDir();
  });
  afterEach(() => {
    if (tmp) cleanupTempDir(tmp);
    tmp = "";
  });

  it("on-session-start.mjs emits awareness-only injectSteps JSON when unconfigured and exits 0", async () => {
    const res = await runScript(path.join(SCRIPTS, "on-session-start.mjs"), {
      HOME: tmp,
      PLUGIN_DATA: path.join(tmp, "data"),
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const parsed = JSON.parse(res.stdout);
    expect(parsed.injectSteps[0].systemMessage.systemMessage).toBe(banner.AWARENESS_LINE);
  });

  it("on-session-start-journal.mjs emits {} and exits 0 when unconfigured or LIBRARIAN_JOURNAL=off", async () => {
    const res = await runScript(path.join(SCRIPTS, "on-session-start-journal.mjs"), {
      HOME: tmp,
      PLUGIN_DATA: path.join(tmp, "data"),
      LIBRARIAN_JOURNAL: "off",
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(JSON.parse(res.stdout)).toEqual({});
  });
});
