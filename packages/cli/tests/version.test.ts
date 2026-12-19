import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { CLI_VERSION } from "../src/usage.js";

describe("CLI version", () => {
  it("matches the package version (release-please bumps both via x-release-please-version)", () => {
    expect(CLI_VERSION).toBe(pkg.version);
  });
});
