// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
//
// Single append-only per-session event log. A session's transcript detail used
// to live in THREE whole-file JSON stores — `intermediate-messages/<id>.json`,
// `tool-activities/<id>.json`, and the
// base transcript `transcripts/<id>.json` — each rewritten in full on every change
// and each able to drift from the others. This collapses all of them into one
// append-only JSONL log (`event-log/<id>.jsonl`): writes append, and history is
// DERIVED by replaying the log.
//
// The log carries two independent projections, distinguished by `bivyKind`:
//   - OVERLAY entries (`intermediate` / `tool`): reasoning + tool-activity detail,
//     folded by `replayExtras` (reproducing the legacy per-kind fold) into the flat
//     `extras` list `mergeTranscript` consumes.
//   - BASE entries (`base`): the runtime's own transcript (user prompts + assistant
//     text). The base is a SNAPSHOT that is overwritten each turn and SHRINKS on
//     compaction, so it cannot be appended naively. Instead each snapshot is stored
//     as a bounded DELTA against the previous one: a `reset:false` record carrying
//     only the new tail when the snapshot merely extends the last (the common case)
//     or changes after a shared prefix (`keep` = how much of the prefix survives;
//     a retried turn replacing its trailing error), or a `reset:true` record
//     carrying the full snapshot when its first message changed (compaction).
//     `baseReplay` folds these back — reset replaces, non-reset truncates to `keep`
//     and extends — reproducing the last snapshot
//     exactly, so the fold is behaviour-preserving while keeping the file bounded
//     (~O(total messages)) instead of O(turns × transcript size).
//
// The two projections are independent: base records and overlay records may be
// interleaved in any order on disk; each replay reads only its own kind.

import fs from "node:fs";
import path from "node:path";

import { normalizedIntermediateText, thinkingTextFromContent, mergeTranscript, type SidecarMessage } from "./transcript-merge.js";
import type { RuntimeMessage } from "../runtime/types.js";
import type { AttachmentRef } from "./attachment-store.js";
import { DELEGATION_BLOCK, isDelegationCard, type DelegationCard } from "./delegations.js";
import { APP_PIN_BLOCK, APP_PUBLICATION_BLOCK, APP_REVIEW_BLOCK, isAppPin, isAppReference, isAppReview, type AppPin, type AppReference, type AppReview } from "../apps/types.js";
import { NOTICE_BLOCK, isAgentNotice, type AgentNotice } from "./notices.js";

/** The serialization-independent atoms mergeBases folds a reopen on (see below). */
export interface MessageContentAtoms {
  /** Globally-unique tool-call and tool-result ids the message carries. */
  toolIds: string[];
  /** Normalized non-empty text fragments the message carries. */
  texts: string[];
}

/**
 * Decompose a transcript message into serialization-independent "atoms": the
 * agent's own tool ids (unique + identical across serializations) and its text
 * fragments. Used by mergeBases to recognize when a native-store reload re-states
 * turns already in the streamed event-log base, even when the two serializations
 * group blocks into messages differently (Claude keeps tool + text separate;
 * OpenCode bundles them; a reload may drop tool blocks Bivy recorded as overlays).
 */
export function messageContentAtoms(message: RuntimeMessage | undefined): MessageContentAtoms {
  const toolIds: string[] = [];
  const texts: string[] = [];
  if (!message) return { toolIds, texts };
  const content = (message as { content?: unknown }).content;
  const role = typeof (message as { role?: unknown }).role === "string" ? (message as { role: string }).role : "";
  const pushText = (value: unknown) => {
    if (typeof value !== "string") return;
    const text = value.trim();
    if (text) texts.push(`${role}#${text}`);
  };
  // Pi-shaped results carry their call id on the message (`role: "toolResult"`),
  // not in a block. Without it a result's only atom was its text, so a second
  // "(no output)" read as already logged and was dropped from the base.
  const resultId = (message as { toolCallId?: unknown }).toolCallId;
  if (typeof resultId === "string" && resultId) toolIds.push(`tr:${resultId}`);
  if (typeof content === "string") {
    pushText(content);
    return { toolIds, texts };
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      const type = String(b.type || "");
      if ((type === "tool_use" || type === "toolCall") && b.id) toolIds.push(`tu:${String(b.id)}`);
      else if (type === "tool_result") {
        const id = b.tool_use_id ?? b.toolUseId;
        if (id) toolIds.push(`tr:${String(id)}`);
      } else if (type === "text") pushText(b.text);
      // Reasoning is an atom too: Claude streams each thinking block as its own
      // assistant message, and without this a reloaded thinking-only message had
      // no atoms, read as "opaque", and was re-appended after the final answer.
      else if (type === "thinking" || type === "reasoning") {
        const text = thinkingTextFromContent([b]).trim();
        if (text) texts.push(`thinking#${text}`);
      }
    }
  }
  return { toolIds, texts };
}

/**
 * Union of a persisted base and a runtime's live transcript, such that the result
 * is never shorter than either input alone. A live session's runtime transcript
 * extends the persisted base, so the union is just the runtime's (no duplication).
 * A resumed runtime that reconnected blank and only re-saw post-resume turns
 * reports a strict prefix of the persisted base, so the union keeps the persisted
 * copy. Disjoint inputs (a resumed runtime whose new turns aren't in the log yet)
 * concatenate in log-then-runtime order. Exact duplicates are collapsed, and a
 * provider-id/timestamp-identical message replaces its earlier streaming revision,
 * so the same conversation serialized twice never double-appears.
 */
export function mergeBases(logged: RuntimeMessage[], runtime: readonly RuntimeMessage[]): RuntimeMessage[] {
  if (!logged.length) return runtime as RuntimeMessage[];
  // A runtime that still holds every logged message verbatim is the complete,
  // correctly ordered record. Taking it whole also repairs a base an earlier
  // merge left out of order.
  const runtimeKeys = new Set(runtime.map((m) => JSON.stringify(m)));
  if (logged.every((m) => runtimeKeys.has(JSON.stringify(m)))) return runtime as RuntimeMessage[];
  // Streaming runtimes can refine a message in place after an early completion
  // boundary. Match those revisions by provider message id, or by the timestamp
  // and role Bivy assigned when the message was first stored. Without this, each
  // longer text revision is treated as a new assistant turn and the web transcript
  // shows one bubble per token. Apply the same fold to `logged` first so sessions
  // persisted by an older affected node repair themselves when next opened.
  const merged: RuntimeMessage[] = [];
  const keys: string[] = [];
  const known = new Map<string, number>();
  const identities = new Map<string, number>();
  const identityOf = (m: RuntimeMessage): string => {
    const identified = m as RuntimeMessage & { id?: unknown; timestamp?: unknown };
    return typeof identified.id === "string" && identified.id
      ? `id:${identified.id}`
      : typeof identified.timestamp === "number" ? `time:${identified.role}:${identified.timestamp}` : "";
  };
  const add = (m: RuntimeMessage): boolean => {
    const key = JSON.stringify(m);
    if (known.has(key)) return false;
    const identity = identityOf(m);
    const index = identity ? identities.get(identity) : undefined;
    if (index !== undefined) {
      known.delete(keys[index]!);
      keys[index] = key;
      known.set(key, index);
      merged[index] = m;
      return false;
    }
    const nextIdx = merged.length;
    known.set(key, nextIdx);
    keys.push(key);
    merged.push(m);
    if (identity) identities.set(identity, nextIdx);
    return true;
  };
  for (const m of logged) add(m);
  // Cross-serialization fold (the reopen case): a native-store agent (Claude,
  // Codex, Pi, OpenCode) reloads its FULL transcript on reopen, but that reload
  // reconstructs each turn with the agent's OWN timestamps and a possibly very
  // different block shape than the event-log base Bivy streamed and stored live
  // (e.g. OpenCode's reload is just user + final text, the tool blocks living
  // only in Bivy's overlays). The id/timestamp fold above can't match those two
  // serializations, so every turn double-appeared on reopen. Recognize a
  // re-serialization by its serialization-independent atoms — the agent's own
  // unique tool ids and its text fragments — and drop a runtime message whose
  // atoms are ALL already covered by the logged base. Tool ids are globally
  // unique (a covered id is literally the same call); text is matched through a
  // consumed multiset so a genuinely repeated turn ("run tests" twice) and a
  // disjoint resumed turn are both preserved rather than collapsed.
  const loggedToolIds = new Set<string>();
  const loggedTexts = new Map<string, number>();
  for (const m of merged) {
    const atoms = messageContentAtoms(m);
    for (const id of atoms.toolIds) loggedToolIds.add(id);
    for (const text of atoms.texts) loggedTexts.set(text, (loggedTexts.get(text) ?? 0) + 1);
  }
  // A runtime message the base holds verbatim claims its own text first. Else a
  // later prompt with the same text (a retry sent twice, the second mid-turn)
  // matched that already-claimed copy, was anchored back at the first one, and
  // every later message was placed ahead of the turn that ran in between.
  for (const m of runtime) {
    if (!known.has(JSON.stringify(m))) continue;
    for (const text of messageContentAtoms(m).texts) loggedTexts.set(text, (loggedTexts.get(text) ?? 0) - 1);
  }
  const coveredByLogged = (m: RuntimeMessage): boolean => {
    const atoms = messageContentAtoms(m);
    if (!atoms.toolIds.length && !atoms.texts.length) return false; // opaque → keep
    for (const id of atoms.toolIds) if (!loggedToolIds.has(id)) return false;
    // Text must be available in the (remaining) logged multiset; tentatively
    // consume so two runtime copies can't both match a single logged fragment.
    const consumed = new Map<string, number>();
    for (const text of atoms.texts) {
      const available = (loggedTexts.get(text) ?? 0) - (consumed.get(text) ?? 0);
      if (available <= 0) return false;
      consumed.set(text, (consumed.get(text) ?? 0) + 1);
    }
    for (const [text, n] of consumed) loggedTexts.set(text, (loggedTexts.get(text) ?? 0) - n);
    return true;
  };
  // The runtime's order, as either a message the merged list already has (its
  // anchor) or one only the runtime had (fresh). Placement below uses it.
  const sequence: Array<{ anchor: RuntimeMessage } | { fresh: RuntimeMessage }> = [];
  let byAtom: Map<string, RuntimeMessage> | undefined; // first logged message holding each atom, built on first use
  const anchorOf = (m: RuntimeMessage): RuntimeMessage | undefined => {
    if (!byAtom) {
      byAtom = new Map();
      for (const other of merged) {
        const theirs = messageContentAtoms(other);
        for (const atom of [...theirs.toolIds, ...theirs.texts]) if (!byAtom.has(atom)) byAtom.set(atom, other);
      }
    }
    const atoms = messageContentAtoms(m);
    for (const atom of [...atoms.toolIds, ...atoms.texts]) {
      const found = byAtom.get(atom);
      if (found) return found;
    }
    return undefined;
  };
  for (const m of runtime) {
    const key = JSON.stringify(m);
    const knownIdx = known.get(key);
    if (knownIdx !== undefined) { sequence.push({ anchor: merged[knownIdx]! }); continue; }
    const identity = identityOf(m);
    if (identity && identities.has(identity)) { add(m); sequence.push({ anchor: m }); continue; } // streaming refinement of a known turn
    if (coveredByLogged(m)) { // reopen re-serialization already in the base
      const anchor = anchorOf(m);
      if (anchor) sequence.push({ anchor });
      continue;
    }
    if (add(m)) sequence.push({ fresh: m }); // not in the logged base
  }
  return placeLoggedOnly(followRuntimeOrder(placeFresh(merged, sequence), sequence), sequence);
}

/**
 * Put the messages the runtime shares with the log in the runtime's order. The
 * runtime's list is the agent's own record; a log an earlier merge wrote out of
 * order (a turn's tool run stored below its final reply) is repaired from it on
 * the next merge. A run only the log has travels with the shared message before it.
 */
function followRuntimeOrder(list: RuntimeMessage[], sequence: ReadonlyArray<{ anchor: RuntimeMessage } | { fresh: RuntimeMessage }>): RuntimeMessage[] {
  const order = new Map<RuntimeMessage, number>();
  for (const item of sequence) {
    const m = "anchor" in item ? item.anchor : item.fresh;
    if (!order.has(m)) order.set(m, order.size);
  }
  let last = -1;
  const inOrder = list.every((m) => {
    const at = order.get(m);
    if (at === undefined) return true;
    if (at < last) return false;
    last = at;
    return true;
  });
  if (inOrder) return list;
  const lead: RuntimeMessage[] = [];
  const groups: RuntimeMessage[][] = [];
  for (const m of list) {
    if (order.has(m)) groups.push([m]);
    else (groups.at(-1) ?? lead).push(m);
  }
  groups.sort((a, b) => order.get(a[0]!)! - order.get(b[0]!)!);
  return [...lead, ...groups.flat()];
}

function timeOf(m: RuntimeMessage): number | undefined {
  const t = (m as { timestamp?: unknown }).timestamp;
  return typeof t === "number" && Number.isFinite(t) ? t : undefined;
}

/**
 * Put runs of messages only the log has back where they happened. A reload can
 * drop messages the log stored: Claude's reloaded transcript has no subagent
 * sidechain. Such a run kept its spot after its last shared message, so every
 * later turn went in ahead of it and the old subagent work sat below the newest
 * reply. A run that is older than the shared message before it moves to just
 * before the first shared message that came later.
 */
function placeLoggedOnly(list: RuntimeMessage[], sequence: ReadonlyArray<{ anchor: RuntimeMessage } | { fresh: RuntimeMessage }>): RuntimeMessage[] {
  const shared = new Set(sequence.map((item) => ("anchor" in item ? item.anchor : item.fresh)));
  const out: RuntimeMessage[] = [];
  let previous: RuntimeMessage | undefined; // last shared message already in `out`
  for (let i = 0; i < list.length;) {
    if (shared.has(list[i]!)) { previous = list[i]!; out.push(previous); i++; continue; }
    let end = i;
    while (end < list.length && !shared.has(list[end]!)) end++;
    const run = list.slice(i, end);
    i = end;
    const t = timeOf(run[0]!);
    const before = previous && timeOf(previous);
    if (t === undefined || before === undefined || before <= t) { out.push(...run); continue; }
    const at = out.findIndex((m) => shared.has(m) && (timeOf(m) ?? -Infinity) > t);
    out.splice(at < 0 ? out.length : at, 0, ...run);
  }
  return out;
}

/**
 * Put messages only the runtime had where they happened, not at the end. A
 * reload can carry turns or detail the logged base never stored (a native run
 * taken over as a chat; a Codex rollout's tool calls under a text-only base):
 * appended, they land after turns that came later. Each goes right before the
 * next message the runtime shares with the base, else right after the previous
 * one. With nothing shared to anchor to, its timestamp places it, and a message
 * with neither (or a genuinely new turn) goes last.
 */
function placeFresh(merged: RuntimeMessage[], sequence: ReadonlyArray<{ anchor: RuntimeMessage } | { fresh: RuntimeMessage }>): RuntimeMessage[] {
  const freshSet = new Set(sequence.flatMap((item) => ("fresh" in item ? [item.fresh] : [])));
  if (!freshSet.size) return merged;
  const placed = merged.filter((m) => !freshSet.has(m));
  let previous: RuntimeMessage | undefined; // last anchor seen, or last fresh placed after it
  for (let i = 0; i < sequence.length; i++) {
    const item = sequence[i]!;
    if ("anchor" in item) { previous = item.anchor; continue; }
    const next = sequence.slice(i + 1).find((later): later is { anchor: RuntimeMessage } => "anchor" in later)?.anchor;
    let at: number;
    if (previous && placed.includes(previous)) at = placed.indexOf(previous) + 1;
    else if (next && placed.includes(next)) at = placed.indexOf(next);
    else {
      const t = timeOf(item.fresh);
      const later = t === undefined ? -1 : placed.findIndex((other) => (timeOf(other) ?? -Infinity) > t);
      at = later < 0 ? placed.length : later;
    }
    placed.splice(at, 0, item.fresh);
    previous = item.fresh;
  }
  return placed;
}

/** One appended overlay record: an intermediate-reasoning or tool-activity entry. */
export interface EventLogEntry extends SidecarMessage {
  bivyKind: "intermediate" | "tool";
}

/**
 * One appended base-transcript record. `reset:true` carries a full snapshot that
 * replaces the working base on replay; `reset:false` carries only the tail messages
 * appended since the previous snapshot. See the file header.
 */
export interface BaseLogEntry {
  bivyKind: "base";
  reset: boolean;
  createdAt: number;
  messages: RuntimeMessage[];
  /** On a non-reset record: keep only this many messages of the base before
   *  appending `messages` (the snapshot changed after a shared prefix, e.g. a
   *  retried turn replaced its trailing error). Absent = plain extend. */
  keep?: number;
}

/**
 * The source transcript a cross-agent fork carries, as the source node rendered
 * it (tool cards, sub-agent nesting). The destination agent resumes from a
 * portable text replay of the same conversation; this record stands in for that
 * replay on screen. Runtime messages stamped at or before `forkedAt` are the
 * replay and are hidden behind it; later ones are the fork's own turns.
 */
export interface ForkDisplayLogEntry {
  bivyKind: "fork-display";
  createdAt: number;
  forkedAt: number;
  messages: RuntimeMessage[];
}

/**
 * One appended attachment record: the durable references for the attachments a
 * user sent with a prompt, keyed by the persisted prompt text (the same composed
 * caption+placeholder text the base transcript stores for that user message).
 * A third, independent projection alongside overlay/base — folded by
 * `replayAttachments`, ignored by the other two replays. Persisting the refs (not
 * the bytes) is what makes attachments re-findable after a reload or on another
 * device: the bytes live in the content-addressed AttachmentStore, and the client
 * rehydrates thumbnails by hash from these refs instead of from volatile memory.
 */
export interface AttachmentLogEntry {
  bivyKind: "attachment";
  createdAt: number;
  /** The persisted user-message text these attachments belong to. */
  text: string;
  refs: AttachmentRef[];
}

/**
 * One appended OUTBOUND attachment record: an attachment an AGENT sent into the
 * chat (the reverse of a user's composer upload). Unlike `AttachmentLogEntry`
 * — keyed by user-message text — an agent attachment has no message text to key
 * on, so it is position/time-anchored like an overlay: `afterMessageCount` +
 * `createdAt` let `mergeTranscript` interleave it into the transcript at the
 * point it was emitted, and `replayOutboundAttachments` folds it into a synthetic
 * assistant message carrying the `bivy_attachment` block the client renders. `id`
 * is the shared transcript-entry id (also on the live `attachment` event) so the
 * live entry and its replayed twin don't double up. Bytes live in the
 * content-addressed AttachmentStore; only the ref travels — same re-findability
 * guarantee as inbound attachments.
 */
export interface OutboundAttachmentLogEntry {
  bivyKind: "outbound-attachment";
  createdAt: number;
  afterMessageCount: number;
  id: string;
  ref: AttachmentRef;
  caption?: string;
  /** Whether the sender (agent-side `bivy attach --artifact` / `attach_to_chat({
   *  artifact: true })`) explicitly marked this as a named artifact rather than
   *  an incidental inline image — see AGENT_ATTACHMENT_BLOCK's `artifact` field.
   *  Absent = an ordinary attachment; existing callers are unaffected. */
  artifact?: boolean;
}

/**
 * One appended INLINE-IMAGE record: the durable result of the node fetching a
 * remote `https://` image an agent referenced with markdown syntax
 * (`![alt](url)`) and storing it in the content-addressed AttachmentStore (see
 * src/session/inline-image-fetch.ts). A fourth, independent projection — like
 * `AttachmentLogEntry` it is a lookup table (here url→ref, one entry per URL
 * rather than text→refs[]) that `mergeTranscript` never sees; the client folds
 * it in to resolve a `data-remote-src` placeholder (see
 * packages/core/src/markdown.ts) into a fetchable attachment hash. Persisting
 * this is what makes a resolved inline image survive a reload instead of
 * re-fetching (or re-showing unresolved) every time.
 */
export interface InlineImageLogEntry {
  bivyKind: "inline-image";
  createdAt: number;
  /** The `https://` URL the markdown referenced. */
  url: string;
  ref: AttachmentRef;
}

/** Any record the log can hold. */
export interface AppPublicationLogEntry {
  bivyKind: "app-publication";
  createdAt: number;
  afterMessageCount: number;
  id: string;
  app: AppReference;
}
/** A review card; re-appended under the same id when it updates in place. */
export interface AppReviewLogEntry {
  bivyKind: "app-review";
  createdAt: number;
  afterMessageCount: number;
  id: string;
  review: AppReview;
}
/** A pin on a preview; re-appended under the same id when its state changes. */
export interface AppPinLogEntry {
  bivyKind: "app-pin";
  createdAt: number;
  afterMessageCount: number;
  id: string;
  pin: AppPin;
}
/** A message from Bivy in the chat (e.g. applied automations), placed where it was posted. */
export interface NoticeLogEntry {
  bivyKind: "notice";
  createdAt: number;
  afterMessageCount: number;
  id: string;
  notice: AgentNotice;
}
/** A delegated child Run's card in its parent session (see session/delegations.ts). */
export interface DelegationLogEntry {
  bivyKind: "delegation";
  id: string;
  createdAt: number;
  afterMessageCount: number;
  delegation: DelegationCard;
}

export type LogRecord = DelegationLogEntry | EventLogEntry | BaseLogEntry | ForkDisplayLogEntry | AttachmentLogEntry | OutboundAttachmentLogEntry | InlineImageLogEntry | AppPublicationLogEntry | AppReviewLogEntry | AppPinLogEntry | NoticeLogEntry;

/** Content-block type carried by a folded outbound attachment. MUST match
 *  `AGENT_ATTACHMENT_BLOCK` in packages/core/src/store-render.ts — the client's
 *  renderHistory keys on this exact string to render the chip. */
const AGENT_ATTACHMENT_BLOCK = "bivy_attachment";

function isOverlay(value: unknown): value is EventLogEntry {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { bivyKind?: unknown }).bivyKind;
  return (kind === "intermediate" || kind === "tool") && typeof (value as { afterMessageCount?: unknown }).afterMessageCount === "number";
}

function isBase(value: unknown): value is BaseLogEntry {
  if (!value || typeof value !== "object") return false;
  const record = value as { bivyKind?: unknown; messages?: unknown; reset?: unknown };
  const keep = (value as { keep?: unknown }).keep;
  return record.bivyKind === "base" && Array.isArray(record.messages) && typeof record.reset === "boolean"
    && (keep === undefined || (Number.isInteger(keep) && (keep as number) >= 0));
}

function isForkDisplay(value: unknown): value is ForkDisplayLogEntry {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ForkDisplayLogEntry>;
  return record.bivyKind === "fork-display" && Array.isArray(record.messages) && typeof record.forkedAt === "number";
}

function isAttachment(value: unknown): value is AttachmentLogEntry {
  if (!value || typeof value !== "object") return false;
  const record = value as { bivyKind?: unknown; text?: unknown; refs?: unknown };
  return record.bivyKind === "attachment" && typeof record.text === "string" && Array.isArray(record.refs);
}

function isOutboundAttachment(value: unknown): value is OutboundAttachmentLogEntry {
  if (!value || typeof value !== "object") return false;
  const record = value as { bivyKind?: unknown; ref?: unknown; afterMessageCount?: unknown; id?: unknown };
  return (
    record.bivyKind === "outbound-attachment" &&
    typeof record.afterMessageCount === "number" &&
    typeof record.id === "string" &&
    !!record.ref &&
    typeof record.ref === "object" &&
    typeof (record.ref as { hash?: unknown }).hash === "string"
  );
}

function isInlineImage(value: unknown): value is InlineImageLogEntry {
  if (!value || typeof value !== "object") return false;
  const record = value as { bivyKind?: unknown; url?: unknown; ref?: unknown };
  return (
    record.bivyKind === "inline-image" &&
    typeof record.url === "string" &&
    !!record.ref &&
    typeof record.ref === "object" &&
    typeof (record.ref as { hash?: unknown }).hash === "string"
  );
}

function isAppPublication(value: unknown): value is AppPublicationLogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<AppPublicationLogEntry>;
  return entry.bivyKind === "app-publication" && typeof entry.id === "string" && typeof entry.createdAt === "number" && typeof entry.afterMessageCount === "number" && isAppReference(entry.app);
}

function isNoticeEntry(value: unknown): value is NoticeLogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<NoticeLogEntry>;
  return entry.bivyKind === "notice" && typeof entry.id === "string" && typeof entry.createdAt === "number" && typeof entry.afterMessageCount === "number" && isAgentNotice(entry.notice);
}

function isDelegationEntry(value: unknown): value is DelegationLogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<DelegationLogEntry>;
  return entry.bivyKind === "delegation" && typeof entry.id === "string" && typeof entry.createdAt === "number" && typeof entry.afterMessageCount === "number" && isDelegationCard(entry.delegation);
}

function isAppReviewEntry(value: unknown): value is AppReviewLogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<AppReviewLogEntry>;
  return entry.bivyKind === "app-review" && typeof entry.id === "string" && typeof entry.createdAt === "number" && typeof entry.afterMessageCount === "number" && isAppReview(entry.review);
}

function isAppPinEntry(value: unknown): value is AppPinLogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<AppPinLogEntry>;
  return entry.bivyKind === "app-pin" && typeof entry.id === "string" && typeof entry.createdAt === "number" && typeof entry.afterMessageCount === "number" && isAppPin(entry.pin);
}

function isRecord(value: unknown): value is LogRecord {
  return isDelegationEntry(value) || isOverlay(value) || isBase(value) || isForkDisplay(value) || isAttachment(value) || isOutboundAttachment(value) || isInlineImage(value) || isAppPublication(value) || isAppReviewEntry(value) || isAppPinEntry(value) || isNoticeEntry(value);
}

/**
 * Fold attachment records into a text→refs list: last write wins per text (a
 * resent identical prompt re-keys onto the newest refs), preserving first-seen
 * order. `mergeTranscript` never sees these — the client matches them onto the
 * user messages by their persisted text, exactly as its in-memory attachment
 * cache did, but now sourced durably from the log.
 */
export function replayAttachments(entries: readonly LogRecord[]): Array<[string, AttachmentRef[]]> {
  const byText = new Map<string, AttachmentRef[]>();
  for (const entry of entries) {
    if (entry.bivyKind !== "attachment") continue;
    if (!entry.text || !entry.refs.length) continue;
    // delete+set so a re-keyed text moves to the end (newest), matching the
    // client's rememberAttachments last-wins semantics.
    byText.delete(entry.text);
    byText.set(entry.text, entry.refs);
  }
  return [...byText.entries()];
}

/**
 * Fold inline-image records into a url→ref list: last write wins per URL
 * (a re-resolved URL — e.g. after a retry — re-keys onto the newest ref),
 * preserving first-seen order. Mirrors replayAttachments' shape exactly, one
 * level simpler (a single ref instead of an array) since one URL is one image.
 */
export function replayInlineImages(entries: readonly LogRecord[]): Array<[string, AttachmentRef]> {
  const byUrl = new Map<string, AttachmentRef>();
  for (const entry of entries) {
    if (entry.bivyKind !== "inline-image") continue;
    if (!entry.url) continue;
    byUrl.delete(entry.url);
    byUrl.set(entry.url, entry.ref);
  }
  return [...byUrl.entries()];
}

/**
 * Fold the intermediate-reasoning entries exactly as the legacy incremental
 * upsert did (`upsertIntermediateMessage` in server.ts): last write wins per id;
 * a same-text/same-anchor entry under a DIFFERENT id is merged onto the first
 * (keeping its id and the earlier `createdAt`); the result is ordered by
 * `afterMessageCount` then `createdAt`. Replaying the append log through this
 * reproduces the array the legacy store held.
 */
export function foldIntermediate(entries: readonly EventLogEntry[]): EventLogEntry[] {
  const out: EventLogEntry[] = [];
  for (const entry of entries) {
    const entryText = normalizedIntermediateText(thinkingTextFromContent(entry.content));
    const index = out.findIndex((m) => m.id != null && m.id === entry.id);
    if (index >= 0) {
      out[index] = entry;
    } else {
      const dup = entryText
        ? out.findIndex((m) => m.id !== entry.id && m.afterMessageCount === entry.afterMessageCount && normalizedIntermediateText(thinkingTextFromContent(m.content)) === entryText)
        : -1;
      if (dup >= 0) out[dup] = { ...out[dup], ...entry, id: out[dup]!.id, createdAt: Math.min(out[dup]!.createdAt, entry.createdAt) };
      else out.push(entry);
    }
    out.sort((a, b) => a.afterMessageCount - b.afterMessageCount || a.createdAt - b.createdAt);
  }
  return out;
}

/**
 * Fold the tool-activity entries exactly as the legacy `upsertToolActivityMessage`
 * did: merge onto an existing id (`{...existing, ...entry}`), else append; order by
 * `afterMessageCount` then `createdAt`; keep only the most recent 500.
 */
export function foldTool(entries: readonly EventLogEntry[]): EventLogEntry[] {
  let out: EventLogEntry[] = [];
  for (const entry of entries) {
    const index = out.findIndex((m) => m.id != null && m.id === entry.id);
    if (index >= 0) out[index] = { ...out[index], ...entry };
    else out.push(entry);
    out.sort((a, b) => a.afterMessageCount - b.afterMessageCount || a.createdAt - b.createdAt);
    out = out.slice(-500);
  }
  return out;
}

/**
 * Replay a session's overlay entries into the flat `extras` list `mergeTranscript`
 * consumes — the intermediate entries folded first, then the tool entries, matching
 * the legacy `[...loadIntermediateMessages, ...loadToolActivityMessages]` order.
 * Base records are ignored (they are folded separately by `baseReplay`).
 */
export function replayExtras(entries: readonly LogRecord[]): SidecarMessage[] {
  const intermediate: EventLogEntry[] = [];
  const tool: EventLogEntry[] = [];
  for (const entry of entries) {
    if (entry.bivyKind === "intermediate") intermediate.push(entry);
    else if (entry.bivyKind === "tool") tool.push(entry);
  }
  const apps = new Map<string, AppPublicationLogEntry>();
  for (const entry of entries) if (entry.bivyKind === "app-publication") apps.set(entry.id, entry);
  const publications: SidecarMessage[] = [...apps.values()].map((entry) => ({
    role: "assistant", content: [{ type: APP_PUBLICATION_BLOCK, app: entry.app }],
    id: entry.id, afterMessageCount: entry.afterMessageCount, createdAt: entry.createdAt,
  }));
  // Last write wins: a card that updated in place shows its latest state, at its latest position.
  const reviews = new Map<string, AppReviewLogEntry>();
  for (const entry of entries) if (entry.bivyKind === "app-review") { reviews.delete(entry.id); reviews.set(entry.id, entry); }
  const cards: SidecarMessage[] = [...reviews.values()].map((entry) => ({
    role: "assistant", content: [{ type: APP_REVIEW_BLOCK, review: entry.review }],
    id: entry.id, afterMessageCount: entry.afterMessageCount, createdAt: entry.createdAt,
  }));
  // A pin keeps where it was made and shows its latest state.
  const pins = new Map<string, AppPinLogEntry>();
  for (const entry of entries) if (entry.bivyKind === "app-pin") pins.set(entry.id, entry);
  const pinCards: SidecarMessage[] = [...pins.values()].map((entry) => ({
    role: "assistant", content: [{ type: APP_PIN_BLOCK, pin: entry.pin }],
    id: entry.id, afterMessageCount: entry.afterMessageCount, createdAt: entry.createdAt,
  }));
  // A delegation card keeps the place it was created and shows its latest state.
  const delegations = new Map<string, DelegationLogEntry>();
  for (const entry of entries) {
    if (entry.bivyKind !== "delegation") continue;
    const first = delegations.get(entry.id);
    delegations.set(entry.id, first ? { ...first, delegation: entry.delegation } : entry);
  }
  const delegationCards: SidecarMessage[] = [...delegations.values()].map((entry) => ({
    role: "assistant", content: [{ type: DELEGATION_BLOCK, delegation: entry.delegation }],
    id: `delegation-${entry.id}`, afterMessageCount: entry.afterMessageCount, createdAt: entry.createdAt,
  }));
  const notices: SidecarMessage[] = entries.filter((entry): entry is NoticeLogEntry => entry.bivyKind === "notice").map((entry) => ({
    role: "assistant", content: [{ type: NOTICE_BLOCK, notice: entry.notice }],
    id: entry.id, afterMessageCount: entry.afterMessageCount, createdAt: entry.createdAt,
  }));
  return [...foldIntermediate(intermediate), ...foldTool(tool), ...replayOutboundAttachments(entries), ...publications, ...cards, ...pinCards, ...delegationCards, ...notices];
}

/**
 * Fold the outbound (agent-sent) attachment records into time-anchored synthetic
 * assistant messages `mergeTranscript` interleaves into the transcript. Last write
 * wins per id (a re-emitted id updates in place, matching the log's coalescing),
 * preserving first-seen order. Each becomes one `bivy_attachment` block the client
 * renders as a chip/thumbnail.
 */
export function replayOutboundAttachments(entries: readonly LogRecord[]): SidecarMessage[] {
  const byId = new Map<string, OutboundAttachmentLogEntry>();
  for (const entry of entries) {
    if (entry.bivyKind !== "outbound-attachment") continue;
    // set() on an existing key updates the value in place (Map keeps first-seen
    // insertion order), so last write wins while position is stable. Final
    // placement is by time in mergeTranscript regardless.
    byId.set(entry.id, entry);
  }
  return [...byId.values()].map((entry) => ({
    role: "assistant",
    content: [{ type: AGENT_ATTACHMENT_BLOCK, ref: entry.ref, caption: entry.caption, ...(entry.artifact ? { artifact: true } : {}) }],
    afterMessageCount: entry.afterMessageCount,
    createdAt: entry.createdAt,
    id: entry.id,
  }));
}

/**
 * Replay a session's base records into the base transcript: `reset` replaces the
 * working array, non-reset extends it with its tail. The result equals the last
 * full snapshot the server persisted, exactly. Overlay records are ignored.
 */
export function baseReplay(entries: readonly LogRecord[]): RuntimeMessage[] {
  let base: RuntimeMessage[] = [];
  for (const entry of entries) {
    if (entry.bivyKind !== "base") continue;
    if (entry.reset) base = [...entry.messages];
    else base = (entry.keep === undefined ? base : base.slice(0, entry.keep)).concat(entry.messages);
  }
  return base;
}

export interface EventLogIssue {
  sessionId: string;
  operation: "read" | "parse" | "append" | "rewrite";
  message: string;
  at: number;
}

function parseLogDetailed(lines: Iterable<string>, keep: (line: string) => boolean = () => true): { records: LogRecord[]; malformedLines: number; superseded: number } {
  let records: LogRecord[] = [];
  let malformedLines = 0;
  let superseded = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !keep(trimmed)) continue;
    try {
      const value = JSON.parse(trimmed);
      if (!isRecord(value)) { malformedLines += 1; continue; }
      // A full reset replaces every earlier base record (baseReplay discards
      // them), so don't hold old snapshots and their images in memory.
      if (isBase(value) && value.reset) {
        const before = records.length;
        records = records.filter((record) => record.bivyKind !== "base");
        superseded += before - records.length;
      }
      records.push(value);
    } catch {
      malformedLines += 1;
    }
  }
  return { records, malformedLines, superseded };
}

/** A log this large that carries replaced base snapshots is rewritten without
 *  them when it's next read. */
const COMPACT_LOG_BYTES = 32 * 1024 * 1024;

/** A file's lines, read in chunks: a log can outgrow the longest string V8
 *  allows (~512 MB), which made the whole session unreadable. */
function* fileLines(file: string): Generator<string> {
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
    let partial: Buffer[] = [];
    for (let n = fs.readSync(fd, chunk); n > 0; n = fs.readSync(fd, chunk)) {
      let start = 0;
      for (let nl = chunk.indexOf(10, start); nl !== -1 && nl < n; nl = chunk.indexOf(10, start)) {
        yield Buffer.concat([...partial, chunk.subarray(start, nl)]).toString("utf8");
        partial = [];
        start = nl + 1;
      }
      if (start < n) partial.push(Buffer.from(chunk.subarray(start, n)));
    }
    if (partial.length) yield Buffer.concat(partial).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Parse a JSONL log body into valid records. Callers that need corruption
 * diagnostics use EventLog.load, which reports malformed lines via onIssue. */
export function parseLog(body: string): LogRecord[] {
  return parseLogDetailed(body.split("\n")).records;
}

/**
 * Append-only, coalesced, throttled JSONL log store — the write+read companion to
 * the legacy `SidecarStore`, but appending lines instead of rewriting the whole
 * file. In-memory state keeps reads cheap; disk writes coalesce to at most one per
 * `throttleMs` per session (a burst of same-id deltas within a window collapses to
 * one appended line). Durability at boundaries is explicit `flush()` (turn-end,
 * close, delete, shutdown), mirroring `SidecarStore`.
 *
 * The in-memory copy of flushed records is an LRU capped at `maxCachedBytes`
 * (measured as log-file size): an evicted session simply re-reads its file on next
 * use, so memory tracks the sessions in use, not the node's whole history.
 */
export class EventLog {
  private disk = new Map<string, LogRecord[]>();
  private diskBytes = new Map<string, number>();
  private cachedBytes = 0;
  private pending = new Map<string, Map<string, LogRecord>>();
  private timers = new Map<string, NodeJS.Timeout>();
  private lastFlush = new Map<string, number>();
  private counters = new Map<string, number>();
  // Per-message JSON of the base snapshot the log currently represents, so the next
  // snapshot can be diffed (prefix-compared) into a bounded delta. Seeded from disk
  // on first use of a session after a restart.
  private baseKeys = new Map<string, string[]>();
  private lastIssue?: EventLogIssue;

  constructor(
    private dir: string,
    private pathFor: (id: string) => string,
    private redact: (text: string) => string = (t) => t,
    private throttleMs = 500,
    private onIssue: (issue: EventLogIssue) => void = (issue) => console.error(`[event-log] ${issue.operation} failed for ${issue.sessionId}: ${issue.message}`),
    private maxCachedBytes = 64 * 1024 * 1024,
  ) {}

  private report(id: string, operation: EventLogIssue["operation"], error: unknown): void {
    const issue: EventLogIssue = {
      sessionId: id,
      operation,
      message: error instanceof Error ? error.message : String(error),
      at: Date.now(),
    };
    this.lastIssue = issue;
    this.onIssue(issue);
  }

  health(): { ok: boolean; lastIssue?: EventLogIssue; pendingSessions: number } {
    return { ok: !this.lastIssue, ...(this.lastIssue ? { lastIssue: { ...this.lastIssue } } : {}), pendingSessions: this.pending.size };
  }

  diskUsage(): { files: number; bytes: number } {
    if (!fs.existsSync(this.dir)) return { files: 0, bytes: 0 };
    let files = 0;
    let bytes = 0;
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try {
            files += 1;
            bytes += fs.statSync(full).size;
          } catch { /* raced cleanup */ }
        }
      }
    };
    try { walk(this.dir); } catch (error) { this.report("*", "read", error); }
    return { files, bytes };
  }

  /** Read + parse a session's log file (lines passing `keep`), reporting problems. */
  private readLog(id: string, keep?: (line: string) => boolean): { records: LogRecord[]; bytes: number } {
    try {
      const file = this.pathFor(id);
      const bytes = fs.statSync(file).size;
      const parsed = parseLogDetailed(fileLines(file), keep);
      if (parsed.malformedLines > 0) this.report(id, "parse", new Error(`${parsed.malformedLines} malformed record(s); valid history was recovered`));
      if (!keep && parsed.superseded > 0 && bytes > COMPACT_LOG_BYTES) return { records: parsed.records, bytes: this.compact(id, parsed.records) ?? bytes };
      return { records: parsed.records, bytes };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") this.report(id, "read", error);
      return { records: [], bytes: 0 };
    }
  }

  /** Rewrite a log without the base snapshots a later reset replaced (logs
   *  written before truncate-and-extend records repeated the whole transcript on
   *  every retry). Atomic; returns the new size, or undefined if it failed. */
  private compact(id: string, records: readonly LogRecord[]): number | undefined {
    const file = this.pathFor(id);
    const tmp = `${file}.compact-${process.pid}`;
    try {
      const fd = fs.openSync(tmp, "w");
      let bytes = 0;
      try {
        for (const record of records) bytes += fs.writeSync(fd, `${JSON.stringify(record)}\n`);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, file);
      return bytes;
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      this.report(id, "rewrite", error);
      return undefined;
    }
  }

  private load(id: string): LogRecord[] {
    const cached = this.disk.get(id);
    if (cached) {
      // Re-insert to mark most-recently-used (Map iterates in insertion order).
      this.disk.delete(id);
      this.disk.set(id, cached);
      return cached;
    }
    const { records, bytes } = this.readLog(id);
    this.cache(id, records, bytes);
    return records;
  }

  /** Store a session's flushed records, then evict least-recently-used others past the cap. */
  private cache(id: string, records: LogRecord[], bytes: number): void {
    this.uncache(id);
    this.disk.set(id, records);
    this.diskBytes.set(id, bytes);
    this.cachedBytes += bytes;
    for (const oldest of this.disk.keys()) {
      if (this.cachedBytes <= this.maxCachedBytes || oldest === id) break;
      this.uncache(oldest);
    }
  }

  private uncache(id: string): void {
    this.cachedBytes -= this.diskBytes.get(id) ?? 0;
    this.diskBytes.delete(id);
    this.disk.delete(id);
  }

  /**
   * The session's records of the given kinds, read WITHOUT caching the log. For
   * whole-store sweeps (attachment GC) that visit every session, where `load` would
   * pin every log in memory. Uses the cached copy when there is one, and always
   * includes pending records so unflushed writes are never missed. Off the cache only
   * candidate lines are parsed: those naming a wanted kind, plus torn lines (not
   * ending in `}`) so a truncated write is still reported and callers can fail closed.
   */
  scan(id: string, kinds: readonly LogRecord["bivyKind"][]): LogRecord[] {
    const wanted = new Set<string>(kinds);
    const markers = kinds.map((kind) => `"bivyKind":${JSON.stringify(kind)}`);
    const flushed = this.disk.get(id) ?? this.readLog(id, (line) => !line.endsWith("}") || markers.some((m) => line.includes(m))).records;
    const pending = this.pending.get(id)?.values() ?? [];
    return [...flushed, ...pending].filter((record) => wanted.has(record.bivyKind));
  }

  /** Allocate a unique synthetic coalescing key (for id-less records). */
  private syntheticKey(id: string): string {
    const next = (this.counters.get(id) ?? 0) + 1;
    this.counters.set(id, next);
    return `#${next}`;
  }

  /** Queue a fully-formed record into the pending batch and schedule a flush. */
  private enqueue(id: string, key: string, record: LogRecord): void {
    let batch = this.pending.get(id);
    if (!batch) { batch = new Map(); this.pending.set(id, batch); }
    // Same key within a flush window coalesces to one line (streaming deltas of one
    // logical entry). Id-less records get a unique synthetic key so they never merge.
    batch.set(key, record);
    if (this.timers.has(id)) return; // a trailing flush is already scheduled
    const elapsed = Date.now() - (this.lastFlush.get(id) ?? 0);
    if (elapsed >= this.throttleMs) this.flush(id);
    else this.timers.set(id, setTimeout(() => { this.timers.delete(id); this.flush(id); }, this.throttleMs - elapsed));
  }

  /** Coalesce an overlay entry into the pending batch and schedule a flush. */
  append(id: string, entry: EventLogEntry): void {
    this.load(id);
    // Snapshot the entry: the server reuses one live object for a streaming reasoning
    // block, reassigning `.content` per delta. A shallow copy captures the state at
    // append time so the pending/on-disk record can't change under us.
    this.enqueue(id, entry.id ?? this.syntheticKey(id), { ...entry });
  }

  /**
   * Record the runtime's current base transcript snapshot as a bounded delta. The
   * snapshot is diffed against the base the log already represents: a prefix-extend
   * appends only the new tail (`reset:false`), anything else appends a full replace
   * (`reset:true`). A no-op (identical snapshot) appends nothing. The stored messages
   * are a deep JSON copy, so a later in-place mutation of the runtime's objects can't
   * change what was recorded.
   */
  appendBaseSnapshot(id: string, messages: readonly RuntimeMessage[]): void {
    this.load(id);
    let prevKeys = this.baseKeys.get(id);
    if (!prevKeys) {
      prevKeys = baseReplay(this.entries(id)).map((m) => JSON.stringify(m));
      this.baseKeys.set(id, prevKeys);
    }
    const nextKeys = messages.map((m) => JSON.stringify(m));
    // Identical snapshot → nothing to record.
    if (nextKeys.length === prevKeys.length && prevKeys.every((k, i) => k === nextKeys[i])) return;
    // Record only what follows the prefix both snapshots share: a plain extend, or
    // a truncate-and-extend (`keep`) when a later message changed — a retried turn
    // replacing its trailing error rewrote the whole transcript, images and all,
    // on every retry. A changed first message (compaction) or the first snapshot
    // appends a full reset. Rebuild the recorded messages from the serialized form:
    // a free deep copy that also matches exactly what will land on disk.
    let shared = 0;
    while (shared < prevKeys.length && shared < nextKeys.length && prevKeys[shared] === nextKeys[shared]) shared++;
    const tail = nextKeys.slice(shared).map((s) => JSON.parse(s) as RuntimeMessage);
    const record: BaseLogEntry = shared === 0
      ? { bivyKind: "base", reset: true, createdAt: Date.now(), messages: tail }
      : { bivyKind: "base", reset: false, createdAt: Date.now(), messages: tail, ...(shared < prevKeys.length ? { keep: shared } : {}) };
    this.baseKeys.set(id, nextKeys);
    this.enqueue(id, this.syntheticKey(id), record);
  }

  /**
   * Record the attachment references a user sent with a prompt, keyed by the
   * prompt's persisted text. Id-less (synthetic key) so successive prompts never
   * coalesce. A no-op when there are no refs.
   */
  appendAttachments(id: string, text: string, refs: readonly AttachmentRef[]): void {
    if (!text || !refs.length) return;
    this.load(id);
    const record: AttachmentLogEntry = { bivyKind: "attachment", createdAt: Date.now(), text, refs: refs.map((r) => ({ ...r })) };
    this.enqueue(id, this.syntheticKey(id), record);
  }

  /** Replay the attachment records (disk + pending) into a text→refs list. */
  readAttachments(id: string): Array<[string, AttachmentRef[]]> {
    return replayAttachments(this.entries(id));
  }

  /**
   * Record an agent-sent (outbound) attachment, anchored at the current base
   * length so history replay interleaves it where it was emitted. Coalesces on
   * the transcript-entry id so a re-emit of the same attachment updates in place.
   */
  appendAppPublication(id: string, entry: { id: string; afterMessageCount: number; app: AppReference }): void {
    this.load(id);
    this.enqueue(id, `app:${entry.id}`, { ...entry, app: { ...entry.app }, bivyKind: "app-publication", createdAt: Date.now() });
  }

  /** `createdAt`/`afterMessageCount` place the card; an expired card keeps its original place. */
  /** Record a delegation card's latest state; replay keeps its first position. */
  appendDelegation(id: string, entry: { afterMessageCount: number; delegation: DelegationCard }): void {
    this.load(id);
    this.enqueue(id, this.syntheticKey(id), { bivyKind: "delegation", createdAt: Date.now(), afterMessageCount: entry.afterMessageCount, id: entry.delegation.id, delegation: structuredClone(entry.delegation) });
  }

  /** The delegation cards this session holds, latest state each. */
  delegations(id: string): DelegationCard[] {
    const byId = new Map<string, DelegationCard>();
    for (const entry of this.entries(id)) if (entry.bivyKind === "delegation") byId.set(entry.id, entry.delegation);
    return [...byId.values()];
  }

  appendAppReview(id: string, entry: { afterMessageCount: number; createdAt?: number; review: AppReview }): void {
    this.load(id);
    this.enqueue(id, `review:${entry.review.id}`, { bivyKind: "app-review", createdAt: entry.createdAt ?? Date.now(), afterMessageCount: entry.afterMessageCount, id: entry.review.id, review: structuredClone(entry.review) });
  }

  appendAppPin(id: string, entry: { afterMessageCount: number; createdAt?: number; pin: AppPin }): void {
    this.load(id);
    this.enqueue(id, `pin:${entry.pin.id}`, { bivyKind: "app-pin", createdAt: entry.createdAt ?? Date.now(), afterMessageCount: entry.afterMessageCount, id: entry.pin.id, pin: structuredClone(entry.pin) });
  }

  appendNotice(id: string, entry: { afterMessageCount: number; notice: AgentNotice }): void {
    this.load(id);
    this.enqueue(id, `notice:${entry.notice.id}`, { bivyKind: "notice", createdAt: Date.now(), afterMessageCount: entry.afterMessageCount, id: entry.notice.id, notice: { ...entry.notice } });
  }

  appendOutboundAttachment(id: string, entry: { afterMessageCount: number; id: string; ref: AttachmentRef; caption?: string; artifact?: boolean }): void {
    this.load(id);
    const record: OutboundAttachmentLogEntry = {
      bivyKind: "outbound-attachment",
      createdAt: Date.now(),
      afterMessageCount: entry.afterMessageCount,
      id: entry.id,
      ref: { ...entry.ref },
      ...(entry.caption ? { caption: entry.caption } : {}),
      ...(entry.artifact ? { artifact: true } : {}),
    };
    this.enqueue(id, `oa:${entry.id}`, record);
  }

  /**
   * Record the durable ref for a fetched inline (remote markdown) image,
   * keyed by its source URL. Coalesces on the URL so a re-resolve (retry after
   * a transient failure) updates in place rather than appending a duplicate line.
   */
  appendInlineImage(id: string, entry: { url: string; ref: AttachmentRef }): void {
    if (!entry.url) return;
    this.load(id);
    const record: InlineImageLogEntry = { bivyKind: "inline-image", createdAt: Date.now(), url: entry.url, ref: { ...entry.ref } };
    this.enqueue(id, `ii:${entry.url}`, record);
  }

  /** Replay the inline-image records (disk + pending) into a url→ref list. */
  readInlineImages(id: string): Array<[string, AttachmentRef]> {
    return replayInlineImages(this.entries(id));
  }

  /** Replay the overlay entries (disk + pending) into the flat `extras` list. */
  read(id: string): SidecarMessage[] {
    return replayExtras(this.entries(id));
  }

  /** Replay the base records (disk + pending) into the base transcript. */
  readBase(id: string): RuntimeMessage[] {
    return baseReplay(this.entries(id));
  }

  /**
   * The full derived conversation: overlay detail merged into the base transcript.
   * The base is the UNION of the runtime's live transcript and the base persisted
   * in the log — never one at the other's expense. A live session's runtime
   * transcript extends the log (both are the same conversation, the runtime one
   * message newer), so the union is just the runtime's. But a runtime that resumes
   * via a blank reconnect (e.g. opencode through the ACP shim: session/load
   * returns no message history) reports only the turns that ran AFTER the resume —
   * a truncation of the same conversation, not the whole story. Preferring the
   * runtime base there would mask every prior turn from every history read, so the
   * union keeps the log's fuller copy while still surfacing whatever the runtime
   * alone knows. This is the single read path — it absorbs the former
   * `mergeConversation` helper.
   */
  deriveHistory(id: string, runtimeBase?: readonly RuntimeMessage[]): RuntimeMessage[] {
    return mergeTranscript(this.deriveBase(id, runtimeBase), this.read(id));
  }

  /** The conversation itself (runtime transcript over the logged base), without
   *  the display overlays — what a fork carries to another agent. */
  deriveBase(id: string, runtimeBase?: readonly RuntimeMessage[]): RuntimeMessage[] {
    const logged = this.readBase(id);
    const base = runtimeBase && runtimeBase.length ? mergeBases(logged, runtimeBase) : logged;
    const display = this.entries(id).find(isForkDisplay);
    if (!display) return base;
    const replayed = (m: RuntimeMessage) => {
      const ts = (m as { timestamp?: unknown }).timestamp;
      return typeof ts === "number" && ts <= display.forkedAt;
    };
    return [...display.messages, ...base.filter((m) => !replayed(m))];
  }

  /** Record a fork's source transcript for display (see ForkDisplayLogEntry). */
  appendForkDisplay(id: string, messages: readonly RuntimeMessage[], forkedAt: number): void {
    if (!messages.length) return;
    this.load(id);
    const record: ForkDisplayLogEntry = { bivyKind: "fork-display", createdAt: Date.now(), forkedAt, messages: JSON.parse(JSON.stringify(messages)) as RuntimeMessage[] };
    this.enqueue(id, this.syntheticKey(id), record);
  }

  /** Full ordered record list (already-flushed followed by pending). */
  entries(id: string): LogRecord[] {
    const disk = this.load(id);
    const batch = this.pending.get(id);
    return batch && batch.size ? [...disk, ...batch.values()] : disk;
  }

  /** Whether this session has any overlay entries (in memory or on disk). */
  hasEntries(id: string): boolean {
    return this.entries(id).some((e) => e.bivyKind === "intermediate" || e.bivyKind === "tool");
  }

  /** Whether this session has any base record (in memory or on disk). */
  hasBase(id: string): boolean {
    return this.entries(id).some((e) => e.bivyKind === "base");
  }

  flush(id: string): void {
    const timer = this.timers.get(id);
    if (timer) { clearTimeout(timer); this.timers.delete(id); }
    const batch = this.pending.get(id);
    if (!batch || !batch.size) return;
    const lines = [...batch.values()];
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const body = this.redact(lines.map((e) => JSON.stringify(e)).join("\n") + "\n");
      fs.appendFileSync(this.pathFor(id), body);
      // Extend the cached copy only if it is still cached: an evicted session re-reads
      // the file (which now holds these lines) on next use, so loading here would
      // double-count them.
      const cached = this.disk.get(id);
      if (cached) {
        cached.push(...lines);
        this.cache(id, cached, (this.diskBytes.get(id) ?? 0) + body.length);
      }
      batch.clear();
      this.lastFlush.set(id, Date.now());
    } catch (error) {
      // Do not clear the batch: a later explicit/timer flush can retry it.
      this.report(id, "append", error);
    }
  }

  /**
   * Overwrite a session's log with a known-complete set of records. Used by the
   * one-time legacy→log migration to seed the log before it becomes the sole source.
   * Replaces the file and the in-memory state and discards any pending batch, since
   * `entries` is authoritative. The replays re-fold on read, so passing already-folded
   * records is exact and idempotent.
   */
  rewrite(id: string, entries: readonly LogRecord[]): void {
    const copy = entries.map((e) => ({ ...e }));
    const timer = this.timers.get(id);
    if (timer) { clearTimeout(timer); this.timers.delete(id); }
    this.pending.delete(id);
    this.baseKeys.delete(id);
    const body = copy.length ? copy.map((e) => JSON.stringify(e)).join("\n") + "\n" : "";
    this.cache(id, copy, body.length);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.pathFor(id), this.redact(body));
      this.lastFlush.set(id, Date.now());
    } catch (error) {
      this.report(id, "rewrite", error);
    }
  }

  /** Cancel any pending write and forget the session (used when it's deleted). */
  drop(id: string): void {
    const timer = this.timers.get(id);
    if (timer) { clearTimeout(timer); this.timers.delete(id); }
    this.uncache(id);
    this.pending.delete(id);
    this.lastFlush.delete(id);
    this.counters.delete(id);
    this.baseKeys.delete(id);
  }

  flushAll(): void {
    for (const id of this.pending.keys()) this.flush(id);
  }
}
