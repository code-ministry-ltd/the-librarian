// `librarian import` command runner: backfills historical turns, tool breadcrumbs,
// and historical usage_events/usage_daily across all 8 harnesses via HTTP or direct SQLite.

import fs from "node:fs";
import path from "node:path";
import { ingestTranscriptDelta, type TranscriptDeltaInput } from "@the-librarian/core";
import {
  ALL_HARNESSES,
  defaultDataDir,
  deriveServerOrigin,
  readClientConfig,
  resolveHome,
  resolveMachine,
  type HarnessId,
} from "../client-config.js";
import { checkNodeVersion } from "../node-version.js";
import { readAllHarnesses, type ImportedConversation } from "./readers.js";

const CHUNK_SIZE = 500;
const HTTP_TIMEOUT_MS = 30_000;

export interface ImportOptions {
  readonly harnesses?: readonly HarnessId[] | undefined;
  readonly includeLegacy?: boolean;
  readonly since?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly direct?: boolean | undefined;
  readonly dataDir?: string | undefined;
  readonly machine?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
}

export interface ImportSummary {
  readonly exitCode: number;
  readonly sessionsScanned: number;
  readonly sessionsImported: number;
  readonly turnsImported: number;
  readonly usageImported: number;
  readonly privateUsageImported: number;
  readonly skippedIgnored: number;
  readonly problems: readonly string[];
}

function buildConversationDeltas(conv: ImportedConversation): TranscriptDeltaInput[] {
  const deltas: TranscriptDeltaInput[] = [];
  if (conv.publicTurns.length || conv.publicUsage.length) {
    deltas.push({
      conv_id: conv.convId,
      harness: conv.harness,
      source: "import",
      turns: conv.publicTurns,
      usage: conv.publicUsage,
      ...(conv.project ? { project: conv.project } : {}),
      machine: conv.machine,
      ended: true,
    });
  }

  for (let i = 0; i < conv.privateUsage.length; i += CHUNK_SIZE) {
    const slice = conv.privateUsage.slice(i, i + CHUNK_SIZE);
    deltas.push({
      harness: conv.harness,
      is_private: true,
      source: "import",
      turns: [],
      usage: slice,
      machine: conv.machine,
    });
  }

  return deltas;
}

function* uploadParts(delta: TranscriptDeltaInput, snapshot: "create" | "replace" | undefined) {
  const json = JSON.stringify(delta);
  if (!snapshot && Buffer.byteLength(json) <= 2 * 1024 * 1024) {
    yield delta;
    return;
  }
  const upload = crypto.randomUUID();
  const total = Math.ceil(json.length / 250000);
  for (let index = 0; index < total; index++) {
    yield {
      upload,
      index,
      total,
      chunk: json.slice(index * 250000, (index + 1) * 250000),
      ...(snapshot ? { snapshot, session: delta.conv_id } : {}),
    };
  }
}

async function postDeltaHttp(
  origin: string,
  token: string,
  delta: unknown,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; status: number; error?: string; skipped?: boolean }> {
  try {
    const res = await fetchImpl(`${origin}/transcript`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(delta),
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, status: res.status };
    const body = (await res.json()) as { sessionId?: string | null; pending?: boolean };
    const part = delta as { index?: number; total?: number };
    const pending =
      part.index !== undefined && part.total !== undefined && part.index + 1 < part.total;
    if (!body || (pending ? body.pending !== true : !("sessionId" in body)))
      return { ok: false, status: res.status, error: "Invalid upload acknowledgement" };
    return { ok: true, status: res.status, skipped: body.sessionId === null };
  } catch {
    return { ok: false, status: 0, error: "network error" };
  }
}

/**
 * Read the shelf's private-mode policy (`GET /shelf/policy`, Bearer auth), the same route the
 * harness hooks read (`probeShelfPolicy` in integrations/_shared). Only a server without the
 * route (404, older self-hosted) counts as "allowed"; any other failure is "unknown" and the
 * import stops before uploading, so an org's ban is never skipped by a transient error.
 */
async function readShelfPolicy(
  origin: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<{ allowPrivateMode: boolean } | { unknown: string }> {
  try {
    const res = await fetchImpl(`${origin}/shelf/policy`, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (res.status === 404) return { allowPrivateMode: true };
    if (!res.ok) return { unknown: `HTTP ${res.status}` };
    const body = (await res.json().catch(() => null)) as { allow_private_mode?: unknown } | null;
    if (!body || typeof body !== "object") return { unknown: "invalid response" };
    return { allowPrivateMode: body.allow_private_mode !== false };
  } catch {
    return { unknown: "server unreachable" };
  }
}

export async function runImport(opts: ImportOptions = {}): Promise<ImportSummary> {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const harnesses = opts.harnesses && opts.harnesses.length > 0 ? opts.harnesses : ALL_HARNESSES;
  const config = readClientConfig(env);
  const machine = resolveMachine(opts.machine ?? config?.machine);

  // Only require Node's built-in `node:sqlite` when --direct is used OR when a
  // SQLite-backed harness DB actually exists on disk (lets JSONL-only machines run on Node 22).
  const home = resolveHome(env);
  const xdgData = env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  const hermesHome = env.HERMES_HOME?.trim() || path.join(home, ".hermes");
  const hasSqliteSource =
    (harnesses.includes("opencode") &&
      fs.existsSync(path.join(xdgData, "opencode", "opencode.db"))) ||
    (harnesses.includes("hermes") && fs.existsSync(path.join(hermesHome, "state.db")));

  if (opts.direct === true || hasSqliteSource) {
    const nodeCheck = checkNodeVersion();
    if (!nodeCheck.ok) {
      err(nodeCheck.message);
      return {
        exitCode: 1,
        sessionsScanned: 0,
        sessionsImported: 0,
        turnsImported: 0,
        usageImported: 0,
        privateUsageImported: 0,
        skippedIgnored: 0,
        problems: [nodeCheck.message],
      };
    }
  }

  let origin: string | null = null;
  let token: string | null = null;
  if (!opts.dryRun && !opts.direct) {
    const cfg = config;
    const mcpUrl = cfg?.mcpUrl ?? "";
    token = cfg?.token ?? null;
    origin = mcpUrl ? deriveServerOrigin(mcpUrl) : null;
    if (!origin || !token) {
      const msg =
        "No configured Librarian server found. Run `librarian install` first (or pass `--direct --data-dir <dir>`).";
      err(msg);
      return {
        exitCode: 1,
        sessionsScanned: 0,
        sessionsImported: 0,
        turnsImported: 0,
        usageImported: 0,
        privateUsageImported: 0,
        skippedIgnored: 0,
        problems: [msg],
      };
    }
  }

  let sinceIso: string | undefined;
  if (opts.since) {
    const parsed = Date.parse(opts.since);
    if (!Number.isFinite(parsed)) {
      const msg = `Invalid --since date: ${opts.since} (expected YYYY-MM-DD or ISO-8601).`;
      err(msg);
      return {
        exitCode: 1,
        sessionsScanned: 0,
        sessionsImported: 0,
        turnsImported: 0,
        usageImported: 0,
        privateUsageImported: 0,
        skippedIgnored: 0,
        problems: [msg],
      };
    }
    sinceIso = new Date(parsed).toISOString();
  }

  // Local privacy records are honoured only when the shelf allows
  // private mode: an org shelf whose admin disabled it captures everything, and so does a
  // machine whose client.json sets `allowPrivateMode: false`.
  let shelfAllows = true;
  if (origin && token) {
    const policy = await readShelfPolicy(origin, token, opts.fetchImpl ?? fetch);
    if ("unknown" in policy) {
      const msg = `Could not read the shelf's private-mode policy (${policy.unknown}); nothing was imported. Try again when the server is reachable.`;
      err(msg);
      return {
        exitCode: 1,
        sessionsScanned: 0,
        sessionsImported: 0,
        turnsImported: 0,
        usageImported: 0,
        privateUsageImported: 0,
        skippedIgnored: 0,
        problems: [msg],
      };
    }
    shelfAllows = policy.allowPrivateMode;
  }
  const allowPrivateMode = shelfAllows && config?.allowPrivateMode !== false;
  if (!allowPrivateMode) {
    out("Private mode is disabled for this shelf.");
  }

  const results = await readAllHarnesses(harnesses, {
    env,
    machine,
    since: sinceIso,
    allowPrivateMode,
  });
  const problems: string[] = [];
  let sessionsScanned = 0;
  let sessionsImported = 0;
  let uploadFailures = 0;
  let turnsImported = 0;
  let usageImported = 0;
  let privateUsageImported = 0;
  let skippedIgnored = 0;
  let legacy = 0;
  // An older client.json can be used by npx before the user runs update.
  // Only a fresh install explicitly records zero.
  const cutoff = config ? (config.liveCaptureSince ?? Infinity) : 0;

  let directSqlite: {
    db: Parameters<typeof ingestTranscriptDelta>[0];
    close: () => void;
  } | null = null;

  try {
    if (opts.direct && !opts.dryRun) {
      const serverMod = await import("@the-librarian/server-node");
      const dataDir = path.resolve(opts.dataDir ?? defaultDataDir(env));
      directSqlite = serverMod.openNodeSqliteDb(path.join(dataDir, "librarian.sqlite"));
    }

    const fetchImpl = opts.fetchImpl ?? fetch;

    for (const r of results) {
      skippedIgnored += r.skippedIgnored;
      problems.push(...r.problems);
      sessionsScanned += r.conversations.length;

      for (const conv of r.conversations) {
        if (
          cutoff &&
          !opts.includeLegacy &&
          (conv.missingEventTime ||
            conv.publicTurns.some((t) => !(Date.parse(t.ts ?? "") >= cutoff)) ||
            conv.publicUsage.some((u) => !(Date.parse(u.ts ?? "") >= cutoff)))
        ) {
          legacy++;
          continue;
        }
        const deltas = buildConversationDeltas(conv);
        if (opts.dryRun) {
          turnsImported += conv.publicTurns.length;
          usageImported += conv.publicUsage.length;
          privateUsageImported += conv.privateUsage.length;
          continue;
        }

        let convOk = true;
        delivery: for (const delta of deltas) {
          const snapshot = delta.is_private ? undefined : conv.authoritative ? "replace" : "create";
          if (directSqlite) {
            try {
              const result = ingestTranscriptDelta(
                directSqlite.db,
                delta,
                snapshot ? { snapshot } : {},
              );
              if (snapshot && !result.sessionId) {
                problems.push(conv.harness + ": existing session skipped (incomplete history)");
                convOk = false;
                break;
              }
            } catch {
              problems.push(conv.harness + ": snapshot rejected");
              uploadFailures++;
              convOk = false;
              break;
            }
          } else if (origin && token) {
            for (const part of uploadParts(delta, snapshot)) {
              const res = await postDeltaHttp(origin, token, part, fetchImpl);
              if (snapshot && res.skipped) {
                problems.push(conv.harness + ": existing session skipped (incomplete history)");
                convOk = false;
                break delivery;
              }
              if (!res.ok) {
                problems.push(conv.harness + ": " + (res.error ?? "HTTP " + res.status));
                uploadFailures += 1;
                convOk = false;
                break delivery;
              }
            }
          }
        }
        if (convOk) {
          sessionsImported += 1;
          turnsImported += conv.publicTurns.length;
          usageImported += conv.publicUsage.length;
          privateUsageImported += conv.privateUsage.length;
        }
      }
    }
  } finally {
    directSqlite?.close();
  }

  const modeLabel = opts.dryRun ? "[dry-run] " : opts.direct ? "[direct] " : "";
  if (legacy)
    out(
      "Skipped " +
        legacy +
        " session(s) that may predate privacy records. Use --include-legacy only if you have excluded any earlier private sessions.",
    );
  out(
    `${modeLabel}Import complete: ${sessionsScanned} session(s) scanned, ` +
      `${opts.dryRun ? 0 : sessionsImported} imported, ` +
      `${turnsImported} turn(s), ${usageImported} usage event(s), ` +
      `${privateUsageImported} private usage event(s)` +
      (skippedIgnored > 0 ? `, ${skippedIgnored} ignored via .librarianignore` : "") +
      (problems.length > 0 ? `, ${problems.length} warning(s)` : "") +
      ".",
  );

  return {
    exitCode: uploadFailures > 0 ? 1 : 0,
    sessionsScanned,
    sessionsImported,
    turnsImported,
    usageImported,
    privateUsageImported,
    skippedIgnored,
    problems,
  };
}
