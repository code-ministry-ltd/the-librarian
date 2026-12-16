// Who can reach a local Librarian server, and at which address. `librarian install` asks this
// up front (or takes `--access` / `--host`), because the server usually runs on a different
// machine from the harnesses that use it. Tailscale is the recommended way: it keeps the server
// off the open network and encrypts the traffic.

import os from "node:os";
import { validateBindHost, type TailscaleInfo } from "./service.js";

export const ACCESS_KINDS = ["tailscale", "local", "network"] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number] | "custom";

export interface AccessChoice {
  readonly kind: AccessKind;
  /** The address the server listens on. */
  readonly bindHost: string;
  /** The address other machines use in URLs (a Tailscale name, a LAN address, ...). */
  readonly publicHost: string;
}

/** A question for the person running install; resolves to their typed answer. */
export type AskFn = (question: string) => Promise<string>;

export function parseAccess(raw: string | undefined): (typeof ACCESS_KINDS)[number] | null {
  if (raw === undefined) return null;
  const v = raw.trim().toLowerCase();
  return (ACCESS_KINDS as readonly string[]).includes(v)
    ? (v as (typeof ACCESS_KINDS)[number])
    : null;
}

/** Brackets for IPv6 literals in URLs. */
export function urlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** This machine's first LAN IPv4 address (skipping loopback and Tailscale's 100.64.0.0/10). */
export function lanIPv4(
  interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): string | null {
  for (const addrs of Object.values(interfaces)) {
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const [first, second] = a.address.split(".").map(Number);
      if (first === 100 && second !== undefined && second >= 64 && second <= 127) continue;
      return a.address;
    }
  }
  return null;
}

function forBindHost(
  kind: AccessKind,
  bindHost: string,
  ts: TailscaleInfo,
  lan: () => string | null,
): AccessChoice {
  const host = validateBindHost(bindHost);
  if (host === "0.0.0.0" || host === "::") {
    return { kind, bindHost: host, publicHost: lan() ?? os.hostname() };
  }
  if (ts.ipv4 && host === ts.ipv4) {
    return { kind, bindHost: host, publicHost: ts.dnsName ?? ts.ipv4 };
  }
  return { kind, bindHost: host, publicHost: host };
}

export function accessFor(
  kind: Exclude<AccessKind, "custom">,
  ts: TailscaleInfo,
  lan: () => string | null = lanIPv4,
): AccessChoice {
  if (kind === "tailscale") {
    if (!ts.ipv4) {
      throw new Error(
        "Tailscale isn't running on this machine (`tailscale status` found no address). Start Tailscale, or choose another option.",
      );
    }
    return forBindHost("tailscale", ts.ipv4, ts, lan);
  }
  if (kind === "network") return forBindHost("network", "0.0.0.0", ts, lan);
  return { kind: "local", bindHost: "127.0.0.1", publicHost: "127.0.0.1" };
}

/** The choice that matches an address saved by an earlier install. */
export function accessForSavedHost(
  bindHost: string,
  ts: TailscaleInfo,
  lan: () => string | null = lanIPv4,
): AccessChoice {
  if (bindHost === "127.0.0.1" || bindHost === "localhost" || bindHost === "::1") {
    return { kind: "local", bindHost, publicHost: bindHost };
  }
  if (bindHost === "0.0.0.0" || bindHost === "::") return forBindHost("network", bindHost, ts, lan);
  if (ts.ipv4 && bindHost === ts.ipv4) return forBindHost("tailscale", bindHost, ts, lan);
  return forBindHost("custom", bindHost, ts, lan);
}

export function accessForHost(
  bindHost: string,
  ts: TailscaleInfo,
  lan: () => string | null = lanIPv4,
): AccessChoice {
  return forBindHost("custom", bindHost, ts, lan);
}

/**
 * Ask who will connect. Tailscale is offered first, and is the default, when it is running.
 * Throws on an invalid typed address; returns null if the person declines the network warning.
 */
export async function askAccess(
  ask: AskFn,
  out: (line: string) => void,
  ts: TailscaleInfo,
  lan: () => string | null = lanIPv4,
): Promise<AccessChoice | null> {
  const options: { kind: AccessKind; label: string }[] = [];
  if (ts.ipv4) {
    options.push({
      kind: "tailscale",
      label: `From my other machines over Tailscale (${ts.dnsName ?? ts.ipv4}) (recommended)`,
    });
  }
  options.push({ kind: "local", label: "Only from this machine" });
  options.push({
    kind: "network",
    label: "From other machines on my local network (not encrypted)",
  });
  options.push({
    kind: "custom",
    label: "I'll enter the address to listen on (another VPN, or a specific network interface)",
  });

  out("");
  out("Where will you use The Librarian from?");
  out("Your sessions are personal data, so keep the server off the open internet.");
  if (!ts.ipv4) {
    out(
      "Tip: Tailscale (https://tailscale.com) is the easiest safe way to reach it from your other machines.",
    );
  }
  options.forEach((o, i) => out(`  ${i + 1}) ${o.label}`));

  let picked: (typeof options)[number] | undefined;
  while (!picked) {
    const answer = (await ask(`Choose 1-${options.length} [1]: `)).trim();
    const n = answer === "" ? 1 : Number.parseInt(answer, 10);
    picked = Number.isInteger(n) ? options[n - 1] : undefined;
    if (!picked) out(`Please enter a number from 1 to ${options.length}.`);
  }

  if (picked.kind === "custom") {
    const typed = (await ask("Address to listen on (an IP address of this machine): ")).trim();
    return accessForHost(typed, ts, lan);
  }
  if (picked.kind === "network") {
    out("Anyone on your network will be able to reach this server, and traffic is not encrypted.");
    const yes = (await ask("Continue? [y/N]: ")).trim().toLowerCase();
    if (yes !== "y" && yes !== "yes") return null;
  }
  return accessFor(picked.kind, ts, lan);
}

/** Read answers from the terminal (only used when stdin and stdout are a TTY). */
export function terminalAsk(): AskFn {
  return async (question) => {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  };
}
