// Native Node 24 background service manager (systemd --user / macOS launchd),
// optional Docker Compose generator, and Tailscale detection.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveHome } from "./client-config.js";

export type CommandRunner = (
  cmd: string,
  args: readonly string[],
) => { readonly ok: boolean; readonly stdout: string; readonly stderr: string };

export const defaultCommandRunner: CommandRunner = (cmd, args) => {
  try {
    const stdout = execFileSync(cmd, [...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    return { ok: true, stdout: stdout ?? "", stderr: "" };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : (e.message ?? "command failed"),
    };
  }
};

interface ServiceSpec {
  readonly nodePath: string;
  readonly cliBinPath: string;
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
}

export function renderSystemdUnit(spec: ServiceSpec): string {
  const q = (v: string): string => `"${v.replace(/(["\\$`])/g, "\\$1")}"`;
  return [
    "[Unit]",
    "Description=The Librarian 2.0 (self-hosted lossless transcript memory server)",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${q(spec.nodePath)} ${q(spec.cliBinPath)} server up --foreground --host ${spec.host} --port ${spec.port} --data-dir ${q(spec.dataDir)}`,
    `Environment=LIBRARIAN_DATA_DIR=${q(spec.dataDir)}`,
    `Environment=LIBRARIAN_HOST=${spec.host}`,
    `Environment=LIBRARIAN_PORT=${spec.port}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderLaunchdPlist(spec: ServiceSpec): string {
  const logDir = path.join(spec.dataDir, "logs");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>net.codeministry.the-librarian</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${xmlEscape(spec.nodePath)}</string>`,
    `    <string>${xmlEscape(spec.cliBinPath)}</string>`,
    "    <string>server</string>",
    "    <string>up</string>",
    "    <string>--foreground</string>",
    "    <string>--host</string>",
    `    <string>${xmlEscape(spec.host)}</string>`,
    "    <string>--port</string>",
    `    <string>${spec.port}</string>`,
    "    <string>--data-dir</string>",
    `    <string>${xmlEscape(spec.dataDir)}</string>`,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "server.out.log"))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(path.join(logDir, "server.err.log"))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function renderDockerCompose(opts: {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly imageTag?: string | undefined;
}): string {
  const tag = opts.imageTag ?? "v2";
  const bindHost = opts.host === "0.0.0.0" ? "" : `${opts.host}:`;
  return [
    "services:",
    "  the-librarian:",
    `    image: ghcr.io/code-ministry-ltd/the-librarian:${tag}`,
    "    restart: unless-stopped",
    "    ports:",
    `      - "${bindHost}${opts.port}:8787"`,
    "    environment:",
    "      - LIBRARIAN_DATA_DIR=/data",
    "      - LIBRARIAN_HOST=0.0.0.0",
    "      - LIBRARIAN_PORT=8787",
    "    volumes:",
    `      - ${JSON.stringify(opts.dataDir)}:/data`,
    "",
  ].join("\n");
}

interface ServiceInstallResult {
  readonly kind: "systemd" | "launchd" | "unsupported";
  readonly unitPath: string | null;
  readonly started: boolean;
  readonly note: string;
}

export function installNativeService(
  spec: ServiceSpec,
  opts: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly run?: CommandRunner | undefined;
    readonly dryRun?: boolean | undefined;
  } = {},
): ServiceInstallResult {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const run = opts.run ?? defaultCommandRunner;
  const home = resolveHome(env);

  if (platform === "linux") {
    const unitDir = path.join(home, ".config", "systemd", "user");
    const unitPath = path.join(unitDir, "the-librarian.service");
    if (!opts.dryRun) {
      fs.mkdirSync(unitDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(spec.dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(unitPath, renderSystemdUnit(spec), { encoding: "utf8", mode: 0o644 });
      const reload = run("systemctl", ["--user", "daemon-reload"]);
      const enable = reload.ok
        ? run("systemctl", ["--user", "enable", "--now", "the-librarian.service"])
        : reload;
      return {
        kind: "systemd",
        unitPath,
        started: enable.ok,
        note: enable.ok
          ? "systemd --user service enabled and started."
          : `systemd unit written to ${unitPath}, but systemctl could not start it (${enable.stderr.trim() || "no user bus"}). Run \`librarian server up --foreground\` manually.`,
      };
    }
    return {
      kind: "systemd",
      unitPath,
      started: false,
      note: `[dry-run] Would write ${unitPath} and enable via systemctl --user.`,
    };
  }

  if (platform === "darwin") {
    const agentDir = path.join(home, "Library", "LaunchAgents");
    const unitPath = path.join(agentDir, "net.codeministry.the-librarian.plist");
    if (!opts.dryRun) {
      fs.mkdirSync(agentDir, { recursive: true, mode: 0o755 });
      fs.mkdirSync(path.join(spec.dataDir, "logs"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(unitPath, renderLaunchdPlist(spec), { encoding: "utf8", mode: 0o644 });
      const uid = typeof process.getuid === "function" ? String(process.getuid()) : "501";
      run("launchctl", ["bootout", `gui/${uid}`, unitPath]);
      const boot = run("launchctl", ["bootstrap", `gui/${uid}`, unitPath]);
      return {
        kind: "launchd",
        unitPath,
        started: boot.ok,
        note: boot.ok
          ? "macOS launchd agent loaded and started."
          : `launchd plist written to ${unitPath}, but launchctl failed (${boot.stderr.trim()}).`,
      };
    }
    return {
      kind: "launchd",
      unitPath,
      started: false,
      note: `[dry-run] Would write ${unitPath} and load via launchctl.`,
    };
  }

  return {
    kind: "unsupported",
    unitPath: null,
    started: false,
    note: `Native background daemon is supported on Linux (systemd) and macOS (launchd); on ${platform} run \`librarian server up --foreground\` or \`--docker\`.`,
  };
}

interface TailscaleInfo {
  readonly available: boolean;
  readonly dnsName: string | null;
  readonly ipv4: string | null;
}

export function detectTailscale(run: CommandRunner = defaultCommandRunner): TailscaleInfo {
  const res = run("tailscale", ["status", "--json"]);
  if (!res.ok || !res.stdout.trim()) {
    return { available: false, dnsName: null, ipv4: null };
  }
  try {
    const parsed = JSON.parse(res.stdout) as {
      Self?: { DNSName?: unknown; TailscaleIPs?: unknown };
    };
    const rawDns = typeof parsed.Self?.DNSName === "string" ? parsed.Self.DNSName : "";
    const dnsName = rawDns.replace(/\.$/, "").trim() || null;
    const ips = Array.isArray(parsed.Self?.TailscaleIPs) ? parsed.Self.TailscaleIPs : [];
    const ipv4 =
      ips.find((ip): ip is string => typeof ip === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) ??
      null;
    return { available: Boolean(dnsName || ipv4), dnsName, ipv4 };
  } catch {
    return { available: false, dnsName: null, ipv4: null };
  }
}
