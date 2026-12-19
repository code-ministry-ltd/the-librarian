import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  pruneOldState,
  readCaptureState,
  statePath,
  writeCaptureState,
} from "../extensions/librarian/capture-state.js";

describe("Pi per-session capture-state (fail-closed + 0600 perms)", () => {
  const dirs: string[] = [];

  function makeDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-pi-state-"));
    dirs.push(d);
    return d;
  }

  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("persists seq/turnSeq atomically with 0600 mode", () => {
    const dir = makeDir();
    expect(readCaptureState(dir, "s1")).toEqual({
      seq: 0,
      turnSeq: 0,
      hasPublic: false,
    });

    writeCaptureState(dir, "s1", { seq: 3, turnSeq: 12, hasPublic: true });
    expect(readCaptureState(dir, "s1")).toEqual({
      seq: 3,
      turnSeq: 12,
      hasPublic: true,
    });
    expect(fs.statSync(statePath(dir, "s1")).mode & 0o777).toBe(0o600);

    // Pruning respects keepId and removes stale files.
    const oldFile = statePath(dir, "old");
    writeCaptureState(dir, "old", { seq: 1, turnSeq: 1, hasPublic: true });
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(oldFile, oldTime, oldTime);
    pruneOldState(dir, 1_000, "s1");
    expect(fs.existsSync(oldFile)).toBe(false);
    expect(fs.existsSync(statePath(dir, "s1"))).toBe(true);
  });
});
