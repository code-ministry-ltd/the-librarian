import type { CaptureEvent } from "./capture-helpers.mjs";
export declare function extractProse(content: unknown): string;
export declare function createCordisDecoder(sessionId: string): {
  push(event: { type: string; seq?: number; data?: unknown }, ts?: string): void;
  finish(): Array<CaptureEvent & { eventSeq: number }>;
};
