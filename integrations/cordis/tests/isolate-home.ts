// Run every test with a throwaway home folder, so nothing reads or writes the real
// ~/.config/the-librarian/client.json or ~/.local/state/the-librarian of the machine running
// the tests (or Librarian 1.x's ~/.librarian). Tests that need settings write their own
// client.json and name it with LIBRARIAN_CONFIG.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "LIBRARIAN_CONFIG"]) {
  delete process.env[key];
}

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});
