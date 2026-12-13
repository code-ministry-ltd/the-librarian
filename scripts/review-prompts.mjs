#!/usr/bin/env node
// Mechanically assembles the two verbatim blind-reviewer prompts defined in
// docs/engineering/review.md so the builder agent never ad-libs review framing
// or leaks conversation rationale into either reviewer.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_MAX_DIFF_CHARS = 120_000;

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
  }).trimEnd();
}

function resolveDefaultBase(cwd) {
  for (const candidate of ["v2", "main"]) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", candidate], {
        cwd,
        stdio: "ignore",
      });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return "HEAD";
}

function replaceAllTokens(template, replacements) {
  return template.replace(/\{\{[A-Z_]+\}\}/g, (token) =>
    Object.hasOwn(replacements, token) ? replacements[token] : token,
  );
}

function collectBoundedDiff(base, cwd, maxChars) {
  const pathSpecs = ["--", ".", ":(exclude)pnpm-lock.yaml"];
  let diff = git(["diff", base, ...pathSpecs], cwd);
  if (diff.length <= maxChars) {
    return diff || "(empty diff)";
  }

  // On bulk deletion/reset PRs, drop deleted-file hunks first so the entire
  // budget goes to added and modified code (deleted paths remain in Changed Files).
  const deletedNames = git(["diff", "--diff-filter=D", "--name-only", base, ...pathSpecs], cwd)
    .split("\n")
    .filter(Boolean);
  const withoutDeletes = git(["diff", "--diff-filter=d", base, ...pathSpecs], cwd);
  const prefix =
    deletedNames.length > 0
      ? `# ${deletedNames.length} deleted file(s) omitted from inline diff (listed in Changed Files above).\n\n`
      : "";
  diff = `${prefix}${withoutDeletes}`;
  if (diff.length <= maxChars) {
    return diff || "(empty diff)";
  }

  return `${diff.slice(0, maxChars)}\n\n# ... diff truncated at ${maxChars} chars; read changed files directly in the repository.`;
}

/**
 * Assemble both blind reviewer packets from the repository's verbatim prompt
 * templates, the raw task requirement, `docs/engineering/testing.md`, and the
 * git diff relative to `base`.
 */
export function buildReviewPrompts(options) {
  const cwd = options.cwd ?? DEFAULT_REPO_ROOT;
  const requestedBase = options.base ?? resolveDefaultBase(cwd);
  if (requestedBase.startsWith("-")) {
    throw new Error(`Invalid git base ref: ${requestedBase}`);
  }
  const baseCommit = git(
    ["rev-parse", "--verify", "--end-of-options", `${requestedBase}^{commit}`],
    cwd,
  );
  const outDir =
    options.outDir !== undefined
      ? path.resolve(cwd, options.outDir)
      : path.join(cwd, ".tmp", "review");
  const maxDiffChars = options.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS;

  const taskRequirement =
    options.taskFile !== undefined
      ? fs.readFileSync(path.resolve(cwd, options.taskFile), "utf8").trim()
      : (options.task ?? "").trim();

  if (!taskRequirement) {
    throw new Error(
      'Missing task requirement. Pass --task "<raw requirement>" or --task-file <path>.',
    );
  }

  const funcTemplatePath = path.join(
    cwd,
    "docs",
    "engineering",
    "prompts",
    "review-functionality.md",
  );
  const qualityTemplatePath = path.join(cwd, "docs", "engineering", "prompts", "review-quality.md");
  const testingStandardsPath = path.join(cwd, "docs", "engineering", "testing.md");

  const funcTemplate = fs.readFileSync(funcTemplatePath, "utf8");
  const qualityTemplate = fs.readFileSync(qualityTemplatePath, "utf8");
  const testingStandards = fs.readFileSync(testingStandardsPath, "utf8").trim();

  const diffStat = git(["diff", "--stat", baseCommit, "--"], cwd) || "(no tracked file changes)";
  const untracked = git(["ls-files", "--others", "--exclude-standard"], cwd);
  const diffStatWithUntracked = untracked
    ? `${diffStat}\n\nUntracked files (not yet staged):\n${untracked
        .split("\n")
        .map((f) => `  ${f}`)
        .join("\n")}`
    : diffStat;
  const gitDiff = collectBoundedDiff(baseCommit, cwd, maxDiffChars);

  const functionalityPrompt = replaceAllTokens(funcTemplate, {
    "{{TASK_REQUIREMENT}}": taskRequirement,
    "{{DIFF_STAT}}": diffStatWithUntracked,
    "{{GIT_DIFF}}": gitDiff,
  });

  const qualityPrompt = replaceAllTokens(qualityTemplate, {
    "{{TESTING_STANDARDS}}": testingStandards,
    "{{DIFF_STAT}}": diffStatWithUntracked,
    "{{GIT_DIFF}}": gitDiff,
  });

  fs.mkdirSync(outDir, { recursive: true });
  const functionalityPath = path.join(outDir, "reviewer-1-functionality.md");
  const qualityPath = path.join(outDir, "reviewer-2-quality.md");
  fs.writeFileSync(functionalityPath, functionalityPrompt, "utf8");
  fs.writeFileSync(qualityPath, qualityPrompt, "utf8");

  return {
    base: requestedBase,
    functionalityPath,
    qualityPath,
    functionalityPrompt,
    qualityPrompt,
  };
}

function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--base" && next !== undefined) {
      parsed.base = next;
      i += 1;
    } else if (arg === "--task" && next !== undefined) {
      parsed.task = next;
      i += 1;
    } else if (arg === "--task-file" && next !== undefined) {
      parsed.taskFile = next;
      i += 1;
    } else if (arg === "--out" && next !== undefined) {
      parsed.outDir = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else {
      throw new Error(`Unknown or incomplete flag: ${arg}`);
    }
  }
  return parsed;
}

function main() {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      console.log(
        'Usage: pnpm review:prompts --base <ref> (--task "<text>" | --task-file <path>) [--out <dir>]',
      );
      return;
    }
    const result = buildReviewPrompts(args);
    console.log(`Generated blind review packets against base '${result.base}':`);
    console.log(`  Reviewer 1 (Functionality & Scope): ${result.functionalityPath}`);
    console.log(`  Reviewer 2 (Quality, Security & Tests): ${result.qualityPath}`);
  } catch (error) {
    console.error(`[review:prompts] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
