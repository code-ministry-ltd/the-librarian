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

/** Interfaces that are virtual bridges or tunnels on this host, never the LAN. */
const VIRTUAL_INTERFACE_RE =
  /^(docker|br-|veth|virbr|vmnet|vboxnet|cni|flannel|podman|lxc|lxd|tun|tap|utun|wg|tailscale|zt)/i;

/**
 * This machine's LAN IPv4 address: the first non-loopback address that isn't in Tailscale's
 * 100.64.0.0/10 range or on a virtual bridge (Docker, libvirt, VPN tunnels).
 */
export function lanIPv4(
  interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): string | null {
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE_RE.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const [first, second] = a.address.split(".").map(Number);
      if (first === 100 && second !== undefined && second >= 64 && second <= 127) continue;
      return a.address;
    }
  }
  return null;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const ALL_INTERFACES = new Set(["0.0.0.0", "::"]);

/**
 * The one place that turns an address into a choice: what kind it is, and the address other
 * machines use for it. `kind` names the option picked; otherwise it is worked out from the address.
 */
function classify(
  bindHost: string,
  ts: TailscaleInfo,
  lan: () => string | null,
  kind?: AccessKind,
): AccessChoice {
  const host = validateBindHost(bindHost);
  if (LOOPBACK.has(host)) return { kind: kind ?? "local", bindHost: host, publicHost: host };
  if (ALL_INTERFACES.has(host)) {
    return { kind: kind ?? "network", bindHost: host, publicHost: lan() ?? os.hostname() };
  }
  if (ts.ipv4 && host === ts.ipv4) {
    return { kind: kind ?? "tailscale", bindHost: host, publicHost: ts.dnsName ?? ts.ipv4 };
  }
  return { kind: kind ?? "custom", bindHost: host, publicHost: host };
}

export function accessFor(
  kind: Exclude<AccessKind, "custom">,
  ts: TailscaleInfo,
  lan: () => string | null = lanIPv4,
): AccessChoice {
  if (kind === "tailscale" && !ts.ipv4) {
    throw new Error(
      "Tailscale isn't running on this machine (`tailscale status` found no address). Start Tailscale, or choose another option.",
    );
  }
  const host = kind === "tailscale" ? ts.ipv4! : kind === "network" ? "0.0.0.0" : "127.0.0.1";
  return classify(host, ts, lan, kind);
}

/** An address given with `--host`, typed at the prompt, or saved by an earlier install. */
export function accessForHost(
  bindHost: string,
  ts: TailscaleInfo,
  lan: () => string | null = lanIPv4,
): AccessChoice {
  return classify(bindHost, ts, lan);
}

/**
 * Ask who will connect. Tailscale is offered first when it is running. Enter keeps `saved` (an
 * earlier install's address) when there is one, and otherwise picks the first option. Returns
 * null if the person declines the network warning.
 */
export async function askAccess(
  ask: AskFn,
  out: (line: string) => void,
  ts: TailscaleInfo,
  lan: () => string | null = lanIPv4,
  saved?: string,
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

  let previous: AccessChoice | null = null;
  if (saved) {
    try {
      previous = classify(saved, ts, lan);
    } catch {
      previous = null;
    }
  }
  const defaultIndex = previous
    ? Math.max(
        0,
        options.findIndex((o) => o.kind === previous!.kind),
      )
    : 0;

  out("");
  out("Where will you use The Librarian from?");
  out("Your sessions are personal data, so keep the server off the open internet.");
  if (!ts.ipv4) {
    out(
      "Tip: Tailscale (https://tailscale.com) is the easiest safe way to reach it from your other machines.",
    );
  }
  if (previous) out(`Currently listening on ${previous.bindHost}; press Enter to keep it.`);
  options.forEach((o, i) => out(`  ${i + 1}) ${o.label}`));

  let picked: (typeof options)[number] | undefined;
  while (!picked) {
    const answer = (await ask(`Choose 1-${options.length} [${defaultIndex + 1}]: `)).trim();
    // Enter on a reinstall keeps the earlier address as it is, with no new questions.
    if (answer === "" && previous) return previous;
    const n = answer === "" ? defaultIndex + 1 : Number.parseInt(answer, 10);
    picked = Number.isInteger(n) ? options[n - 1] : undefined;
    if (!picked) out(`Please enter a number from 1 to ${options.length}.`);
  }

  if (picked.kind === "custom") {
    const fallback = previous?.kind === "custom" ? previous.bindHost : "";
    for (;;) {
      const typed = (
        await ask(
          `Address to listen on (an IP address of this machine)${fallback ? ` [${fallback}]` : ""}: `,
        )
      ).trim();
      try {
        return accessForHost(typed || fallback, ts, lan);
      } catch (e) {
        out((e as Error).message);
      }
    }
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
