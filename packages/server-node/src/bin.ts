#!/usr/bin/env node
// CLI/daemon entrypoint for `@the-librarian/server-node`.
// Reads `LIBRARIAN_DATA_DIR`, `LIBRARIAN_HOST`, `LIBRARIAN_PORT`, `LIBRARIAN_STATIC_DIR`.
// Never prints bearer tokens, API keys, or transcript content to stdout/stderr.

import os from "node:os";
import path from "node:path";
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
  const dataDir = process.env.LIBRARIAN_DATA_DIR?.trim() || defaultDataDir();
  const host = process.env.LIBRARIAN_HOST?.trim() || "127.0.0.1";
  const rawPort = process.env.LIBRARIAN_PORT?.trim();
  const parsedPort = rawPort ? Number(rawPort) : 8787;
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8787;
  const staticDir = resolveStaticDir(process.env);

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
