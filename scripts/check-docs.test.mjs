import { describe, expect, it } from "vitest";
import { findStaleReferencePages, stalePagesMessage } from "./check-docs.mjs";

describe("check-docs drift guard", () => {
  it("reports no stale pages when committed generated docs match freshly built output", () => {
    expect(findStaleReferencePages()).toEqual([]);
  });

  it("flags drifted or missing generated reference pages and points to pnpm build && pnpm docs:gen", () => {
    const stale = findStaleReferencePages(
      { "apps/docs/src/content/docs/reference/cli.md": "fresh content\n" },
      () => "outdated content\n",
    );
    expect(stale).toEqual(["apps/docs/src/content/docs/reference/cli.md"]);

    const missing = findStaleReferencePages(
      { "apps/docs/src/content/docs/reference/cli.md": "fresh content\n" },
      () => {
        throw new Error("ENOENT");
      },
    );
    expect(missing).toEqual(["apps/docs/src/content/docs/reference/cli.md"]);
    expect(stalePagesMessage(missing)).toContain("pnpm build && pnpm docs:gen");
  });
});
