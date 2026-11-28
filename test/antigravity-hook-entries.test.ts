// Antigravity hook entry shells — spawned as real Node child processes against
// both failure paths and a live local Librarian HTTP server.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_SHELF,
  INTAKE_ENABLED_KEY,
  JOURNAL_ENABLED_KEY,
  appendEpisode,
  createLibrarianStore,
} from "@librarian/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempDir, makeTempDir, startHttpServer } from "./helpers.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_DIR = path.join(REPO_ROOT, "integrations", "antigravity");
const SCRIPTS = path.join(PLUGIN_DIR, "scripts");
const ON_STOP = path.join(SCRIPTS, "on-stop.mjs");
const ON_SESSION_START = path.join(SCRIPTS, "on-session-start.mjs");
const ON_SESSION_START_JOURNAL = path.join(SCRIPTS, "on-session-start-journal.mjs");

const TEST_TOKEN = ["agy", "e2e", "tok"].join("-");

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

let tmp = "";
beforeEach(() => {
  tmp = makeTempDir();
});
afterEach(() => {
  if (tmp) cleanupTempDir(tmp);
  tmp = "";
});

function runEntry(
  script: string,
  { stdin = "{}", env = {} }: { stdin?: string; env?: Record<string, string> } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], {
      cwd: PLUGIN_DIR,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: tmp,
        PLUGIN_DATA: path.join(tmp, "plugin-data"),
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => {
      stdout += c;
    });
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

describe("antigravity hooks.json and fail-soft entry contracts", () => {
  it("declares SessionStart and Stop hooks in root hooks.json", () => {
    const hooksPath = path.join(PLUGIN_DIR, "hooks.json");
    const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
    expect(parsed.librarian.SessionStart).toHaveLength(2);
    expect(parsed.librarian.Stop).toHaveLength(1);
    expect(parsed.librarian.Stop[0].command).toContain("./scripts/on-stop.mjs");
  });

  it('on-stop.mjs emits {"decision":"allow"} and exits 0 on malformed stdin or unreachable server', async () => {
    const bad = await runEntry(ON_STOP, { stdin: "{not json" });
    expect(bad.code).toBe(0);
    expect(bad.stderr).toBe("");
    expect(JSON.parse(bad.stdout)).toEqual({ decision: "allow" });

    // Create a real transcript so postDelta actually attempts the unreachable endpoint.
    const transcriptFile = path.join(tmp, "real-transcript.jsonl");
    fs.writeFileSync(
      transcriptFile,
      `${JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-28T20:45:00Z",
        content: "<USER_REQUEST>\nTest unreachable server.\n</USER_REQUEST>",
      })}\n`,
      "utf8",
    );

    const unreachable = await runEntry(ON_STOP, {
      stdin: JSON.stringify({
        conversationId: "conv-unreachable",
        transcriptPath: transcriptFile,
        cwd: tmp,
        hookEventName: "Stop",
      }),
      env: {
        LIBRARIAN_MCP_URL: "http://127.0.0.1:9/mcp",
        LIBRARIAN_AGENT_TOKEN: TEST_TOKEN,
      },
    });
    expect(unreachable.code).toBe(0);
    expect(unreachable.stderr).toBe("");
    expect(JSON.parse(unreachable.stdout)).toEqual({ decision: "allow" });
    const log = fs.readFileSync(path.join(tmp, "plugin-data", "capture.log"), "utf8");
    expect(log).toContain("ship failed");
    expect(log).not.toContain(TEST_TOKEN);
    expect(log).not.toContain("Test unreachable server.");
  });

  it("on-stop.mjs does not hang if stdin stays open", async () => {
    const start = Date.now();
    const res = await new Promise<RunResult>((resolve, reject) => {
      const child = spawn(process.execPath, [ON_STOP], {
        cwd: PLUGIN_DIR,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: tmp,
          PLUGIN_DATA: path.join(tmp, "plugin-data"),
        },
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
      // Deliberately do NOT end child.stdin
    });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ decision: "allow" });
    expect(Date.now() - start).toBeLessThan(6_000);
  });
});

describe("antigravity hooks end-to-end against a live local Librarian server", () => {
  it("injects banner and capped journal on SessionStart and ships prose turns on Stop", async () => {
    const serverDataDir = makeTempDir();
    const store = createLibrarianStore({ dataDir: serverDataDir });
    try {
      store.setSetting(INTAKE_ENABLED_KEY, "true");
      store.setSetting(JOURNAL_ENABLED_KEY, "true");
      for (let i = 1; i <= 12; i += 1) {
        appendEpisode(store.systemJournal(DEFAULT_SHELF), `2026-11-${String(i + 10)}`, {
          key: `agy-c${i}#s1`,
          time: "10:00",
          harness: "antigravity",
          project: "demo-repo",
          bullets: [`antigravity journal entry ${i} `.repeat(90)],
        });
      }
    } finally {
      store.close();
    }

    const server = await startHttpServer({ dataDir: serverDataDir, agentToken: TEST_TOKEN });
    try {
      const env = {
        LIBRARIAN_MCP_URL: `${server.url}/mcp`,
        LIBRARIAN_AGENT_TOKEN: TEST_TOKEN,
      };

      // 1. SessionStart banner + server-features probe
      const bannerRes = await runEntry(ON_SESSION_START, { env });
      expect(bannerRes.code).toBe(0);
      expect(bannerRes.stderr).toBe("");
      const bannerText = JSON.parse(bannerRes.stdout).injectSteps[0].systemMessage
        .systemMessage as string;
      expect(bannerText).toContain("The Librarian is this environment's durable memory");

      // 2. SessionStart journal window capped at <= 9,500 chars
      const journalRes = await runEntry(ON_SESSION_START_JOURNAL, { env });
      expect(journalRes.code).toBe(0);
      expect(journalRes.stderr).toBe("");
      const journalText = JSON.parse(journalRes.stdout).injectSteps[0].systemMessage
        .systemMessage as string;
      expect(journalText.length).toBeGreaterThan(1_000);
      expect(journalText.length).toBeLessThanOrEqual(9_500);
      expect(journalText).toContain("antigravity journal entry 12");

      // 3. Stop captures unwrapped prose to POST /transcript with harness:"antigravity"
      const repoDir = path.join(tmp, "demo-repo");
      fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
      const transcriptFile = path.join(tmp, "transcript.jsonl");
      fs.writeFileSync(
        transcriptFile,
        [
          JSON.stringify({
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-11-28T20:45:00Z",
            content:
              "<USER_REQUEST>\nAlways use pnpm in this repo.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>",
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-11-28T20:45:05Z",
            thinking: "internal reasoning",
            content: "Understood — using pnpm.",
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const stopRes = await runEntry(ON_STOP, {
        env,
        stdin: JSON.stringify({
          conversationId: "conv-live-1",
          transcriptPath: transcriptFile,
          cwd: repoDir,
          hookEventName: "Stop",
        }),
      });
      expect(stopRes.code).toBe(0);
      expect(stopRes.stderr).toBe("");
      expect(JSON.parse(stopRes.stdout)).toEqual({ decision: "allow" });

      // Verify the live server buffered the delta under harness "antigravity" + project "demo-repo"
      const harnessMarker = JSON.parse(
        fs.readFileSync(path.join(serverDataDir, "transcripts", "conv-live-1.harness"), "utf8"),
      );
      expect(harnessMarker).toMatchObject({ harness: "antigravity", project: "demo-repo" });
      const buffered = fs.readFileSync(
        path.join(serverDataDir, "transcripts", "conv-live-1.md"),
        "utf8",
      );
      expect(buffered).toContain("Always use pnpm in this repo.");
      expect(buffered).toContain("Understood — using pnpm.");
      expect(buffered).not.toContain("ADDITIONAL_METADATA");
      expect(buffered).not.toContain("internal reasoning");
    } finally {
      await server.stop();
      cleanupTempDir(serverDataDir);
    }
  });
});
