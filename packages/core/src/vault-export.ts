import { strToU8, zipSync } from "fflate";
import type { VaultFileStore, VaultTreeNode } from "./store/vault-files.js";

/** Use the explorer's visibility, path and symlink checks for both admin surfaces. */
export function exportVaultZip(vault: VaultFileStore): Uint8Array {
  const files: Record<string, Uint8Array> = Object.create(null);
  function collect(nodes: VaultTreeNode[]) {
    for (const node of nodes) {
      if (node.type === "dir") {
        collect(node.children ?? []);
        continue;
      }
      if (!/\.md$/i.test(node.path)) continue;
      if (
        node.path.includes("\\") ||
        /^[a-z]:/i.test(node.path) ||
        node.path.split("/").some((part) => !part || part === ".." || part === ".")
      )
        throw new Error("Rename unsafe Markdown paths before exporting.");
      files[node.path] = strToU8(vault.readFile(node.path).raw);
    }
  }
  collect(vault.tree());
  return zipSync(files, { level: 1 });
}
