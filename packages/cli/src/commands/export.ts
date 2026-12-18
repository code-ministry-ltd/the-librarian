// `the-librarian export [--format ndjson|json]` — portable dump of memories +
// sessions (every status/visibility). Defaults to ndjson.

import { type LibrarianStore, exportData, exportVaultZip } from "@librarian/core";
import type { FlagMap } from "../parse-flags.js";
import type { CliResult } from "./_shared.js";

export function exportCommand(
  store: LibrarianStore,
  positionals: string[],
  flags: FlagMap,
): CliResult {
  const keys = Object.keys(flags);
  if (
    positionals.length ||
    keys.length > 1 ||
    keys.some((key) => key !== "vault" && key !== "format") ||
    ("vault" in flags && flags.vault !== true) ||
    ("format" in flags && flags.format !== "json" && flags.format !== "ndjson")
  ) {
    return {
      stdout: "Usage: the-librarian export --vault or the-librarian export [--format ndjson|json]",
      exitCode: 1,
    };
  }
  // The host CLI transports the ZIP through Docker's text runner.
  if (flags.vault === true)
    return {
      stdout: Buffer.from(exportVaultZip(store.vaultFiles)).toString("base64"),
      exitCode: 0,
    };
  const format = flags.format === "json" ? "json" : "ndjson";
  return { stdout: exportData(store, { format }), exitCode: 0 };
}
