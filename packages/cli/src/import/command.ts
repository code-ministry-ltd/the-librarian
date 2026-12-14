// `librarian import` command runner: backfills historical turns, tool breadcrumbs,
// and historical usage_events/usage_daily across all 8 harnesses via HTTP or direct SQLite.

import path from "node:path";
import { ingestTranscriptDelta, type TranscriptDeltaInput } from "@the-librarian/core";
import {
  ALL_HARNESSES,
  defaultDataDir,
  deriveServerOrigin,
  readClientConfig,
  resolveMachine,
  type HarnessId,
} from "../client-config.js";
import { checkNode24 } from "../node-version.js";
import { readAllHarnesses, type ImportedConversation } from "./readers.js";

const CHUNK_SIZE = 500;

export interface ImportOptions {
  readonly harnesses?: readonly HarnessId[] | undefined;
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
  let seq = 0;

  // Ship public turns + public usage in <=500-item chunks so even giant sessions stay bounded.
  const totalPublicChunks = Math.max(
    Math.ceil(conv.publicTurns.length / CHUNK_SIZE),
    Math.ceil(conv.publicUsage.length / CHUNK_SIZE),
  );
  for (let i = 0; i < totalPublicChunks; i++) {
    seq += 1;
    const turnSlice = conv.publicTurns.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    const usageSlice = conv.publicUsage.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    const isLast = i === totalPublicChunks - 1;
    deltas.push({
      conv_id: conv.convId,
      harness: conv.harness,
      seq,
      source: "import",
      turns: turnSlice,
      ...(usageSlice.length > 0 ? { usage: usageSlice } : {}),
      ...(conv.project ? { project: conv.project } : {}),
      machine: conv.machine,
      ...(isLast ? { ended: true } : {}),
    });
  }

  // Ship anonymous private usage separately with ZERO conv_id, ZERO project, ZERO prose.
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

async function postDeltaHttp(
  origin: string,
  token: string,
  delta: TranscriptDeltaInput,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; status: number }> {
  const res = await fetchImpl(`${origin}/transcript`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(delta),
    redirect: "error",
  });
  return { ok: res.ok, status: res.status };
}

export async function runImport(opts: ImportOptions = {}): Promise<ImportSummary> {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const harnesses = opts.harnesses && opts.harnesses.length > 0 ? opts.harnesses : ALL_HARNESSES;
  const machine = resolveMachine(opts.machine, env);

  // SQLite-backed harnesses or --direct require Node 24's built-in `node:sqlite`.
  const needsSqlite =
    opts.direct === true || harnesses.includes("opencode") || harnesses.includes("hermes");
  if (needsSqlite) {
    const nodeCheck = checkNode24();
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
    const cfg = readClientConfig(env);
    const mcpUrl = env.LIBRARIAN_MCP_URL?.trim() || cfg?.mcpUrl || "";
    token = env.LIBRARIAN_AGENT_TOKEN?.trim() || cfg?.token || null;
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

  const results = await readAllHarnesses(harnesses, { env, machine, since: sinceIso });
  const problems: string[] = [];
  let sessionsScanned = 0;
  let sessionsImported = 0;
  let turnsImported = 0;
  let usageImported = 0;
  let privateUsageImported = 0;
  let skippedIgnored = 0;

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
        const deltas = buildConversationDeltas(conv);
        if (opts.dryRun) {
          turnsImported += conv.publicTurns.length;
          usageImported += conv.publicUsage.length;
          privateUsageImported += conv.privateUsage.length;
          continue;
        }

        let convOk = true;
        for (const delta of deltas) {
          if (directSqlite) {
            ingestTranscriptDelta(directSqlite.db, delta);
          } else if (origin && token) {
            const res = await postDeltaHttp(origin, token, delta, fetchImpl);
            if (!res.ok) {
              problems.push(`${conv.harness}:${conv.convId}: HTTP ${res.status}`);
              convOk = false;
              break;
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
    exitCode: 0,
    sessionsScanned,
    sessionsImported,
    turnsImported,
    usageImported,
    privateUsageImported,
    skippedIgnored,
    problems,
  };
}
