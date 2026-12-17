import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { it, expect } from "vitest";
import { wireHarness } from "../src/harnesses.js";
import { runInstall } from "../src/commands/install.js";
it("installs only chosen harnesses, retaining other commands in shared hook groups", async ({
  onTestFinished,
}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selected hooks-"));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  for (const dir of [".codex", ".config/opencode", ".gemini/antigravity-cli"])
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  const hook = path.join(home, ".codex/hooks.json");
  const plugin = path.join(home, ".config/opencode/plugins/librarian-capture.ts");
  const target = { mcpUrl: "http://localhost:8787/mcp", token: "synthetic", machine: "desktop" };
  const read = () =>
    JSON.parse(fs.readFileSync(hook, "utf8")) as {
      hooks: { Stop: { hooks: { command: string }[] }[] };
    };
  await runInstall({
    env,
    remoteUrl: "http://localhost:8787",
    token: target.token,
    interactive: true,
    ask: async () => "codex",
    writeOut: () => {},
  });
  expect(fs.existsSync(plugin)).toBe(false);
  const config = read();
  config.hooks.Stop[0]!.hooks.push({ command: "keep-me" });
  fs.writeFileSync(hook, JSON.stringify(config));
  for (const h of ["codex", "opencode", "antigravity"] as const) {
    expect(wireHarness(h, target, { env }).wired).toBe(true);
  }
  const commands = read().hooks.Stop.flatMap((x) => x.hooks.map((y) => y.command));
  expect(commands).toContain("keep-me");
  expect(commands.filter((c) => c.includes("on-stop.mjs"))).toHaveLength(1);
  expect(JSON.stringify(read())).not.toContain(target.token);
  expect(fs.existsSync(plugin)).toBe(true);
  expect(
    fs.existsSync(path.join(home, ".gemini/config/plugins/librarian-capture/scripts/on-stop.mjs")),
  ).toBe(true);
});
