// Fixtures below are REAL event shapes captured from the installed CLIs
// (codex-cli 0.142, goose 1.41, gemini-cli 0.49) — see the parser docs.
import assert from "node:assert/strict";
import { codexJsonParser, gooseStreamJsonParser, geminiJsonParser, antigravityStreamJsonParser } from "../src/runtime/cli-parsers.js";
import type { RuntimeEvent } from "../src/runtime/types.js";

let failures = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL  ${name}\n      ${(error as Error).stack ?? (error as Error).message}`);
  }
}

function run(parser: ReturnType<typeof codexJsonParser>, lines: string[], code = 0, stderr = ""): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const l of lines) events.push(...parser.onLine(l));
  events.push(...parser.onClose(code, stderr));
  return events;
}
const types = (e: RuntimeEvent[]) => e.map((x) => x.type);
const lastText = (e: RuntimeEvent[]) => (e.filter((x) => x.type === "message_update").at(-1) as any)?.message?.content;

// ---- Codex `exec --json` (real thread/turn/item model) --------------------
check("codex: agent_message + command_execution build a transcript", () => {
  const p = codexJsonParser();
  const events = run(p, [
    `{"type":"thread.started","thread_id":"019f"}`,
    `{"type":"turn.started"}`,
    `{"type":"item.completed","item":{"id":"i0","type":"command_execution","command":"ls","aggregated_output":"file.txt","exit_code":0}}`,
    `{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"I listed the files."}}`,
    `{"type":"turn.completed"}`,
  ]);
  assert.ok(events.some((e) => e.type === "tool_call" && (e as any).toolName === "shell"));
  assert.ok(events.some((e) => e.type === "tool_result"));
  assert.equal(lastText(events), "I listed the files.");
  assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
  const msgs = p.messages();
  assert.ok((msgs[0] as any).content.some((b: any) => b.type === "tool_use" && b.name === "shell"));
});

check("codex: turn.failed surfaces an error and closes once", () => {
  const p = codexJsonParser();
  const events = run(p, [
    `{"type":"turn.started"}`,
    `{"type":"error","message":"Reconnecting... 1/5"}`,
    `{"type":"turn.failed","error":{"message":"401 Unauthorized"}}`,
  ]);
  assert.ok(events.some((e) => e.type === "session.error" && /401/.test((e as any).error)));
  assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
  // The transient top-level "error" must NOT become a session.error.
  assert.equal(events.filter((e) => e.type === "session.error").length, 1);
});

check("codex: a failed file_change is an errored patch, not a silent success", () => {
  const p = codexJsonParser();
  const events = run(p, [
    `{"type":"turn.started"}`,
    `{"type":"item.started","item":{"id":"f1","type":"file_change","changes":[{"path":"/x/hello.py","kind":"add"}],"status":"in_progress"}}`,
    `{"type":"item.completed","item":{"id":"f1","type":"file_change","changes":[{"path":"/x/hello.py","kind":"add"}],"status":"failed"}}`,
    `{"type":"turn.completed"}`,
  ]);
  // Exactly one running card for the patch (item.started + item.completed must
  // not create two), and it closes with an ERROR result.
  assert.equal(events.filter((e) => e.type === "tool_call" && (e as any).toolName === "apply_patch").length, 1);
  const result = events.find((e) => e.type === "tool_result" && (e as any).toolName === "apply_patch") as any;
  assert.ok(result, "a failed file_change must emit a tool_result");
  assert.equal(result.detail?.result?.isError, true);
});

check("codex: a completed file_change closes its card without erroring", () => {
  const p = codexJsonParser();
  const events = run(p, [
    `{"type":"item.completed","item":{"id":"f2","type":"file_change","changes":[{"path":"/x/a.ts","kind":"update"}],"status":"completed"}}`,
    `{"type":"turn.completed"}`,
  ]);
  const result = events.find((e) => e.type === "tool_result" && (e as any).toolName === "apply_patch") as any;
  assert.ok(result, "a completed file_change must still emit a tool_result so the card is not left running");
  assert.notEqual(result.detail?.result?.isError, true);
});

check("codex: item.started surfaces a live shell card before completion", () => {
  const p = codexJsonParser();
  const startedThenRunning = p.onLine(`{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"sleep 5"}}`);
  assert.ok(startedThenRunning.some((e) => e.type === "tool_call" && (e as any).toolName === "shell"), "item.started should surface a running shell card");
  const completed = p.onLine(`{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"sleep 5","aggregated_output":"","exit_code":0}}`);
  // The completed item must NOT create a second card for the same id.
  assert.equal(completed.filter((e) => e.type === "tool_call").length, 0);
  assert.ok(completed.some((e) => e.type === "tool_result"));
});

check("codex: mcp_tool_call becomes a tool card", () => {
  const p = codexJsonParser();
  const events = run(p, [
    `{"type":"item.completed","item":{"id":"m1","type":"mcp_tool_call","tool":"read_file","arguments":{"path":"/x"},"result":"data"}}`,
    `{"type":"turn.completed"}`,
  ]);
  assert.ok(events.some((e) => e.type === "tool_call" && (e as any).toolName === "read_file"));
  assert.ok(events.some((e) => e.type === "tool_result"));
});

// ---- Goose `--output-format stream-json` (real message/complete) ----------
check("goose: assistant text messages accumulate, complete closes", () => {
  const p = gooseStreamJsonParser();
  const events = run(p, [
    `{"type":"message","message":{"id":null,"role":"assistant","content":[{"type":"text","text":"Hello from"}]}}`,
    `{"type":"message","message":{"id":null,"role":"assistant","content":[{"type":"text","text":" the model."}]}}`,
    `{"type":"complete","total_tokens":10}`,
  ]);
  assert.equal(lastText(events), "Hello from the model.");
  assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
  assert.deepEqual(p.messages(), [{ role: "assistant", content: "Hello from the model." }]);
});

check("goose: toolRequest/toolResponse become tool cards; user echoes ignored", () => {
  const p = gooseStreamJsonParser();
  const events = run(p, [
    `{"type":"message","message":{"role":"user","content":[{"type":"text","text":"run echo"}]}}`,
    `{"type":"message","message":{"role":"assistant","content":[{"type":"toolRequest","id":"t1","toolCall":{"name":"developer__shell","arguments":{"command":"echo hi"}}}]}}`,
    `{"type":"message","message":{"role":"assistant","content":[{"type":"toolResponse","id":"t1","toolResult":"hi"}]}}`,
    `{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Done."}]}}`,
    `{"type":"complete","total_tokens":5}`,
  ]);
  assert.ok(events.some((e) => e.type === "tool_call" && (e as any).toolName === "developer__shell"));
  assert.ok(events.some((e) => e.type === "tool_result"));
  assert.equal(lastText(events), "Done.");
  // The user echo must not appear in assistant text.
  assert.ok(!String(lastText(events)).includes("run echo"));
});

check("goose: ascii banner / non-JSON lines are ignored", () => {
  const p = gooseStreamJsonParser();
  const events = run(p, [
    `    __( O)>  ● new session`,
    `{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}`,
    `{"type":"complete","total_tokens":1}`,
  ]);
  assert.equal(lastText(events), "ok");
});

// ---- Gemini `-o json` (real final object) ---------------------------------
check("gemini: final {response} object becomes the assistant message", () => {
  const p = geminiJsonParser();
  // gemini pretty-prints the object across many lines.
  const events = run(p, [
    `{`,
    `  "session_id": "b4a5",`,
    `  "response": "Hi there!",`,
    `  "stats": { "turns": 1 }`,
    `}`,
  ]);
  assert.equal(lastText(events), "Hi there!");
  assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
  assert.deepEqual(p.messages(), [{ role: "assistant", content: "Hi there!" }]);
});

check("gemini: error object becomes a session.error", () => {
  const p = geminiJsonParser();
  const events = run(p, [
    `{ "session_id": "x", "error": { "type": "Error", "message": "Please set an Auth method", "code": 41 } }`,
  ], 41);
  assert.ok(events.some((e) => e.type === "session.error" && /Auth method/.test((e as any).error)));
});

// ---- Antigravity `agy --output-format stream-json` ------------------------
check("antigravity: streams text deltas, tool calls, conversation_id, and usage", () => {
  const p = antigravityStreamJsonParser();
  const events = run(p, [
    `{"event":"init","conversation_id":"c3b66b04-872b-4fbe-a3a4-058a026ef20a","init":{"cwd":"/repo","permission_mode":"request-review"}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c3b66b04-872b-4fbe-a3a4-058a026ef20a","step_index":1,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"echo hi"}}}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c3b66b04-872b-4fbe-a3a4-058a026ef20a","step_index":1,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"echo hi"},"output":"hi\\n"}}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c3b66b04-872b-4fbe-a3a4-058a026ef20a","step_index":2,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hello "}}`,
    `{"event":"step_update","step_update":{"conversation_id":"c3b66b04-872b-4fbe-a3a4-058a026ef20a","step_index":2,"state":"DONE","step_type":"agent_response","text_delta":"world."}}`,
    `{"event":"result","result":{"conversation_id":"c3b66b04-872b-4fbe-a3a4-058a026ef20a","status":"SUCCESS","response":"Hello world.","usage":{"input_tokens":100,"output_tokens":20,"cache_read_tokens":50,"total_tokens":120}}}`,
  ]);
  assert.equal(p.sessionRef?.(), "c3b66b04-872b-4fbe-a3a4-058a026ef20a");
  const calls = events.filter((e) => e.type === "tool_call") as Array<{ detail?: { kind?: string; command?: string } }>;
  assert.equal(calls.length, 1, "ACTIVE + DONE emit a single tool card");
  assert.equal(calls[0]?.detail?.kind, "shell", "run_command with PascalCase CommandLine normalizes to shell");
  assert.equal(calls[0]?.detail?.command, "echo hi");
  assert.equal(events.filter((e) => e.type === "tool_result").length, 1);
  assert.equal(lastText(events), "Hello world.");
  assert.equal(p.usage?.()?.tokens?.cacheRead, 50);
  assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
});

check("antigravity: late-arriving tool parameters update the call and thinking steps stream reasoning", () => {
  const p = antigravityStreamJsonParser();
  const events = run(p, [
    `{"event":"init","conversation_id":"conv-late"}`,
    `{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"thinking","text_delta":"Checking files..."}}`,
    `{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{}}}}`,
    `{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/repo/src/index.ts"},"output":"ok"}}}`,
    `{"event":"result","result":{"conversation_id":"conv-late","status":"SUCCESS","response":"Done."}}`,
  ]);
  assert.ok(events.some((e) => e.type === "message_update" && Array.isArray((e as any).message?.content) && (e as any).message.content[0]?.type === "thinking"));
  const update = events.find((e) => e.type === "tool_execution_update") as any;
  assert.ok(update, "late parameters emit tool_execution_update");
  assert.equal(update.detail?.kind, "read");
  assert.equal(update.detail?.path, "/repo/src/index.ts");
  const assistantMsg = p.messages().find((m) => m.role === "assistant" && Array.isArray(m.content)) as any;
  const toolUse = assistantMsg?.content?.find((b: any) => b.type === "tool_use");
  assert.equal(toolUse?.detail?.path, "/repo/src/index.ts", "persisted tool_use block gets updated parameters and detail");
});

check("antigravity: ERROR result becomes a session.error", () => {
  const p = antigravityStreamJsonParser();
  const events = run(p, [
    `{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"authentication required"}}`,
  ], 1);
  assert.ok(events.some((e) => e.type === "session.error" && /authentication required/.test((e as any).error)));
});

if (failures > 0) {
  console.error(`\n${failures} native-parser test(s) failed`);
  process.exit(1);
}
console.log("\nall native-parser tests passed");
