// `librarian admin-token`: show the server's admin token, which signs you in to the dashboard.
// Reads `<data-dir>/config.json` on the machine running the server; never creates one.

import fs from "node:fs";
import path from "node:path";
import { defaultDataDir, readClientConfig } from "../client-config.js";

interface AdminTokenOptions {
  readonly dataDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
}

export function runAdminToken(opts: AdminTokenOptions = {}): number {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const saved = readClientConfig(env);
  const dataDir = path.resolve(
    opts.dataDir ?? (saved?.mode === "local" ? saved.dataDir : undefined) ?? defaultDataDir(env),
  );
  const file = path.join(dataDir, "config.json");
  let adminToken: unknown;
  try {
    adminToken = (JSON.parse(fs.readFileSync(file, "utf8")) as { adminToken?: unknown }).adminToken;
  } catch {
    err(
      `No Librarian server on this machine (looked for ${file}). Run this on the machine where you installed the server, or pass --data-dir.`,
    );
    return 1;
  }
  if (typeof adminToken !== "string" || !adminToken) {
    err(`${file} has no admin token.`);
    return 1;
  }
  out(adminToken);
  return 0;
}
