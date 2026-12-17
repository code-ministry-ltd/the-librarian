import { createPrivateTracker, PRIVATE_ON } from "./capture-helpers.mjs";
import { it, expect } from "vitest";
import { extractClaudeEvents } from "../claude/scripts/lib/transcript.mjs";
import { extractAntigravityEvents } from "../antigravity/scripts/lib/transcript.mjs";
it("splits nested Claude thinking out of output once", () => {
  const row = {
    type: "assistant",
    message: {
      role: "assistant",
      model: "test",
      id: "a",
      usage: { output_tokens: 12, output_tokens_details: { thinking_tokens: 7 } },
    },
  };
  const { events } = extractClaudeEvents([row, row], { sessionId: "c" });
  expect(events.filter((e) => e.kind === "usage").map((e) => e.usage)).toMatchObject([
    { output: 5, reasoning: 7 },
  ]);
});
it("retains flat agy usage and anonymous outcomes without guessing a parallel call", () => {
  const { events } = extractAntigravityEvents(
    [
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: "test",
        input_tokens: 10,
        cache_read_tokens: 50,
        output_tokens: 20,
        tool_calls: [{ name: "read" }, { name: "write" }],
      },
      { type: "GENERIC", status: "ERROR", content: "hidden" },
    ],
    { conversationId: "a" },
  );
  expect(events.find((e) => e.kind === "usage")?.usage).toMatchObject({
    input_uncached: 10,
    cache_read: 50,
    output: 20,
  });
  expect(
    events
      .filter((e) => e.turn?.role === "tool")
      .slice(0, 2)
      .map((e) => [e.turn.tool_name, e.turn.tool_ok]),
  ).toEqual([
    ["read", undefined],
    ["write", undefined],
  ]);
  expect(events.at(-1).turn).toMatchObject({ tool_name: "tool", tool_ok: 0 });
  expect(JSON.stringify(events)).not.toContain("hidden");
});

it("keeps usage anonymous when truncation could hide a toggle or a planner turns privacy on", () => {
  const planner = { type: "PLANNER_RESPONSE", model: "test", reasoning_tokens: 3, input_tokens: 4 };
  for (const events of [
    extractAntigravityEvents([{ ...planner, truncated_fields: ["content"] }], {
      conversationId: "a",
    }).events,
    extractAntigravityEvents(
      [{ ...planner, content: PRIVATE_ON, tool_calls: [{ name: "hidden" }] }],
      { conversationId: "a" },
    ).events,
    extractClaudeEvents(
      [
        {
          type: "assistant",
          truncated_fields: ["content"],
          message: { role: "assistant", model: "test", usage: { reasoning_tokens: 3 } },
        },
      ],
      { sessionId: "c" },
    ).events,
  ]) {
    const tracker = createPrivateTracker();
    for (const e of events)
      if (e.kind === "turn") tracker.observeTurn(e.turn);
      else tracker.observeUsage(e.usage);
    tracker.observeTurn({ role: "user", text: "hidden" });
    expect(tracker.result().publicTurns).toEqual([]);
    expect(tracker.result().privateUsage).toMatchObject([{ reasoning: 3, is_private: true }]);
  }
});
