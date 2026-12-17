import type { CaptureEvent } from "./capture-helpers.mjs";
export declare const HARNESS: "pi";
export declare function extractPiEvents(
  messages: unknown[],
  opts: { convId: string; deltaSeq: number },
): CaptureEvent[];
