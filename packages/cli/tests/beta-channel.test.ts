import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";
import { CLI_PACKAGE, CLI_VERSION, cliUsage } from "../src/usage.js";

// During the 2.0 beta, npm `latest` is 1.x. Anything the 2.x CLI tells people to install, or
// installs itself, must come from npm `next` while the CLI is a pre-release.

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const isPrerelease = CLI_VERSION.includes("-");
const piSource = `npm:@the-librarian/pi-extension@${CLI_VERSION}`;

describe("the 2.x CLI release channel", () => {
  it("uses its channel and labels beta builds in help", () => {
    expect(CLI_PACKAGE).toBe(
      isPrerelease ? "@the-librarian/cli@next" : "@the-librarian/cli@stable",
    );
    expect(cliUsage()).not.toContain("import-v1");
    expect(cliUsage().split("\n")[0]).toBe(
      `The Librarian CLI${isPrerelease ? " (2.0 beta)" : ""} — Lossless transcript memory & token analytics for AI agents`,
    );
  });

  it("registers the Pi extension at the CLI version, replacing any older entry of ours", async () => {
    const home = makeTempDir("librarian-cli-pi-");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    const piSettings = path.join(home, ".pi", "agent", "settings.json");
    fs.mkdirSync(path.dirname(piSettings), { recursive: true });
    fs.writeFileSync(
      piSettings,
      JSON.stringify({
        theme: "dark",
        packages: [
          "npm:@someone/pi-tools",
          "npm:@the-librarian/pi-extension", // what 1.x registers: npm `latest`
          { source: "npm:@the-librarian/pi-extension@2.0.0-beta.0", extensions: [] },
        ],
      }),
    );

    for (let i = 0; i < 2; i++) {
      const code = await runCli(
        ["install", "--no-service", "--data-dir", path.join(home, "data"), "--harnesses", "pi"],
        {
          env,
          platform: "linux",
          runCmd: () => ({ ok: true, stdout: "", stderr: "" }),
          writeOut: () => {},
          writeErr: () => {},
        },
      );
      expect(code).toBe(0);
    }

    expect(JSON.parse(fs.readFileSync(piSettings, "utf8"))).toEqual({
      theme: "dark",
      packages: ["npm:@someone/pi-tools", piSource],
    });
  });
});
