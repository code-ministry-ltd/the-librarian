// Runtime version check for commands that need Node's built-in `node:sqlite` (local server,
// direct import). Written to run on any Node, so old versions get a readable message.
//
// The floor is 22.16 (or 23.11 on the odd-numbered line). `node:sqlite` works without a flag
// from 22.13, but only 22.16 / 23.11 bring both things the server needs on every query:
// `StatementSync.columns()` (used by every statement in server-node's `exec`) and SQLite's
// FTS5 full-text search (search_sessions). 22.15 fails the core suite on both.

/** Oldest Node release the local server and SQLite commands run on. */
export const MIN_NODE_VERSION = "22.16.0";

interface NodeVersionCheck {
  readonly ok: boolean;
  readonly major: number;
  readonly version: string;
  readonly message: string;
}

function parts(version: string): [number, number, number] {
  const [a, b, c] = version.split(".").map((n) => Number.parseInt(n, 10));
  return [Number.isFinite(a) ? a! : 0, Number.isFinite(b) ? b! : 0, Number.isFinite(c) ? c! : 0];
}

function atLeast(version: string, min: string): boolean {
  const v = parts(version);
  const m = parts(min);
  for (let i = 0; i < 3; i++) {
    if (v[i]! !== m[i]!) return v[i]! > m[i]!;
  }
  return true;
}

/** Node 23 (not LTS) gained the same features in 23.11. */
const MIN_NODE_23_VERSION = "23.11.0";

export function checkNodeVersion(versionString: string = process.versions.node): NodeVersionCheck {
  const cleaned = versionString.trim().replace(/^v/i, "");
  const major = parts(cleaned)[0];
  const supported =
    major === 23 ? atLeast(cleaned, MIN_NODE_23_VERSION) : atLeast(cleaned, MIN_NODE_VERSION);
  if (supported) {
    return { ok: true, major, version: cleaned, message: "" };
  }
  const message = [
    `The Librarian 2.0 local server and SQLite commands need Node ${MIN_NODE_VERSION} or newer (detected Node v${cleaned}).`,
    "Install a current Node.js LTS (26, 24 or 22):",
    "  - fnm:      fnm install --lts && fnm use lts-latest",
    "  - nvm:      nvm install --lts && nvm use --lts",
    "  - Homebrew: brew install node",
    "Or connect to a remote/Cloud Librarian with: librarian install --remote <url> or --cloud",
  ].join("\n");
  return { ok: false, major, version: cleaned, message };
}
