import { describe, expect, it } from "vitest";
import { extractPiEvents } from "../extensions/librarian/transcript-capture.js";

describe("Pi v2 extractPiEvents (prose, tool breadcrumbs, compaction, usage)", () => {
  it("extracts user/assistant prose, paired failure-aware tool breadcrumbs, compaction, and assistant usage/cost", () => {
    const fakeKey = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const messages = [
      { role: "user", content: "Run tests on Marvin", timestamp: 1_765_400_000_000 },
      {
        role: "assistant",
        id: "pi_msg_1",
        provider: "llama-swap",
        model: "qwen3.8-flash-next",
        timestamp: 1_765_400_001_000,
        content: [
          { type: "thinking", thinking: "internal reasoning dropped" },
          {
            type: "toolCall",
            id: "tc_1",
            name: "bash",
            arguments: { command: "pnpm test", token: fakeKey },
          },
        ],
        usage: {
          input: 1200,
          cacheRead: 8400,
          cacheWrite: 300,
          output: 95,
          cost: { total: 0.0042 },
        },
      },
      {
        role: "toolResult",
        toolCallId: "tc_1",
        toolName: "bash",
        isError: true,
        timestamp: 1_765_400_003_000,
        content: [{ type: "text", text: "AssertionError: expected 200 to be 429" }],
      },
      {
        role: "compactionSummary",
        summary: "Compacted Pi troubleshooting history.",
        timestamp: 1_765_400_010_000,
      },
    ];

    const events = extractPiEvents(messages, { convId: "pi-s1", deltaSeq: 1 });
    expect(events.map((e) => e.kind)).toEqual(["turn", "usage", "turn", "turn"]);

    const usageEv = events[1];
    expect(usageEv).toMatchObject({
      kind: "usage",
      usage: {
        id: "pi-s1:pi_msg_1",
        model: "llama-swap/qwen3.8-flash-next",
        provider: "llama-swap",
        input_uncached: 1200,
        cache_read: 8400,
        cache_write: 300,
        output: 95,
        cost_usd: 0.0042,
      },
    });

    const toolEv = events[2];
    expect(toolEv).toMatchObject({
      kind: "turn",
      turn: {
        role: "tool",
        tool_name: "bash",
        tool_ok: 0,
      },
    });
    const toolText = toolEv?.kind === "turn" ? toolEv.turn.text : "";
    expect(toolText).toContain("AssertionError");
    expect(toolText).not.toContain("expected 200 to be 429");
    expect(toolText).not.toContain(fakeKey);

    expect(events[3]).toMatchObject({
      kind: "turn",
      turn: { role: "compaction" },
    });
  });
});
