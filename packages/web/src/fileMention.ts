// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
//
// The composer's @ picker: spot an `@word` being typed at the caret, and put a
// chosen workspace path in its place. The path goes in as plain text, so it
// works the same for every agent.

export interface FileMention {
  /** Index of the `@`. */
  start: number;
  /** Index just past the word (the caret). */
  end: number;
  /** What follows the `@`, e.g. `src/comp`. */
  query: string;
}

/** The `@word` the caret is at the end of, if any. The `@` must start the
 *  text or follow whitespace, so an email address never opens the picker. */
export function fileMentionAt(text: string, caret: number): FileMention | null {
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  if (text[start] !== "@") return null;
  // The caret has to be at the end of the word, not in the middle of it.
  if (caret < text.length && !/\s/.test(text[caret]!)) return null;
  return { start, end: caret, query: text.slice(start + 1, caret) };
}

/** Replace the mention with `@path`. A folder keeps the picker open inside it
 *  (trailing `/`, no space); a file ends the word with a space. */
export function insertFileMention(text: string, mention: FileMention, entry: { path: string; type: "dir" | "file" }): { text: string; caret: number } {
  const inserted = `@${entry.path}${entry.type === "dir" ? "/" : " "}`;
  const after = text.slice(mention.end);
  const rest = entry.type === "file" ? after.replace(/^ /, "") : after;
  return { text: text.slice(0, mention.start) + inserted + rest, caret: mention.start + inserted.length };
}

/** A session the @ picker can offer: another chat on the same machine. */
export interface SessionMentionCandidate { sessionId: string; name: string; nodeId?: string; agentName?: string; updatedAt?: number; guestMode?: string; pendingLaunch?: boolean }

/** Other sessions on `nodeId` whose title matches the query, newest first.
 *  Only same-machine sessions: the node attaches the conversation from its own
 *  disk. Guest sessions and launches still provisioning aren't offered. */
export function sessionMentionMatches<T extends SessionMentionCandidate>(sessions: readonly T[], query: string, here: { sessionId: string; nodeId?: string }, limit = 4): T[] {
  const q = query.replace(/^session:/, "").toLowerCase();
  return sessions
    .filter((s) => s.sessionId !== here.sessionId && !s.guestMode && !s.pendingLaunch && (s.nodeId ?? "") === (here.nodeId ?? ""))
    .filter((s) => !q || s.name.toLowerCase().includes(q) || s.sessionId.toLowerCase().startsWith(q))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, limit);
}

/** Replace the mention with `@session:<id> `, which the node turns into the
 *  session's conversation as an attachment. */
export function insertSessionMention(text: string, mention: FileMention, sessionId: string): { text: string; caret: number } {
  const inserted = `@session:${sessionId} `;
  const rest = text.slice(mention.end).replace(/^ /, "");
  return { text: text.slice(0, mention.start) + inserted + rest, caret: mention.start + inserted.length };
}

/** A sent message with each `@session:<id>` shown as `@<title>` when the
 *  session is known here. The agent still gets the id. */
export function withSessionTitles(text: string, sessions: readonly { sessionId: string; name: string }[]): string {
  if (!text.includes("@session:")) return text;
  return text.replace(/(^|\s)@session:([\w.-]*\w)/g, (whole, lead: string, id: string) => {
    const name = sessions.find((s) => s.sessionId === id)?.name;
    return name ? `${lead}@${name}` : whole;
  });
}
