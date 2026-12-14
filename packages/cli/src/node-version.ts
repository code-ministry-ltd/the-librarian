// Node 22-safe runtime version check for Node 24 LTS (`node:sqlite`) commands.

interface NodeVersionCheck {
  readonly ok: boolean;
  readonly major: number;
  readonly version: string;
  readonly message: string;
}

export function checkNode24(versionString: string = process.versions.node): NodeVersionCheck {
  const cleaned = versionString.trim().replace(/^v/i, "");
  const major = Number.parseInt(cleaned.split(".")[0] ?? "0", 10);
  if (Number.isFinite(major) && major >= 24) {
    return { ok: true, major, version: cleaned, message: "" };
  }
  const message = [
    `The Librarian 2.0 local server and SQLite commands require Node 24 LTS (detected Node v${cleaned}).`,
    "Upgrade Node.js to 24 LTS to use zero-Docker native SQLite:",
    "  - fnm:      fnm install 24 && fnm use 24",
    "  - nvm:      nvm install 24 && nvm use 24",
    "  - Homebrew: brew install node@24",
    "  - Docker:   librarian install --docker  (no local Node 24 required)",
    "Or connect to a remote/Cloud Librarian with: librarian install --remote <url> or --cloud",
  ].join("\n");
  return { ok: false, major: Number.isFinite(major) ? major : 0, version: cleaned, message };
}
