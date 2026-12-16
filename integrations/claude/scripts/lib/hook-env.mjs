// Which settings file a Claude Code hook reads, and where it keeps its cursors.
//
// Every 2.x hook reads its server URL, token and options from The Librarian's `client.json`
// (`loadSettings` in capture-helpers.mjs), never from LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN:
// Librarian 1.x exports those for its own server.
//
// `librarian install` wires these scripts into ~/.claude/settings.json as
//   node <hooks>/on-stop.mjs --client-config <client.json> --state-dir <dir>
// `--client-config` names the settings file (same as LIBRARIAN_CONFIG) and `--state-dir` the
// cursor folder (same as CLAUDE_PLUGIN_DATA). With no arguments (the Claude Code plugin), the
// defaults apply: LIBRARIAN_CONFIG or ~/.config/the-librarian/client.json, and
// $CLAUDE_PLUGIN_DATA or ~/.local/state/the-librarian/claude.
//
// Never throws.

/** Read `--name value` from argv; undefined when absent or valueless. */
function argValue(argv, name) {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  return typeof value === "string" && value && !value.startsWith("--") ? value : undefined;
}

/**
 * The environment a hook should run with: the process environment plus the settings file and
 * cursor folder named on the command line.
 * @param {readonly string[]} argv  process.argv.slice(2)
 * @param {Record<string, string | undefined>} env  process.env
 * @returns {Record<string, string | undefined>}
 */
export function resolveHookEnv(argv, env) {
  const configPath = argValue(argv, "--client-config");
  const stateDir = argValue(argv, "--state-dir");
  return {
    ...env,
    ...(configPath ? { LIBRARIAN_CONFIG: configPath } : {}),
    ...(stateDir ? { CLAUDE_PLUGIN_DATA: stateDir } : {}),
  };
}
