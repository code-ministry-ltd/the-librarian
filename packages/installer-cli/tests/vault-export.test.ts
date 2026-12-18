import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { downloadVault } from "../src/server/export.js";
import { resetRunner, setRunner } from "../src/server/docker.js";
import { FakeRunner, withTempHome } from "./helpers.js";

afterEach(() => {
  resetRunner();
});
function container(stdout: string) {
  setRunner(
    new FakeRunner().onRun(
      "docker",
      ["exec", "the-librarian", "the-librarian", "export", "--vault"],
      { stdout, code: 0 },
    ),
  );
}
it("saves a private ZIP without clobbering files or accepting a legacy server's memory dump", async () => {
  await withTempHome(async (home) => {
    const dest = path.join(home, "librarian-vault.zip");
    container('{"body":"confidential"}\n');
    await expect(downloadVault(home)).rejects.toThrow("1.54.10");
    expect(fs.existsSync(dest)).toBe(false);
    const empty = Buffer.alloc(22);
    empty.writeUInt32LE(0x06054b50);
    container(empty.toString("base64") + "\n");
    expect(await downloadVault(home)).toBe(dest);
    expect(fs.readFileSync(dest)).toEqual(empty);
    if (process.platform !== "win32") expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
    fs.writeFileSync(dest, "keep");
    await expect(downloadVault(home)).rejects.toThrow("existing");
    expect(fs.readFileSync(dest, "utf8")).toBe("keep");
  });
});
