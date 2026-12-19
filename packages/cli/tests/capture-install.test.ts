import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { it, expect } from "vitest";
import { wireHarness } from "../src/harnesses.js";
import { runInstall } from "../src/commands/install.js";
import { runCli } from "../src/index.js";
it("installs only chosen harnesses, retaining other commands in shared hook groups", async ({
  onTestFinished,
}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selected hooks-"));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  for (const dir of [".codex", ".config/opencode", ".gemini/antigravity-cli"])
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  const hook = path.join(home, ".codex/hooks.json");
  const plugin = path.join(home, ".config/opencode/plugins/librarian-capture/server.ts");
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

it("replaces stale Beta 1 Codex hooks while preserving unrelated hooks", ({ onTestFinished }) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-legacy-hooks-"));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  const hook = path.join(home, ".codex/hooks.json");
  fs.writeFileSync(
    hook,
    JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [
              { command: "node /old/beta1/scripts/on-stop.mjs # the-librarian-codex" },
              { command: "node /hooks/audit.mjs # the-librarian-codex-audit" },
              { command: "keep-me" },
            ],
          },
        ],
      },
    }),
  );

  const result = wireHarness(
    "codex",
    { mcpUrl: "http://localhost:8787/mcp", token: "synthetic", machine: "desktop" },
    { env: { HOME: home } },
  );
  expect(result.wired).toBe(true);
  const config = JSON.parse(fs.readFileSync(hook, "utf8")) as {
    hooks: { Stop: { hooks: { command: string }[] }[] };
  };
  const commands = config.hooks.Stop.flatMap((group) => group.hooks.map((entry) => entry.command));
  expect(commands).toContain("keep-me");
  expect(commands).toContain("node /hooks/audit.mjs # the-librarian-codex-audit");
  expect(commands.some((command) => command.endsWith(" # the-librarian-codex"))).toBe(false);
});

it("keeps unrelated Antigravity hooks when reinstalling", ({ onTestFinished }) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-"));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const hooks = path.join(home, ".gemini/config/plugins/librarian-capture/hooks.json");
  fs.mkdirSync(path.dirname(hooks), { recursive: true });
  fs.writeFileSync(hooks, JSON.stringify({ librarian: { Stop: [{ command: "keep-me" }] } }));
  wireHarness(
    "antigravity",
    { mcpUrl: "http://localhost/mcp", token: "test", machine: "test" },
    { env: { HOME: home } },
  );
  expect(fs.readFileSync(hooks, "utf8")).toContain("keep-me");
});

it.each(["none", "invalid"])("does not configure agents on %s", async (answer) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "choice-"));
  try {
    fs.mkdirSync(path.join(home, ".codex"));
    const result = await runInstall({
      env: { HOME: home },
      interactive: true,
      ask: async () => answer,
      remoteUrl: "http://localhost:8787",
      token: "test",
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(result.exitCode).toBe(answer === "none" ? 0 : 1);
    expect(fs.readdirSync(path.join(home, ".codex"))).toEqual([]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it.for(["CLI", "manual"])(
  "keeps 1.x Codex wiring from a %s install until the user chooses to switch",
  async (setup, { onTestFinished }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-v1-"));
    onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
    const dir = path.join(home, ".codex");
    fs.mkdirSync(dir);
    const config = path.join(dir, "config.toml");
    const hooks = path.join(dir, "hooks.json");
    const legacyConfig = [
      ...(setup === "CLI" ? ['# librarian-config-version = "1"'] : []),
      "[mcp_servers.librarian]",
      'url = "http://localhost:3839/mcp"',
      'bearer_token_env_var = "LIBRARIAN_AGENT_TOKEN"',
      "",
    ].join("\n");
    const legacyHooks = JSON.stringify({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                command:
                  'LIBRARIAN_CODEX_ROOT="/old" node "/old/scripts/on-stop.mjs" # the-librarian-codex',
              },
            ],
          },
        ],
      },
    });
    fs.writeFileSync(config, legacyConfig);
    fs.writeFileSync(hooks, legacyHooks);
    const output: string[] = [];
    const args = [
      "install",
      "--remote",
      "http://localhost:8787",
      "--token",
      "synthetic",
      "--harnesses",
      "codex",
    ];
    const deps = { env: { HOME: home }, writeOut: (line: string) => output.push(line) };

    expect(await runCli(args, deps)).toBe(0);
    expect(output.join("\n")).toContain("--switch-codex");
    expect(fs.readFileSync(config, "utf8")).toBe(legacyConfig);
    expect(fs.readFileSync(hooks, "utf8")).toBe(legacyHooks);

    expect(await runCli([...args, "--switch-codex"], deps)).toBe(0);
    expect(fs.readFileSync(config, "utf8")).toContain("http://localhost:8787/mcp");
    expect(fs.readFileSync(config, "utf8")).not.toContain("LIBRARIAN_AGENT_TOKEN");
    expect(fs.readFileSync(hooks, "utf8")).not.toContain("/old/scripts");
    output.length = 0;
    expect(await runCli(["update"], deps)).toBe(0);
    expect(output.join("\n")).not.toContain("--switch-codex");
  },
);
