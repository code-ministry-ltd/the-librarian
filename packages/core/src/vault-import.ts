import { unzipSync } from "fflate/browser";
import type { SqlDb } from "./db/types.js";
import { BodyTooLargeError } from "./http-body.js";
import { MAX_READ_ITEM_CHARS } from "./retrieval.js";
import { redactSecrets } from "./redact.js";

export const MAX_VAULT_ZIP_BYTES = 16 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 32 * 1024 * 1024;

export class InvalidVaultError extends Error {}

function readVault(bytes: Uint8Array) {
  let size = 0;
  try {
    const files = unzipSync(bytes, {
      filter(file) {
        if (!/\.md$/i.test(file.name)) return false;
        if (file.compression === 0 && file.size !== file.originalSize)
          throw new InvalidVaultError();
        size += file.originalSize;
        if (size > MAX_MARKDOWN_BYTES) throw new BodyTooLargeError(MAX_MARKDOWN_BYTES);
        return true;
      },
    });
    if (Object.keys(files).length) return files;
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
  }
  throw new InvalidVaultError("Choose a 1.x vault ZIP containing Markdown files.");
}

function createdAt(text: string, fallback: string) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1];
  const date = header?.match(/^(?:created_at|date):[ \t]*["']?([^"'\r\n]+)/m)?.[1];
  return date && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : fallback;
}

// Hash before redaction so files with similar secret-shaped names stay distinct.
async function pathKey(path: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function importVault(db: SqlDb, bytes: Uint8Array, memberId: string | null) {
  const files = readVault(bytes);
  const folders = new Map<string, string[]>();
  for (const path of Object.keys(files)) {
    const folder = path.slice(0, path.lastIndexOf("/") + 1);
    const paths = folders.get(folder) ?? [];
    paths.push(path);
    folders.set(folder, paths);
  }

  const keys = new Map<string, string>();
  for (const [folder, paths] of folders) {
    keys.set(folder, "v1-vault:" + (await pathKey(folder)));
    for (const path of paths) keys.set(path, await pathKey(path));
  }
  const now = new Date().toISOString();
  const decoder = new TextDecoder();
  return db.transaction(() => {
    let imported = 0;
    let skipped = 0;
    for (const [folder, paths] of folders) {
      const project = redactSecrets(folder.slice(0, -1)).redacted || "/";
      const id = keys.get(folder)!;
      const current = db.exec<{ source: string }>("SELECT source FROM sessions WHERE id = ?", [id])
        .rows[0];
      if (current && current.source !== "document")
        throw new InvalidVaultError("Collection ID already in use.");
      db.exec(
        `INSERT INTO sessions (id, member_id, harness, project, started_at, settled_at, source)
         VALUES (?, ?, 'Librarian 1.x', ?, ?, ?, 'document') ON CONFLICT(id) DO NOTHING`,
        [id, memberId, project, now, now],
      );
      const existing = db.exec<{ document_key: string; seq: number }>(
        "SELECT document_key, seq FROM turns WHERE session_id = ?",
        [id],
      ).rows;
      const byPath = new Map(existing.map((row) => [row.document_key, row.seq]));
      let count = existing.length;
      for (const path of paths) {
        const name = keys.get(path)!;
        const text = redactSecrets(decoder.decode(files[path])).redacted;
        if (text.length > MAX_READ_ITEM_CHARS - 64) {
          throw new InvalidVaultError(
            `Split ${redactSecrets(path).redacted} into files of at most ${MAX_READ_ITEM_CHARS - 64} characters and retry.`,
          );
        }
        const seq = byPath.get(name) ?? ++count;
        const changed = db.exec(
          `INSERT INTO turns (session_id, seq, role, ts, text, document_key)
           VALUES (?, ?, 'assistant', ?, ?, ?)
           ON CONFLICT(session_id, seq) DO UPDATE SET text = excluded.text, ts = excluded.ts
           WHERE turns.text <> excluded.text RETURNING seq`,
          [id, seq, createdAt(text, now), text, name],
        );
        if (changed.rows.length) imported++;
        else skipped++;
      }
      const title = `1.x vault: ${project} (${count} ${count === 1 ? "memory" : "memories"})`;
      db.exec(
        `UPDATE sessions SET title = ?, turn_count = ?, last_seq = ?,
        started_at = (SELECT MIN(ts) FROM turns WHERE session_id = ?),
        ended_at = (SELECT MAX(ts) FROM turns WHERE session_id = ?) WHERE id = ?`,
        [title, count, count, id, id, id],
      );
    }
    return { imported, skipped, collections: folders.size };
  });
}
