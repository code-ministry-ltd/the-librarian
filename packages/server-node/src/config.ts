// Self-hosted server configuration & credential store (`<data-dir>/config.json`).
//
// Zero secrets ever live in SQLite: the local admin bearer token, hashed paired
// remote-device tokens, and optional OpenAI-compatible titler LLM credentials
// live exclusively in `<data-dir>/config.json` with `0o600` file permissions.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertNotV1DataDir } from "./v1-data-dir.js";

export const CONFIG_FILENAME = "config.json";
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const MAX_ACTIVE_PAIRING_CODES = 5;

export interface ServerLlmConfig {
  baseUrl: string;
  model: string;
  apiKey?: string | undefined;
}

export interface PairedDevice {
  id: string;
  label: string;
  tokenHash: string;
  createdAt: string;
  lastUsedAt?: string | undefined;
}

export interface ServerConfig {
  version: 1;
  adminToken: string;
  devices: PairedDevice[];
  titlerLlm: ServerLlmConfig | null;
}

export interface PublicDeviceSummary {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

export interface PublicTitlerConfig {
  configured: boolean;
  base_url: string | null;
  model: string | null;
  has_api_key: boolean;
}

export interface PairingCodeRecord {
  code: string;
  expiresAtMs: number;
  expiresAtIso: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHashEquals(aHex: string, bHex: string): boolean {
  const aBuf = Buffer.from(aHex, "hex");
  const bBuf = Buffer.from(bHex, "hex");
  if (aBuf.length !== bBuf.length || aBuf.length === 0) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function generateBearerToken(prefix = "lib"): string {
  return `${prefix}_${crypto.randomBytes(32).toString("base64url")}`;
}

const PAIRING_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"; // Crockford-like unambiguous 31 chars

function generatePairingCodeString(): string {
  let raw = "";
  for (let i = 0; i < 8; i++) {
    raw += PAIRING_ALPHABET[crypto.randomInt(PAIRING_ALPHABET.length)]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function normalizePairingCode(input: string): string {
  const cleaned = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return "";
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}`;
}

function validateLlmConfig(input: unknown): ServerLlmConfig | null {
  if (input === null || input === undefined) return null;
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new Error("titlerLlm must be an object or null.");
  }
  const obj = input as Record<string, unknown>;
  const baseUrl = typeof obj.baseUrl === "string" ? obj.baseUrl.trim() : "";
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  if (!baseUrl || !model) {
    throw new Error("titlerLlm requires non-empty baseUrl and model.");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error("titlerLlm.baseUrl must be a valid http(s) URL.");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("titlerLlm.baseUrl must use http:// or https://.");
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("titlerLlm.baseUrl must not include embedded credentials.");
  }
  const apiKey =
    typeof obj.apiKey === "string" && obj.apiKey.trim().length > 0 ? obj.apiKey.trim() : undefined;
  return {
    baseUrl: baseUrl.replace(/(^|[^/])\/+$/, "$1"),
    model,
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
  fs.chmodSync(filePath, 0o600);
}

export interface ConfigStore {
  readonly configPath: string;
  getConfig: () => Readonly<ServerConfig>;
  verifyToken: (
    candidate: string,
  ) =>
    | { valid: true; kind: "admin" }
    | { valid: true; kind: "device"; deviceId: string; label: string }
    | { valid: false };
  listDevices: () => PublicDeviceSummary[];
  revokeDevice: (deviceId: string) => boolean;
  createPairingCode: (nowMs?: number) => PairingCodeRecord;
  activePairingCodeCount: (nowMs?: number) => number;
  exchangePairingCode: (
    code: string,
    label: string,
    nowMs?: number,
  ) =>
    | { ok: true; device: PublicDeviceSummary; token: string }
    | { ok: false; code: "RATE_LIMITED" | "INVALID_CODE" | "INVALID_LABEL"; message: string };
  /** A device token for a machine set up directly on the server (no pairing code). */
  createDevice: (label: string, nowMs?: number) => { device: PublicDeviceSummary; token: string };
  getPublicTitlerConfig: () => PublicTitlerConfig;
  setTitlerLlm: (input: ServerLlmConfig | null) => PublicTitlerConfig;
}

/**
 * Load or initialize `<data-dir>/config.json` (0o600) with auto-generated admin token,
 * hashed remote-device tokens, and ephemeral single-use Tailscale/remote pairing codes.
 */
export function openConfigStore(
  dataDir: string,
  options: { initialAdminToken?: string | undefined } = {},
): ConfigStore {
  const resolvedDir = path.resolve(dataDir);
  assertNotV1DataDir(resolvedDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const configPath = path.join(resolvedDir, CONFIG_FILENAME);

  let config: ServerConfig;
  if (fs.existsSync(configPath)) {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<ServerConfig>;
    const adminToken =
      typeof raw.adminToken === "string" && raw.adminToken.trim().length >= 16
        ? raw.adminToken.trim()
        : (options.initialAdminToken ?? generateBearerToken("lib"));
    const devices: PairedDevice[] = Array.isArray(raw.devices)
      ? raw.devices.filter(
          (d): d is PairedDevice =>
            Boolean(d) &&
            typeof d.id === "string" &&
            typeof d.label === "string" &&
            typeof d.tokenHash === "string" &&
            typeof d.createdAt === "string",
        )
      : [];
    let titlerLlm: ServerLlmConfig | null;
    try {
      titlerLlm = validateLlmConfig(raw.titlerLlm ?? null);
    } catch {
      titlerLlm = null;
    }
    config = { version: 1, adminToken, devices, titlerLlm };
    // Ensure tight permissions even if pre-existing file was looser.
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes.
    }
  } else {
    config = {
      version: 1,
      adminToken: options.initialAdminToken ?? generateBearerToken("lib"),
      devices: [],
      titlerLlm: null,
    };
    atomicWriteJson(configPath, config);
  }

  let adminTokenHash = sha256Hex(config.adminToken);
  const pairingCodes = new Map<string, { codeHash: string; expiresAtMs: number }>();
  const failedPairingAttempts: number[] = [];

  const pruneExpiredCodes = (nowMs: number) => {
    for (const [id, rec] of pairingCodes) {
      if (rec.expiresAtMs <= nowMs) pairingCodes.delete(id);
    }
  };

  const persist = () => {
    adminTokenHash = sha256Hex(config.adminToken);
    atomicWriteJson(configPath, config);
  };

  /** Mint a device (member) token: it can capture and search, never administer the server. */
  const addDevice = (label: string, nowMs: number) => {
    const token = generateBearerToken("libd");
    const device: PairedDevice = {
      id: crypto.randomUUID(),
      label,
      tokenHash: sha256Hex(token),
      createdAt: new Date(nowMs).toISOString(),
    };
    config.devices.push(device);
    persist();
    return {
      token,
      device: {
        id: device.id,
        label: device.label,
        created_at: device.createdAt,
        last_used_at: null,
      } satisfies PublicDeviceSummary,
    };
  };

  return {
    configPath,

    getConfig: () => config,

    verifyToken(candidate: string) {
      const trimmed = candidate.trim();
      if (!trimmed || trimmed.length > 512) return { valid: false };
      const candHash = sha256Hex(trimmed);
      if (timingSafeHashEquals(candHash, adminTokenHash)) {
        return { valid: true, kind: "admin" };
      }
      for (const dev of config.devices) {
        if (timingSafeHashEquals(candHash, dev.tokenHash)) {
          dev.lastUsedAt = new Date().toISOString();
          return { valid: true, kind: "device", deviceId: dev.id, label: dev.label };
        }
      }
      return { valid: false };
    },

    listDevices(): PublicDeviceSummary[] {
      return config.devices.map((d) => ({
        id: d.id,
        label: d.label,
        created_at: d.createdAt,
        last_used_at: d.lastUsedAt ?? null,
      }));
    },

    revokeDevice(deviceId: string): boolean {
      const before = config.devices.length;
      config.devices = config.devices.filter((d) => d.id !== deviceId);
      if (config.devices.length === before) return false;
      persist();
      return true;
    },

    createPairingCode(nowMs = Date.now()): PairingCodeRecord {
      pruneExpiredCodes(nowMs);
      // Keep bounded number of active pairing codes (drop oldest if at cap).
      while (pairingCodes.size >= MAX_ACTIVE_PAIRING_CODES) {
        const oldestKey = pairingCodes.keys().next().value;
        if (oldestKey === undefined) break;
        pairingCodes.delete(oldestKey);
      }
      const code = generatePairingCodeString();
      const id = crypto.randomUUID();
      const expiresAtMs = nowMs + PAIRING_CODE_TTL_MS;
      pairingCodes.set(id, { codeHash: sha256Hex(code), expiresAtMs });
      return {
        code,
        expiresAtMs,
        expiresAtIso: new Date(expiresAtMs).toISOString(),
      };
    },

    activePairingCodeCount(nowMs = Date.now()): number {
      pruneExpiredCodes(nowMs);
      return pairingCodes.size;
    },

    exchangePairingCode(code: string, label: string, nowMs = Date.now()) {
      pruneExpiredCodes(nowMs);
      // Prune rate-limit window (60s rolling window, max 10 failed attempts).
      while (failedPairingAttempts.length > 0 && failedPairingAttempts[0]! <= nowMs - 60_000) {
        failedPairingAttempts.shift();
      }
      if (failedPairingAttempts.length >= 10) {
        return {
          ok: false,
          code: "RATE_LIMITED",
          message: "Too many failed pairing attempts. Try again in a minute.",
        };
      }

      const cleanLabel = label.trim().slice(0, 80);
      if (!cleanLabel) {
        return {
          ok: false,
          code: "INVALID_LABEL",
          message: "Device label is required.",
        };
      }

      const normalized = normalizePairingCode(code);
      if (!normalized) {
        failedPairingAttempts.push(nowMs);
        return {
          ok: false,
          code: "INVALID_CODE",
          message: "Invalid or expired pairing code.",
        };
      }

      const candidateHash = sha256Hex(normalized);
      let matchedKey: string | null = null;
      for (const [id, rec] of pairingCodes) {
        if (timingSafeHashEquals(candidateHash, rec.codeHash)) {
          matchedKey = id;
          break;
        }
      }
      if (!matchedKey) {
        failedPairingAttempts.push(nowMs);
        return {
          ok: false,
          code: "INVALID_CODE",
          message: "Invalid or expired pairing code.",
        };
      }

      // Single-use: consume immediately.
      pairingCodes.delete(matchedKey);

      return { ok: true, ...addDevice(cleanLabel, nowMs) };
    },

    createDevice(label: string, nowMs = Date.now()) {
      const cleanLabel = label.trim().slice(0, 80);
      if (!cleanLabel) throw new Error("Device label is required.");
      return addDevice(cleanLabel, nowMs);
    },

    getPublicTitlerConfig(): PublicTitlerConfig {
      const llm = config.titlerLlm;
      return {
        configured: llm !== null,
        base_url: llm?.baseUrl ?? null,
        model: llm?.model ?? null,
        has_api_key: Boolean(llm?.apiKey),
      };
    },

    setTitlerLlm(input: ServerLlmConfig | null): PublicTitlerConfig {
      config.titlerLlm = validateLlmConfig(input);
      persist();
      return {
        configured: config.titlerLlm !== null,
        base_url: config.titlerLlm?.baseUrl ?? null,
        model: config.titlerLlm?.model ?? null,
        has_api_key: Boolean(config.titlerLlm?.apiKey),
      };
    },
  };
}

export { V1DataDirError, assertNotV1DataDir } from "./v1-data-dir.js";
