import { expect, it } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { createLibrarianStore, exportVaultZip } from "@librarian/core";

it("exports the current Markdown with its original paths and frontmatter while excluding private plumbing", ({
  onTestFinished,
}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vault-export-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createLibrarianStore({ dataDir: dir });
  try {
    const root = path.join(dir, "vault");
    const file =
      process.platform === "win32"
        ? "references/nested/Résumé.md"
        : "references/nested/Meeting: Résumé.md";
    const raw = "---\r\ntags: [personal]\r\n---\r\n# 世界\r\n";
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), raw);
    fs.writeFileSync(path.join(root, "notes.txt"), "no");
    fs.writeFileSync(path.join(root, ".hidden.md"), "no");
    fs.writeFileSync(path.join(dir, "outside.md"), "no");
    fs.symlinkSync(path.join(dir, "outside.md"), path.join(root, "link.md"));
    store.submitToInbox("queued");
    store.writePrimer("Recall first.");
    const zip = unzipSync(exportVaultZip(store.vaultFiles));
    expect(strFromU8(zip[file]!)).toBe(raw);
    expect(Object.keys(zip)).toContain("primer.md");
    expect(
      Object.keys(zip).filter(
        (name) =>
          name.startsWith(".git/") ||
          name.startsWith("inbox/") ||
          ["notes.txt", ".hidden.md", "link.md"].includes(name),
      ),
    ).toEqual([]);
  } finally {
    store.close();
  }
});
