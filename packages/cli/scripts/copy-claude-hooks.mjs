// Build step: ship the Claude Code hook scripts inside the CLI package (dist/claude-hooks), so
// `librarian install` can wire capture without the plugin marketplace.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "../../../integrations/claude/scripts");
const dest = path.resolve(here, "../dist/claude-hooks");

fs.rmSync(dest, { recursive: true, force: true });
fs.cpSync(src, dest, {
  recursive: true,
  filter: (p) => fs.statSync(p).isDirectory() || p.endsWith(".mjs"),
});
