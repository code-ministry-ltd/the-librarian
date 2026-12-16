// Runtime version check for commands that need Node's built-in `node:sqlite` (local server,
// direct import). Written to run on any Node, so old versions get a readable message.
//
// 22.16 is the floor: `node:sqlite` works without a flag from 22.13, and 22.16 adds
// `StatementSync.columns()`, which the read-only SQL tool uses.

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

export function checkNodeVersion(versionString: string = process.versions.node): NodeVersionCheck {
  const cleaned = versionString.trim().replace(/^v/i, "");
  const major = parts(cleaned)[0];
  if (atLeast(cleaned, MIN_NODE_VERSION)) {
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
