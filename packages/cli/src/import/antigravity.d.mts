import type { UsageEventInput } from "@the-librarian/core";
export declare function extractAntigravityEvents(
  rows: unknown[],
  options: { conversationId: string },
): {
  events: Array<
    | {
        kind: "turn";
        turn: {
          role: "assistant" | "user" | "tool" | "compaction";
          text: string;
          ts?: string;
          tool_ok?: 0 | 1;
          tool_name?: string;
          truncated?: boolean;
        };
      }
    | { kind: "usage"; usage: UsageEventInput }
  >;
};
