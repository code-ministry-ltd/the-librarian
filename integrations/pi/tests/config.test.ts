import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readConfig } from "../extensions/librarian/config.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** An environment whose LIBRARIAN_CONFIG names a client.json holding `settings`. */
function envWithConfig(settings: Record<string, unknown> | null): NodeJS.ProcessEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-config-"));
  dirs.push(dir);
  const file = path.join(dir, "client.json");
  if (settings) fs.writeFileSync(file, JSON.stringify(settings));
  return { HOME: dir, LIBRARIAN_CONFIG: file };
}

describe("readConfig", () => {
  it("is dormant without a client.json holding a server URL and token", () => {
    expect(readConfig(envWithConfig(null))).toBeNull();
    expect(readConfig(envWithConfig({ mcpUrl: "https://x" }))).toBeNull();
    expect(readConfig(envWithConfig({ token: "t" }))).toBeNull();
    expect(readConfig(envWithConfig({ mcpUrl: "   ", token: "tok" }))).toBeNull();
  });

  it("reads client.json", () => {
    const cfg = readConfig(
      envWithConfig({ mcpUrl: "https://librarian.example/mcp", token: "tok", machine: "marvin" }),
    );
    expect(cfg).toMatchObject({
      endpoint: "https://librarian.example/mcp",
      token: "tok",
      settings: { machine: "marvin", autoSave: true, allowPrivateMode: true },
    });
  });

  it("ignores the LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN that Librarian 1.x exports", () => {
    const env = {
      ...envWithConfig(null),
      LIBRARIAN_MCP_URL: "https://one-x.example/mcp",
      LIBRARIAN_AGENT_TOKEN: "one-x-token",
    };
    expect(readConfig(env)).toBeNull();

    const configured = {
      ...envWithConfig({ mcpUrl: "https://two-x.example/mcp", token: "two-x-token" }),
      LIBRARIAN_MCP_URL: "https://one-x.example/mcp",
      LIBRARIAN_AGENT_TOKEN: "one-x-token",
    };
    expect(readConfig(configured)).toMatchObject({
      endpoint: "https://two-x.example/mcp",
      token: "two-x-token",
    });
  });
});
