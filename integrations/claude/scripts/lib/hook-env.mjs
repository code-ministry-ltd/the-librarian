// Where a Claude Code hook sends to, and where it keeps its cursors.
//
// Two ways these scripts run:
//   - As the Claude Code plugin (marketplace install): no arguments. The server URL and token come
//     from LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN, and cursors live in $CLAUDE_PLUGIN_DATA.
//   - Wired by `librarian install` into ~/.claude/settings.json:
//       node <hooks>/on-stop.mjs --client-config <~/.config/the-librarian/client.json> --state-dir <dir>
//     The target then comes ONLY from that 2.x client config (0600), never from the environment.
//     Librarian 1.x sets the same two variables in the shell for its own server, so trusting them
//     here would send 2.x captures to 1.x. Cursors go to --state-dir, which is 2.x's own folder:
//     sharing cursors with 1.x hooks would make each skip turns the other had already sent.
//
// Never throws. Returns null when the hook should do nothing (config named but unreadable).

import fs from "node:fs";

/** Read `--name value` from argv; undefined when absent or valueless. */
function argValue(argv, name) {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  return typeof value === "string" && value && !value.startsWith("--") ? value : undefined;
}

/**
 * The environment a hook should run with.
 * @param {readonly string[]} argv  process.argv.slice(2)
 * @param {Record<string, string | undefined>} env  process.env
 * @returns {Record<string, string | undefined> | null}
 */
export function resolveHookEnv(argv, env) {
  const configPath = argValue(argv, "--client-config");
  const stateDir = argValue(argv, "--state-dir");
  if (!configPath) {
    return stateDir ? { ...env, CLAUDE_PLUGIN_DATA: stateDir } : env;
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
  const mcpUrl = typeof cfg?.mcpUrl === "string" ? cfg.mcpUrl.trim() : "";
  const token = typeof cfg?.token === "string" ? cfg.token.trim() : "";
  if (!mcpUrl || !token) return null;
  const next = { ...env, LIBRARIAN_MCP_URL: mcpUrl, LIBRARIAN_AGENT_TOKEN: token };
  const machine = typeof cfg.machine === "string" ? cfg.machine.trim() : "";
  if (machine) next.LIBRARIAN_MACHINE = machine;
  if (stateDir) next.CLAUDE_PLUGIN_DATA = stateDir;
  return next;
}
