// Tests the opt-in resume path on ProcessRuntime (the Codex Tier-1 mechanism):
// openSession(sessionFile) binds an agent session id, each prompt continues it via
// resumeArgs, prior history preloads via loadHistory, and the CLI's structured
// stdout is parsed into normalized messages. Driven by a STUB `codex`-like binary
// that records its argv and emits recorded `exec --json` lines — so it runs in CI
// with no real Codex.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProcessRuntime } from "../src/runtime/process.js";
import { codexJsonParser } from "../src/runtime/cli-parsers.js";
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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "process-resume-test-"));
const argsFile = path.join(tmp, "args.txt");

// A stub agent: records the argv it was launched with, then emits a codex-json
// turn (turn.started → agent_message → turn.completed).
const stub = path.join(tmp, "stub-codex");
fs.writeFileSync(
  stub,
  [
    "#!/bin/sh",
    `[ -n "$STUB_ARGS_FILE" ] && printf '%s\\n' "$*" >> "$STUB_ARGS_FILE"`,
    `printf '%s\\n' '{"type":"thread.started","thread_id":"native-new-123"}' '{"type":"turn.started"}' '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"resumed reply"}}' '{"type":"turn.completed"}'`,
    "",
  ].join("\n"),
  { mode: 0o755 },
);
fs.chmodSync(stub, 0o755);

function makeRuntime() {
  return new ProcessRuntime({
    id: "codex",
    displayName: "Codex (stub)",
    command: stub,
    promptMode: "argv",
    args: ["exec", "--json"],
    resumable: true,
    resumeArgs: (id) => ["exec", "resume", id, "--json"],
    loadHistory: (id) => [{ role: "user", content: `prior for ${id}` }],
    parserFactory: () => codexJsonParser(),
    env: { STUB_ARGS_FILE: argsFile },
  });
}

function runToEnd(session: { subscribe: (l: (e: RuntimeEvent) => void) => () => void; prompt: (t: string) => Promise<void> }): Promise<RuntimeEvent[]> {
  return new Promise((resolve, reject) => {
    const events: RuntimeEvent[] = [];
    const off = session.subscribe((e) => {
      events.push(e);
      if (e.type === "agent_end") {
        off();
        resolve(events);
      }
    });
    session.prompt("hello").catch((err) => {
      off();
      reject(err);
    });
    setTimeout(() => {
      off();
      reject(new Error("timed out waiting for agent_end"));
    }, 8000).unref();
  });
}

await check("runtime advertises resume and steer when configured", () => {
  assert.equal(makeRuntime().capabilities.resume, true);
  assert.deepEqual(makeRuntime().capabilities.streamingBehaviors, ["steer"]);
  // A non-resumable ProcessRuntime stays resume:false and steer-off.
  const plain = new ProcessRuntime({ id: "x", command: stub, promptMode: "argv" });
  assert.equal(plain.capabilities.resume, false);
  assert.equal(plain.capabilities.streamingBehaviors, undefined);
});

await check("openSession binds the session id and preloads history", async () => {
  const { session } = await makeRuntime().openSession({ workspace: tmp, sessionFile: "sess-123" });
  assert.equal(session.sessionFile, "sess-123", "sessionFile round-trips the resume id");
  const msgs = session.getMessages() as Array<{ role: string; content: string }>;
  assert.deepEqual(msgs, [{ role: "user", content: "prior for sess-123" }], "history preloaded");
});

await check("prompt threads `resume <id>` and parses the structured reply", async () => {
  fs.rmSync(argsFile, { force: true });
  const { session } = await makeRuntime().openSession({ workspace: tmp, sessionFile: "sess-abc" });
  const events = await runToEnd(session);

  // The stub was launched to resume the bound session id.
  const launched = fs.readFileSync(argsFile, "utf8");
  assert.ok(/(^|\s)resume sess-abc(\s|$)/.test(launched), `expected 'resume sess-abc' in argv, got: ${launched}`);

  // The codex-json stream was parsed into a normalized assistant turn.
  const text = events.filter((e) => e.type === "message_update").pop() as { message?: { content?: string } } | undefined;
  assert.ok(text?.message?.content?.includes("resumed reply"), "assistant text streamed from the parser");

  // History = preloaded user turn + the new user prompt + the parsed assistant turn.
  const msgs = session.getMessages() as Array<{ role: string; content: unknown }>;
  assert.equal(msgs[0]?.role, "user");
  assert.ok(msgs.some((m) => m.role === "assistant" && String(m.content).includes("resumed reply")), "assistant turn recorded in history");
});

await check("a host-assigned session ref uses creation args before resume args", async () => {
  fs.rmSync(argsFile, { force: true });
  const runtime = new ProcessRuntime({
    id: "host-assigned",
    command: stub,
    promptMode: "argv",
    args: ["run"],
    resumable: true,
    newSessionArgs: (id) => ["run", "--session-id", id],
    resumeArgs: (id) => ["run", "--resume", id],
    env: { STUB_ARGS_FILE: argsFile },
  });
  const { session } = await runtime.createSession({ workspace: tmp });
  const ref = session.sessionFile;
  assert.ok(ref, "host-assigned ref is persistable before the first turn");
  await runToEnd(session);
  for (let i = 0; session.isStreaming && i < 100; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  await runToEnd(session);
  const launches = fs.readFileSync(argsFile, "utf8").trim().split("\n");
  assert.match(launches[0]!, new RegExp(`run --session-id ${ref}`));
  assert.match(launches[1]!, new RegExp(`run --resume ${ref}`));
});

await check("a fresh structured session captures its native ref and resumes its second turn", async () => {
  fs.rmSync(argsFile, { force: true });
  const { session } = await makeRuntime().createSession({ workspace: tmp });
  assert.equal(session.sessionFile, undefined);
  await runToEnd(session);
  assert.equal(session.sessionFile, "native-new-123", "native ref emitted by the parser becomes the persisted resume token");
  for (let i = 0; session.isStreaming && i < 100; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  await runToEnd(session);

  const launches = fs.readFileSync(argsFile, "utf8").trim().split("\n");
  assert.equal(launches.length, 2);
  assert.equal(launches[0], "exec --json hello", "first turn creates an upstream conversation");
  assert.match(launches[1]!, /resume native-new-123/, "second turn continues the captured upstream conversation");
});

await check("mid-turn steer interrupts the active subprocess and resumes the same conversation cleanly", async () => {
  const slowArgsFile = path.join(tmp, "steer-args.txt");
  const slowStub = path.join(tmp, "stub-steer");
  // First invocation emits thread.started + partial message then waits so the
  // test can steer mid-turn; the resumed invocation finishes immediately.
  fs.writeFileSync(
    slowStub,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${slowArgsFile}"`,
      `case "$*" in`,
      `  *"resume steer-conv-1"*)`,
      `    printf '%s\\n' '{"type":"turn.started"}' '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"steered reply"}}' '{"type":"turn.completed"}'`,
      `    ;;`,
      `  *)`,
      `    trap 'printf "%s\\n" "{\"type\":\"turn.failed\",\"error\":{\"message\":\"interrupted\"}}"; exit 0' TERM`,
      `    printf '%s\\n' '{"type":"thread.started","thread_id":"steer-conv-1"}' '{"type":"turn.started"}' '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"initial work"}}'`,
      `    sleep 30 & wait $!`,
      `    ;;`,
      `esac`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.chmodSync(slowStub, 0o755);

  const runtime = new ProcessRuntime({
    id: "antigravity-stub",
    displayName: "Stub Steer",
    command: slowStub,
    promptMode: "argv",
    args: ["exec", "--json"],
    resumable: true,
    resumeArgs: (id) => ["exec", "resume", id, "--json"],
    parserFactory: () => codexJsonParser(),
  });
  const { session } = await runtime.createSession({ workspace: tmp });
  const events: RuntimeEvent[] = [];
  let sawInitialUpdate!: () => void;
  const initialReady = new Promise<void>((r) => { sawInitialUpdate = r; });
  let done!: () => void;
  const finished = new Promise<void>((r) => { done = r; });
  session.subscribe((e) => {
    events.push(e);
    if (e.type === "message_update" && String((e as any).message?.content ?? "").includes("initial work")) sawInitialUpdate();
    if (e.type === "agent_end") done();
  });

  await session.prompt("start long work");
  await initialReady;
  // Steer while the first subprocess is still sleeping.
  await session.prompt("switch direction now", { streamingBehavior: "steer" });
  await Promise.race([
    finished,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for steered turn")), 8000)),
  ]);

  const launches = fs.readFileSync(slowArgsFile, "utf8").trim().split("\n");
  assert.equal(launches.length, 2, "two subprocess launches: initial + steered resume");
  assert.match(launches[1]!, /resume steer-conv-1.*switch direction now/, "steered turn resumes the captured conversation id with the new prompt");
  assert.equal(events.filter((e) => e.type === "agent_end").length, 1, "only the steered completion emits agent_end");
  assert.equal(events.filter((e) => e.type === "session.error").length, 0, "SIGTERM during steer must not emit an error");
  assert.ok(events.some((e) => e.type === "message_boundary"), "partial text from interrupted turn is sealed behind a message_boundary");
  assert.ok(session.getMessages().some((m) => m.role === "assistant" && String(m.content).includes("steered reply")));
});

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {
  // best-effort cleanup
}

if (failures > 0) {
  console.error(`\n${failures} process-resume test(s) failed.`);
  process.exit(1);
}
console.log("\nAll process-resume tests passed.");
