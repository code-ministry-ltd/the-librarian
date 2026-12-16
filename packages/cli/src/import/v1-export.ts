// `librarian import-v1 <old-data-dir>`: exports active Librarian 1.x memories
// into a clean, redacted Markdown file for optional folding into the v2 ≤2 KB
// Global AGENTS.md primer, and guides the operator to run `librarian import`
// to backfill full lossless v2 transcripts & token stats.

import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "@the-librarian/core";

interface ExportedV1Memory {
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly source: string;
}

interface ImportV1Options {
  readonly outPath?: string | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly cwd?: string | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
}

export interface ImportV1Result {
  readonly exitCode: number;
  readonly count: number;
  readonly outPath: string | null;
  readonly markdown: string;
}

function parseFrontmatter(raw: string): {
  readonly meta: Record<string, string | string[]>;
  readonly body: string;
} {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
    return { meta: {}, body: raw.trim() };
  }
  const end = raw.indexOf("\n---", 3);
  if (end === -1) return { meta: {}, body: raw.trim() };
  const header = raw.slice(4, end);
  const body = raw
    .slice(end + 4)
    .replace(/^\r?\n/, "")
    .trim();
  const meta: Record<string, string | string[]> = {};

  for (const line of header.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!key) continue;
    if (val.startsWith("[") && val.endsWith("]")) {
      meta[key] = val
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
    } else {
      meta[key] = val.replace(/^["']|["']$/g, "");
    }
  }
  return { meta, body };
}

function collectMarkdownMemories(rootDir: string, includeArchived: boolean): ExportedV1Memory[] {
  const candidateDirs = [
    path.join(rootDir, "memories"),
    path.join(rootDir, "vault", "memories"),
    path.join(rootDir, "vault", "default", "memories"),
  ].filter((d) => fs.existsSync(d) && fs.statSync(d).isDirectory());

  const out: ExportedV1Memory[] = [];
  const seen = new Set<string>();

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!includeArchived && entry.name.toLowerCase() === "archive") continue;
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        if (seen.has(full)) continue;
        seen.add(full);
        const raw = fs.readFileSync(full, "utf8");
        const { meta, body } = parseFrontmatter(raw);
        const status = typeof meta.status === "string" ? meta.status.toLowerCase() : "active";
        if (
          !includeArchived &&
          (status === "archived" || status === "superseded" || status === "deleted")
        ) {
          continue;
        }
        const title =
          (typeof meta.title === "string" && meta.title) ||
          entry.name.replace(/\.md$/, "").replace(/[-_]+/g, " ");
        const tags = Array.isArray(meta.tags)
          ? meta.tags.map((t) => redactSecrets(t).redacted.trim()).filter(Boolean)
          : [];
        const cleanBody = redactSecrets(body).redacted.trim();
        if (!cleanBody) continue;
        out.push({
          title: redactSecrets(title).redacted.trim(),
          body: cleanBody,
          tags,
          source: path.relative(rootDir, full),
        });
      }
    }
  };

  for (const dir of candidateDirs) walk(dir);
  return out;
}

async function collectSqliteMemories(
  rootDir: string,
  includeArchived: boolean,
): Promise<ExportedV1Memory[]> {
  const candidates = [
    path.join(rootDir, "librarian.db"),
    path.join(rootDir, "librarian.sqlite"),
  ].filter((f) => fs.existsSync(f));
  if (candidates.length === 0) return [];

  try {
    const mod = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (
        filename: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare: (sql: string) => { all: () => Record<string, unknown>[] };
        close: () => void;
      };
    };
    const db = new mod.DatabaseSync(candidates[0]!, { readOnly: true });
    try {
      const cols = new Set(
        db
          .prepare("PRAGMA table_info(memories)")
          .all()
          .map((r) => String(r.name)),
      );
      if (!cols.has("title") || !cols.has("body")) return [];
      const whereParts: string[] = [];
      if (!includeArchived) {
        if (cols.has("archived_at")) whereParts.push("archived_at IS NULL");
        if (cols.has("status")) whereParts.push("(status IS NULL OR status = 'active')");
      }
      const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
      const tagsSel = cols.has("tags") ? "tags" : "NULL AS tags";
      const rows = db
        .prepare(`SELECT title, body, ${tagsSel} FROM memories ${whereClause} ORDER BY title`)
        .all();
      const out: ExportedV1Memory[] = [];
      for (const r of rows) {
        const title = redactSecrets(String(r.title ?? "")).redacted.trim();
        const body = redactSecrets(String(r.body ?? "")).redacted.trim();
        if (!title || !body) continue;
        let tags: string[] = [];
        if (typeof r.tags === "string" && r.tags.trim()) {
          try {
            const parsed = JSON.parse(r.tags) as unknown;
            if (Array.isArray(parsed)) {
              tags = parsed.map((t) => redactSecrets(String(t)).redacted.trim()).filter(Boolean);
            }
          } catch {
            tags = r.tags
              .split(",")
              .map((s) => redactSecrets(s).redacted.trim())
              .filter(Boolean);
          }
        }
        out.push({ title, body, tags, source: path.basename(candidates[0]!) });
      }
      return out;
    } finally {
      db.close();
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("node:sqlite") || msg.includes("ERR_UNKNOWN_BUILTIN_MODULE")) {
      throw new Error(
        `Reading ${candidates[0]} requires Node 22.16 or newer (node:sqlite). Upgrade Node or export markdown vault files.`,
        { cause: e },
      );
    }
    return [];
  }
}

export async function runImportV1(
  oldDataDir: string,
  opts: ImportV1Options = {},
): Promise<ImportV1Result> {
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));

  const resolvedDir = path.resolve(oldDataDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    err(`Librarian 1.x data directory not found: ${resolvedDir}`);
    return { exitCode: 1, count: 0, outPath: null, markdown: "" };
  }

  const includeArchived = Boolean(opts.includeArchived);
  const mdMemories = collectMarkdownMemories(resolvedDir, includeArchived);
  let dbMemories: ExportedV1Memory[];
  try {
    dbMemories = await collectSqliteMemories(resolvedDir, includeArchived);
  } catch (e) {
    err((e as Error).message);
    return { exitCode: 1, count: 0, outPath: null, markdown: "" };
  }

  // Dedupe by normalized title when both vault markdown and SQLite exist in the same 1.x dir.
  const deduped = new Map<string, ExportedV1Memory>();
  for (const m of [...mdMemories, ...dbMemories]) {
    const key = m.title.toLowerCase();
    if (!deduped.has(key)) deduped.set(key, m);
  }
  const memories = [...deduped.values()].sort((a, b) => a.title.localeCompare(b.title));

  const lines: string[] = [
    "# Exported Librarian 1.x Memories",
    "",
    `> Exported ${memories.length} active memory file(s) from \`${resolvedDir}\` (secrets redacted).`,
    "> In Librarian 2.0, transcripts are stored losslessly rather than curated into atomic memories.",
    "> Review the durable preferences below and fold any essentials into your ≤2 KB Global `AGENTS.md` primer in Settings.",
    "",
  ];

  for (const m of memories) {
    lines.push(`## ${m.title}`);
    if (m.tags.length > 0) lines.push(`_Tags: ${m.tags.join(", ")}_`);
    lines.push("", m.body, "");
  }

  const markdown = `${lines.join("\n").trimEnd()}\n`;
  const targetPath = path.resolve(
    opts.outPath ?? path.join(opts.cwd ?? process.cwd(), "librarian-v1-memories.md"),
  );
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, markdown, { encoding: "utf8", mode: 0o600 });

  out(`Exported ${memories.length} active Librarian 1.x memory item(s) to ${targetPath}`);
  out("");
  out("Next steps for The Librarian 2.0:");
  out(
    "  1. Review the exported markdown and fold any lasting rules into Settings -> Primer (≤2 KB).",
  );
  out(
    "  2. Run `librarian import` on each of your machines to backfill full lossless transcripts and token stats.",
  );

  return { exitCode: 0, count: memories.length, outPath: targetPath, markdown };
}
