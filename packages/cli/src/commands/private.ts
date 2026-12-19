import {
  applyLocalPolicy,
  defaultStateDir,
  readServerPolicy,
  loadSettings,
  privacyConfirmation,
  privateModeRefusal,
  togglePrivacy,
} from "../import/capture-helpers.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHome } from "../client-config.js";

// npx does not put the CLI on PATH permanently. Leave existing tools (including v1) alone.
export function installLauncher(
  env: Readonly<Record<string, string | undefined>>,
  out: (s: string) => void,
) {
  if (process.platform === "win32") return;
  const dir = path.join(resolveHome(env), ".local", "bin");
  const file = path.join(dir, "librarian");
  const bin = fileURLToPath(new URL("../bin.js", import.meta.url));
  const signature = "#!/bin/sh\n# Managed by The Librarian 2.x\n";
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  try {
    if (!fs.existsSync(bin)) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if (!fs.lstatSync(file).isFile() || !fs.readFileSync(file, "utf8").startsWith(signature)) {
        out("Existing ~/.local/bin/librarian preserved. Check that your shell uses the 2.x CLI.");
        return;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const temp = file + "." + process.pid;
    fs.writeFileSync(
      temp,
      signature + "exec " + quote(process.execPath) + " " + quote(bin) + ' "$@"\n',
      { mode: 0o700, flag: "wx" },
    );
    fs.renameSync(temp, file);
    if (!(env.PATH ?? "").split(path.delimiter).includes(dir))
      out("Add ~/.local/bin to PATH to use !librarian private.");
  } catch {
    out(
      "Could not install the librarian launcher. Make the 2.x CLI available on PATH for shell privacy.",
    );
  }
}

// Never infer the session from cwd, the latest transcript or another running agent.
// Pi handles its user_bash event inside the extension.
export function runPrivate(
  env: Readonly<Record<string, string | undefined>>,
  out: (s: string) => void,
  err: (s: string) => void,
): number {
  const sessions = [
    ["codex", env.CODEX_THREAD_ID],
    ["claude", env.CLAUDE_CODE_SESSION_ID],
    ["opencode", env.OPENCODE_SESSION_ID || env.LIBRARIAN_OPENCODE_SESSION_ID],
    ["antigravity", env.ANTIGRAVITY_CONVERSATION_ID],
  ] as const;
  const candidates = sessions.filter(([, id]) => id?.trim());
  const target = candidates[0];
  const conflictingOpenCode =
    env.OPENCODE_SESSION_ID &&
    env.LIBRARIAN_OPENCODE_SESSION_ID &&
    env.OPENCODE_SESSION_ID !== env.LIBRARIAN_OPENCODE_SESSION_ID;
  if (conflictingOpenCode || candidates.length !== 1 || !target?.[1]) {
    err("The Librarian could not identify one current session. Privacy was not changed.");
    return 1;
  }
  try {
    const settings = loadSettings(env);
    if (!settings.configured) {
      err("Run librarian install before using private mode.");
      return 1;
    }
    // Use the same policy as capture, refreshed by the harness at session start.
    const overrides: Record<string, string | undefined> = {
      codex: env.CODEX_PLUGIN_DATA,
      claude: env.CLAUDE_PLUGIN_DATA,
      antigravity: env.PLUGIN_DATA,
    };
    const dir = overrides[target[0]]?.trim() || defaultStateDir(env, target[0]);
    const policy = applyLocalPolicy(settings, readServerPolicy(dir));
    if (!policy.allowPrivateMode) {
      err(privateModeRefusal(policy));
      return 1;
    }
    out(privacyConfirmation(togglePrivacy(env, target[0], target[1].trim())));
    return 0;
  } catch {
    err("The Librarian could not save this session’s privacy setting.");
    return 1;
  }
}
