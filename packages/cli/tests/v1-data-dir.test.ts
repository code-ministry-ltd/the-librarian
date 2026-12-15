import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";

// 1.x and 2.x both read LIBRARIAN_DATA_DIR. A 1.x user who still has it set must get a clear
// refusal from 2.x, with their 1.x folder left exactly as it was.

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

describe("librarian CLI with LIBRARIAN_DATA_DIR pointing at 1.x data", () => {
  it("install refuses with a plain message, exits 1 and writes nothing into the 1.x folder", async () => {
    const home = makeTempDir("librarian-cli-home-");
    const v1Dir = makeTempDir("librarian-cli-v1-");
    fs.mkdirSync(path.join(v1Dir, "vault", "inbox"), { recursive: true });
    fs.writeFileSync(path.join(v1Dir, "vault", "inbox", "note.md"), "a memory\n");
    fs.writeFileSync(path.join(v1Dir, "secret.key"), "not-a-real-key\n");
    const before = listTree(v1Dir);

    const out: string[] = [];
    const code = await runCli(["install", "--no-service", "--harnesses", "claude"], {
      env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), LIBRARIAN_DATA_DIR: v1Dir },
      platform: "linux",
      runCmd: () => ({ ok: false, stdout: "", stderr: "" }),
      writeOut: (l) => out.push(l),
      writeErr: (l) => out.push(`ERR:${l}`),
    });

    expect(code).toBe(1);
    const text = out.join("\n");
    expect(text).toContain("ERR:This folder holds Librarian 1.x data, so 2.x won't use it.");
    expect(text).not.toMatch(/\n\s+at /); // no stack trace
    expect(listTree(v1Dir)).toEqual(before);
    expect(fs.readFileSync(path.join(v1Dir, "vault", "inbox", "note.md"), "utf8")).toBe(
      "a memory\n",
    );
  });
});
