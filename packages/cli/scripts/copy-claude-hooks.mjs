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

// Historical and live capture execute the same decoder and policy.
const imports = path.resolve(here, "../dist/import");
fs.copyFileSync(
  path.resolve(here, "../../../integrations/codex/scripts/lib/transcript.mjs"),
  path.join(imports, "codex.mjs"),
);
fs.copyFileSync(
  path.resolve(here, "../../../integrations/_shared/capture-helpers.mjs"),
  path.join(imports, "capture-helpers.mjs"),
);

for (const harness of ["claude", "antigravity"]) {
  fs.copyFileSync(
    path.resolve(here, `../../../integrations/${harness}/scripts/lib/transcript.mjs`),
    path.join(imports, `${harness}.mjs`),
  );
}
for (const [moduleName, source] of [
  ["pi", "pi/extensions/librarian/transcript-capture.mjs"],
  ["opencode", "opencode/plugin/lib/transcript.mjs"],
]) {
  fs.copyFileSync(
    path.resolve(here, "../../../integrations", source),
    path.join(imports, moduleName + ".mjs"),
  );
}
fs.copyFileSync(
  path.resolve(here, "../../../integrations/cordis/src/cordis-events.mjs"),
  path.join(imports, "cordis-events.mjs"),
);
for (const [name, dir] of [
  ["codex", "codex/scripts"],
  ["opencode", "opencode/plugin"],
  ["antigravity", "antigravity"],
]) {
  const target = path.resolve(here, "../dist", name + "-hooks");
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.resolve(here, "../../../integrations", dir), target, {
    recursive: true,
    filter: (p) => !p.endsWith("mcp_config.json"),
  });
}
