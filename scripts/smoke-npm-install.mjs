#!/usr/bin/env node
// Fresh-machine install smoke: pack the publishable packages, install them into an empty
// directory with an empty HOME (as `npx @the-librarian/cli` would from npm), then run
// `librarian install`, start the server, and check /healthz, the dashboard, and MCP.
//
// Run after `pnpm build`. Exits non-zero on any failure.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-npm-smoke-"));
const tarballs = path.join(work, "tgz");
const app = path.join(work, "app");
const home = path.join(work, "home");
for (const dir of [tarballs, app, home]) fs.mkdirSync(dir, { recursive: true });

const PORT = String(18_000 + Math.floor(Math.random() * 1000));
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: "",
  XDG_DATA_HOME: "",
};
delete env.LIBRARIAN_MCP_URL;
delete env.LIBRARIAN_AGENT_TOKEN;

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...opts,
  });
}

const packages = ["packages/core", "packages/web", "packages/server-node", "packages/cli"];
const packed = packages.map((dir) =>
  run("pnpm", ["pack", "--pack-destination", tarballs], { cwd: path.join(root, dir) })
    .trim()
    .split("\n")
    .pop(),
);
console.log(`packed ${packed.length} packages`);

// Install only the CLI, as `npx @the-librarian/cli` does; its @the-librarian/* dependencies
// resolve to the local tarballs (overrides stand in for the registry), so a dependency
// missing from a package.json fails here just as it would for a user.
const overrides = Object.fromEntries(
  packed.map((tgz) => {
    const name = JSON.parse(run("tar", ["-xzOf", tgz, "package/package.json"])).name;
    return [name, `file:${tgz}`];
  }),
);
const cli = overrides["@the-librarian/cli"];
delete overrides["@the-librarian/cli"];
fs.writeFileSync(
  path.join(app, "package.json"),
  JSON.stringify(
    { name: "smoke", private: true, dependencies: { "@the-librarian/cli": cli }, overrides },
    null,
    2,
  ),
);
run("npm", ["install", "--no-audit", "--no-fund"], { cwd: app, env });
const bin = path.join(
  app,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "librarian.cmd" : "librarian",
);

const expected = JSON.parse(
  fs.readFileSync(path.join(root, "packages/cli/package.json"), "utf8"),
).version;
const version = run(bin, ["--version"], { env }).trim();
if (version !== expected)
  throw new Error(`librarian --version printed ${version}, expected ${expected}`);
console.log(`librarian --version: ${version}`);

run(bin, ["install", "--no-service", "--harnesses", "claude", "--port", PORT], { cwd: app, env });
const clientConfig = path.join(home, ".config", "the-librarian", "client.json");
const { token } = JSON.parse(fs.readFileSync(clientConfig, "utf8"));
if (!token) throw new Error("librarian install wrote no agent token");

const server = spawn(bin, ["server", "up", "--foreground", "--port", PORT], {
  cwd: app,
  env,
  stdio: ["ignore", "inherit", "inherit"],
});
const base = `http://127.0.0.1:${PORT}`;

async function waitForHealthz() {
  for (let i = 0; i < 60; i += 1) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("server never answered /healthz");
}

let failed = false;
try {
  await waitForHealthz();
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
    if (!body.includes(tool))
      throw new Error(`MCP tools/list is missing ${tool} (HTTP ${mcp.status})`);
  }
  console.log("npm install smoke passed: healthz, dashboard, and 4 MCP tools");
} catch (error) {
  failed = true;
  console.error(`npm install smoke FAILED: ${error instanceof Error ? error.message : error}`);
} finally {
  server.kill("SIGTERM");
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
