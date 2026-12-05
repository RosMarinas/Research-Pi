import test from "node:test";
import assert from "node:assert/strict";
import { actorTimeline } from "./runtime-panel.mjs";
import { messages } from "./feed-rows.js";

test("timeline scopes Actor lanes and keeps mailbox contents private", () => {
  const snapshot = {
    actors: ["a", "b"].map((id) => ({ id, metadata: { workspaceKey: id } })),
    actions: [
      {
        actorId: "a",
        createdAt: "2026-10-01",
        updatedAt: "2026-10-03",
        status: "waiting",
      },
    ],
    messages: [
      {
        from: "a",
        to: "b",
        type: "ask",
        queuedAt: "2026-10-02",
        body: "private",
      },
    ],
  };
  const lanes = actorTimeline(snapshot, "a", {
    runtimeActorBackend: () => true,
  });
  assert.deepEqual(
    lanes.map((l) => l.id),
    ["a"],
  );
  assert.deepEqual(
    lanes[0].events.map((e) => e.label),
    ["Started", "Sent ask", "waiting"],
  );
  assert.ok(!JSON.stringify(lanes).includes("private"));
});

test("command and edit results retain details in collapsible tool rows", () => {
  const rows = messages([
    {
      id: "1",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "c",
            name: "bash",
            arguments: { command: "pwd" },
          },
        ],
      },
    },
    {
      id: "2",
      message: {
        role: "toolResult",
        toolName: "bash",
        toolCallId: "c",
        content: "failed",
        isError: true,
        details: { exitCode: 1, durationMs: 30 },
      },
    },
    {
      id: "3",
      message: {
        role: "bashExecution",
        command: "pwd",
        output: "/tmp",
        exitCode: 0,
      },
    },
  ]);
  assert.deepEqual(
    rows.map((r) => [r.kind, r.command, r.exitCode]),
    [
      ["tool", "pwd", 1],
      ["tool", "pwd", 0],
    ],
  );
});
