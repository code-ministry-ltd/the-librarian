// Test helper: an environment whose LIBRARIAN_CONFIG names a fresh client.json.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function configEnv(settings: Record<string, unknown>): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-cordis-client-"));
  const file = path.join(dir, "client.json");
  fs.writeFileSync(file, JSON.stringify(settings));
  return { LIBRARIAN_CONFIG: file, XDG_STATE_HOME: path.join(dir, "state") };
}
