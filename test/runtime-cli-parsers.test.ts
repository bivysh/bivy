import assert from "node:assert/strict";
import { antigravityStreamJsonParser, bivyProtocolParser, claudeStreamJsonParser, codexJsonParser, gooseStreamJsonParser, geminiJsonParser, genericStreamJsonParser, genericJsonParser, extractTokenUsage } from "../src/runtime/cli-parsers.js";
import { ProcessRuntime } from "../src/runtime/process.js";
import type { RuntimeEvent } from "../src/runtime/types.js";

let failures = 0;
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL  ${name}\n      ${(error as Error).stack ?? (error as Error).message}`);
  }
}

function feed(parser: ReturnType<typeof bivyProtocolParser>, lines: string[]): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  for (const l of lines) events.push(...parser.onLine(l));
  events.push(...parser.onClose(0, ""));
  return events;
}

function types(events: RuntimeEvent[]): string[] {
  return events.map((e) => e.type);
}

async function main() {
  await check("bivyProtocol: streams text deltas into an accumulating message", () => {
    const p = bivyProtocolParser();
    const events = feed(p, [
      JSON.stringify({ type: "session.status", status: "working" }),
      JSON.stringify({ type: "message.delta", text: "Hello" }),
      JSON.stringify({ type: "message.delta", text: ", world" }),
      JSON.stringify({ type: "session.done" }),
    ]);
    const updates = events.filter((e) => e.type === "message_update");
    assert.equal((updates.at(-1) as any).message.content, "Hello, world");
    assert.deepEqual(types(events).filter((t) => t === "agent_end").length, 1, "exactly one agent_end");
    assert.deepEqual(p.messages(), [{ role: "assistant", content: "Hello, world" }]);
  });

  await check("bivyProtocol: tool call + result produce blocks and transcript", () => {
    const p = bivyProtocolParser();
    const events = feed(p, [
      JSON.stringify({ type: "message.delta", text: "Reading…" }),
      JSON.stringify({ type: "tool.call", toolCallId: "t1", name: "read_file", input: { path: "/x" } }),
      JSON.stringify({ type: "tool.result", toolCallId: "t1", name: "read_file", result: "contents" }),
      JSON.stringify({ type: "session.done" }),
    ]);
    assert.ok(events.some((e) => e.type === "tool_call" && (e as any).toolName === "read_file"));
    assert.ok(events.some((e) => e.type === "tool_result"));
    const msgs = p.messages();
    // assistant message with text + tool_use block, then a user message with tool_result
    assert.equal(msgs.length, 2);
    assert.equal((msgs[0] as any).role, "assistant");
    assert.ok((msgs[0] as any).content.some((b: any) => b.type === "tool_use" && b.name === "read_file"));
    assert.equal((msgs[1] as any).role, "user");
    assert.equal((msgs[1] as any).content[0].type, "tool_result");
  });

  await check("bivyProtocol: correlates tool results that omit ids", () => {
    const p = bivyProtocolParser();
    feed(p, [
      JSON.stringify({ type: "tool.call", name: "bash", input: { command: "pwd" } }),
      JSON.stringify({ type: "tool.result", name: "bash", result: "workspace" }),
      JSON.stringify({ type: "session.done" }),
    ]);
    const messages = p.messages();
    assert.equal(messages.length, 2);
    const call = (messages[0] as any).content[0];
    const result = (messages[1] as any).content[0];
    assert.equal(call.type, "tool_use");
    assert.ok(call.id);
    assert.equal(result.tool_use_id, call.id);
  });

  await check("bivyProtocol: close without session.done still finalizes once", () => {
    const p = bivyProtocolParser();
    const events = feed(p, [JSON.stringify({ type: "message.delta", text: "hi" })]);
    assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
    assert.equal(types(events).filter((t) => t === "message_end").length, 1);
  });

  await check("bivyProtocol: adapter reports its session id, reasoning and usage", () => {
    const p = bivyProtocolParser();
    const events = feed(p, [
      JSON.stringify({ type: "session.started", sessionId: "abc" }),
      JSON.stringify({ type: "message.reasoning", text: "Thinking" }),
      JSON.stringify({ type: "usage", tokens: { input_tokens: 10, output_tokens: 4 }, costUsd: 0.01 }),
      JSON.stringify({ type: "session.done" }),
    ]);
    assert.equal(p.sessionRef?.(), "abc");
    assert.ok(events.some((e) => e.type === "message_update" && (e as any).message.content[0]?.thinking === "Thinking"));
    assert.equal(p.usage?.()?.costUsd, 0.01);
    assert.equal(p.usage?.()?.tokens?.input, 10);
  });

  await check("bivyProtocol: ignores non-JSON banner lines", () => {
    const p = bivyProtocolParser();
    const events = feed(p, ["Starting agent v1.2…", JSON.stringify({ type: "message.delta", text: "ok" }), JSON.stringify({ type: "session.done" })]);
    assert.equal((events.filter((e) => e.type === "message_update").at(-1) as any).message.content, "ok");
  });

  await check("claudeStreamJson: assistant text + tool_use, result closes", () => {
    const p = claudeStreamJsonParser();
    const events: RuntimeEvent[] = [];
    for (const l of [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Let me check." }, { type: "tool_use", id: "u1", name: "bash", input: { command: "ls" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "file.txt" }] } }),
      JSON.stringify({ type: "result", subtype: "success", result: "Done." }),
    ]) events.push(...p.onLine(l));
    events.push(...p.onClose(0, ""));
    assert.ok(events.some((e) => e.type === "tool_call" && (e as any).toolName === "bash"));
    assert.ok(events.some((e) => e.type === "tool_result"));
    assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
    assert.match((p.messages()[0] as any).content.find((b: any) => b.type === "text").text, /Let me check/);
  });

  await check("claudeStreamJson: result seeds text when nothing streamed", () => {
    const p = claudeStreamJsonParser();
    p.onLine(JSON.stringify({ type: "result", subtype: "success", result: "Final answer." }));
    p.onClose(0, "");
    assert.deepEqual(p.messages(), [{ role: "assistant", content: "Final answer." }]);
  });

  // Real `amp --stream-json -x` output (Amp CLI 0.0.1791201662, init trimmed):
  // Claude Code-compatible, with the thread id as `session_id` on every line.
  await check("claudeStreamJson: parses Amp --stream-json and learns the thread id", () => {
    const p = claudeStreamJsonParser();
    const events = feed(p, [
      "{\"type\": \"system\", \"subtype\": \"init\", \"cwd\": \"/tmp/amp-e2e\", \"session_id\": \"T-01a10c55-66e0-70ea-bdf0-433527bd0ea0\", \"agent_mode\": \"medium\"}",
      "{\"type\": \"user\", \"message\": {\"role\": \"user\", \"content\": [{\"type\": \"text\", \"text\": \"Create a file hello.txt containing the word banana, then reply DONE.\"}]}, \"parent_tool_use_id\": null, \"session_id\": \"T-01a10c55-66e0-70ea-bdf0-433527bd0ea0\"}",
      "{\"type\": \"assistant\", \"message\": {\"type\": \"message\", \"role\": \"assistant\", \"content\": [{\"type\": \"tool_use\", \"id\": \"TU-034afv5DN3aiARUVUU0luL\", \"name\": \"create_file\", \"input\": {\"path\": \"/tmp/amp-e2e/hello.txt\", \"content\": \"banana\\n\"}}, {\"type\": \"tool_use\", \"id\": \"TU-034afv61ffcx3CBO9Zv1Po\", \"name\": \"shell_command\", \"input\": {\"command\": \"cat hello.txt\", \"workdir\": \"/tmp/amp-e2e\"}}], \"stop_reason\": \"tool_use\", \"usage\": {\"input_tokens\": 4, \"cache_creation_input_tokens\": 32392, \"cache_read_input_tokens\": 0, \"output_tokens\": 170, \"service_tier\": \"standard\"}}, \"parent_tool_use_id\": null, \"session_id\": \"T-01a10c55-66e0-70ea-bdf0-433527bd0ea0\"}",
      "{\"type\": \"user\", \"message\": {\"role\": \"user\", \"content\": [{\"type\": \"tool_result\", \"tool_use_id\": \"TU-034afv5DN3aiARUVUU0luL\", \"content\": \"Successfully created file /tmp/amp-e2e/hello.txt\", \"is_error\": false}, {\"type\": \"tool_result\", \"tool_use_id\": \"TU-034afv61ffcx3CBO9Zv1Po\", \"content\": \"{\\\"output\\\":\\\"banana\\\\n\\\",\\\"exitCode\\\":0}\", \"is_error\": false}]}, \"parent_tool_use_id\": null, \"session_id\": \"T-01a10c55-66e0-70ea-bdf0-433527bd0ea0\"}",
      "{\"type\": \"assistant\", \"message\": {\"type\": \"message\", \"role\": \"assistant\", \"content\": [{\"type\": \"text\", \"text\": \"DONE\\n\\n[hello.txt](file:///tmp/amp-e2e/hello.txt) now contains \\\"banana\\\". I read the file back to confirm.\"}], \"stop_reason\": \"end_turn\", \"usage\": {\"input_tokens\": 2, \"cache_creation_input_tokens\": 32665, \"cache_read_input_tokens\": 0, \"output_tokens\": 50, \"service_tier\": \"standard\"}}, \"parent_tool_use_id\": null, \"session_id\": \"T-01a10c55-66e0-70ea-bdf0-433527bd0ea0\"}",
      "{\"type\": \"result\", \"subtype\": \"success\", \"duration_ms\": 7514, \"is_error\": false, \"num_turns\": 2, \"result\": \"DONE\\n\\n[hello.txt](file:///tmp/amp-e2e/hello.txt) now contains \\\"banana\\\". I read the file back to confirm.\", \"session_id\": \"T-01a10c55-66e0-70ea-bdf0-433527bd0ea0\"}",
    ]);
    assert.equal(p.sessionRef?.(), "T-01a10c55-66e0-70ea-bdf0-433527bd0ea0");
    assert.equal(events.filter((e) => e.type === "tool_call").length, 2);
    assert.equal(events.filter((e) => e.type === "tool_result").length, 2);
    assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
    const assistant = p.messages().find((m) => m.role === "assistant") as any;
    assert.match(assistant.content.find((b: any) => b.type === "text").text, /^DONE/);
  });

  // Full ProcessRuntime structured-mode integration: spawn a node one-liner that
  // emits bivy-protocol JSONL; assert the runtime surfaces normalized events.
  await check("ProcessRuntime structured mode drives normalized events end-to-end", async () => {
    const emitter = `
      const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
      say({ type: "session.status", status: "working" });
      say({ type: "message.delta", text: "Working on it" });
      say({ type: "tool.call", toolCallId: "t1", name: "bash", input: { command: "ls" } });
      say({ type: "tool.result", toolCallId: "t1", name: "bash", result: "ok" });
      say({ type: "message.delta", text: " — done" });
      say({ type: "session.done" });
    `;
    const runtime = new ProcessRuntime({
      command: process.execPath,
      args: ["-e", emitter],
      promptMode: "stdin",
      parserFactory: bivyProtocolParser,
    });
    const { session } = await runtime.createSession({ workspace: process.cwd() });
    const seen: RuntimeEvent[] = [];
    session.subscribe((e) => seen.push(e));
    await session.prompt("go");
    await new Promise<void>((resolve) => {
      const start = Date.now();
      const tick = () => (seen.some((e) => e.type === "agent_end") || Date.now() - start > 8000 ? resolve() : setTimeout(tick, 25));
      tick();
    });
    const finalText = (seen.filter((e) => e.type === "message_update").at(-1) as any)?.message?.content;
    assert.equal(finalText, "Working on it — done");
    assert.ok(seen.some((e) => e.type === "tool_call" && (e as any).toolName === "bash"), "tool_call surfaced");
    assert.equal(types(seen).filter((t) => t === "agent_end").length, 1, "exactly one agent_end");
    const msgs = session.getMessages();
    assert.ok(msgs.some((m: any) => m.role === "assistant"), "assistant message persisted");
    session.dispose();
  });

  // --- Usage extraction (best-effort, key-spelling agnostic) ----------------
  await check("extractTokenUsage reads the many token-key spellings", () => {
    assert.deepEqual(extractTokenUsage({ input_tokens: 3, output_tokens: 4 })?.tokens, { input: 3, output: 4, total: 7 });
    assert.deepEqual(extractTokenUsage({ prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 })?.tokens, { input: 5, output: 6, total: 11 });
    assert.equal(extractTokenUsage({ promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 })?.tokens?.total, 10);
    assert.deepEqual(extractTokenUsage({ inputTokens: 9, outputTokens: 3, totalTokens: 12 })?.tokens, { input: 9, output: 3, total: 12 });
    assert.equal(extractTokenUsage({ nothing: 1 }), undefined, "no recognizable counts → undefined");
    assert.equal(extractTokenUsage(null), undefined);
  });

  // --- Codex: reasoning stream + usage --------------------------------------
  await check("codexJsonParser surfaces reasoning as a thinking block and parses usage", () => {
    const p = codexJsonParser();
    const events: RuntimeEvent[] = [];
    for (const line of [
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "let me think" } }),
      JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "the answer" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } }),
    ]) events.push(...p.onLine(line));
    // Reasoning is a thinking-block message_update, kept out of the answer text.
    const thinking = events.find((e) => e.type === "message_update" && Array.isArray((e as any).message?.content) && (e as any).message.content[0]?.type === "thinking");
    assert.ok(thinking, "reasoning surfaced as a thinking block");
    assert.equal((thinking as any).message.content[0].thinking, "let me think");
    const answer = events.filter((e) => e.type === "message_update" && typeof (e as any).message?.content === "string").at(-1);
    assert.equal((answer as any).message.content, "the answer", "answer text is separate from reasoning");
    assert.deepEqual(p.usage?.()?.tokens, { input: 100, output: 20, total: 120 });
  });

  await check("gooseStreamJsonParser parses total tokens from `complete`", () => {
    const p = gooseStreamJsonParser();
    for (const line of [
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }),
      JSON.stringify({ type: "complete", total_tokens: 42 }),
    ]) p.onLine(line);
    assert.equal(p.usage?.()?.tokens?.total, 42);
  });

  await check("geminiJsonParser parses usage from stats", () => {
    const p = geminiJsonParser();
    p.onLine(JSON.stringify({ response: "hi", stats: { promptTokenCount: 9, candidatesTokenCount: 1, totalTokenCount: 10 } }));
    p.onClose(0, "");
    assert.equal(p.usage?.()?.tokens?.total, 10);
  });

  // Credential preflight: a preflight that reports a missing credential must
  // surface a clean session.error turn and NEVER spawn the subprocess (which
  // would otherwise die with an opaque upstream 401).
  await check("ProcessRuntime preflight blocks spawn and emits an actionable error", async () => {
    const runtime = new ProcessRuntime({
      command: process.execPath,
      args: ["-e", `process.stdout.write("SHOULD_NOT_RUN")`],
      promptMode: "stdin",
      preflight: () => "No credential. Sign in first.",
    });
    const { session } = await runtime.createSession({ workspace: process.cwd() });
    const seen: RuntimeEvent[] = [];
    session.subscribe((e) => seen.push(e));
    await session.prompt("go");
    assert.ok(
      seen.some((e) => e.type === "session.error" && (e as any).error === "No credential. Sign in first."),
      "preflight error surfaced as session.error",
    );
    assert.equal(types(seen).filter((t) => t === "agent_end").length, 1, "turn terminated with agent_end");
    const anyOutput = seen.filter((e) => e.type === "message_update").map((e) => (e as any).message?.content).join("");
    assert.ok(!anyOutput.includes("SHOULD_NOT_RUN"), "subprocess was never spawned");
    assert.equal(session.isStreaming, false, "streaming reset after preflight block");
    session.dispose();
  });

  // ---- generic tolerant parsers (opt-in fidelity for unpinned JSON CLIs) ------

  await check("genericStreamJson: extracts Claude/ACP-style assistant text", () => {
    const p = genericStreamJsonParser();
    const events = feed(p, [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hel" }] } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "lo" }] } }),
      JSON.stringify({ type: "result", usage: { input_tokens: 3, output_tokens: 4 } }),
    ]);
    const last = events.filter((e) => e.type === "message_update").at(-1) as any;
    assert.equal(last.message.content, "Hello");
    assert.equal(types(events).filter((t) => t === "agent_end").length, 1);
    assert.equal(p.usage?.()?.tokens?.input, 3);
  });

  await check("genericStreamJson: unwraps ACP session updates and preserves tool activity", () => {
    const p = genericStreamJsonParser();
    const events = feed(p, [
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Checking " } } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "sub-agent", rawInput: { task: "inspect" } } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "done" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "session_end" }),
    ]);
    assert.equal((events.filter((e) => e.type === "message_update").at(-1) as any).message.content, "Checking ");
    assert.equal(events.filter((e) => e.type === "tool_call").length, 1);
    assert.equal(events.filter((e) => e.type === "tool_result").length, 1);
    assert.equal((p.messages()[0]?.content as any[]).some((part) => part.type === "tool_use"), true);
  });

  await check("genericStreamJson: extracts OpenAI-style delta chunks", () => {
    const p = genericStreamJsonParser();
    const events = feed(p, [
      JSON.stringify({ choices: [{ delta: { content: "foo " } }] }),
      JSON.stringify({ delta: { text: "bar" } }),
      JSON.stringify({ type: "done" }),
    ]);
    const last = events.filter((e) => e.type === "message_update").at(-1) as any;
    assert.equal(last.message.content, "foo bar");
  });

  await check("genericStreamJson: never loses output — non-JSON falls back to raw at close", () => {
    const p = genericStreamJsonParser();
    const events = feed(p, ["not json at all", "just plain text"]);
    const last = events.filter((e) => e.type === "message_update").at(-1) as any;
    assert.match(last.message.content, /just plain text/);
    assert.equal(types(events).filter((t) => t === "agent_end").length, 1, "still terminates");
  });

  await check("genericStreamJson: surfaces an error frame", () => {
    const p = genericStreamJsonParser();
    const events = feed(p, [JSON.stringify({ error: { message: "boom" } }), JSON.stringify({ type: "done" })]);
    assert.ok(events.some((e) => e.type === "session.error" && (e as any).error === "boom"));
  });

  await check("genericStreamJson: a typed {type:'error',message} frame is a session.error, not assistant text", () => {
    // Grok's streaming-json (and other ACP-style CLIs) emit errors as a typed
    // frame rather than the {error:{message}} envelope. It must not leak into
    // the transcript as an assistant message via the broad `message` fallback.
    const p = genericStreamJsonParser();
    const events = feed(p, [JSON.stringify({ type: "error", message: "Not signed in. Run grok login." })]);
    assert.ok(events.some((e) => e.type === "session.error" && /Not signed in/.test((e as any).error)), "error frame surfaced as session.error");
    assert.equal(p.messages().length, 0, "error text must not become an assistant message");
  });

  await check("genericStreamJson: Grok's {type,data} shape — answer text, reasoning sidecar, and `end` terminal", () => {
    // Grok CLI 1.x `--output-format streaming-json` does NOT emit ACP envelopes:
    // it keys content off `type` with the chunk under `data` ({type:'text'} for
    // the answer, {type:'thought'} for reasoning) and ends the turn with
    // {type:'end'}. The generic parser must surface the answer as prose, the
    // thoughts as a display-only thinking block (never answer text), and treat
    // `end` as terminal.
    const p = genericStreamJsonParser();
    const events = feed(p, [
      JSON.stringify({ type: "available_commands", tools: ["read_file"], commands: ["compact"] }),
      JSON.stringify({ type: "thought", data: "Let me " }),
      JSON.stringify({ type: "thought", data: "add them." }),
      JSON.stringify({ type: "text", data: "4" }),
      JSON.stringify({ type: "usage", usage: { input_tokens: 5, output_tokens: 1 } }),
      JSON.stringify({ type: "end", stopReason: "end_turn" }),
    ]);
    const answer = events.filter((e) => e.type === "message_update" && typeof (e as any).message.content === "string").at(-1) as any;
    assert.equal(answer.message.content, "4", "answer text is extracted from the `data` field");
    const thinking = events.filter((e) => e.type === "message_update" && Array.isArray((e as any).message.content)).at(-1) as any;
    assert.equal(thinking.message.content[0].thinking, "Let me add them.", "thoughts stream into the thinking sidecar");
    assert.equal(types(events).filter((t) => t === "agent_end").length, 1, "`end` terminates the turn");
    // The persisted transcript holds the answer, not the chain-of-thought.
    assert.equal(p.messages().filter((m) => m.role === "assistant").map((m) => m.content).join(""), "4");
  });

  await check("genericStreamJson: Grok's TOP-LEVEL tool frames render a shell card with clean output + exit code", () => {
    // Grok CLI 1.x emits tool activity as top-level frames (NOT wrapped in a
    // JSON-RPC session/update): {type:'tool_call', toolCallId, toolName,
    // rawInput} then streaming {type:'tool_call_update', …, status} frames. The
    // terminal (status:'completed') frame carries the display output in an ACP
    // `content` block; rawOutput.output is a byte array we must NOT surface.
    const p = genericStreamJsonParser();
    const events = feed(p, [
      JSON.stringify({ type: "tool_call", toolCallId: "c1", title: "run_terminal_command", toolName: "run_terminal_command", status: "pending", rawInput: { command: "ls", description: "List files" } }),
      // Echo/progress frames must NOT close the card or duplicate it.
      JSON.stringify({ type: "tool_call_update", toolCallId: "c1", status: null, content: [{ type: "content", content: { type: "text", text: "List files" } }], rawOutput: null }),
      JSON.stringify({ type: "tool_call_update", toolCallId: "c1", status: "in_progress", content: [{ type: "content", content: { type: "text", text: "partial" } }], rawOutput: { type: "Bash", output: [50, 53], exit_code: 0 } }),
      JSON.stringify({ type: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a.txt\nb.txt" } }], rawOutput: { type: "Bash", output: [1, 2, 3], exit_code: 0, command: "ls" } }),
      JSON.stringify({ type: "text", data: "Two files." }),
      JSON.stringify({ type: "end" }),
    ]);
    const calls = events.filter((e) => e.type === "tool_call");
    assert.equal(calls.length, 1, "exactly one tool_call surfaced");
    assert.equal((calls[0] as any).toolName, "run_terminal_command");
    assert.equal((calls[0] as any).detail?.kind, "shell", "run_terminal_command maps to a shell card");
    assert.equal((calls[0] as any).detail?.command, "ls");
    const results = events.filter((e) => e.type === "tool_result");
    assert.equal(results.length, 1, "exactly one tool_result surfaced (no duplicate, no premature close)");
    assert.equal((results[0] as any).detail?.result?.text, "a.txt\nb.txt", "clean ACP content text, not the byte-array rawOutput");
    assert.equal((results[0] as any).detail?.result?.exitCode, 0, "exit code preserved from rawOutput");
    assert.equal(p.messages().filter((m) => m.role === "assistant").map((m) => JSON.stringify(m.content)).join("").includes("Two files."), true);
  });

  await check("genericStreamJson: byte-array tool output with NO content block is decoded, not shown as a raw number array", () => {
    // Some ACP/Grok result frames omit the display `content` block and carry the
    // command output only as a UTF-8 byte array under rawOutput.output. Without a
    // decode fallback the card would render `[97,46,116,120,116]` verbatim; we
    // decode it to readable text (still never overriding a real content block).
    const p = genericStreamJsonParser();
    const bytes = Array.from(Buffer.from("a.txt\nb.txt", "utf8"));
    const events = feed(p, [
      JSON.stringify({ type: "tool_call", toolCallId: "c1", toolName: "run_terminal_command", rawInput: { command: "ls" } }),
      JSON.stringify({ type: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: { type: "Bash", output: bytes, exit_code: 0, command: "ls" } }),
      JSON.stringify({ type: "end" }),
    ]);
    const results = events.filter((e) => e.type === "tool_result");
    assert.equal(results.length, 1, "exactly one tool_result surfaced");
    assert.equal((results[0] as any).detail?.result?.text, "a.txt\nb.txt", "byte-array rawOutput.output decoded to readable text");
    assert.equal((results[0] as any).detail?.result?.exitCode, 0, "exit code preserved alongside decoded text");
  });

  await check("genericStreamJson: text and reasoning that resume after a tool get a paragraph break (no run-on)", () => {
    // The seam that produced Grok's \"…what it does.The workspace…\" and
    // \"…shell commandI have…\" run-ons: a fresh prose/reasoning segment streamed
    // after a tool call must be separated from the segment before it, not glued
    // to the last token. Mirrors ProtocolRuntime's assistantItemBoundary break.
    const p = genericStreamJsonParser();
    const events = feed(p, [
      JSON.stringify({ type: "thought", data: "Let me list the files." }),
      JSON.stringify({ type: "text", data: "I'll inspect the workspace." }),
      JSON.stringify({ type: "tool_call", toolCallId: "c1", toolName: "run_terminal_command", rawInput: { command: "ls" } }),
      JSON.stringify({ type: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a.txt" } }] }),
      JSON.stringify({ type: "thought", data: "I have the listing." }),
      JSON.stringify({ type: "text", data: "The workspace has one file." }),
      JSON.stringify({ type: "end" }),
    ]);
    const answer = events.filter((e) => e.type === "message_update" && typeof (e as any).message.content === "string").at(-1) as any;
    assert.equal(answer.message.content, "I'll inspect the workspace.\n\nThe workspace has one file.", "prose segments are separated, not run together");
    const thinking = events.filter((e) => e.type === "message_update" && Array.isArray((e as any).message.content)).at(-1) as any;
    assert.equal(thinking.message.content[0].thinking, "Let me list the files.\n\nI have the listing.", "reasoning segments are separated, not run together");
    // Persisted history seals each prose segment as its own block (no leading
    // separator baked into the second block).
    const assistant = p.messages().find((m) => m.role === "assistant" && Array.isArray(m.content)) as any;
    const texts = assistant.content.filter((b: any) => b.type === "text").map((b: any) => b.text);
    assert.deepEqual(texts, ["I'll inspect the workspace.", "The workspace has one file."], "each segment is its own clean content block");
  });

  await check("genericJson: extracts the reply from a final JSON object + usage", () => {
    const p = genericJsonParser();
    const events = feed(p, [JSON.stringify({ response: "the answer", usage: { total_tokens: 9 } })]);
    const last = events.filter((e) => e.type === "message_update").at(-1) as any;
    assert.equal(last.message.content, "the answer");
    assert.equal(p.messages()[0]?.content, "the answer");
    assert.equal(p.usage?.()?.tokens?.total, 9);
  });

  await check("genericJson: tolerates the `result` field and content arrays", () => {
    const a = genericJsonParser();
    feed(a, [JSON.stringify({ result: "R" })]);
    assert.equal(a.messages()[0]?.content, "R");
    const b = genericJsonParser();
    feed(b, [JSON.stringify({ content: [{ text: "x" }, { text: "y" }] })]);
    assert.equal(b.messages()[0]?.content, "xy");
  });

  await check("genericJson: unfamiliar shape falls back to raw (never empty)", () => {
    const p = genericJsonParser();
    const events = feed(p, [JSON.stringify({ weird: 123 })]);
    const last = events.filter((e) => e.type === "message_update").at(-1) as any;
    assert.match(last.message.content, /weird/);
  });

  await check("ProcessRuntime propagates Antigravity quota errors onto agent_end for auto-resume", async () => {
    const emitter = `
      const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
      say({ event: "init", conversation_id: "agy-conv-1" });
      say({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Checking..." } });
      say({ event: "result", result: { status: "ERROR", error: { message: "You have exhausted your capacity on this model. Your quota will reset after 2h15m.", resets_at: "2026-12-16T22:15:00Z" } } });
    `;
    const runtime = new ProcessRuntime({
      command: process.execPath,
      args: ["-e", emitter],
      promptMode: "stdin",
      parserFactory: antigravityStreamJsonParser,
    });
    const { session } = await runtime.createSession({ workspace: process.cwd() });
    const seen: RuntimeEvent[] = [];
    session.subscribe((e) => seen.push(e));
    await session.prompt("keep going");
    await new Promise<void>((resolve) => {
      const start = Date.now();
      const tick = () => (seen.some((e) => e.type === "agent_end") || Date.now() - start > 8000 ? resolve() : setTimeout(tick, 25));
      tick();
    });
    const end = seen.find((e) => e.type === "agent_end") as any;
    assert.ok(end, "emits agent_end");
    assert.match(String(end.error), /exhausted your capacity/i);
    assert.equal(end.resetsAt, "2026-12-16T22:15:00Z");
    session.dispose();
  });

  if (failures > 0) {
    console.error(`\n${failures} cli-parser test(s) failed`);
    process.exit(1);
  }
  console.log("\nall cli-parser tests passed");
}

void main();
