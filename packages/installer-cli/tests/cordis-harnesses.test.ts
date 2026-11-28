import { afterEach, describe, expect, it } from "vitest";
import { resetRunner, setRunner } from "../src/exec.js";
import { aeven, deepseekHarness } from "../src/harnesses/cordis.js";
import { FakeRunner } from "./helpers.js";

const CFG = {
  mcpUrl: "https://x.example/mcp",
  token: ["cordis", "cli", "tok"].join("-"),
  serverUrl: "https://x.example",
};

const PKG = "@the-librarian/cordis-plugin";

afterEach(() => resetRunner());

describe.each([
  { label: "aeven", mod: aeven, cli: "avn" },
  { label: "deepseek-harness", mod: deepseekHarness, cli: "dsh" },
])("$label harness", ({ mod, cli }) => {
  it(`detect: not installed when \`${cli}\` is absent from PATH`, async () => {
    setRunner(new FakeRunner());
    await expect(mod.detect()).resolves.toEqual({ installed: false });
  });

  it("detect: not installed when CLI is present but bundle is not listed", async () => {
    setRunner(
      new FakeRunner()
        .withWhich(cli)
        .onRun(cli, ["plugin", "list"], { stdout: "other-plugin 0.1.0\n" }),
    );
    await expect(mod.detect()).resolves.toEqual({ installed: false });
  });

  it(`detect: installed + version parsed from \`${cli} plugin list\``, async () => {
    setRunner(
      new FakeRunner()
        .withWhich(cli)
        .onRun(cli, ["plugin", "list"], { stdout: `dependencies:\n${PKG} 1.53.0\n` }),
    );
    await expect(mod.detect()).resolves.toEqual({ installed: true, version: "1.53.0" });
  });

  it(`install: runs \`${cli} plugin add ${PKG}\` when not yet listed`, async () => {
    const runner = new FakeRunner()
      .withWhich(cli)
      .onRun(cli, ["plugin", "list"], { stdout: "" })
      .onRun(cli, ["plugin", "add", PKG], { stdout: "added" });
    setRunner(runner);

    await mod.install(CFG);
    expect(runner.calls).toContainEqual({ cmd: cli, args: ["plugin", "add", PKG] });
  });

  it("install: idempotent no-op when already installed", async () => {
    const runner = new FakeRunner()
      .withWhich(cli)
      .onRun(cli, ["plugin", "list"], { stdout: `${PKG} 1.53.0\n` });
    setRunner(runner);

    await mod.install(CFG);
    expect(runner.calls).toEqual([{ cmd: cli, args: ["plugin", "list"] }]);
  });

  it(`install: throws clear error when \`${cli}\` is missing from PATH`, async () => {
    setRunner(new FakeRunner());
    await expect(mod.install(CFG)).rejects.toThrow(new RegExp(`expected \`${cli}\``));
  });

  it(`update: runs \`${cli} plugin add ${PKG}@latest\``, async () => {
    const runner = new FakeRunner()
      .withWhich(cli)
      .onRun(cli, ["plugin", "add", `${PKG}@latest`], { stdout: "updated" });
    setRunner(runner);

    await mod.update(CFG);
    expect(runner.calls).toContainEqual({ cmd: cli, args: ["plugin", "add", `${PKG}@latest`] });
  });

  it(`uninstall: runs \`${cli} plugin remove ${PKG}\` and is a no-op if CLI is absent`, async () => {
    setRunner(new FakeRunner());
    await expect(mod.uninstall()).resolves.toBeUndefined();

    const runner = new FakeRunner()
      .withWhich(cli)
      .onRun(cli, ["plugin", "remove", PKG], { stdout: "removed" });
    setRunner(runner);
    await mod.uninstall();
    expect(runner.calls).toContainEqual({ cmd: cli, args: ["plugin", "remove", PKG] });
  });
});
