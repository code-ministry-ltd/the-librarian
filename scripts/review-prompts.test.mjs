import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReviewPrompts } from "./review-prompts.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "review-prompts.mjs");
const tempDirs = [];

function makeTempRepo(branch = "v2") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-review-prompts-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", branch], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });

  fs.mkdirSync(path.join(dir, "docs", "engineering", "prompts"), { recursive: true });
  for (const rel of [
    "docs/engineering/testing.md",
    "docs/engineering/prompts/review-functionality.md",
    "docs/engineering/prompts/review-quality.md",
  ]) {
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(dir, rel));
  }
  fs.writeFileSync(path.join(dir, "hello.txt"), "initial\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("buildReviewPrompts", () => {
  it("assembles both blind packets in a single pass without expanding literal tokens or $& patterns", () => {
    const repo = makeTempRepo();
    fs.writeFileSync(
      path.join(repo, "hello.txt"),
      "initial\nupdated with $& special token\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "untracked.txt"), "new file\n", "utf8");

    const result = buildReviewPrompts({
      cwd: repo,
      base: "v2",
      task: "Handle literal {{GIT_DIFF}} token safely",
    });

    const r1 = fs.readFileSync(result.functionalityPath, "utf8");
    const r2 = fs.readFileSync(result.qualityPath, "utf8");

    expect(r1).toContain("Handle literal {{GIT_DIFF}} token safely");
    expect(r1).toContain("+updated with $& special token");
    expect(r1).toContain("Untracked files (not yet staged):");
    expect(r1).toContain("untracked.txt");
    expect(r1).not.toContain("{{TASK_REQUIREMENT}}");

    expect(r2).toContain("The Test Pyramid");
    expect(r2).toContain("+updated with $& special token");
    expect(r2).not.toContain("Handle literal {{GIT_DIFF}} token safely");
    expect(r2).not.toContain("{{TESTING_STANDARDS}}");
  });

  it("supports --task-file, falls back from v2 to main to HEAD, and rejects empty requirements", () => {
    const mainRepo = makeTempRepo("main");
    fs.writeFileSync(path.join(mainRepo, "task.txt"), "Requirement from file", "utf8");
    const mainRes = buildReviewPrompts({ cwd: mainRepo, taskFile: "task.txt" });
    expect(mainRes.base).toBe("main");
    expect(mainRes.functionalityPrompt).toContain("Requirement from file");

    const topicRepo = makeTempRepo("topic");
    const topicRes = buildReviewPrompts({ cwd: topicRepo, task: "Topic task" });
    expect(topicRes.base).toBe("HEAD");

    expect(() => buildReviewPrompts({ cwd: mainRepo, base: "main", task: "   " })).toThrow(
      /Missing task requirement/,
    );
  });

  it("omits deleted-file hunks, excludes pnpm-lock.yaml, and truncates oversized remaining diffs", () => {
    const repo = makeTempRepo();
    fs.writeFileSync(path.join(repo, "big-deleted.txt"), "x".repeat(500), "utf8");
    fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "add big file"], { cwd: repo, stdio: "ignore" });

    fs.rmSync(path.join(repo, "big-deleted.txt"));
    fs.writeFileSync(path.join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nchanged: true\n");
    fs.writeFileSync(path.join(repo, "hello.txt"), `initial\n${"a".repeat(400)}\n`, "utf8");

    const omittedOnly = buildReviewPrompts({
      cwd: repo,
      base: "HEAD",
      task: "Clean up big-deleted.txt",
      maxDiffChars: 650,
    });
    expect(omittedOnly.functionalityPrompt).toContain("1 deleted file(s) omitted from inline diff");
    expect(omittedOnly.functionalityPrompt).not.toContain("changed: true");
    expect(omittedOnly.functionalityPrompt).not.toContain("diff truncated at");

    const truncated = buildReviewPrompts({
      cwd: repo,
      base: "HEAD",
      task: "Clean up big-deleted.txt",
      maxDiffChars: 200,
    });
    expect(truncated.functionalityPrompt).toContain("diff truncated at 200 chars");
  });

  it("parses CLI flags (--base, --task, --out) and exits non-zero on unknown flags", () => {
    const repo = makeTempRepo();
    const outDir = path.join(repo, "custom-out");
    const stdout = execFileSync(
      process.execPath,
      [SCRIPT_PATH, "--base", "v2", "--task", "CLI flag test", "--out", outDir],
      { cwd: repo, encoding: "utf8" },
    );
    expect(stdout).toContain("Generated blind review packets against base 'v2'");
    expect(fs.existsSync(path.join(outDir, "reviewer-1-functionality.md"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "reviewer-2-quality.md"))).toBe(true);

    expect(() =>
      execFileSync(process.execPath, [SCRIPT_PATH, "--unknown-flag"], {
        cwd: repo,
        stdio: "pipe",
      }),
    ).toThrow();
  });
});
