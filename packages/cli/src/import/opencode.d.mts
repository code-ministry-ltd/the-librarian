import type { CaptureEvent } from "./capture-helpers.mjs";
export declare function decodeOpenCodeMessage(
  info: Record<string, unknown>,
  parts: unknown[],
  convId: string,
  fallbackId: string,
): CaptureEvent[];
