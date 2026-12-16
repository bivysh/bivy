// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// The composer's @ picker finds the word at the caret and inserts a path
// (packages/web/src/fileMention.ts).
import assert from "node:assert/strict";
import { fileMentionAt, insertFileMention, insertSessionMention, sessionMentionMatches, withSessionTitles } from "../packages/web/src/fileMention.js";

assert.deepEqual(fileMentionAt("look at @src/co", 15), { start: 8, end: 15, query: "src/co" });
assert.deepEqual(fileMentionAt("@", 1), { start: 0, end: 1, query: "" });
assert.equal(fileMentionAt("mail me at a@b.c", 16), null, "an email address is not a mention");
assert.equal(fileMentionAt("@src/co more", 4), null, "the caret has to be at the end of the word");

const mention = fileMentionAt("fix @co please", 7)!;
assert.deepEqual(insertFileMention("fix @co please", mention, { path: "src/coupon.ts", type: "file" }), { text: "fix @src/coupon.ts please", caret: 19 });
assert.deepEqual(insertFileMention("fix @sr", fileMentionAt("fix @sr", 7)!, { path: "src", type: "dir" }), { text: "fix @src/", caret: 9 }, "a folder keeps the picker open inside it");

// Sessions: only other chats on the same machine, newest first, by title.
const sessions = [
  { sessionId: "a1", name: "Fix login", nodeId: "n1", updatedAt: 1 },
  { sessionId: "b2", name: "Login copy", nodeId: "n1", updatedAt: 3 },
  { sessionId: "c3", name: "Login on laptop", nodeId: "n2", updatedAt: 5 },
  { sessionId: "d4", name: "Login, shared", nodeId: "n1", updatedAt: 4, guestMode: "view" },
  { sessionId: "here", name: "Login here", nodeId: "n1", updatedAt: 9 },
];
assert.deepEqual(sessionMentionMatches(sessions, "login", { sessionId: "here", nodeId: "n1" }).map((s) => s.sessionId), ["b2", "a1"]);
assert.deepEqual(insertSessionMention("see @log", fileMentionAt("see @log", 8)!, "b2"), { text: "see @session:b2 ", caret: 16 });
assert.equal(withSessionTitles("see @session:b2 and @session:zz", sessions), "see @Login copy and @session:zz", "a known session reads as its title");
console.log("file-mention: passed");
