import type { UsageEventInput } from "@the-librarian/core";
export declare function codexSessionId(raw: string, machine: string): string;
export declare function decodeCodexRecord(
  entry: unknown,
  end: number,
  convId: string,
  state: Record<string, unknown>,
): Array<
  | {
      kind: "turn";
      turn: {
        role: "user" | "assistant" | "tool" | "compaction";
        text: string;
        ts?: string;
        tool_name?: string;
        tool_ok?: 0 | 1;
      };
    }
  | { kind: "usage"; usage: UsageEventInput }
>;
