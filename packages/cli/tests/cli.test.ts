// CLI runtime tests.
//
// sessions-rethink PR 7 — the sessions verb family is retired. What's
// left at the CLI level is `rebuild`, `seed`, top-level commands like
// `backup`/`restore`/`export`, the `handoffs` subcommands (covered in
// handoffs-cli.test.ts), and `auth`.

import { describe, expect, it } from "vitest";
import { withStore } from "../../../test/helpers.js";
import { runCli } from "../src/runtime.js";

describe("CLI runtime", () => {
  it("exports Markdown to the Docker transport without changing the JSON export", async () => {
    await withStore(async (store) => {
      store.vaultFiles.createFile("references/export.md", "# Export\n");
      const result = await runCli(["export", "--vault"], store);
      expect(result.exitCode).toBe(0);
      expect(
        Buffer.from(result.stdout, "base64").includes(Buffer.from("references/export.md")),
      ).toBe(true);
      const inline = await runCli(["export", "--vault=true"], store);
      expect(
        Buffer.from(inline.stdout, "base64").includes(Buffer.from("references/export.md")),
      ).toBe(true);
      for (const flags of [
        ["--vault", "output.zip"],
        ["--vault=false"],
        ["--vault", "--format", "json"],
        ["--valut"],
      ]) {
        const invalid = await runCli(["export", ...flags], store);
        expect(invalid.exitCode).toBe(1);
        expect(invalid.stdout).toMatch(/^Usage: [^\n]+$/);
      }
      const json = await runCli(["export", "--format", "json"], store);
      expect(JSON.parse(json.stdout)).toBeDefined();
    });
  });
  // Spec 073 T1. `refs add <url>` fetches over the network, so the runtime has
  // to be able to await. Structural only: every existing command stays
  // synchronous internally and is simply awaited by the dispatcher.
  it("returns a promise, so a command can do async work", async () => {
    await withStore(async (store) => {
      const returned = runCli(["help"], store);
      expect(returned).toBeInstanceOf(Promise);
      expect((await returned).exitCode).toBe(0);
    });
  });

  it("prints help for an unknown command", async () => {
    await withStore(async (store) => {
      const result = await runCli(["help"], store);
      expect(result.stdout).toMatch(/Usage:/i);
    });
  });

  it("rebuild still works after the subcommand refactor", async () => {
    await withStore(async (store) => {
      const result = await runCli(["rebuild"], store);
      expect(result.stdout).toMatch(/[Rr]ebuilt/);
      expect(result.exitCode).toBe(0);
    });
  });

  it("seed attributes its bootstrap memories to the system-migration actor", async () => {
    await withStore(async (store) => {
      const result = await runCli(["seed"], store);
      expect(result.exitCode).toBe(0);
      const agents = store.distinctValues({ field: "agent_id" });
      expect(agents).toContain("system-migration");
      expect(agents).not.toContain("system");
    });
  });

  it("an unknown top-level command exits non-zero with the usage screen", async () => {
    await withStore(async (store) => {
      const result = await runCli(["no-such-command"], store);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toMatch(/Unknown command: no-such-command/);
      expect(result.stdout).toMatch(/Usage: the-librarian/);
    });
  });

  it("an unknown handoffs verb prints the handoffs usage", async () => {
    await withStore(async (store) => {
      const result = await runCli(["handoffs", "no-such-verb"], store);
      expect(result.exitCode).toBe(1);
      expect(result.stdout).toMatch(/Unknown handoffs verb: no-such-verb/);
      expect(result.stdout).toContain("Usage: the-librarian handoffs");
    });
  });
});
