import type { CaptureEvent } from "./capture-helpers.mjs";
export declare const HARNESS: "pi";
export declare function extractPiEvents(
  messages: unknown[],
  opts: { convId: string; deltaSeq: number },
): CaptureEvent[];
export declare function decodePiMessages(
  messages: unknown[],
  opts: { convId: string; deltaSeq: number },
): { events: CaptureEvent[]; complete: boolean };
