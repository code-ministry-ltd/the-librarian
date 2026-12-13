import path from "node:path";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("@the-librarian/core runtime-purity ESLint guard", () => {
  const eslint = new ESLint({ cwd: REPO_ROOT });
  const filePath = path.join(REPO_ROOT, "packages", "core", "src", "purity-probe.ts");

  it("rejects Node.js built-ins (bare, subpath, and node: protocol) and Cloudflare imports", async () => {
    const forbiddenImports = [
      'import fs from "node:fs"; export const x = fs;',
      'import fs from "fs/promises"; export const x = fs;',
      'import { DurableObject } from "cloudflare:workers"; export const x = DurableObject;',
      'import type { D1Database } from "@cloudflare/workers-types"; export type X = D1Database;',
      'import { unstable_dev } from "wrangler"; export const x = unstable_dev;',
    ];

    for (const code of forbiddenImports) {
      const [result] = await eslint.lintText(code, { filePath });
      const restricted = result?.messages.filter((m) => m.ruleId === "no-restricted-imports") ?? [];
      expect(restricted.length, `expected no-restricted-imports for: ${code}`).toBeGreaterThan(0);
    }

    const [dynResult] = await eslint.lintText(
      'export async function load() { return import("node:fs"); }\n',
      { filePath },
    );
    expect(dynResult?.messages.some((m) => m.ruleId === "no-restricted-syntax")).toBe(true);
  });

  it("allows pure Web-Standard TypeScript", async () => {
    const [result] = await eslint.lintText(
      "export function encode(input: string): Uint8Array { return new TextEncoder().encode(input); }\n",
      { filePath },
    );
    expect(result?.errorCount).toBe(0);
  });
});
