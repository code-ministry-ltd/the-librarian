import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli, writeClientConfig } from "../src/index.js";

// A user who points 2.x at their 1.x data folder (`--data-dir`, or `dataDir` in client.json) must
// get a clear refusal, with the 1.x folder left exactly as it was. 1.x exports LIBRARIAN_DATA_DIR,
// which 2.x ignores entirely.

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function listTree(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort();
}

describe("librarian CLI pointed at 1.x data", () => {
  it("install refuses with a plain message, exits 1 and writes nothing into the 1.x folder", async () => {
    const home = makeTempDir("librarian-cli-home-");
    const v1Dir = makeTempDir("librarian-cli-v1-");
    fs.mkdirSync(path.join(v1Dir, "vault", "inbox"), { recursive: true });
    fs.writeFileSync(path.join(v1Dir, "vault", "inbox", "note.md"), "a memory\n");
    fs.writeFileSync(path.join(v1Dir, "secret.key"), "not-a-real-key\n");
    const before = listTree(v1Dir);

    const out: string[] = [];
    const code = await runCli(
      ["install", "--no-service", "--harnesses", "claude", "--data-dir", v1Dir],
      {
        env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") },
        platform: "linux",
        runCmd: () => ({ ok: false, stdout: "", stderr: "" }),
        writeOut: (l) => out.push(l),
        writeErr: (l) => out.push(`ERR:${l}`),
      },
    );

    expect(code).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("ERR:This folder holds Librarian 1.x data, so 2.x won't use it.");
    expect(text).not.toMatch(/\n\s+at /); // no stack trace
    expect(listTree(v1Dir)).toEqual(before);
    expect(fs.readFileSync(path.join(v1Dir, "vault", "inbox", "note.md"), "utf8")).toBe(
      "a memory\n",
    );
  });

  function makeV1Dir(): string {
    const v1Dir = makeTempDir("librarian-cli-v1-");
    fs.mkdirSync(path.join(v1Dir, "vault", "inbox"), { recursive: true });
    fs.writeFileSync(path.join(v1Dir, "vault", "inbox", "note.md"), "a memory\n");
    fs.writeFileSync(path.join(v1Dir, "settings.json"), "{}\n");
    return v1Dir;
  }

  for (const args of [["server", "up"]]) {
    it(`${args.join(" ")} refuses before writing a service file or log`, async () => {
      const home = makeTempDir("librarian-cli-home-");
      const v1Dir = makeV1Dir();
      const before = listTree(v1Dir);
      const commands: string[] = [];

      const out: string[] = [];
      const code = await runCli([...args, "--data-dir", v1Dir], {
        env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") },
        platform: "linux",
        runCmd: (cmd, cmdArgs) => {
          commands.push([cmd, ...cmdArgs].join(" "));
          return { ok: true, stdout: "", stderr: "" };
        },
        writeOut: (l) => out.push(l),
        writeErr: (l) => out.push(`ERR:${l}`),
      });

      expect(code).toBe(1);
      expect(out.join("\n")).toContain("ERR:This folder holds Librarian 1.x data");
      expect(commands).toEqual([]); // no systemctl calls
      expect(listTree(v1Dir)).toEqual(before);
      expect(fs.existsSync(path.join(home, ".config", "systemd"))).toBe(false);
    });
  }

  it("update refuses to reinstall the service when the saved data folder holds 1.x data", async () => {
    const home = makeTempDir("librarian-cli-home-");
    const v1Dir = makeV1Dir();
    const before = listTree(v1Dir);
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    writeClientConfig(
      {
        version: 2,
        mode: "local",
        mcpUrl: "http://127.0.0.1:8787/mcp",
        token: "lib_test_token_not_secret",
        machine: "test",
        dataDir: v1Dir,
        wiredHarnesses: [],
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
      env,
    );

    const out: string[] = [];
    const code = await runCli(["update"], {
      env,
      platform: "linux",
      runCmd: () => ({ ok: true, stdout: "", stderr: "" }),
      writeOut: (l) => out.push(l),
      writeErr: (l) => out.push(`ERR:${l}`),
    });

    expect(code).toBe(1);
    expect(out.join("\n")).toContain("ERR:This folder holds Librarian 1.x data");
    expect(listTree(v1Dir)).toEqual(before);
    expect(fs.existsSync(path.join(home, ".config", "systemd"))).toBe(false);
  });

  it("install --dry-run and import --direct refuse too, with a plain message", async () => {
    const home = makeTempDir("librarian-cli-home-");
    const v1Dir = makeV1Dir();
    const before = listTree(v1Dir);
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };

    for (const args of [
      ["install", "--dry-run", "--no-service", "--data-dir", v1Dir],
      ["import", "--direct", "--harnesses", "claude", "--data-dir", v1Dir],
    ]) {
      const out: string[] = [];
      const code = await runCli(args, {
        env,
        platform: "linux",
        runCmd: () => ({ ok: false, stdout: "", stderr: "" }),
        writeOut: (l) => out.push(l),
        writeErr: (l) => out.push(`ERR:${l}`),
      });
      expect({ args, code }).toEqual({ args, code: 1 });
      expect(out.join("\n")).toContain("ERR:This folder holds Librarian 1.x data");
      expect(out.join("\n")).not.toMatch(/\n\s+at /);
    }
    expect(listTree(v1Dir)).toEqual(before);
  });

  it("ignores the LIBRARIAN_DATA_DIR / HOST / PORT that 1.x exports and uses 2.x's own folder", async () => {
    const home = makeTempDir("librarian-cli-home-");
    const v1Dir = makeV1Dir();
    const before = listTree(v1Dir);
    const out: string[] = [];
    const code = await runCli(["install", "--no-service", "--harnesses", "claude"], {
      env: {
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        LIBRARIAN_DATA_DIR: v1Dir,
        LIBRARIAN_HOST: "0.0.0.0",
        LIBRARIAN_PORT: "3838",
      },
      platform: "linux",
      runCmd: () => ({ ok: false, stdout: "", stderr: "" }),
      writeOut: (l) => out.push(l),
      writeErr: (l) => out.push(`ERR:${l}`),
    });

    expect(code).toBe(0);
    expect(listTree(v1Dir)).toEqual(before);
    const cfg = JSON.parse(
      fs.readFileSync(path.join(home, ".config", "the-librarian", "client.json"), "utf8"),
    ) as { dataDir: string; mcpUrl: string };
    expect(cfg.dataDir).toBe(path.join(home, ".local", "share", "the-librarian"));
    expect(cfg.mcpUrl).toBe("http://127.0.0.1:8787/mcp");
  });
});
