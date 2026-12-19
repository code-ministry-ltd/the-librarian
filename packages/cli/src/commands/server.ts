// `librarian server <up|down|status|logs|doctor>` and top-level `status`/`doctor`.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNotV1DataDir } from "@the-librarian/server-node/config";
import {
  clientConfigPath,
  defaultDataDir,
  deriveServerOrigin,
  readClientConfig,
  resolveHome,
} from "../client-config.js";
import { detectInstalledHarnesses } from "../harnesses.js";
import { checkNodeVersion, MIN_NODE_VERSION } from "../node-version.js";
import {
  defaultCommandRunner,
  installNativeService,
  validateBindHost,
  type CommandRunner,
} from "../service.js";
import { DEFAULT_LOCAL_HOST, DEFAULT_LOCAL_PORT } from "../usage.js";

interface ServerCommandOptions {
  readonly subcommand: string;
  readonly foreground?: boolean | undefined;
  readonly dataDir?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly lines?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly runCmd?: CommandRunner | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
}

export async function runDoctor(opts: {
  readonly dataDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly writeOut?: (line: string) => void;
}): Promise<{ readonly exitCode: number; readonly checks: readonly string[] }> {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const fetchImpl = opts.fetchImpl ?? fetch;
  const checks: string[] = [];
  let hasError = false;

  const node = checkNodeVersion();
  checks.push(`node: v${node.version} (${node.ok ? "ok" : `warn — needs ${MIN_NODE_VERSION}+`})`);

  const cfg = readClientConfig(env);
  const cfgPath = clientConfigPath(env);
  if (!cfg) {
    checks.push(`client config: missing (${cfgPath}) — run \`librarian install\``);
    hasError = true;
  } else {
    let perms = "unknown";
    try {
      perms = `0${(fs.statSync(cfgPath).mode & 0o777).toString(8)}`;
    } catch {
      // ignore
    }
    checks.push(`client config: ${cfg.mode} (${cfg.mcpUrl}, perms ${perms})`);
    if (perms !== "0600" && process.platform !== "win32") {
      checks.push(`  WARN: expected 0600 permissions on ${cfgPath}`);
    }

    const origin = deriveServerOrigin(cfg.mcpUrl);
    if (origin) {
      try {
        const hRes = await fetchImpl(`${origin}/healthz`, {
          method: "GET",
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        });
        checks.push(`healthz: ${hRes.ok ? "ok" : `HTTP ${hRes.status}`} (${origin}/healthz)`);
        if (!hRes.ok) hasError = true;
      } catch {
        checks.push(`healthz: unreachable (${origin}/healthz)`);
        hasError = true;
      }

      try {
        const pRes = await fetchImpl(`${origin}/primer.md`, {
          method: "GET",
          headers: { authorization: `Bearer ${cfg.token}` },
          redirect: "error",
          signal: AbortSignal.timeout(5_000),
        });
        checks.push(`primer auth: ${pRes.status === 200 ? "ok" : `HTTP ${pRes.status}`}`);
        if (pRes.status !== 200) hasError = true;
      } catch {
        checks.push("primer auth: unreachable");
        hasError = true;
      }
    }

    const dataDir = opts.dataDir ?? cfg.dataDir;
    if (dataDir) {
      const dbPath = path.join(dataDir, "librarian.sqlite");
      checks.push(
        `sqlite: ${fs.existsSync(dbPath) ? `present (${dbPath})` : `not initialized yet (${dbPath})`}`,
      );
    }
  }

  const installed = detectInstalledHarnesses(env);
  checks.push(
    `harnesses detected: ${installed.length > 0 ? installed.join(", ") : "none"}` +
      (cfg ? ` | wired: ${cfg.wiredHarnesses.join(", ") || "none"}` : ""),
  );

  const home = resolveHome(env);
  const paths: Record<string, string[]> = {
    codex: [
      path.join(path.dirname(cfgPath), "codex-hooks", "on-stop.mjs"),
      path.join(home, ".codex", "hooks.json"),
    ],
    claude: [
      path.join(path.dirname(cfgPath), "claude-hooks", "on-stop.mjs"),
      path.join(home, ".claude", "settings.json"),
    ],
    opencode: [
      path.join(
        env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config"),
        "opencode",
        "plugins",
        "librarian-capture.ts",
      ),
    ],
    antigravity: [
      path.join(
        home,
        ".gemini",
        "config",
        "plugins",
        "librarian-capture",
        "scripts",
        "on-stop.mjs",
      ),
    ],
  };
  for (const name of cfg?.wiredHarnesses ?? []) {
    const files = paths[name];
    if (!files) continue;
    let present: boolean;
    try {
      const open = name === "opencode";
      const agy = name === "antigravity";
      const entry = files[0]!;
      const dir = open
        ? path.resolve(path.dirname(entry), "../librarian-capture")
        : path.dirname(entry);
      const deps = [
        "capture",
        "capture-helpers",
        "cursor",
        "transcript",
        ...(open ? ["runtime", "primer-inject"] : ["session-start"]),
      ];
      const lib = deps.every((mod) => fs.existsSync(path.join(dir, "lib", mod + ".mjs")));
      if (open) {
        present =
          lib &&
          ((fs.existsSync(path.join(dir, "librarian-capture.ts")) && fs.existsSync(entry)) ||
            ["server.ts", "tui.ts"].every((name) =>
              fs.existsSync(path.join(path.dirname(entry), "librarian-capture", name)),
            ));
      } else {
        const registration = agy ? path.resolve(dir, "../hooks.json") : files[1]!;
        const config = JSON.parse(fs.readFileSync(registration, "utf8")) as Record<
          string,
          Record<string, { command?: string; hooks?: { command: string }[] }[]>
        >;
        const hooks = config[agy ? "librarian" : "hooks"];
        present =
          lib &&
          (agy ? ["Stop", "SessionStart", "PreInvocation"] : ["Stop", "SessionStart"]).every(
            (event) => {
              const script =
                event === "Stop"
                  ? "on-stop.mjs"
                  : event === "PreInvocation"
                    ? "on-private.mjs"
                    : "on-session-start.mjs";
              return (
                fs.existsSync(path.join(dir, script)) &&
                hooks?.[event]?.some((group) =>
                  agy
                    ? group.command === "node ./scripts/" + script
                    : group.hooks?.some((h) => h.command.includes(name + "-hooks/" + script)),
                )
              );
            },
          );
      }
    } catch {
      present = false;
    }

    checks.push(
      name +
        " capture files: " +
        (present ? "present" : "missing. Run librarian update to restore them."),
    );
    if (!present) hasError = true;
    if (name === "codex" || name === "claude" || name === "antigravity") {
      const log = path.join(
        env.XDG_STATE_HOME?.trim() || path.join(home, ".local", "state"),
        "the-librarian",
        name,
        "capture.log",
      );
      if (fs.existsSync(log))
        checks.push(
          name + " capture log available locally. Check for held cursors or failed uploads.",
        );
    }
  }

  for (const line of checks) out(line);
  return { exitCode: hasError ? 1 : 0, checks };
}

export async function runServerCommand(opts: ServerCommandOptions): Promise<number> {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const runCmd = opts.runCmd ?? defaultCommandRunner;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const platform = opts.platform ?? process.platform;
  const cfg = readClientConfig(env);
  const dataDir = path.resolve(opts.dataDir ?? cfg?.dataDir ?? defaultDataDir(env));
  // Before any subcommand writes a service file, compose file or log into the folder.
  assertNotV1DataDir(dataDir);

  let host: string;
  try {
    host = validateBindHost(opts.host ?? cfg?.bindHost ?? DEFAULT_LOCAL_HOST);
  } catch (e) {
    err((e as Error).message);
    return 1;
  }

  const port = opts.port ?? cfg?.bindPort ?? DEFAULT_LOCAL_PORT;

  if (opts.subcommand === "doctor") {
    const res = await runDoctor({ dataDir, env, fetchImpl, writeOut: out });
    return res.exitCode;
  }

  if (opts.subcommand === "status") {
    // Works even for standalone `server up` installs without a client.json.
    if (cfg) {
      const res = await runDoctor({ dataDir, env, fetchImpl, writeOut: out });
      return res.exitCode;
    }
    const localOrigin = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
    try {
      const hRes = await fetchImpl(`${localOrigin}/healthz`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      if (hRes.ok) {
        out(`server: reachable (${localOrigin}/healthz) | data: ${dataDir}`);
        return 0;
      }
      out(`server: unhealthy HTTP ${hRes.status} (${localOrigin}/healthz)`);
      return 1;
    } catch {
      out(`server: unreachable (${localOrigin}/healthz)`);
      return 1;
    }
  }

  if (opts.subcommand === "up") {
    const nodeCheck = checkNodeVersion();
    if (!nodeCheck.ok) {
      err(nodeCheck.message);
      return 1;
    }

    if (opts.foreground) {
      const serverMod = await import("@the-librarian/server-node");
      const staticDir = serverMod.resolveStaticDir();
      const running = await serverMod.startLibrarianServer({
        dataDir,
        host,
        port,
        staticDir,
      });
      out(`The Librarian 2.0 listening at ${running.url} (data: ${dataDir})`);
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          void running.close().finally(resolve);
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return 0;
    }

    const cliBinPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin.js");
    const svc = installNativeService(
      { nodePath: process.execPath, cliBinPath, dataDir, host, port },
      { platform, env, run: runCmd },
    );
    out(svc.note);
    return svc.started ? 0 : 1;
  }

  if (opts.subcommand === "down") {
    if (platform === "linux") {
      const res = runCmd("systemctl", ["--user", "stop", "the-librarian.service"]);
      out(
        res.ok ? "Stopped the-librarian.service." : `systemctl stop failed: ${res.stderr.trim()}`,
      );
      return res.ok ? 0 : 1;
    }
    if (platform === "darwin") {
      const plist = path.join(
        resolveHome(env),
        "Library",
        "LaunchAgents",
        "net.codeministry.the-librarian.plist",
      );
      const uid = typeof process.getuid === "function" ? String(process.getuid()) : "501";
      const res = runCmd("launchctl", ["bootout", `gui/${uid}`, plist]);
      out(res.ok ? "Stopped launchd agent." : `launchctl bootout failed: ${res.stderr.trim()}`);
      return res.ok ? 0 : 1;
    }
    err(`Unsupported platform for daemon stop: ${platform}`);
    return 1;
  }

  if (opts.subcommand === "logs") {
    const lineCount = opts.lines ?? 50;
    const lines = String(lineCount);
    if (platform === "linux") {
      const res = runCmd("journalctl", [
        "--user",
        "-u",
        "the-librarian.service",
        "-n",
        lines,
        "--no-pager",
      ]);
      out(res.stdout || res.stderr);
      return res.ok ? 0 : 1;
    }
    if (platform === "darwin") {
      const logFiles = [
        path.join(dataDir, "logs", "server.out.log"),
        path.join(dataDir, "logs", "server.err.log"),
      ].filter((f) => fs.existsSync(f));
      if (logFiles.length === 0) {
        out(`No log files yet under ${path.join(dataDir, "logs")}`);
        return 0;
      }
      for (const f of logFiles) {
        const all = fs.readFileSync(f, "utf8").split("\n");
        out(`==> ${path.basename(f)} <==`);
        out(all.slice(-lineCount).join("\n"));
      }
      return 0;
    }
    err(`Unsupported platform for logs: ${platform}`);
    return 1;
  }

  err(
    `Unknown server subcommand: ${opts.subcommand}. Expected up | down | status | logs | doctor.`,
  );
  return 1;
}
