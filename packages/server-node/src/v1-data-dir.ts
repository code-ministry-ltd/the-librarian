// Refuse to use a Librarian 1.x data folder as a 2.x data folder.
//
// 1.x and 2.x both read `LIBRARIAN_DATA_DIR`, so a 1.x user who still has it set (or who points
// `--data-dir` at their old folder) would otherwise start 2.x inside their 1.x data: 2.x would
// write `config.json` and `librarian.sqlite` beside the vault, and an old 1.x `librarian.sqlite`
// would be opened and migrated. Nothing in this module writes; it only looks.
//
// This file stays free of `node:sqlite` so `@the-librarian/server-node/config` can use it.

import fs from "node:fs";
import path from "node:path";

/** Files and folders only Librarian 1.x creates in its data folder. 2.x never creates these. */
const V1_MARKERS: readonly string[] = [
  "vault",
  "secret.key",
  "settings.json",
  "sessions.jsonl",
  "events.jsonl",
  "curation-runs.json",
];

const V1_DATA_DIR_MESSAGE =
  "This folder holds Librarian 1.x data, so 2.x won't use it. Your 1.x data has not been touched. " +
  "Run 2.x with its own data folder: unset LIBRARIAN_DATA_DIR or pass a different --data-dir.";

export class V1DataDirError extends Error {
  readonly dataDir: string;
  readonly markers: readonly string[];

  constructor(dataDir: string, markers: readonly string[]) {
    super(`${V1_DATA_DIR_MESSAGE} (found ${markers.join(", ")} in ${dataDir})`);
    this.name = "V1DataDirError";
    this.dataDir = dataDir;
    this.markers = markers;
  }
}

/** The 1.x-only entries present in `dataDir` (empty when the folder is missing or not 1.x). */
export function findV1DataDirMarkers(dataDir: string): string[] {
  const resolved = path.resolve(dataDir);
  return V1_MARKERS.filter((name) => fs.existsSync(path.join(resolved, name)));
}

/** Throw {@link V1DataDirError} if `dataDir` holds Librarian 1.x data. Never writes. */
export function assertNotV1DataDir(dataDir: string): void {
  const markers = findV1DataDirMarkers(dataDir);
  if (markers.length > 0) throw new V1DataDirError(path.resolve(dataDir), markers);
}
