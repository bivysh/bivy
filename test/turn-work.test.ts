// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import type { TranscriptEntry } from "@bivy/core";
import { entryTurnKind, rowsBefore, splitTurn, startBefore, turnSpans, turnStartOf, type TurnItemKind } from "../packages/web/src/turnWork.js";

// A transcript in shorthand: P prompt, N notice, t tool, x thinking, p prose, o output.
type Row = "P" | "N" | "t" | "x" | "p" | "o";
const roleOf = (row: Row) => row === "P" ? "prompt" as const : row === "N" ? "notice" as const : "response" as const;
const kindOf = (row: Row): TurnItemKind => row === "t" || row === "x" ? "work" : row === "p" ? "prose" : "output";
const rows = (text: string) => text.split("") as Row[];

// Interim prose and tools fold into the work; an output inside it stays visible;
// what follows the last work step is the answer.
assert.deepEqual(
  splitTurn(["p1", "t1", "o1", "p2", "t2", "p3", "o2"], (item) => kindOf(item[0] as Row)),
  { work: ["p1", "t1", "p2", "t2"], outputs: ["o1"], answer: ["p3", "o2"] },
);
assert.deepEqual(splitTurn(["p1", "o1"], (item) => kindOf(item[0] as Row)), { work: [], outputs: [], answer: ["p1", "o1"] });

// Each turn counts its prompt, one work row however long, and each answer or
// output; a notice is a turn of its own; a leading response is a turn without a prompt.
const transcript = rows("pt" + "Pptptptp" + "N" + "Pp" + "Pxtpo");
const spans = turnSpans(transcript, roleOf, kindOf);
assert.deepEqual(spans, [
  { start: 0, rows: 1 },
  { start: 2, rows: 3 },
  { start: 10, rows: 1 },
  { start: 11, rows: 2 },
  { start: 13, rows: 4 },
]);

// The window takes whole turns from the end while they fit, and always at least one.
assert.equal(startBefore(spans, transcript.length, 6), 11);
assert.equal(startBefore(spans, transcript.length, 2), 13, "a turn longer than the window still shows whole");
assert.equal(startBefore(spans, 11, 4), 2, "show earlier steps back from the current start");
assert.equal(startBefore(spans, 0, 20), 0);
assert.equal(turnStartOf(spans, 7), 2, "a jump target opens its whole turn");
assert.equal(rowsBefore(spans, 11), 5);

// What the agent produced stays outside the work line, even when it lands on
// interim prose: a file attached mid-turn is still in view once the work folds.
const image = { kind: "image" as const, name: "result.png", size: 42, mimeType: "image/png", hash: "a".repeat(64) };
const entries: TranscriptEntry[] = [
  { id: "user", role: "user", text: "Show me" },
  { id: "note", role: "assistant", text: "I'll attach it.", attachments: [image] },
  { id: "think", role: "thinking", text: "…" },
  { id: "tool", role: "tool", text: "", tool: { callId: "attach", name: "shell", input: {}, status: "done" } },
  // A screenshot a tool returned folds with the work instead.
  { id: "shot", role: "assistant", text: "", attachments: [image], toolOutput: true },
  { id: "plan", role: "tool", text: "", tool: { callId: "plan", name: "plan", input: {}, status: "done" } },
  { id: "final", role: "assistant", text: "Attached." },
];
const kind = (entry: TranscriptEntry) => entryTurnKind(entry, (tool) => tool.callId === "plan");
assert.deepEqual(entries.map(kind), ["output", "output", "work", "work", "work", "output", "prose"]);
const split = splitTurn(entries.slice(1), kind);
assert.deepEqual(split.work.map((entry) => entry.id), ["think", "tool", "shot"]);
assert.deepEqual(split.outputs.map((entry) => entry.id), ["note"]);
assert.deepEqual(split.answer.map((entry) => entry.id), ["plan", "final"]);

// Trailing diagnostic CLI output (agent_output / stderr) folds into work
// without demoting the agent's final answer into the collapsed work block.
const withStderr: TranscriptEntry[] = [
  { id: "tool1", role: "tool", text: "", tool: { callId: "t1", name: "shell", input: {}, status: "done" } },
  { id: "final", role: "assistant", text: "All done!" },
  { id: "stderr", role: "tool", text: "", tool: { callId: "agent-output", name: "agent_output", input: { stream: "stderr", output: "warn" }, status: "done" } },
];
const splitWithStderr = splitTurn(withStderr, kind);
assert.deepEqual(splitWithStderr.work.map((e) => e.id), ["tool1", "stderr"]);
assert.deepEqual(splitWithStderr.answer.map((e) => e.id), ["final"]);

// Even when a turn has no real tools — only a reply plus CLI stderr — the reply stays visible.
const replyOnlyWithStderr: TranscriptEntry[] = [
  { id: "final", role: "assistant", text: "Here is the answer." },
  { id: "stderr", role: "tool", text: "", tool: { callId: "agent-output", name: "agent_output", input: { stream: "stderr", output: "warn" }, status: "done" } },
];
const splitReplyOnly = splitTurn(replyOnlyWithStderr, kind);
assert.deepEqual(splitReplyOnly.work.map((e) => e.id), ["stderr"]);
assert.deepEqual(splitReplyOnly.answer.map((e) => e.id), ["final"]);
