// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { applyPlanUpdate, formatLocalClock, handoffSeedOf, isOwnStatusLabel, looksLikeAuthFailure, inline, looksLikeModelFailure, planUpdateOf, skillInvocationOf, stripAttachmentPlaceholders, toHtml, type PlanEntry, type PromptAttachment, type TranscriptEntry } from "@bivy/core";
import { Spinner } from "./Spinner.js";
import { AppMessage } from "./AppMessage.js";
import { ReviewCard } from "./ReviewCard.js";
import { PinCard } from "./PinCard.js";
import { NoticeCard } from "./NoticeCard.js";
import { DelegationCard } from "./DelegationCard.js";
import { ToolGroup } from "./ToolGroup.js";
import { TurnWork } from "./TurnWork.js";
import { entryTurnKind, isDiagnosticTool, noteSnippet, rowsBefore, splitTurn, startBefore, turnSpans, turnStartOf, withoutReviewedLaunchers, type TurnItemKind } from "../turnWork.js";
import { PlanCard } from "./PlanCard.js";
import { HandoffSeedLine } from "./HandoffSeedLine.js";
import { MessageAttachments } from "./AttachmentChip.js";
import { ImageGallery } from "./ImageGallery.js";
import { base64ToBlobUrl } from "../attachmentUrl.js";
import { MessageComponent, placementOf } from "./MessageComponent.js";
import { clearMessageJump, pendingJumpIndex } from "../messageJump.js";
import { decorateCodeBlocks, highlightCode } from "../highlight.js";
import { decorateFilePaths, fileRefFromEvent, type FileRef } from "../filePaths.js";
import { renderMermaidDiagrams } from "../mermaid.js";
import { writeClipboard } from "../clipboard.js";
import { quoteForReply, selectedTextWithin } from "../quote.js";
import { withSessionTitles } from "../fileMention.js";
import { getSpeechPreferences, markdownToSpeech, readAloudSupported, speechSynthesisSupported, speechToneInstructions } from "../speech.js";
import { controller } from "../store/useStore.js";
import { captureChatScroll, previousPromptTop, restoredChatScrollTop, type ChatScrollMemory } from "../chatScroll.js";


// Friendly label for an inline notice action button. Falls back to the raw
// command so a newer node advertising an action this client doesn't know still
// renders something tappable.
function actionLabel(action: string): string {
  if (action === "/new") return "New session";
  if (action === "/resume") return "Resume";
  if (action === "fork") return "Fork to another agent";
  if (action === "continue-fresh") return "Continue in a fresh session";
  if (action === "cancel-resume") return "Cancel auto-retry";
  if (action === "fix-auth" || action.startsWith("fix-auth:")) return "Fix sign-in";
  if (action === "retry-auth") return "Refresh and retry";
  if (action === "choose-model") return "Choose another model";
  if (action.startsWith("connect-provider:")) return "Connect a provider";
  if (action.startsWith("retry-at-reset:")) return `Retry automatically at ${formatLocalClock(action.slice("retry-at-reset:".length)) ?? "reset"}`;
  return `Run ${action}`;
}

/** Inline buttons for the actions a notice/error suggests. The first is the
 *  primary suggestion; any others are secondary alternatives. */
function EntryActions({ actions, onAction, size }: { actions?: string[]; onAction?: (action: string) => void; size?: "sm" }) {
  if (!actions?.length || !onAction) return null;
  return (
    <div className="entry-actions">
      {actions.map((action, i) => (
        <button key={action} type="button" className={["btn", size, i === 0 ? "primary" : ""].filter(Boolean).join(" ")} onClick={() => onAction(action)}>
          {actionLabel(action)}
        </button>
      ))}
    </div>
  );
}

/** Clipboard glyph (two overlapping sheets) — the resting state of a copy
 *  affordance. Shared look with the per-code-block button (see decorateCodeBlocks
 *  in highlight.ts), so "copy" reads the same everywhere. */
function CopyGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

/** Checkmark shown briefly after a successful copy. */
function CheckGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

/**
 * Icon-only copy affordance for an assistant reply — copies the raw markdown
 * (not the rendered HTML) so pasting elsewhere keeps formatting like code
 * fences and lists intact. Hover-revealed on the row (see `.assistant-row` in
 * styles.css), always faintly visible on touch devices where hover doesn't
 * apply. Swaps to a checkmark for a moment on success.
 */
function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const onClick = useCallback(() => {
    void writeClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  }, [text]);
  return (
    <button
      type="button"
      className={`msg-copy-btn${copied ? " copied" : ""}`}
      onClick={onClick}
      title={copied ? "Copied" : "Copy message"}
      aria-label="Copy message"
    >
      {copied ? <CheckGlyph /> : <CopyGlyph />}
    </button>
  );
}

/** Quote glyph, stroked like CopyGlyph. */
function QuoteGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 6h16" />
      <path d="M9 12h11" />
      <path d="M9 18h11" />
      <path d="M4 11v8" />
    </svg>
  );
}

/** Quote this reply into the composer: the part selected inside it, or the
 *  whole reply. The selection is read on press, before a tap can clear it. */
function QuoteButton({ text, bodyRef }: { text: string; bodyRef: { current: HTMLElement | null } }) {
  const selected = useRef("");
  const capture = useCallback(() => {
    selected.current = selectedTextWithin(bodyRef.current, window.getSelection());
  }, [bodyRef]);
  const onClick = useCallback(() => {
    const quote = quoteForReply(selected.current || selectedTextWithin(bodyRef.current, window.getSelection()) || text);
    selected.current = "";
    if (quote) controller.prefillComposer(quote);
  }, [bodyRef, text]);
  return (
    <button
      type="button"
      className="msg-copy-btn"
      onPointerDown={capture}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      title="Quote in your reply (the selected part, or all of it)"
      aria-label="Quote in your reply"
    >
      <QuoteGlyph />
    </button>
  );
}

/** Speaker glyph (cone + sound waves) — the resting state of the read-aloud
 *  affordance, styled to match CopyGlyph (stroked line-art, size 15). */
function SpeakGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
    </svg>
  );
}

/** Stop glyph shown while a reply is being read aloud — tap to stop early. */
function StopGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="6" y="6" width="12" height="12" rx="1.5" />
    </svg>
  );
}

/** The one active reader across all message rows (browser or cloud audio). */
let stopActiveReader: (() => void) | null = null;

/** Icon-only read-aloud affordance for a final assistant reply. */
function SpeakButton({ text }: { text: string }) {
  const [speaking, setSpeaking] = useState(false);
  const utterRef = useRef<SpeechSynthesisUtterance | null>(null);
  const audioRef = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const generationRef = useRef(0);

  const stop = useCallback(() => {
    generationRef.current += 1; // invalidate an in-flight OpenAI request
    const utter = utterRef.current;
    if (utter) { utter.onend = null; utter.onerror = null; utterRef.current = null; }
    window.speechSynthesis.cancel();
    const cloud = audioRef.current;
    if (cloud) { cloud.audio.pause(); URL.revokeObjectURL(cloud.url); audioRef.current = null; }
    setSpeaking(false);
    if (stopActiveReader === stop) stopActiveReader = null;
  }, []);

  useEffect(() => stop, [stop]);

  const onClick = useCallback(async () => {
    if (speaking) { stop(); return; }
    const spoken = markdownToSpeech(text);
    if (!spoken) return;
    stopActiveReader?.();
    stopActiveReader = stop;
    setSpeaking(true);
    const prefs = getSpeechPreferences();

    if (prefs.reader === "openai") {
      const generation = ++generationRef.current;
      try {
        const result = await controller.synthesize(spoken, prefs.openaiVoice, speechToneInstructions(prefs.tone));
        if (generationRef.current !== generation) return;
        const url = base64ToBlobUrl(result.audio, result.mimeType);
        if (!url) throw new Error("The generated speech audio was invalid.");
        const audio = new Audio(url);
        audioRef.current = { audio, url };
        audio.onended = stop;
        audio.onerror = () => { controller.store.setError("Could not play the generated speech."); stop(); };
        await audio.play();
      } catch (error) {
        if (generationRef.current === generation) {
          controller.store.setError(error instanceof Error ? error.message : String(error));
          stop();
        }
      }
      return;
    }

    if (!speechSynthesisSupported()) {
      controller.store.setError("Browser speech is not supported on this device. Choose OpenAI under Settings → Voice.");
      stop();
      return;
    }
    const synth = window.speechSynthesis;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(spoken);
    utter.rate = prefs.rate;
    if (prefs.browserVoice) {
      utter.voice = synth.getVoices().find((voice) => voice.voiceURI === prefs.browserVoice || voice.name === prefs.browserVoice) ?? null;
    }
    const done = () => { if (utterRef.current === utter) stop(); };
    utter.onend = done;
    utter.onerror = done;
    utterRef.current = utter;
    synth.speak(utter);
  }, [speaking, stop, text]);

  return (
    <button
      type="button"
      className={`msg-speak-btn${speaking ? " speaking" : ""}`}
      onClick={onClick}
      title={speaking ? "Stop" : "Read aloud"}
      aria-label={speaking ? "Stop reading" : "Read message aloud"}
    >
      {speaking ? <StopGlyph /> : <SpeakGlyph />}
    </button>
  );
}

// Memoized so a streaming token that produces a new transcript array only
// re-renders the entries whose object identity actually changed. The store
// preserves references for untouched entries (map/spread keep them), so with a
// stable `entry` prop React skips the thousands of unchanged rows in a long
// session — the single biggest win for long-conversation rendering.
const EntryView = memo(function EntryView({
  entry,
  onAction,
  authAction,
  sessionId,
  onOpenFile,
}: {
  entry: TranscriptEntry;
  onAction?: (action: string) => void;
  /** Open a file the agent named in this session's Files viewer. Without it,
   *  paths stay plain inline code. */
  onOpenFile?: (ref: FileRef) => void;
  /** The session this transcript belongs to, for a component that has to ask
   *  the machine about something (an inline app preview). */
  sessionId?: string | null;
  /** What to offer when an error turns out to be a credential problem the entry
   *  itself couldn't name — see ChatView's prop of the same name. */
  authAction?: string;
}) {
  // Assistant prose is markdown. The store no longer renders it for the whole
  // transcript up front (that eager pass over every message is what made opening
  // a long session slow and blocking) — history entries arrive as plain `text`,
  // so we render markdown here. Because only the mounted window ever calls this,
  // the cost scales with what's on screen, not with the conversation length.
  // A finished assistant entry carries pre-rendered `html`; otherwise we render
  // its markdown here. A *streaming* assistant entry is shown as plain text and
  // is skipped entirely — running the markdown pass on every coalesced update is
  // the O(n²) churn the store avoids by not pre-rendering it (see previewPendingProse).
  // Hooks must run unconditionally, so this sits above the role branches; the
  // ternary keeps the (unused) markdown pass off streaming and non-assistant roles.
  const html = useMemo(
    () => (entry.role === "assistant" && !entry.streaming ? entry.html ?? toHtml(entry.text) : ""),
    [entry.role, entry.streaming, entry.html, entry.text],
  );
  // Syntax-highlight fenced code blocks once the assistant HTML is in the DOM,
  // and hydrate any markdown image this entry now has a resolved ref for —
  // remote or workspace-relative, both keyed by the reference the markdown wrote
  // (see TranscriptEntry.imageRefs / packages/core/src/markdown.ts). Re-runs
  // as streaming replaces the markup, AND when imageRefs grows live (a node
  // "inlineImage" event patches a new ref onto this entry with no text/html
  // change — see store.ts) so a just-resolved image hydrates without a reload.
  // All three helpers are idempotent against re-running on already-processed
  // DOM, so bundling them in one effect is safe either way.
  const bodyRef = useRef<HTMLDivElement>(null);
  // Blob URLs for this entry's inline images, by content hash. They belong to
  // the entry, not to one run of the effect below: imageRefs grows one ref at a
  // time, and a re-run that cancelled the previous run's fetch or revoked its
  // URL left the earlier image a blank box for good.
  const inlineBlobs = useRef(new Map<string, Promise<string | null>>());
  useEffect(() => {
    const blobs = inlineBlobs.current;
    return () => {
      blobs.forEach((pending) => void pending.then((url) => url && URL.revokeObjectURL(url)));
      blobs.clear();
    };
  }, []);
  useEffect(() => {
    if (entry.role !== "assistant") return;
    renderMermaidDiagrams(bodyRef.current);
    highlightCode(bodyRef.current);
    decorateCodeBlocks(bodyRef.current);
    if (onOpenFile) decorateFilePaths(bodyRef.current);
    const container = bodyRef.current;
    if (!container || !entry.imageRefs) return;
    const blobs = inlineBlobs.current;
    container.querySelectorAll<HTMLImageElement>("img.md-image[data-md-ref]").forEach((img) => {
      const ref = entry.imageRefs?.[img.dataset.mdRef ?? ""];
      // Not resolved yet — stays a placeholder until it is. A changed hash (the
      // agent overwrote the file) hydrates again.
      if (!ref || img.dataset.hash === ref.hash) return;
      img.dataset.hash = ref.hash;
      let pending = blobs.get(ref.hash);
      if (!pending) {
        pending = controller.fetchAttachment(ref.hash).then((res) => (res ? base64ToBlobUrl(res.data, res.mimeType || ref.mimeType) : null));
        blobs.set(ref.hash, pending);
      }
      void pending.then((url) => {
        if (img.dataset.hash !== ref.hash) return;
        if (!url) {
          // Unreadable for now: let the next run try again.
          blobs.delete(ref.hash);
          delete img.dataset.hash;
          return;
        }
        img.src = url;
        img.tabIndex = 0;
        img.setAttribute("role", "button");
        img.setAttribute("aria-label", `Open image: ${img.alt || ref.name}`);
      });
    });
  }, [entry.role, html, entry.imageRefs, onOpenFile]);
  // A hydrated inline image opens the same fullscreen gallery as an attachment,
  // paging through this message's images.
  const [gallery, setGallery] = useState<{ images: PromptAttachment[]; index: number } | null>(null);
  const openInlineImage = useCallback((event: ReactMouseEvent | ReactKeyboardEvent) => {
    const file = onOpenFile && fileRefFromEvent(event);
    if (file) {
      event.preventDefault();
      onOpenFile(file);
      return;
    }
    if ("key" in event && event.key !== "Enter" && event.key !== " ") return;
    if ("button" in event && (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)) return;
    const target = (event.target as Element).closest?.("img.md-image[src]");
    const container = bodyRef.current;
    if (!target || !container) return;
    const shown = Array.from(container.querySelectorAll<HTMLImageElement>("img.md-image[src]"));
    const images: PromptAttachment[] = [];
    let index = 0;
    for (const img of shown) {
      const ref = entry.imageRefs?.[img.dataset.mdRef ?? ""];
      if (!ref) continue;
      if (img === target) index = images.length;
      images.push({ kind: "image", name: ref.name, size: ref.size, mimeType: ref.mimeType, hash: ref.hash, description: img.alt || undefined });
    }
    if (!images.length) return;
    event.preventDefault();
    setGallery({ images, index });
  }, [entry.imageRefs, onOpenFile]);
  // Components the agent placed in this message (`::view{…}`, a ```bivy fence)
  // render as REAL React, portalled into the empty mount points the markdown
  // left behind — so a file renders as the same AttachmentChip the composer
  // produces instead of a second copy of that markup built as an HTML string.
  //
  // The mount points live inside dangerouslySetInnerHTML content, so they are
  // replaced wholesale whenever `html` changes. Collecting them in an effect
  // keyed on `html` is what keeps the portals pointed at live nodes: on a change
  // React swaps the markup, this re-runs, and the portals re-target. Nodes are
  // kept in state (not a ref) because rendering a portal is a render-time
  // decision.
  const [mounts, setMounts] = useState<HTMLElement[]>([]);
  useEffect(() => {
    if (entry.role !== "assistant" || !bodyRef.current) {
      setMounts((current) => (current.length ? [] : current));
      return;
    }
    const found = Array.from(bodyRef.current.querySelectorAll<HTMLElement>("div.md-component"));
    // Same-length-and-identity means the markup did not actually change; skip
    // the state write so this effect cannot drive a render loop.
    setMounts((current) => (current.length === found.length && current.every((n, i) => n === found[i]) ? current : found));
  }, [entry.role, html]);
  const components = mounts.map((node, i) => createPortal(
    <MessageComponent placement={placementOf(node)} refs={entry.imageRefs} sessionId={sessionId ?? null} streaming={entry.streaming} />,
    node,
    `md-component-${i}`,
  ));
  if (entry.role === "system")
    return (
      <div className="msg system">
        <span className="system-text" dangerouslySetInnerHTML={{ __html: toHtml(entry.text) }} />
        <EntryActions actions={entry.actions} onAction={onAction} size="sm" />
      </div>
    );
  // Reasoning summaries use inline Markdown ("**Planning the layout**"); inline() escapes the text.
  if (entry.role === "thinking")
    return <div className={`msg thinking${entry.streaming ? " streaming" : ""}`} dangerouslySetInnerHTML={{ __html: inline(entry.text) }} />;
  if (entry.role === "error") {
    const [summary = "The agent hit an error", ...detailLines] = entry.text.split("\n");
    const details = detailLines.join("\n").trim();
    // An auth failure the agent reported as plain text ("Failed to authenticate:
    // OAuth session expired…") carries no structured provider, so nothing points
    // the user at the one screen that fixes it. Offer the sign-in route whenever
    // the error reads like a credential problem and the node named no action of
    // its own. Refresh-and-retry sits beside it: the agent normally refreshes an
    // expired sign-in by itself, and a new turn re-reads the credential, so a
    // retry often recovers without signing in again.
    const actions = entry.actions?.length
      ? entry.actions
      : authAction && looksLikeAuthFailure(entry.text)
        ? [authAction, "retry-auth"]
        : looksLikeModelFailure(entry.text) ? ["choose-model"] : undefined;
    return (
      <div className="card transcript-error" data-tone="danger" role="alert">
        <strong>{summary}</strong>
        <EntryActions actions={actions} onAction={onAction} />
        {details && (
          <details className="settings-disclosure">
            <summary className="settings-disclosure-summary">Details</summary>
            <pre className="settings-disclosure-body">{details}</pre>
          </details>
        )}
      </div>
    );
  }
  if (entry.role === "user") {
    const seed = handoffSeedOf(entry.text);
    if (seed) return <HandoffSeedLine seed={seed} text={entry.text} />;
    const hasAttachments = !!entry.attachments && entry.attachments.length > 0;
    // With the attachments shown as thumbnails/chips, the node's appended
    // "[Image attachment: …]" placeholder lines are redundant — strip them so the
    // bubble reads the same as the optimistic one shown at send time (which never
    // had them). Kept verbatim when no attachment was recovered, so the reader
    // still sees that something was attached.
    const sent = hasAttachments ? stripAttachmentPlaceholders(entry.text) : entry.text;
    // A machine skill picked from the `/` menu reaches the agent as a longer
    // "use this skill" prompt; show it as the line the user typed.
    // `@session:<id>` reads as the session's title (a lookup, not a subscription:
    // a later rename shows on the next render).
    const text = withSessionTitles(skillInvocationOf(sent) ?? sent, controller.store.getState().sessionIndex.sessions);
    return (
      <div className="msg user" id={hasAttachments ? `msg-${entry.id}` : undefined} onClick={entry.sentAt ? toggleSentTime : undefined}>
        {hasAttachments && <MessageAttachments attachments={entry.attachments!} />}
        <FoldedPrompt id={entry.id} text={text} />
        {entry.sentAt && <SentTime at={entry.sentAt} />}
      </div>
    );
  }
  if (entry.streaming)
    // Live prose: plain text (whitespace preserved via .streaming-text) so it
    // updates cheaply; it seals into the markdown bubble below at message_end.
    return (
      <div className="assistant-row">
        <div ref={bodyRef} className="msg assistant streaming streaming-text">
          {entry.text}
        </div>
      </div>
    );
  // An agent-sent attachment (image/file) lands as an assistant entry carrying
  // `attachments` (and an optional caption in `text`). Render the chip(s) the same
  // way user uploads render, above any caption bubble. Reuses AttachmentChip, so
  // hash-only refs rehydrate their bytes on demand exactly like inbound ones.
  const hasAttachments = !!entry.attachments && entry.attachments.length > 0;
  const captionOnly = entry.attachments?.length === 1 && entry.attachments[0]?.description === entry.text;
  return (
    <div className="assistant-row" id={hasAttachments || entry.app || entry.review || entry.pin || entry.notice || entry.delegation ? `msg-${entry.id}` : undefined}>
      {entry.app && <AppMessage app={entry.app} />}
      {entry.review && <ReviewCard review={entry.review} />}
      {entry.pin && <PinCard pin={entry.pin} />}
      {entry.notice && <NoticeCard notice={entry.notice} />}
      {entry.delegation && <DelegationCard delegation={entry.delegation} />}
      {hasAttachments && <MessageAttachments attachments={entry.attachments!} />}
      {((entry.text && !captionOnly) || (!hasAttachments && !entry.app && !entry.review && !entry.pin && !entry.notice && !entry.delegation)) && (
        <div ref={bodyRef} className="msg assistant" onClick={openInlineImage} onKeyDown={openInlineImage} dangerouslySetInnerHTML={{ __html: html }} />
      )}
      {components}
      {gallery && <ImageGallery images={gallery.images} index={gallery.index} onClose={() => setGallery(null)} />}
      {entry.text && !captionOnly && (
        <div className="msg-actions">
          <CopyButton text={entry.text} />
          <QuoteButton text={entry.text} bodyRef={bodyRef} />
          {readAloudSupported() && <SpeakButton text={entry.text} />}
          {entry.sentAt && <SentTime at={entry.sentAt} className="msg-actions-time" />}
        </div>
      )}
    </div>
  );
});

type ToolEntry = NonNullable<TranscriptEntry["tool"]>;

type RenderItem =
  | { kind: "entry"; key: string; entry: TranscriptEntry }
  | { kind: "tools"; key: string; tools: ToolEntry[] }
  | { kind: "plan"; key: string; callId: string };

type RenderTurn = { kind: "turn"; key: string; user?: RenderItem; response: RenderItem[] };
type RenderBlock = RenderTurn | { kind: "standalone"; key: string; item: RenderItem };

/**
 * The wire transcript is entry-oriented, but people read it in turns. Group a
 * user prompt with everything that follows until the next prompt so thinking,
 * activity, the answer, and its actions share one visual rhythm. A window can
 * begin mid-turn, hence the response-only first group.
 */
function groupTurns(items: RenderItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  let current: RenderTurn | null = null;
  for (const item of items) {
    const isUser = item.kind === "entry" && item.entry.role === "user";
    if (isUser) {
      current = { kind: "turn", key: `turn-${item.key}`, user: item, response: [] };
      blocks.push(current);
      continue;
    }
    // System notices and errors are session-level events, not agent prose. Keep
    // them in source order and outside the preceding conversation group.
    const standalone = item.kind === "entry" && (item.entry.role === "system" || item.entry.role === "error");
    if (standalone) {
      blocks.push({ kind: "standalone", key: `standalone-${item.key}`, item });
      current = null;
      continue;
    }
    if (!current) {
      current = { kind: "turn", key: `turn-${item.key}`, response: [] };
      blocks.push(current);
    }
    current.response.push(item);
  }
  for (const block of blocks) {
    if (block.kind !== "turn") continue;
    block.response = latestPlanOnly(block.response, block.key);
  }
  return blocks;
}

/** A top-level update to the agent's plan. A sub-agent's plan stays in its work group. */
function isPlanTool(tool: ToolEntry): boolean {
  return tool.detail?.kind === "plan" && !tool.parentToolUseId && planUpdateOf(tool.input) !== undefined;
}

/** The plan after each update, by call id. Folded over the whole transcript
 *  because a merge update (entries by id) builds on an earlier turn's plan. */
function planStates(entries: TranscriptEntry[]): Map<string, PlanEntry[]> {
  const states = new Map<string, PlanEntry[]>();
  let plan: PlanEntry[] = [];
  for (const entry of entries) {
    if (!entry.tool || !isPlanTool(entry.tool)) continue;
    plan = applyPlanUpdate(plan, planUpdateOf(entry.tool.input)!);
    states.set(entry.tool.callId, plan);
  }
  return states;
}

/** A turn shows its plan once, where it was last updated. Work groups that the
 *  dropped earlier updates split apart join back into one. The card is keyed by
 *  turn so it keeps its open/closed state as updates arrive. */
function latestPlanOnly(response: RenderItem[], turnKey: string): RenderItem[] {
  let last = -1;
  response.forEach((item, index) => { if (item.kind === "plan") last = index; });
  if (last < 0) return response;
  const out: RenderItem[] = [];
  response.forEach((item, index) => {
    if (item.kind === "plan" && index !== last) return;
    const previous = out[out.length - 1];
    if (item.kind === "tools" && previous?.kind === "tools") {
      out[out.length - 1] = { ...previous, tools: [...previous.tools, ...item.tools] };
      return;
    }
    out.push(item.kind === "plan" ? { ...item, key: `plan-${turnKey}` } : item);
  });
  return out;
}

/** Keep consecutive tool calls together while preserving their chronological
 * place among interim messages. This lets a live turn reveal meaningful work
 * as it happens instead of moving it above newer prose or hiding it until the
 * final answer arrives. */
function groupEntries(entries: TranscriptEntry[]): RenderItem[] {
  const items: RenderItem[] = [];
  let tools: ToolEntry[] = [];
  let key = "";
  const flush = () => {
    if (tools.length) items.push({ kind: "tools", key, tools });
    tools = [];
  };
  for (const entry of entries) {
    if (entry.tool && isPlanTool(entry.tool)) {
      flush();
      items.push({ kind: "plan", key: `plan-${entry.tool.callId}`, callId: entry.tool.callId });
    } else if (entry.tool) {
      if (!tools.length) key = `tools-${entry.tool.callId || entry.id}`;
      tools.push(entry.tool);
    } else {
      flush();
      items.push({ kind: "entry", key: entry.id, entry });
    }
  }
  flush();
  return items;
}

/** Tool calls and thinking are work; agent output (files, apps, plans, notices)
 *  stays in view; other assistant prose is narration or the answer. */
function turnItemKind(item: RenderItem): TurnItemKind {
  if (item.kind === "tools") return item.tools.every((tool) => isDiagnosticTool(tool)) ? "diagnostic" : "work";
  if (item.kind === "plan") return "output";
  return entryKind(item.entry);
}

function entryKind(entry: TranscriptEntry): TurnItemKind {
  return entryTurnKind(entry, isPlanTool);
}

/** How an entry places in a turn; mirrors groupTurns. */
function entryTurnRole(entry: TranscriptEntry): "prompt" | "notice" | "response" {
  if (entry.role === "user") return "prompt";
  return entry.role === "system" || entry.role === "error" ? "notice" : "response";
}

// Limit the initial mount, not the live transcript. Sliding this window on
// every append removes the passage being read and remounts tool groups (closing
// their inspectors). Keep its start fixed until the reader loads more history
// or switches sessions/views. Both sizes count rows as the reader sees them
// (a turn's whole work line is one), and the window always opens on a turn.
const INITIAL_WINDOW = 20;
const WINDOW_STEP = 40;

export const ChatView = memo(function ChatView({
  entries,
  working,
  workingLabel,
  draftRoute,
  opening,
  sessionKey,
  onAction,
  authAction,
  onOpenFile,
  header,
  footer,
  greeting,
}: {
  entries: TranscriptEntry[];
  working: boolean;
  workingLabel: string;
  /** The URL is the source of truth for whether this is a fresh draft. Only
   *  `/sessions/new` may show the start prompt; `/sessions/:id` always represents
   *  a real session whose empty transcript is still being fetched. */
  draftRoute: boolean;
  /** True while the store is waiting on the first history snapshot for the
   *  active session. Drives the "Fetching transcript…" spinner — must NOT be
   *  inferred from an empty entries array, or a legitimately empty session (or
   *  one whose history never arrives) spins forever. */
  opening?: boolean;
  /** Identity of the open session; used to preserve its window and reading position. */
  sessionKey: string | null;
  /** Run a slash command from an inline notice action button (e.g. "/new"). */
  onAction?: (action: string) => void;
  /** The action that takes the user to the sign-in for this session's agent
   *  ("fix-auth[:provider]"), offered on a credential-shaped error the node
   *  didn't already attach an action to. */
  authAction?: string;
  /** Open a file an agent reply names (`src/x.ts:12`) in the Files viewer. */
  onOpenFile?: (ref: FileRef) => void;
  /** Structured session startup state rendered before transcript entries. */
  header?: ReactNode;
  /** Rendered at the tail of the scroll area so approval/question cards flow
   *  inline with the transcript and scroll with it, rather than sitting in a
   *  pinned region between the chat and the composer. A newly-arrived card grows
   *  the content box, so the auto-follow layout-effect scrolls it into view on
   *  its own when the user is pinned to the bottom — no separate key needed. */
  footer?: ReactNode;
  /** Quiet headline centred on an empty draft (omitted during first-run
   *  onboarding, where the readiness checklist owns that space). */
  greeting?: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const source = useMemo(() => withoutReviewedLaunchers(entries), [entries]);
  const total = source.length;
  const spans = useMemo(() => turnSpans(source, entryTurnRole, entryKind), [source]);
  const scrollMemory = useRef(new Map<string, ChatScrollMemory>());
  const [historyWindow, setHistoryWindow] = useState(() => ({
    sessionKey, initialized: total > 0, start: startBefore(spans, total, INITIAL_WINDOW),
  }));
  // A refreshed/filtered transcript can shrink beneath the fixed cutoff. Keep
  // a tail of messages mounted, and persist the corrected cutoff so subsequent
  // appends cannot hide them again. Ordinary appends leave the window fixed.
  const latestStart = startBefore(spans, total, INITIAL_WINDOW);
  let start = turnStartOf(spans, Math.min(historyWindow.start, latestStart));
  // Reset before committing a different session/view, or its first snapshot.
  // Ordinary appends must not move the start or change mounted group identities.
  if (historyWindow.sessionKey !== sessionKey || (!historyWindow.initialized && total > 0)) {
    const remembered = scrollMemory.current.get(sessionKey ?? "new");
    start = turnStartOf(spans, Math.min(latestStart, remembered ? Math.max(0, total - remembered.limit) : total));
    setHistoryWindow({ sessionKey, initialized: total > 0, start });
  } else if (start !== historyWindow.start || (historyWindow.initialized && total === 0)) {
    setHistoryWindow({ ...historyWindow, initialized: total > 0, start });
  }
  // A message asked for from the Artifacts/Apps pages may sit above the window.
  const jumpIndex = pendingJumpIndex(sessionKey, source);
  if (jumpIndex !== null && jumpIndex < start) {
    start = turnStartOf(spans, jumpIndex);
    setHistoryWindow({ sessionKey, initialized: true, start });
  }
  const limitRef = useRef(total - start);
  useLayoutEffect(() => { limitRef.current = total - start; }, [total, start]);
  // Mirror `pinned` into a ref so the layout-effect and ResizeObserver below —
  // which run outside React's render cycle — can read the current value without
  // being re-subscribed on every scroll tick.
  const pinnedRef = useRef(true);
  const setPinnedState = useCallback((v: boolean) => {
    pinnedRef.current = v;
    setPinned(v);
  }, []);

  // Opening something in the transcript means the reader is reading there: stop
  // following the bottom so it opens downward instead of scrolling the view.
  const stopFollowing = useCallback(() => setPinnedState(false), [setPinnedState]);

  const atBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  const lastScrollTopRef = useRef(0);

  // Snap to the bottom with no animation. Auto-follow must be instant: while a
  // turn streams, every chunk (tool card, working row, an assistant message
  // landing) grows the content, and a smooth scroll would start a fresh animation
  // toward a target that's already moved — the visible jitter, and the "blank gap
  // at the bottom, then a jump" the chat used to show. Instant keeps the newest
  // line glued just above the composer.
  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    lastScrollTopRef.current = el.scrollTop;
  }, []);

  // The explicit "↓ Latest" affordance is a user gesture, so a smooth glide reads
  // as intentional (unlike the streaming auto-follow above).
  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setPinnedState(true);
  }, [setPinnedState]);

  // Back to the start of the prompt being answered, then the one before it:
  // in a long reply, the way back to what was asked.
  const jumpToPrompt = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const base = el.getBoundingClientRect().top - el.scrollTop;
    const tops = [...el.querySelectorAll<HTMLElement>(".msg.user")].map((msg) => msg.getBoundingClientRect().top - base);
    el.scrollTo({ top: previousPromptTop(tops, el.scrollTop), behavior: "smooth" });
  }, []);
  const hasPrompt = useMemo(() => source.some((entry) => entry.role === "user"), [source]);

  // Remember a session's distance from the bottom rather than its absolute
  // scrollTop. If content grows while it is in the background, returning still
  // lands on the same passage. A first visit starts at the latest message.
  useLayoutEffect(() => {
    const remembered = scrollMemory.current.get(sessionKey ?? "new");
    setPinnedState(remembered?.pinned ?? true);
    const restore = () => {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = restoredChatScrollTop(el, remembered);
      lastScrollTopRef.current = el.scrollTop;
    };
    restore();
    const frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  }, [sessionKey, setPinnedState]);

  // Land on that message once it is mounted. Scheduled after the scroll
  // restore above, so it wins when the history was already cached.
  useLayoutEffect(() => {
    const index = pendingJumpIndex(sessionKey, source);
    if (index === null || index < start) return;
    const id = `msg-${source[index]!.id}`;
    clearMessageJump();
    setPinnedState(false);
    requestAnimationFrame(() => {
      const el = document.getElementById(id);
      if (!el) return;
      el.scrollIntoView({ block: "center" });
      el.classList.add("is-jump-target");
      setTimeout(() => el.classList.remove("is-jump-target"), 2400);
    });
  }, [sessionKey, source, start, setPinnedState]);

  const rememberScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const prevTop = lastScrollTopRef.current;
    const top = el.scrollTop;
    lastScrollTopRef.current = top;
    const isPinned = atBottom();
    // While following the bottom, a scroll event where scrollTop did not move
    // upward comes from layout growth (code headers, images, web fonts),
    // container shrink (RunPill/composer/keyboard), or smooth-scrolling down to
    // latest — never from the user scrolling up. Ignore it so we stay pinned
    // instead of saving a stale mid-chat offset into scrollMemory.
    if (pinnedRef.current && !isPinned && top >= prevTop) return;
    setPinnedState(isPinned);
    scrollMemory.current.set(
      sessionKey ?? "new",
      captureChatScroll(el, isPinned, limitRef.current),
    );
  }, [atBottom, sessionKey, setPinnedState]);

  const showEarlier = useCallback(() => {
    setHistoryWindow((current) => ({ ...current, start: startBefore(spans, Math.min(current.start, start), WINDOW_STEP) }));
  }, [spans, start]);

  // Keep the view pinned to the newest line as content grows — streamed tool
  // cards, the working row, an assistant reply landing, an inline approval card.
  // This runs after every commit that can change transcript height (not on
  // unrelated re-renders while scrolled), so growth never flashes a gap at the
  // bottom or forces synchronous reflows when the user is reading history.
  useLayoutEffect(() => {
    if (pinnedRef.current) pinToBottom();
  }, [entries, working, workingLabel, header, footer, start, pinToBottom]);

  // Async layout that arrives without a React render — images decoding, code
  // block headers, web fonts settling, OR the viewport shrinking when the
  // composer / RunPill / mobile keyboard grows — changes the bottom offset
  // after the layout effect ran. Observe both content and scroller, batching
  // bursts (e.g. decorating 20 code blocks on open) to at most one pin per frame.
  useEffect(() => {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if ((!content && !scroller) || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (!pinnedRef.current || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (pinnedRef.current) pinToBottom();
      });
    });
    if (content) ro.observe(content);
    if (scroller) ro.observe(scroller);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [pinToBottom]);

  const plans = useMemo(() => planStates(source), [source]);
  const visible = useMemo(() => (start > 0 ? source.slice(start) : source), [source, start]);
  const items = useMemo(() => groupEntries(visible), [visible]);
  const blocks = useMemo(() => groupTurns(items), [items]);
  const tail = visible.at(-1);
  // Prose, streaming output, or a tool cluster already communicates progress;
  // reserve the generic dots for the gap before the agent emits anything — or
  // for a status nothing else shows (a retry, a wait on the user's hook).
  const tailShowsProgress = Boolean(tail?.role === "assistant" || tail?.tool) && !isOwnStatusLabel(workingLabel);

  const lastTurn = blocks.findLast((block) => block.kind === "turn");
  // One work line per turn between the prompt and the answer (see TurnWork).
  const renderResponse = (response: RenderItem[], live: boolean) => {
    const { work, outputs, answer } = splitTurn(response, turnItemKind);
    if (!work.length) return response.map(renderItem);
    // When a turn's work is a single tool batch with no interim prose or plan,
    // render ToolGroup directly so one tap opens the activity sheet instead of
    // expanding to reveal an identical nested summary button.
    if (work.length === 1 && work[0]!.kind === "tools") {
      return [
        <ToolGroup key={work[0]!.key} tools={work[0]!.tools} active={live && answer.length === 0} />,
        ...outputs.map(renderItem),
        ...answer.map(renderItem),
      ];
    }
    const tools = work.flatMap((item) => item.kind === "tools" ? item.tools : []);
    const notes = work.filter((item) => item.kind === "entry" && item.entry.role === "assistant");
    const lastNote = notes.at(-1);
    const running = tools.some((tool) => tool.status === "running") || (live && answer.length === 0);
    return [
      <TurnWork
        key={`work-${work[0]!.key}`}
        tools={tools}
        notes={notes.length}
        note={lastNote?.kind === "entry" ? noteSnippet(lastNote.entry.text || "") : undefined}
        running={running}
        onExpand={stopFollowing}
      >
        {work.map(renderItem)}
      </TurnWork>,
      ...outputs.map(renderItem),
      ...answer.map(renderItem),
    ];
  };

  const renderItem = (it: RenderItem) => it.kind === "tools"
    ? <ToolGroup key={it.key} tools={it.tools} />
    : it.kind === "plan"
      ? plans.get(it.callId)?.length ? <PlanCard key={it.key} plan={plans.get(it.callId)!} /> : null
      : <EntryView key={it.key} entry={it.entry} onAction={onAction} authAction={authAction} sessionId={sessionKey} onOpenFile={onOpenFile} />;

  return (
    <div className="chat-wrap">
      <div className="chat" ref={scrollRef} onScroll={rememberScroll}>
        <div className="chat-inner" ref={contentRef}>
          {header}
          {total === 0 && !header && !draftRoute && opening && (
            <div className="chat-loading" role="status" aria-live="polite">
              <Spinner size="lg" />
              <p>Fetching transcript…</p>
            </div>
          )}
          {total === 0 && !header && draftRoute && greeting && (
            <div className="chat-greeting"><h2>{greeting}</h2></div>
          )}
          {total === 0 && !header && !draftRoute && !opening && (
            <div className="chat-empty">
              <p className="chat-empty-title">No messages yet</p>
              <p className="chat-empty-sub">
                This session has no transcript so far. Send a message below to
                continue, or open the terminal if it is running there.
              </p>
            </div>
          )}
          {start > 0 && (
            <button
              className="load-earlier"
              onClick={showEarlier}
            >
              ↑ Show earlier messages ({rowsBefore(spans, start)} more)
            </button>
          )}
          {blocks.map((block) => block.kind === "standalone" ? (
            <div className="transcript-standalone" key={block.key}>{renderItem(block.item)}</div>
          ) : (
            <div className="transcript-turn" key={block.key}>
              {block.user?.kind === "entry" && <EntryView entry={block.user.entry} onAction={onAction} sessionId={sessionKey} />}
              {block.response.length > 0 && <div className="turn-response-body">{renderResponse(block.response, working && block === lastTurn)}</div>}
            </div>
          ))}
          {working && !tailShowsProgress && (
            <div className="working-row">
              <span className="working-dots" aria-hidden>
                <i />
                <i />
                <i />
              </span>
              <span className="working-label">{workingLabel || "working…"}</span>
            </div>
          )}
          {footer}
        </div>
      </div>
      {!pinned && total > 0 && (
        <div className="chat-jumps">
          {hasPrompt && (
            <button type="button" className="jump-latest" onClick={jumpToPrompt} aria-label="Previous prompt">
              ↑ Prompt
            </button>
          )}
          <button type="button" className="jump-latest" onClick={jumpToLatest} aria-label="Jump to latest">
            ↓ Latest
          </button>
        </div>
      )}
    </div>
  );
});

/** A tap on a sent message (not on a control inside it) shows when it was
 *  sent; hover does the same with a pointer. */
function toggleSentTime(event: ReactMouseEvent<HTMLDivElement>) {
  if ((event.target as Element).closest("button, a, input, textarea, select, summary")) return;
  if (window.getSelection()?.toString()) return;
  const el = event.currentTarget;
  if (el.hasAttribute("data-show-time")) el.removeAttribute("data-show-time");
  else el.setAttribute("data-show-time", "");
}

/** When a user message was sent (beside its bubble) or an agent reply arrived
 *  (in its action row): always in the accessibility tree. */
function SentTime({ at, className = "msg-time" }: { at: number; className?: string }) {
  const date = new Date(at);
  const iso = date.toISOString();
  const full = date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  // Within the last six days the weekday is unambiguous; older ones name the date.
  const recent = Date.now() - at < 6 * 24 * 3600_000;
  const label = recent ? formatLocalClock(iso) ?? full : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return <time className={className} dateTime={iso} title={full}>{label}</time>;
}

/**
 * A sent message taller than ten lines (as wrapped on this screen) folds
 * behind "Show full", so a pasted log or spec doesn't push the reply out of
 * view. Short messages render exactly as before.
 *
 * Whether the toggle shows is set on the DOM in this layout effect, not in
 * state: child layout effects run before ChatView's, so the bubble has its
 * final height when the chat pins itself to the bottom. A state update would
 * grow it after the pin and the chat would stop following the latest message.
 */
function FoldedPrompt({ id, text }: { id: string; text: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    const toggle = toggleRef.current;
    if (!el || !toggle) return;
    if (open) { toggle.hidden = false; return; }
    const measure = () => { toggle.hidden = el.scrollHeight <= el.clientHeight + 1; };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : undefined;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [text, open]);
  const bodyId = `prompt-${id}`;
  return (
    <>
      <div ref={ref} id={bodyId} className="msg-fold" data-folded={open ? undefined : ""}>{text}</div>
      <button ref={toggleRef} type="button" className="btn ghost-link msg-fold-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)}>
        {open ? "Show less" : "Show full"}
      </button>
    </>
  );
}
