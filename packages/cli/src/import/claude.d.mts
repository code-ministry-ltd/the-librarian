import type { UsageEventInput } from "@the-librarian/core";
export declare function extractClaudeTitle(rows: unknown[]): {
  text: string | null;
  custom: boolean;
};
export declare function extractClaudeEvents(
  rows: unknown[],
  options: { sessionId: string },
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
