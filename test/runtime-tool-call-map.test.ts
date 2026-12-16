import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boundedToolPayload, mapToolCall, mapToolResult, withToolDetails } from "../src/runtime/tool-call-map.js";
import { codexJsonParser, claudeStreamJsonParser } from "../src/runtime/cli-parsers.js";
import type { RuntimeEvent } from "../src/runtime/types.js";

function feed(parser: { onLine(line: string): RuntimeEvent[]; onClose(code: number | null, stderr: string): RuntimeEvent[] }, lines: string[]): RuntimeEvent[] {
  return [...lines.flatMap((line) => parser.onLine(line)), ...parser.onClose(0, "")];
}

function shape(detail: ReturnType<typeof mapToolCall>): Record<string, unknown> | undefined {
  if (!detail) return undefined;
  const { meta: _meta, raw: _raw, result: _result, ...rest } = detail;
  return rest;
}

assert.deepEqual(shape(mapToolCall("Bash", { command: "ls -la" })), { kind: "shell", command: "ls -la" });
assert.deepEqual(shape(mapToolCall("read_file", { file_path: "a.ts" })), { kind: "read", path: "a.ts" });
assert.deepEqual(shape(mapToolCall("Edit", { file_path: "a.ts", old_string: "x", new_string: "y" })), { kind: "edit", path: "a.ts", oldText: "x", newText: "y" });
// An edit tool handed the whole file (OpenCode/Grok creating one) is a write.
assert.deepEqual(shape(mapToolCall("edit", { filePath: "a.py", content: "print(1)\n" })), { kind: "write", path: "a.py" });
// Codex `apply_patch`/`file_change` carries `changes` as either a path-keyed map
// (app-server) or an array of `{path, kind}` (exec --json). Both derive the path.
assert.deepEqual(shape(mapToolCall("apply_patch", { changes: { "src/a.ts": { kind: "update" } } })), { kind: "edit", path: "src/a.ts" });
assert.deepEqual(shape(mapToolCall("file_change", { changes: [{ path: "src/b.ts", kind: "add" }] })), { kind: "edit", path: "src/b.ts" });
assert.deepEqual(shape(mapToolCall("grep", { pattern: "TODO", path: "src" })), { kind: "search", query: "TODO", path: "src" });

assert.equal(mapToolCall("unknown", { value: 1 }), undefined);
// Namespaced MCP/ACP tools retain their portable final component. This keeps
// the mapper agent-agnostic instead of adding one branch per server namespace.
assert.deepEqual(shape(mapToolCall("mcp__filesystem__read_file", { file_path: "a.ts" })), { kind: "read", path: "a.ts" });
assert.deepEqual(shape(mapToolCall("functions.exec", { command: "pwd" })), { kind: "shell", command: "pwd" });
assert.deepEqual(shape(mapToolCall("server.spawn_agent", { prompt: "inspect" })), { kind: "delegation", description: "inspect" });
assert.equal(mapToolCall("multitasker", { value: 1 }), undefined);
assert.equal((boundedToolPayload({ text: "x".repeat(5000) }) as { truncated?: boolean }).truncated, true);

// Delegation / sub-agent dispatch normalizes into a first-class kind (Claude's
// `Task`, `dispatch_agent`, a bare `agent`), carrying the delegated role/label
// and the sub-task description when the call names them.
assert.deepEqual(
  shape(mapToolCall("Task", { subagent_type: "Explore", description: "find the auth flow", prompt: "…long…" })),
  { kind: "delegation", label: "Explore", description: "find the auth flow" },
);
assert.deepEqual(shape(mapToolCall("dispatch_agent", { prompt: "audit the diff" })), { kind: "delegation", description: "audit the diff" });
assert.deepEqual(shape(mapToolCall("agent", {})), { kind: "delegation" });
// `bivy delegate` from any agent's shell is a delegation to another agent/machine
// (docs/agent-delegation.md); its status/wait follow-ups stay ordinary commands.
assert.deepEqual(shape(mapToolCall("Bash", { command: 'bivy delegate "Review the diff" --agent codex --machine linux-box --wait' })), { kind: "delegation", label: "codex @ linux-box", description: "Review the diff" });
assert.equal(shape(mapToolCall("Bash", { command: "bivy delegate wait run-1" }))?.kind, "shell");
assert.deepEqual(shape(mapToolCall("Bash", { command: 'bivy delegate "Fix the flaky test" --to codex@mac,grok --wait' })), { kind: "delegation", label: "codex @ mac, grok", description: "Fix the flaky test" });
assert.equal(shape(mapToolCall("Bash", { command: "bivy delegate machines" }))?.kind, "shell");
// A tool that merely has "task" in a longer, unrelated name must not be misread
// as a delegation (canon only collapses separators, it doesn't substring-match).
assert.equal(mapToolCall("multitasker", { value: 1 }), undefined);

const fixtures = JSON.parse(fs.readFileSync(new URL("./fixtures/tool-normalization-v1.json", import.meta.url), "utf8")) as Array<any>;
for (const fixture of fixtures) {
  const detail = mapToolCall(fixture.name, fixture.input, { provider: fixture.provider, protocol: fixture.protocol });
  assert.deepEqual(shape(detail), fixture.expected, `${fixture.provider}:${fixture.name} drifted`);
  assert.equal(detail?.meta.provider, fixture.provider);
}

const codexEvents = feed(codexJsonParser(), [
  JSON.stringify({ type: "item.completed", item: { id: "x", type: "command_execution", command: "false", aggregated_output: "failed", exit_code: 1 } }),
  JSON.stringify({ type: "turn.completed" }),
]);
const codexCall = codexEvents.find((event) => event.type === "tool_call") as any;
const codexResult = codexEvents.find((event) => event.type === "tool_result") as any;
assert.deepEqual(codexCall.detail.meta, { version: 1, provider: "codex", protocol: "structured-pipe", rawToolName: "shell" });
assert.deepEqual(codexResult.detail.result, { text: "failed", exitCode: 1, isError: true });

const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "bivy-tool-trace-"));
const traceFile = path.join(traceDir, "trace.jsonl");
process.env.BIVY_TOOL_TRACE_FILE = traceFile;
feed(codexJsonParser(), [JSON.stringify({ type: "item.completed", item: { id: "trace", type: "command_execution", command: "pwd" } }), JSON.stringify({ type: "turn.completed" })]);
delete process.env.BIVY_TOOL_TRACE_FILE;
assert.equal(JSON.parse(fs.readFileSync(traceFile, "utf8").trim()).context.provider, "codex");
assert.equal(fs.statSync(traceFile).mode & 0o777, 0o600);

const claudeEvents = feed(claudeStreamJsonParser(), [
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "a.ts", old_string: "x", new_string: "y" } }] } }),
  JSON.stringify({ type: "result", result: "done" }),
]);
const claudeCall = claudeEvents.find((event) => event.type === "tool_call") as any;
assert.equal(claudeCall.detail.meta.provider, "claude");
assert.deepEqual(shape(claudeCall.detail), { kind: "edit", path: "a.ts", oldText: "x", newText: "y" });

// MCP-style content blocks with a structured exit code (Pi's bash, MCP tools)
// read as their text and exit code, not as a JSON dump of the blocks.
assert.deepEqual(
  mapToolResult({ content: [{ type: "text", text: "2\n" }], structuredContent: { output: "2\n", exit_code: 0 } }),
  { text: "2\n", exitCode: 0 },
);

// A reloaded transcript's bare tool blocks get the same detail live events carry.
const plain = { role: "user", content: "hi" };
const reloaded = withToolDetails([
  plain,
  { role: "assistant", content: [{ type: "tool_use", id: "t", name: "shell", input: { command: "ls" } }] },
], "codex-approvals");
assert.equal((reloaded[1] as any).content[0].detail.kind, "shell");
assert.equal(reloaded[0], plain, "messages without tool blocks are passed through");

// PascalCase and multi-edit schemas (e.g. Antigravity's read_file/edit_file/write_file/
// run_command/invoke_subagent/update_steps) normalize through the same general mapper.
assert.deepEqual(shape(mapToolCall("read_file", { Path: "/repo/src/app.ts" })), { kind: "read", path: "/repo/src/app.ts" });
assert.deepEqual(shape(mapToolCall("run_command", { CommandLine: "git status", toolSummary: "Check git status" })), { kind: "shell", command: "git status" });
assert.deepEqual(shape(mapToolCall("edit_file", { Path: "a.ts", Target: "old", Replacement: "new" })), { kind: "edit", path: "a.ts", oldText: "old", newText: "new" });
assert.deepEqual(shape(mapToolCall("edit_file", { Path: "a.ts", Edits: [{ Target: "foo", Replacement: "bar" }] })), { kind: "edit", path: "a.ts", oldText: "foo", newText: "bar" });
assert.deepEqual(shape(mapToolCall("write_file", { Path: "b.ts", Content: "export {};\n" })), { kind: "write", path: "b.ts" });
assert.deepEqual(shape(mapToolCall("invoke_subagent", { TypeName: "research", Role: "Codebase Researcher", Prompt: "Audit diff" })), { kind: "delegation", label: "research", description: "Audit diff" });
assert.deepEqual(shape(mapToolCall("update_steps", { steps: [{ title: "Run tests", status: "done" }, { title: "Ship PR", status: "in_progress" }] })), { kind: "plan", text: "1/2 done · Ship PR" });

console.log("runtime-tool-call-map: all tests passed");
