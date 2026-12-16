// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
//
// `@session:<id>` in a prompt points the agent at another session on this
// machine. The node writes that session's conversation into the prompt's
// attachments as Markdown, so any agent reads it with its own file tools: no
// tool, no extra permission, the same for every agent.

import type { RuntimeMessage } from "../runtime/types.js";
import type { DecodedAttachment } from "./prompt-attachments.js";
import { normalizeMessages, renderForkTranscript } from "./transcript-normal.js";

const MENTION = /(?:^|\s)@session:([\w.-]*\w)/g;
/** How many sessions one message can pull in. */
export const MAX_SESSION_MENTIONS = 4;
/** A long conversation keeps its newest part: what a mention is usually about. */
export const MAX_SESSION_MENTION_BYTES = 512 * 1024;

/** The session ids a prompt mentions, in order, without repeats or `self`. */
export function sessionMentionIds(text: string, self?: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(MENTION)) {
    const id = match[1]!;
    if (id !== self && !ids.includes(id)) ids.push(id);
    if (ids.length === MAX_SESSION_MENTIONS) break;
  }
  return ids;
}

export interface MentionedSession {
  id: string;
  title?: string;
  runtimeId: string;
  model?: string;
  messages: readonly RuntimeMessage[];
}

/** The mentioned session's conversation as a Markdown attachment. */
export function sessionMentionAttachment(session: MentionedSession): DecodedAttachment {
  const transcript = normalizeMessages(session.messages, {
    sourceRuntimeId: session.runtimeId,
    title: session.title,
    model: session.model,
    createdAt: new Date().toISOString(),
  });
  let text = renderForkTranscript(transcript).replace(
    /^(# .*\n\n)Earlier conversation from a Bivy session/,
    `$1Conversation of the Bivy session @session:${session.id}`,
  );
  let truncated = false;
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > MAX_SESSION_MENTION_BYTES) {
    truncated = true;
    const tail = bytes.subarray(bytes.length - MAX_SESSION_MENTION_BYTES).toString("utf8").replace(/^[^\n]*\n/, "");
    text = `${text.slice(0, text.indexOf("\n\n## ") + 2)}[Earlier turns left out: the conversation was too long.]\n\n${tail}`;
  }
  const slug = (session.title || "untitled").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "untitled";
  return { kind: "file", name: `session-${slug}-${session.id.slice(0, 8)}.md`, mimeType: "text/markdown", size: Buffer.byteLength(text), text, truncated };
}
