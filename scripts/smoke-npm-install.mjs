#!/usr/bin/env node
// Fresh-machine install smoke: pack the publishable packages, install only the CLI into an
// empty directory with an empty HOME (as `npx @the-librarian/cli` would from npm), then run
// `librarian install`, start the server, and check /healthz, the dashboard, and MCP.
//
// Run after `pnpm build`. Exits non-zero on any failure.
import { spawnSync, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPOSITORY = "git+https://github.com/code-ministry-ltd/the-librarian.git";
// Everything the release workflow publishes; the smoke installs the CLI's part of it.
const PUBLISHED = [
  "packages/core",
  "packages/web",
  "packages/server-node",
  "packages/cli",
  "integrations/cordis",
  "integrations/pi",
];
const CLI_CLOSURE = new Set([
  "@the-librarian/core",
  "@the-librarian/web",
  "@the-librarian/server-node",
]);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-npm-smoke-"));
const tarballs = path.join(work, "tgz");
const app = path.join(work, "app");
const home = path.join(work, "home");
const PORT = String(18_000 + Math.floor(Math.random() * 1000));
// The variables Librarian 1.x exports, pointing nowhere useful: 2.x must ignore every one.
const env = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: "",
  XDG_DATA_HOME: "",
  XDG_STATE_HOME: "",
  LIBRARIAN_MCP_URL: "http://127.0.0.1:9/mcp",
  LIBRARIAN_AGENT_TOKEN: "one-x-token-not-for-2x",
  LIBRARIAN_DATA_DIR: path.join(work, "one-x-data"),
  LIBRARIAN_HOST: "0.0.0.0",
  LIBRARIAN_PORT: "9",
};
delete env.LIBRARIAN_CONFIG;

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...opts,
  });
}

let server = null;

async function main() {
  for (const dir of [tarballs, app, home]) fs.mkdirSync(dir, { recursive: true });

  // Pack exactly as the release workflow does, and check what npm will see.
  const packed = new Map();
  for (const dir of PUBLISHED) {
    const tgz = run("pnpm", ["pack", "--pack-destination", tarballs], { cwd: path.join(root, dir) })
      .trim()
      .split("\n")
      .pop();
    const manifest = JSON.parse(run("tar", ["-xzOf", tgz, "package/package.json"]));
    // npm rejects provenance publishes whose repository.url doesn't match the source repo.
    if (manifest.repository?.url !== REPOSITORY) {
      throw new Error(`${manifest.name}: repository.url must be ${REPOSITORY}`);
    }
    if (manifest.private) throw new Error(`${manifest.name} is private and can't be published`);
    const workspaceDeps = Object.values(manifest.dependencies ?? {}).filter((v) =>
      String(v).startsWith("workspace:"),
    );
    if (workspaceDeps.length) throw new Error(`${manifest.name} still has workspace: deps`);
    packed.set(manifest.name, tgz);
  }
  console.log(`packed ${packed.size} packages; manifests are publishable`);

  // Install only the CLI; its @the-librarian/* dependencies resolve to the local tarballs
  // (overrides stand in for the registry), so a missing dependency fails here as it would
  // for a user.
  const overrides = Object.fromEntries(
    [...packed].filter(([name]) => CLI_CLOSURE.has(name)).map(([n, t]) => [n, `file:${t}`]),
  );
  fs.writeFileSync(
    path.join(app, "package.json"),
    JSON.stringify(
      {
        name: "smoke",
        private: true,
        dependencies: { "@the-librarian/cli": `file:${packed.get("@the-librarian/cli")}` },
        overrides,
      },
      null,
      2,
    ),
  );
  run("npm", ["install", "--no-audit", "--no-fund"], { cwd: app, env });
  const bin = path.join(app, "node_modules", ".bin", "librarian");

  const expected = JSON.parse(
    fs.readFileSync(path.join(root, "packages/cli/package.json"), "utf8"),
  ).version;
  const version = run(bin, ["--version"], { env }).trim();
  if (version !== expected) {
    throw new Error(`librarian --version printed ${version}, expected ${expected}`);
  }

  const installOut = run(
    bin,
    ["install", "--no-service", "--harnesses", "claude,codex,opencode,antigravity", "--port", PORT],
    {
      cwd: app,
      env,
    },
  );
  if (!installOut.includes(`MCP server URL:  http://127.0.0.1:${PORT}/mcp`)) {
    throw new Error(`librarian install did not print the MCP server URL:\n${installOut}`);
  }
  if (process.platform !== "win32") {
    const launcher = path.join(home, ".local", "bin", "librarian");
    if (run(launcher, ["--version"], { env }).trim() !== expected)
      throw new Error("Installed launcher has the wrong version");
    // Run the client upgrade without installing a host service.
    const clientHome = path.join(work, "upgrade");
    const commands = path.join(clientHome, ".claude", "commands");
    const localBin = path.join(clientHome, ".local", "bin");
    const config = ".config/the-librarian/client.json";
    for (const dir of [commands, localBin, path.dirname(path.join(clientHome, config))])
      fs.mkdirSync(dir, { recursive: true });
    const client = JSON.parse(fs.readFileSync(path.join(home, config), "utf8"));
    fs.writeFileSync(
      path.join(clientHome, config),
      JSON.stringify({ ...client, mode: "remote", wiredHarnesses: ["claude"] }),
      { mode: 0o600 },
    );
    const unrelated = path.join(localBin, "librarian");
    fs.writeFileSync(unrelated, "#!/bin/sh\necho original\n", { mode: 0o700 });
    const legacyContinue = [
      "---",
      'description: "Pick up a recent session from this or another harness via read_session(mode=resume)"',
      "---",
      "",
      'Call `list_sessions` with `limit: 10` and `sort: "newest"` (or filter by the user\'s hint), present a numbered list with title/summary, harness, project, machine, date, and turn count — never auto-select unless unambiguous — then call `read_session` with `{ "reads": [{ "session_id": "<chosen>", "mode": "resume" }] }` and summarize where the work left off.',
      "",
    ].join("\n");
    const old = path.join(commands, "continue.md");
    const custom = path.join(commands, "toggle-private.md");
    fs.writeFileSync(old, legacyContinue);
    fs.writeFileSync(custom, "custom");
    run(bin, ["update"], { cwd: app, env: { ...env, HOME: clientHome } });
    if (
      fs.existsSync(old) ||
      fs.readFileSync(custom, "utf8") !== "custom" ||
      run(unrelated, [], { env }).trim() !== "original"
    )
      throw new Error("Upgrade failed to distinguish managed commands from user files");
  }
  const { token } = JSON.parse(
    fs.readFileSync(path.join(home, ".config", "the-librarian", "client.json"), "utf8"),
  );
  if (!token) throw new Error("librarian install wrote no agent token");
  // This machine's harnesses get a device token; the admin token is shown on request only.
  const adminToken = run(bin, ["admin-token"], { cwd: app, env }).trim();
  if (!adminToken || adminToken === token) {
    throw new Error("librarian admin-token printed nothing, or the harnesses got the admin token");
  }
  if (installOut.includes(adminToken)) {
    throw new Error("librarian install printed the admin token without a terminal");
  }
  if (fs.existsSync(path.join(work, "one-x-data"))) {
    throw new Error("librarian install used 1.x's LIBRARIAN_DATA_DIR");
  }
  // Claude Code capture comes from the published package's own copy of the hook scripts.
  const hooksDir = path.join(home, ".config", "the-librarian", "claude-hooks");
  for (const file of ["on-stop.mjs", "on-session-start.mjs", "lib/hook-env.mjs"]) {
    if (!fs.existsSync(path.join(hooksDir, file))) {
      throw new Error(`librarian install did not install Claude Code hook ${file}`);
    }
  }
  const claudeSettings = fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8");
  if (!claudeSettings.includes("the-librarian/claude-hooks/on-stop.mjs")) {
    throw new Error("librarian install did not add the capture hooks to ~/.claude/settings.json");
  }

  server = spawn(bin, ["server", "up", "--foreground", "--port", PORT], {
    cwd: app,
    env,
    stdio: ["ignore", "inherit", "inherit"],
  });
  const exited = once(server, "exit").then(([code]) => {
    throw new Error(`server exited early (code ${code})`);
  });
  exited.catch(() => {});
  const base = `http://127.0.0.1:${PORT}`;
  const healthy = (async () => {
    for (let i = 0; i < 60; i += 1) {
      try {
        if ((await fetch(`${base}/healthz`)).ok) return;
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("server never answered /healthz");
  })();
  await Promise.race([healthy, exited]);

  const healthz = await (await fetch(`${base}/healthz`)).json();
  if (healthz.version !== expected) throw new Error(`/healthz reports ${healthz.version}`);
  run(bin, ["doctor"], { cwd: app, env });
  const dependency = path.join(home, ".config/opencode/librarian-capture/lib/transcript.mjs");
  fs.renameSync(dependency, dependency + ".disabled");
  const broken = spawnSync(bin, ["doctor"], { cwd: app, env, encoding: "utf8" });
  if (broken.status !== 1 || !broken.stdout.includes("opencode capture files: missing"))
    throw new Error("doctor missed a broken plugin");
  fs.renameSync(dependency + ".disabled", dependency);
  const dashboard = await (await fetch(`${base}/`)).text();
  if (!dashboard.includes('<div id="root">')) throw new Error("dashboard HTML not served");
  const mcp = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const body = await mcp.text();
  for (const tool of ["list_sessions", "search_sessions", "read_session", "query_sessions"]) {
    if (!body.includes(tool)) {
      throw new Error(`MCP tools/list is missing ${tool} (HTTP ${mcp.status})`);
    }
  }
  console.log(
    `npm install smoke passed: librarian ${version}, Claude Code hooks, healthz, dashboard, 4 MCP tools`,
  );
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`npm install smoke FAILED: ${error instanceof Error ? error.message : error}`);
} finally {
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([once(server, "exit"), new Promise((r) => setTimeout(r, 5000))]);
  }
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
