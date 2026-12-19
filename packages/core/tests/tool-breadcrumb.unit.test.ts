import { describe, expect, it } from "vitest";
import {
  formatToolBreadcrumb,
  MAX_TOOL_ARGS_CHARS,
  MAX_TOOL_FAILURE_DETAIL_CHARS,
  MAX_TOOL_SUCCESS_DETAIL_CHARS,
} from "../src/tool-breadcrumb.js";

describe("formatToolBreadcrumb", () => {
  it("collapses successful pure file reads to a single tight line and caps oversized path args", () => {
    const res = formatToolBreadcrumb({
      toolName: "read_file",
      args: { Path: "/repo/src/index.ts" },
      ok: true,
      output: Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n"),
    });
    expect(res.toolOk).toBe(1);
    expect(res.text).toBe("read_file(/repo/src/index.ts, 120 lines) -> ok");

    const hugePath = `/repo/${"segment/".repeat(300)}file.ts`;
    const capped = formatToolBreadcrumb({
      toolName: "read_file",
      args: { Path: hugePath },
      ok: true,
      output: "hello",
    });
    expect(capped.text.length).toBeLessThanOrEqual(MAX_TOOL_ARGS_CHARS + 40);
  });

  it("does NOT collapse failing read_file calls and preserves the error reason", () => {
    const res = formatToolBreadcrumb({
      toolName: "read_file",
      args: { Path: "/repo/missing.ts" },
      ok: false,
      error: "ENOENT: no such file or directory, open '/repo/missing.ts'",
    });
    expect(res.toolOk).toBe(0);
    expect(res.text).toContain("-> error");
    expect(res.text).toContain("ENOENT: no such file or directory");
  });

  it("redacts string and non-string secret-named fields in structured JSON tool arguments", () => {
    const res = formatToolBreadcrumb({
      toolName: "mcp__deploy",
      args: {
        environment: "staging",
        has_password: true,
        password: ["plain", "Opaque", "Secret99"].join(""),
        api_key: ["custom", "Key", "Value77"].join(""),
        token: ["short", "Tok", "88"].join(""),
        session_token: { id: ["sess", "Tok", "33"].join("") },
        private_key: ["priv", "Key", "44"].join(""),
        credentials: { user: "deploy", pass: ["nested", "Pass", "55"].join("") },
        auth_tokens: [["arr", "Tok", "11"].join(""), ["arr", "Tok", "22"].join("")],
        passwd: 123456,
      },
      ok: true,
      output: `deployed with Authorization: Bearer ${["suc", "cessTok999"].join("")}`,
    });
    expect(res.text).toContain('"environment":"staging"');
    expect(res.text).toContain('"has_password":true');
    for (const leaked of [
      "plainOpaqueSecret99",
      "customKeyValue77",
      "shortTok88",
      "sessTok33",
      "privKey44",
      "nestedPass55",
      "arrTok11",
      "arrTok22",
      "123456",
      "successTok999",
    ]) {
      expect(res.text).not.toContain(leaked);
    }
    expect(res.text).toContain('"session_token":"[REDACTED:secret]"');
    expect(res.text).toContain('"private_key":"[REDACTED:secret]"');
    expect(res.text).toContain('"credentials":"[REDACTED:secret]"');
    expect(res.text).toContain('"auth_tokens":"[REDACTED:secret]"');
    expect(res.text).toContain('"passwd":"[REDACTED:secret]"');
    expect(res.text).toContain("Authorization: Bearer [REDACTED:auth-header]");

    // Also verifies secrets inside read_file path args are redacted.
    const urlPathRead = formatToolBreadcrumb({
      toolName: "read_file",
      args: { Path: `https://user:${["path", "Pass77"].join("")}@example.com/file.txt` },
      ok: true,
      output: "ok",
    });
    expect(urlPathRead.text).not.toContain("pathPass77");
    expect(urlPathRead.text).toContain("[REDACTED:url-credential]");
  });

  it("caps nested arg depth, truncates arrays over 12 elements, and tails failure output with no error keywords", () => {
    const deep = formatToolBreadcrumb({
      toolName: "query",
      args: {
        items: Array.from({ length: 15 }, (_, i) => i),
        nested: { a: { b: { c: "too-deep" } } },
      },
      ok: false,
      stdout: `${"plain log line\n".repeat(300)}final plain line 999`,
    });
    expect(deep.text).toContain("<+3 more>");
    expect(deep.text).toContain("<nested>");
    expect(deep.text).toContain("final plain line 999");
  });

  it("collapses large file-write argument bodies while keeping paths and compacting success output", () => {
    const hugeCode = Array.from({ length: 80 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const res = formatToolBreadcrumb({
      toolName: "write_file",
      args: { Path: "/repo/src/generated.ts", Content: hugeCode },
      ok: true,
      output: "ok ".repeat(300),
    });

    expect(res.toolOk).toBe(1);
    expect(res.text).toContain("/repo/src/generated.ts");
    expect(res.text).toContain("<80 lines,");
    expect(res.text).not.toContain("export const v50");
    const detail = res.text.split("\n").slice(1).join("\n");
    expect(detail.length).toBeLessThanOrEqual(MAX_TOOL_SUCCESS_DETAIL_CHARS);
  });

  it("preserves error, stderr, and matching error lines even when stdout exceeds 2 KB", () => {
    const fakeSecret = ["gh", "p_", "z".repeat(36)].join("");
    const giantStdout =
      `${"verbose build line ok\n".repeat(120)}` +
      `FAILED tests/db.test.ts: expected 1 to be 2\n` +
      `${"post-failure trailing log line\n".repeat(150)}`;
    const stderr = `Authorization: Bearer ${["tok", "en987654321"].join("")}\nError: SQLITE_CONSTRAINT: UNIQUE failed`;

    const res = formatToolBreadcrumb({
      toolName: "bash",
      args: { command: `curl -H "token=${fakeSecret}" http://localhost:3838/mcp && pnpm test` },
      ok: false,
      exitCode: 1,
      error: "Command exited with code 1",
      stdout: giantStdout,
      stderr,
    });

    expect(res.toolOk).toBe(0);
    expect(res.text).toContain("-> error (exit 1)");
    expect(res.text).toContain("error: Command exited with code 1");
    expect(res.text).toContain("SQLITE_CONSTRAINT");
    expect(res.text).toContain("FAILED tests/db.test.ts");
    expect(res.text).not.toContain(fakeSecret);
    expect(res.text).not.toContain("token987654321");

    const detail = res.text.split("\n").slice(1).join("\n");
    expect(detail.length).toBeLessThanOrEqual(MAX_TOOL_FAILURE_DETAIL_CHARS);
  });

  it("caps giant failure stderr at MAX_TOOL_FAILURE_DETAIL_CHARS preserving the fatal tail", () => {
    const giantStderr = `${"noise\n".repeat(1000)}FATAL: disk full at /var/lib/librarian`;
    const res = formatToolBreadcrumb({
      toolName: "bash",
      args: "pnpm build",
      ok: false,
      exitCode: 2,
      stderr: giantStderr,
    });

    const detail = res.text.split("\n").slice(1).join("\n");
    expect(detail.length).toBeLessThanOrEqual(MAX_TOOL_FAILURE_DETAIL_CHARS);
    expect(detail).toContain("FATAL: disk full at /var/lib/librarian");
  });
});
