import { describe, expect, it } from "vitest";
import {
  composePrimer,
  DEFAULT_PRIMER,
  PRIMER_MAX_BYTES,
  utf8ByteLength,
  validatePrimerAddendum,
} from "../src/primer.js";

describe("primer (Global AGENTS.md — pure rules)", () => {
  it("ships a compact v2 default primer referencing only the 4 read-only MCP tools and avoiding injection phrases", () => {
    expect(utf8ByteLength(DEFAULT_PRIMER)).toBeLessThan(1200);
    for (const tool of ["list_sessions", "search_sessions", "read_session", "query_sessions"]) {
      expect(DEFAULT_PRIMER).toContain(tool);
    }
    for (const retired of ["remember", "recall", "flag_memory", "store_handoff", "journal"]) {
      expect(DEFAULT_PRIMER).not.toContain(retired);
    }
    expect(DEFAULT_PRIMER).not.toMatch(/\b(?:ignore|disregard)\b.*\binstructions?\b/i);
  });

  it("enforces the 2048 UTF-8 byte cap including multi-byte characters", () => {
    const remaining = PRIMER_MAX_BYTES - utf8ByteLength(DEFAULT_PRIMER.trimEnd()) - 3;
    const fitsAscii = "a".repeat(remaining);
    expect(validatePrimerAddendum(fitsAscii).ok).toBe(true);
    expect(utf8ByteLength(composePrimer(fitsAscii))).toBe(PRIMER_MAX_BYTES);

    const tooBigEmoji = "🎉".repeat(Math.ceil((remaining + 4) / 4));
    const check = validatePrimerAddendum(tooBigEmoji);
    expect(check).toMatchObject({
      ok: false,
      maxBytes: PRIMER_MAX_BYTES,
      error: expect.stringMatching(/2048-byte limit/),
    });
    expect(check.totalBytes).toBeGreaterThan(PRIMER_MAX_BYTES);
  });
});
