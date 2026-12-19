#!/usr/bin/env node
// CLI/daemon entrypoint for `@the-librarian/server-node` (contributors and custom setups;
// `librarian server up` is the normal way to run the server).
//
//   librarian-server [--data-dir <dir>] [--host <host>] [--port <port>] [--static-dir <dir|none>]
//
// Configured by flags only: no environment variables, because Librarian 1.x exports
// LIBRARIAN_DATA_DIR / LIBRARIAN_HOST / LIBRARIAN_PORT for its own server.
// Never prints bearer tokens, API keys, or transcript content to stdout/stderr.

import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { startLibrarianServer } from "./server.js";
import { resolveStaticDir } from "./static.js";

function defaultDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg && xdg.trim().length > 0) {
    return path.join(xdg.trim(), "the-librarian");
  }
  return path.join(os.homedir(), ".local", "share", "the-librarian");
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "static-dir": { type: "string" },
    },
    strict: true,
  });
  const dataDir = path.resolve(values["data-dir"]?.trim() || defaultDataDir());
  const host = values.host?.trim() || "127.0.0.1";
  const rawPort = values.port?.trim();
  const port = rawPort ? Number(rawPort) : 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port: ${rawPort}`);
  }
  const staticDir = resolveStaticDir(values["static-dir"]);

  const running = await startLibrarianServer({
    dataDir,
    host,
    port,
    staticDir,
  });

  process.stdout.write(`[the-librarian] listening on ${running.url} (data: ${running.dataDir})\n`);

  const shutdown = () => {
    void running.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

void main().catch((err) => {
  process.stderr.write(
    `[the-librarian] fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
