// Cordis harnesses: Aeven (`avn`) and DeepSeek Harness (`dsh`).
//
// Both harnesses load the same published npm bundle (`@the-librarian/cordis-plugin`),
// which declares both `avn.bundle` and `dsh.bundle` manifests. Neither `install`
// nor `update` touches bearer tokens — credentials are supplied via
// `LIBRARIAN_MCP_URL` and `LIBRARIAN_AGENT_TOKEN` in the user's shell/profile.
//
//   detect    `<cli>` on PATH AND `<cli> plugin list` includes @the-librarian/cordis-plugin
//   install   `<cli> plugin add @the-librarian/cordis-plugin` (idempotent)
//   update    `<cli> plugin add @the-librarian/cordis-plugin@latest`
//   uninstall `<cli> plugin remove @the-librarian/cordis-plugin`

import { run, which } from "../exec.js";
import type { HarnessConfig, HarnessId, HarnessModule } from "./types.js";

const PACKAGE_NAME = "@the-librarian/cordis-plugin";

function packageListed(output: string): boolean {
  return output.split("\n").some((line) => line.includes(PACKAGE_NAME));
}

function parsePackageVersion(output: string): string | undefined {
  for (const line of output.split("\n")) {
    if (!line.includes(PACKAGE_NAME)) continue;
    const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(line);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function makeCordisHarness(opts: {
  id: Extract<HarnessId, "aeven" | "deepseek-harness">;
  displayName: string;
  cli: "avn" | "dsh";
}): HarnessModule {
  const { id, displayName, cli } = opts;
  const notFound = () => new Error(`${displayName} CLI not found on PATH (expected \`${cli}\`).`);

  return {
    id,
    displayName,

    async detect() {
      if (!(await which(cli))) return { installed: false };
      const { stdout, code } = await run(cli, ["plugin", "list"]);
      if (code !== 0 || !packageListed(stdout)) return { installed: false };
      const version = parsePackageVersion(stdout);
      return version === undefined ? { installed: true } : { installed: true, version };
    },

    async install(_cfg: HarnessConfig) {
      if (!(await which(cli))) throw notFound();
      const { stdout: listed, code: listCode } = await run(cli, ["plugin", "list"]);
      if (listCode === 0 && packageListed(listed)) return;
      const result = await run(cli, ["plugin", "add", PACKAGE_NAME]);
      if (result.code !== 0) {
        throw new Error(`${cli} plugin add failed: ${oneLine(result.stderr || result.stdout)}`);
      }
    },

    async uninstall() {
      if (!(await which(cli))) return;
      await run(cli, ["plugin", "remove", PACKAGE_NAME]);
    },

    async update(_cfg: HarnessConfig) {
      if (!(await which(cli))) throw notFound();
      const result = await run(cli, ["plugin", "add", `${PACKAGE_NAME}@latest`]);
      if (result.code !== 0) {
        throw new Error(
          `${cli} plugin add ${PACKAGE_NAME}@latest failed: ${oneLine(result.stderr || result.stdout)}`,
        );
      }
    },
  };
}

export const aeven: HarnessModule = makeCordisHarness({
  id: "aeven",
  displayName: "Aeven",
  cli: "avn",
});

export const deepseekHarness: HarnessModule = makeCordisHarness({
  id: "deepseek-harness",
  displayName: "DeepSeek Harness",
  cli: "dsh",
});
