import { expect } from "vitest";
import { migrate } from "../src/db/migrate.js";
import type { SqlDb } from "../src/db/types.js";
import {
  DEFAULT_PRIMER,
  PRIMER_MAX_BYTES,
  readPrimer,
  readPrimerAddendum,
  writePrimerAddendum,
} from "../src/primer.js";

/** Shared Node 24 + workerd contract for primer persistence in `meta`. */
export function runPrimerDbContract(db: SqlDb): void {
  migrate(db);
  expect(readPrimerAddendum(db)).toBe("");
  expect(readPrimer(db)).toBe(DEFAULT_PRIMER);

  const saved = writePrimerAddendum(db, "Prefer pnpm over npm.");
  expect(saved.totalBytes).toBeLessThanOrEqual(PRIMER_MAX_BYTES);
  expect(readPrimerAddendum(db)).toBe("Prefer pnpm over npm.");
  expect(readPrimer(db)).toContain("Prefer pnpm over npm.");

  // Overwriting an existing addendum updates in place (ON CONFLICT DO UPDATE).
  writePrimerAddendum(db, "Prefer pnpm and strict TypeScript.");
  expect(readPrimerAddendum(db)).toBe("Prefer pnpm and strict TypeScript.");

  // Rejects oversized writes (including multi-byte UTF-8) and leaves prior addendum intact.
  expect(() => writePrimerAddendum(db, "🎉".repeat(600))).toThrow(/2048-byte limit/);
  expect(readPrimerAddendum(db)).toBe("Prefer pnpm and strict TypeScript.");

  // Blank write clears back to default-only.
  writePrimerAddendum(db, "   ");
  expect(readPrimerAddendum(db)).toBe("");
  expect(readPrimer(db)).toBe(DEFAULT_PRIMER);
}
