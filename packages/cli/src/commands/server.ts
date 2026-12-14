// `librarian server <up|down|status|logs|doctor>` and top-level `status`/`doctor`.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clientConfigPath,
  defaultDataDir,
  deriveServerOrigin,
  readClientConfig,
  resolveHome,
} from "../client-config.js";
import { detectInstalledHarnesses } from "../harnesses.js";
import { checkNode24 } from "../node-version.js";
import {
  defaultCommandRunner,
  installNativeService,
  renderDockerCompose,
  type CommandRunner,
} from "../service.js";
import { DEFAULT_LOCAL_HOST, DEFAULT_LOCAL_PORT } from "../usage.js";

interface ServerCommandOptions {
  readonly subcommand: string;
  readonly foreground?: boolean | undefined;
  readonly docker?: boolean | undefined;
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

  const node = checkNode24();
  checks.push(`node: v${node.version} (${node.ok ? "ok — Node 24+ LTS" : "warn — <24"})`);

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
        const hRes = await fetchImpl(`${origin}/healthz`, { method: "GET", redirect: "error" });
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

  for (const line of checks) out(line);
  return { exitCode: hasError ? 1 : 0, checks };
}

export async function runServerCommand(opts: ServerCommandOptions): Promise<number> {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const runCmd = opts.runCmd ?? defaultCommandRunner;
  const platform = opts.platform ?? process.platform;
  const cfg = readClientConfig(env);
  const dataDir = path.resolve(opts.dataDir ?? cfg?.dataDir ?? defaultDataDir(env));
  const host = opts.host ?? env.LIBRARIAN_HOST?.trim() ?? DEFAULT_LOCAL_HOST;
  const port =
    opts.port ??
    (env.LIBRARIAN_PORT ? Number.parseInt(env.LIBRARIAN_PORT, 10) : DEFAULT_LOCAL_PORT);

  if (opts.subcommand === "doctor" || opts.subcommand === "status") {
    const res = await runDoctor({
      dataDir,
      env,
      fetchImpl: opts.fetchImpl,
      writeOut: out,
    });
    return res.exitCode;
  }

  if (opts.subcommand === "up") {
    if (opts.docker) {
      const composePath = path.join(dataDir, "docker-compose.yml");
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      if (!fs.existsSync(composePath)) {
        fs.writeFileSync(composePath, renderDockerCompose({ dataDir, host, port }), "utf8");
      }
      const res = runCmd("docker", ["compose", "-f", composePath, "up", "-d"]);
      if (!res.ok) {
        err(`docker compose up failed: ${res.stderr.trim()}`);
        return 1;
      }
      out(`Started Docker container via ${composePath}.`);
      return 0;
    }

    const nodeCheck = checkNode24();
    if (!nodeCheck.ok) {
      err(nodeCheck.message);
      return 1;
    }

    if (opts.foreground) {
      const serverMod = await import("@the-librarian/server-node");
      const staticDir = serverMod.resolveStaticDir(env);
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
    if (opts.docker) {
      const composePath = path.join(dataDir, "docker-compose.yml");
      const res = runCmd("docker", ["compose", "-f", composePath, "down"]);
      if (!res.ok) {
        err(`docker compose down failed: ${res.stderr.trim()}`);
        return 1;
      }
      out("Stopped Docker service.");
      return 0;
    }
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
    const lines = String(opts.lines ?? 50);
    if (opts.docker) {
      const composePath = path.join(dataDir, "docker-compose.yml");
      const res = runCmd("docker", ["compose", "-f", composePath, "logs", "--tail", lines]);
      out(res.stdout || res.stderr);
      return res.ok ? 0 : 1;
    }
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
      const logFile = path.join(dataDir, "logs", "server.err.log");
      if (!fs.existsSync(logFile)) {
        out(`No log file yet at ${logFile}`);
        return 0;
      }
      const all = fs.readFileSync(logFile, "utf8").split("\n");
      out(all.slice(-Number(lines)).join("\n"));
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
