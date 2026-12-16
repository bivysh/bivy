// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// `@session:<id>` in a prompt: which ids it names, and the conversation the
// agent gets as an attachment (src/session/session-mentions.ts).
import assert from "node:assert/strict";
import { MAX_SESSION_MENTION_BYTES, sessionMentionAttachment, sessionMentionIds } from "../src/session/session-mentions.js";

assert.deepEqual(
  sessionMentionIds("compare @session:abc-1 with @session:def_2. again @session:abc-1, not me@session:x or @session:self", "self"),
  ["abc-1", "def_2"],
  "in order, once each, trailing punctuation dropped, never an email-like word or the session itself",
);

const file = sessionMentionAttachment({
  id: "abc-1234567",
  title: "Fix the login bug!",
  runtimeId: "claude-code",
  messages: [{ role: "user", content: "Why does login fail?" }, { role: "assistant", content: "The cookie is cross-site." }],
});
assert.equal(file.name, "session-fix-the-login-bug-abc-1234.md");
assert.match(file.text!, /^# Fix the login bug!\n\nConversation of the Bivy session @session:abc-1234567/);
assert.match(file.text!, /## User\n\nWhy does login fail\?\n\n## Assistant\n\nThe cookie is cross-site\./);

const long = sessionMentionAttachment({
  id: "long",
  runtimeId: "codex",
  messages: Array.from({ length: 400 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ${"x".repeat(2000)}` })),
});
assert.ok(long.truncated && Buffer.byteLength(long.text!) <= MAX_SESSION_MENTION_BYTES + 200, "a long conversation is cut to its newest part");
assert.match(long.text!, /Earlier turns left out/);
assert.match(long.text!, /turn 399 /);
console.log("session-mentions: passed");
