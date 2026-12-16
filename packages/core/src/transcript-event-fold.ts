// SPDX-License-Identifier: MIT
// Pure live transcript/tool reducer. It owns no store, transport, cache, clock,
// or persistence identity; the SessionStore interprets the returned commands.

import type { PromptAttachment, ServerEvent } from "./protocol.js";
import { toHtml } from "./markdown.js";
import { eventKind, toolCallId, toolDetail, toolInput, toolName, toolParentId } from "./tool-activity.js";
import { contentThinking, contentToText, toolEntriesFromContent, toolResultText, embeddedAttachments } from "./store-render.js";
import { humanizeError, looksLikeAgentError } from "./store-errors.js";
import { isAppPin, isAppReference, isAppReview, type AppPin, type AppReference, type AppReview } from "./apps.js";
import { isAgentNotice, type AgentNotice } from "./notices.js";
import { isDelegationCard, type DelegationCard } from "./delegations.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface TranscriptFoldTool {
  callId: string; name: string; input: unknown; status: "running" | "done"; result?: string; detail?: unknown;
  /** callId of the delegation that spawned this call (see ToolActivity). */
  parentToolUseId?: string;
}
export interface TranscriptFoldEntry {
  app?: AppReference;
  review?: AppReview;
  pin?: AppPin;
  notice?: AgentNotice;
  delegation?: DelegationCard;
  id: string; role: "user" | "assistant" | "system" | "thinking" | "error"; text: string;
  html?: string; tool?: TranscriptFoldTool; streaming?: boolean; attachments?: PromptAttachment[];
  toolOutput?: boolean; imageRefs?: Record<string, unknown>; sentAt?: number;
}
export interface TranscriptDraftValue {
  assistantId: string | null; thinkingId: string | null; finalized: boolean;
  thinkingText: string; sawThinking: boolean; pendingText: string;
  committedText: string; committedThinking: string;
}
export interface TranscriptFoldValue {
  transcript: TranscriptFoldEntry[];
  draft: TranscriptDraftValue;
  working: boolean;
  workingLabel: string;
}
export type TranscriptFoldCommand =
  | { kind: "cache-inline-image"; url: string; ref: unknown }
  | { kind: "remember-agent-attachments" }
  | { kind: "turn-settled" }
  /** The agent withdrew messages already shown; re-read the stored transcript. */
  | { kind: "history-stale" };
export interface TranscriptFoldResult {
  handled: boolean;
  value: TranscriptFoldValue;
  commands: TranscriptFoldCommand[];
}

export function freshTranscriptDraft(finalized = true): TranscriptDraftValue {
  return { assistantId: null, thinkingId: null, finalized, thinkingText: "", sawThinking: false, pendingText: "", committedText: "", committedThinking: "" };
}

function cloneValue(value: TranscriptFoldValue): TranscriptFoldValue {
  return { ...value, transcript: [...value.transcript], draft: { ...value.draft } };
}

function idFor(entries: readonly TranscriptFoldEntry[]): string {
  let n = entries.length + 1;
  const ids = new Set(entries.map((entry) => entry.id));
  while (ids.has(`live-${n}`)) n += 1;
  return `live-${n}`;
}

function append(value: TranscriptFoldValue, entry: Omit<TranscriptFoldEntry, "id">): TranscriptFoldEntry {
  const full = { id: idFor(value.transcript), ...entry } as TranscriptFoldEntry;
  value.transcript.push(full);
  return full;
}
function replace(value: TranscriptFoldValue, id: string, patch: Partial<TranscriptFoldEntry>): void {
  value.transcript = value.transcript.map((entry) => entry.id === id ? { ...entry, ...patch } : entry);
}
function remove(value: TranscriptFoldValue, id: string): void {
  value.transcript = value.transcript.filter((entry) => entry.id !== id);
}
function setWorking(value: TranscriptFoldValue, label: string): void { value.working = true; value.workingLabel = label; }

/** `at` stamps a sealed reply with when it arrived (shown like a sent time). */
function upsertDraft(value: TranscriptFoldValue, which: "assistant" | "thinking", text: string, finalize: boolean, at?: number): void {
  const role = which === "assistant" ? "assistant" : "thinking";
  const field = which === "assistant" ? "assistantId" : "thinkingId";
  const html = role === "assistant" && finalize ? toHtml(text) : undefined;
  const sentAt = role === "assistant" && finalize && at !== undefined ? { sentAt: at } : {};
  let id = value.draft[field];
  if (!id) {
    const entry = append(value, { role, text, html, streaming: !finalize, ...sentAt });
    id = entry.id;
    value.draft[field] = id;
  } else replace(value, id, { text, html, streaming: !finalize, ...sentAt });
  if (finalize) value.draft[field] = null;
}
function finishDrafts(value: TranscriptFoldValue): void {
  if (value.draft.assistantId) replace(value, value.draft.assistantId, { streaming: false });
  if (value.draft.thinkingId) replace(value, value.draft.thinkingId, { streaming: false });
  value.draft.assistantId = null; value.draft.thinkingId = null;
}
function commitThinking(value: TranscriptFoldValue): void {
  const draft = value.draft;
  if (!draft.sawThinking) return;
  const tail = (draft.thinkingText.startsWith(draft.committedThinking) ? draft.thinkingText.slice(draft.committedThinking.length) : draft.thinkingText).trim();
  if (!tail) return;
  draft.committedThinking = draft.thinkingText; draft.thinkingId = null;
  upsertDraft(value, "thinking", tail, true);
}
function proseTail(draft: TranscriptDraftValue): string {
  return (draft.pendingText.startsWith(draft.committedText) ? draft.pendingText.slice(draft.committedText.length) : draft.pendingText).trim();
}
function commitProse(value: TranscriptFoldValue, at: number): void {
  const tail = proseTail(value.draft);
  if (!tail) return;
  value.draft.committedText = value.draft.pendingText;
  if (looksLikeAgentError(tail)) {
    if (value.draft.assistantId) { remove(value, value.draft.assistantId); value.draft.assistantId = null; }
    append(value, { role: "error", text: humanizeError(tail) });
  } else upsertDraft(value, "assistant", tail, true, at);
}
function previewProse(value: TranscriptFoldValue): void {
  const tail = proseTail(value.draft); if (tail) upsertDraft(value, "assistant", tail, false);
}
function eventThinkingDelta(event: any): { kind: "full" | "delta" | "none"; text: string } {
  const inner = event?.assistantMessageEvent;
  if (inner?.type === "thinking_delta" && typeof inner.delta === "string") return { kind: "delta", text: inner.delta };
  if (inner?.type === "thinking_end" && typeof inner.content === "string") return { kind: "full", text: inner.content };
  return { kind: "none", text: "" };
}
function resolveThinking(event: any, block: string, draft: TranscriptDraftValue): string {
  if (block) draft.thinkingText = block;
  else {
    const delta = eventThinkingDelta(event);
    if (delta.kind === "delta") draft.thinkingText += delta.text;
    else if (delta.kind === "full") draft.thinkingText = delta.text;
  }
  return draft.thinkingText.trim();
}
function mergeInput(previous: unknown, next: unknown): unknown {
  if (previous && next && typeof previous === "object" && typeof next === "object" && !Array.isArray(previous) && !Array.isArray(next))
    return { ...(previous as object), ...(next as object) };
  return next ?? previous;
}
function applyTool(value: TranscriptFoldValue, tool: TranscriptFoldTool): void {
  const index = tool.callId ? value.transcript.findIndex((entry) => entry.tool?.callId === tool.callId) : -1;
  if (index < 0) { append(value, { role: "assistant", text: "", tool }); return; }
  const entry = value.transcript[index]!; const previous = entry.tool!;
  value.transcript[index] = { ...entry, tool: { ...previous, status: tool.status, result: tool.result ?? previous.result,
    detail: tool.detail ?? previous.detail, parentToolUseId: tool.parentToolUseId ?? previous.parentToolUseId,
    input: tool.status === "running" ? mergeInput(previous.input, tool.input) : previous.input } };
}
function closeTools(value: TranscriptFoldValue): void {
  value.transcript = value.transcript.map((entry) => entry.tool?.status === "running"
    ? { ...entry, tool: { ...entry.tool, status: "done" } } : entry);
}
function toolId(event: ServerEvent, entries: readonly TranscriptFoldEntry[]): string {
  const explicit = toolCallId(event as any); if (explicit) return explicit;
  const name = toolName(event as any); const input = toolInput(event as any) as Record<string, unknown>;
  const target = String(input?.command || input?.cmd || input?.path || input?.file || input?.filePath || input?.query || input?.stream || "");
  return target || name === "agent_output" || name === "stderr" || name === "stdout" ? `${name}:${target}` : idFor(entries);
}
function toolLabel(event: ServerEvent, entries: readonly TranscriptFoldEntry[]): string {
  const name = toolName(event as any);
  if (name === "agent_output" || name === "stderr" || name === "stdout") return "Reading agent output…";
  const callId = toolCallId(event as any);
  const detail: any = toolDetail(event as any) ?? (callId ? entries.find((entry) => entry.tool?.callId === callId)?.tool?.detail : undefined);
  return detail?.kind === "delegation" ? (detail.label ? `${detail.label} sub-agent is working…` : "Sub-agent is working…") : `Running ${name}…`;
}
const RETRY_PREFIX = "Retrying";
/** "Retrying (2/5): overloaded…" for an agent's own retry (`agent_retry`, any runtime). */
export function retryLabel(event: { attempt?: unknown; maxAttempts?: unknown; error?: unknown }): string {
  const attempt = typeof event.attempt === "number" ? event.attempt : 0;
  const max = typeof event.maxAttempts === "number" ? event.maxAttempts : 0;
  const count = attempt && max ? ` (${attempt}/${max})` : attempt ? ` (attempt ${attempt})` : "";
  const line = typeof event.error === "string" ? (event.error.split("\n")[0] ?? "").trim() : "";
  const reason = line.length > 60 ? `${line.slice(0, 59)}…` : line;
  return `${RETRY_PREFIX}${count}${reason ? `: ${reason.replace(/[.…]+$/, "")}` : ""}…`;
}
const HOOK_PREFIX = "Waiting on";
/** "Waiting on PreToolUse hook…" while the turn waits on a user's hook (`agent_hook`, any runtime). */
export function hookLabel(event: { hook?: unknown }): string {
  return `${HOOK_PREFIX} ${typeof event.hook === "string" && event.hook ? `${event.hook} hook` : "a hook"}…`;
}
/** "Compacting the conversation…" while the agent summarizes its history (`agent_compaction`, any runtime). */
export const COMPACTING_LABEL = "Compacting the conversation…";
/** Statuses nothing else in the chat shows (a retry, a hook, a compaction): shown even when the turn's work line is up. */
const OWN_STATUS_PREFIXES = [RETRY_PREFIX, HOOK_PREFIX, COMPACTING_LABEL];
export function isOwnStatusLabel(label: string | undefined): boolean { return OWN_STATUS_PREFIXES.some((prefix) => Boolean(label?.startsWith(prefix))); }
function hasAttachment(entries: readonly TranscriptFoldEntry[], hash: string): boolean {
  return entries.some((entry) => entry.attachments?.some((item) => item.hash === hash));
}

export function foldTranscriptEvent(input: TranscriptFoldValue, event: ServerEvent, now: number): TranscriptFoldResult {
  const kind = eventKind(event as any);
  if (!kind) return { handled: false, value: input, commands: [] };
  const value = cloneValue(input); const commands: TranscriptFoldCommand[] = [];
  switch (kind) {
    case "agent_start": case "turn_start": value.draft.finalized = false; setWorking(value, kind === "agent_start" ? "Planning…" : "Thinking…"); break;
    case "message_start": if ((event as any).message?.role === "assistant") {
      // A genuinely new assistant message begins only once the prior one is
      // sealed (message_end/message_boundary set finalized). Reset the draft
      // then, so the next message accumulates from a clean baseline. But a
      // message_start that arrives mid-stream — no intervening message_end
      // (reconnect, a multi-segment turn, reassembly reorder) — must NOT wipe
      // the open draft: doing so orphaned the live preview bubble as a
      // permanent streaming bubble ("live typing stuck further up") and reset
      // committedText so the next update re-appended the whole prose into a
      // second bubble (the duplicated-"I've" symptom). Keep folding into the
      // same draft instead, so the one bubble updates in place.
      if (value.draft.finalized) value.draft = freshTranscriptDraft(false);
      setWorking(value, "Drafting response…");
    } break;
    case "app_published": {
      const app = event.app;
      if (!isAppReference(app)) break;
      if (!value.transcript.some((entry) => entry.app?.appId === app.appId)) {
        value.transcript.push({ id: `app-${app.appId}`, role: "assistant", text: "", app });
      }
      break;
    }
    case "delegation": {
      const delegation = (event as any).delegation;
      if (!isDelegationCard(delegation)) break;
      const entry: TranscriptFoldEntry = { id: `delegation-${delegation.id}`, role: "assistant", text: "", delegation };
      const index = value.transcript.findIndex((e) => e.delegation?.id === delegation.id);
      if (index >= 0) value.transcript[index] = entry;
      else { commitThinking(value); commitProse(value, now); value.transcript.push(entry); }
      break;
    }
    case "notice": {
      const notice = (event as any).notice;
      if (!isAgentNotice(notice) || value.transcript.some((entry) => entry.notice?.id === notice.id)) break;
      commitThinking(value); commitProse(value, now);
      value.transcript.push({ id: notice.id, role: "assistant", text: "", notice });
      break;
    }
    case "app_review": {
      const review = (event as any).review;
      if (!isAppReview(review)) break;
      const index = value.transcript.findIndex((entry) => entry.review?.id === review.id);
      const entry: TranscriptFoldEntry = { id: review.id, role: "assistant", text: "", review };
      // An expired card keeps its place; an update moves to the end of the run,
      // so the card stays with the agent's latest message.
      if (index >= 0 && review.expired) value.transcript[index] = entry;
      else { if (index >= 0) value.transcript.splice(index, 1); value.transcript.push(entry); }
      break;
    }
    case "app_pin": {
      const pin = (event as any).pin;
      if (!isAppPin(pin)) break;
      // A pin keeps the place it was made; only its state moves.
      const index = value.transcript.findIndex((entry) => entry.pin?.id === pin.id);
      const entry: TranscriptFoldEntry = { id: pin.id, role: "assistant", text: "", pin };
      if (index >= 0) value.transcript[index] = entry; else value.transcript.push(entry);
      break;
    }
    case "attachment": {
      const ref = (event as any).ref;
      if (!ref || typeof ref.hash !== "string" || (ref.kind !== "image" && ref.kind !== "file")) return { handled: true, value: input, commands: [] };
      // A reconnect can re-broadcast an attachment history already shows.
      if (hasAttachment(value.transcript, ref.hash)) break;
      // Lands right where the agent attached it, like its durable twin on reload
      // (the event-log outbound-attachment entry is placed by time). Never
      // regrouped onto a later reply — that dragged chips to the newest message.
      const caption = typeof (event as any).caption === "string" ? (event as any).caption : "";
      append(value, { role: "assistant", text: caption, attachments: [{ kind: ref.kind, name: ref.name, size: ref.size, mimeType: ref.mimeType, hash: ref.hash, description: caption || undefined, createdAt: now, ...((event as any).artifact ? { artifact: true } : {}) }] });
      commands.push({ kind: "remember-agent-attachments" }); break;
    }
    case "inlineImage": {
      const url = (event as any).url; const ref = (event as any).ref;
      if (typeof url !== "string" || !url || !ref || typeof ref.hash !== "string") return { handled: true, value: input, commands: [] };
      commands.push({ kind: "cache-inline-image", url, ref });
      value.transcript = value.transcript.map((entry) => entry.role === "assistant" && entry.text?.includes(url) && !(entry.imageRefs as any)?.[url]
        ? { ...entry, imageRefs: { ...(entry.imageRefs ?? {}), [url]: ref } } : entry); break;
    }
    case "message_update": case "message_boundary": case "message_end": {
      const msg = (event as any).message; if (msg?.role !== "assistant") return { handled: true, value: input, commands: [] };
      const rawDelta = kind === "message_update" && typeof (event as any).textDelta === "string" ? (event as any).textDelta as string : null;
      const deltaBase = typeof (event as any).textDeltaBase === "number" ? (event as any).textDeltaBase as number : null;
      const text = rawDelta !== null
        ? (deltaBase === null || deltaBase === value.draft.pendingText.length ? value.draft.pendingText + rawDelta : "")
        : contentToText(msg.content).trim();
      if (text) value.draft.pendingText = text;
      const thinking = resolveThinking(event, contentThinking(msg.content).trim(), value.draft); if (thinking && !text) value.draft.sawThinking = true;
      const finalize = kind === "message_end" || kind === "message_boundary";
      if (finalize) { commitThinking(value); commitProse(value, now); value.draft.finalized = true; }
      else { const label = text ? "Drafting response…" : "Thinking…"; if (!value.working || value.workingLabel !== label) setWorking(value, label); previewProse(value); }
      for (const tool of toolEntriesFromContent(msg.content)) applyTool(value, tool as TranscriptFoldTool); break;
    }
    case "start": commitThinking(value); commitProse(value, now); finishDrafts(value); applyTool(value, { callId: toolId(event, value.transcript), name: toolName(event as any), input: toolInput(event as any), status: "running", detail: toolDetail(event as any), ...(toolParentId(event as any) ? { parentToolUseId: toolParentId(event as any) } : {}) }); setWorking(value, toolLabel(event, value.transcript)); break;
    case "update": applyTool(value, { callId: toolId(event, value.transcript), name: toolName(event as any), input: toolInput(event as any), status: "running", detail: toolDetail(event as any), ...(toolParentId(event as any) ? { parentToolUseId: toolParentId(event as any) } : {}) }); setWorking(value, toolLabel(event, value.transcript)); break;
    case "result": applyTool(value, { callId: toolId(event, value.transcript), name: toolName(event as any), input: {}, status: "done", result: toolResultText((event as any).result), detail: toolDetail(event as any) }); break;
    case "turn_end": setWorking(value, "Planning next step…"); break;
    case "agent_retry": setWorking(value, retryLabel(event as any)); break;
    // A finished hook hands the turn back to the agent; a later event names what it does next.
    case "agent_hook":
      if (!(event as any).done) setWorking(value, hookLabel(event as any));
      else if (value.working && value.workingLabel.startsWith(HOOK_PREFIX)) setWorking(value, "Thinking…");
      break;
    // The notice that follows a finished compaction says what happened; the turn goes back to the agent.
    case "agent_compaction":
      if (!(event as any).done) setWorking(value, COMPACTING_LABEL);
      else if (value.working && value.workingLabel === COMPACTING_LABEL) setWorking(value, "Thinking…");
      break;
    case "messages_retracted": commands.push({ kind: "history-stale" }); break;
    case "agent_end": finishDrafts(value); closeTools(value); Object.assign(value.draft, { pendingText: "", committedText: "", committedThinking: "" }); value.working = false; value.workingLabel = ""; commands.push({ kind: "turn-settled" }); break;
    default: return { handled: false, value: input, commands: [] };
  }
  if (kind === "result" || kind === "message_end" || kind === "message_boundary") {
    const attachments = embeddedAttachments(event.result ?? event.message ?? event.output).filter(ref => !hasAttachment(value.transcript, ref.hash!));
    if (attachments.length) {
      append(value, { role: "assistant", text: "", attachments, toolOutput: true });
      commands.push({ kind: "remember-agent-attachments" });
    }
  }
  return { handled: true, value, commands };
}
