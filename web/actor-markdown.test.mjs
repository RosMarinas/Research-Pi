import test from "node:test";
import assert from "node:assert/strict";
import { preserveActorMarkdown } from "./actor-markdown.mjs";

const reply = [
  "Both jobs passed **step 25** with finite losses.",
  "",
  "| Arm | Slurm job | Step-25 loss |",
  "|---|---:|---:|",
  "| 1 · past action + jitter | `7990` | 0.9734 |",
  "| 2 · measured q | `7991` | 0.6908 |",
  "",
  "Both jobs remain running.",
].join("\n");
const flattened = (text) => text.replace(/\s+/gu, " ");

for (const [label, source] of [
  ["table", reply],
  [
    "paragraphs",
    "The result is finite.\n\nThe run remains active.",
  ],
  ["list", "Results:\n\n- First arm passed.\n- Second arm passed."],
  ["code block", "Example:\n\n```txt\nalpha\nbeta\n```"],
]) {
  test(`keeps the original ${label} and removes its derived flattened summary`, () => {
    const view = {
      job: { result: { summary: source } },
      rows: [
        { kind: "assistant", text: source, turn: 1 },
        { kind: "assistant", text: flattened(source) },
      ],
    };

    const result = preserveActorMarkdown(view);

    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].text, source);
  });
}

test("removes only a summary recorded in job metadata", () => {
  const view = {
    job: { result: { summary: reply } },
    rows: [
      { kind: "assistant", text: reply, turn: 1 },
      { kind: "assistant", text: "A distinct flattened event." },
    ],
  };

  assert.equal(preserveActorMarkdown(view).rows.length, 2);
});

test("keeps identical replies from separate Actor turns", () => {
  const view = {
    job: { result: { summary: reply } },
    rows: [
      { kind: "assistant", text: reply, turn: 1 },
      { kind: "assistant", text: reply, turn: 2 },
    ],
  };

  assert.equal(preserveActorMarkdown(view), view);
});

test("preserves unrelated derived summaries", () => {
  const view = {
    job: { result: { working_synthesis: "Different synthesis." } },
    rows: [
      { kind: "assistant", text: reply, turn: 1 },
      { kind: "assistant", text: flattened(reply) },
    ],
  };

  assert.equal(preserveActorMarkdown(view), view);
});
