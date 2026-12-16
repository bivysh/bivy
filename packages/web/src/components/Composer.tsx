// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ImageViewer } from "./ImageViewer.js";
import type { AppState, ApprovalRequest, PromptAttachment, SlashCommand } from "@bivy/core";
import { formatApproval, isSlashInput, parseSlash, matchSlashCommands, pendingCommandArguments, resolveSlash, skillPrompt } from "@bivy/core";
import { useModalEscape } from "../modalStack.js";
import { modelSelectionAvailable } from "../modelSelection.js";
import { RepoPicker, AgentPicker, ModelPicker, SandboxPicker, ActionsPicker } from "./Pickers.js";
import { usePluginUi, type PluginAction } from "../pluginUi.js";
import { HandoffBanner } from "./HandoffBanner.js";
import { StandbyNotice } from "./StandbyNotice.js";
import { standbyCopyOf } from "../standby.js";
import { RunnerSleepNotice } from "./RunnerSleepNotice.js";
import { isRunnerNodeId } from "../cloudDestinations.js";
import { runtimeEnforcesProtection, SANDBOX_TIERS } from "./sandboxTiers.js";
import { Spinner } from "./Spinner.js";
import { CloseIcon, FileIcon, ImageIcon, ShieldIcon } from "./UiIcons.js";
import { Dictation, dictationEngine, NO_DICTATION, type DictationEngine } from "./Dictation.js";
import { StatusDot } from "./StatusDot.js";
import { base64ToBlobUrl } from "../attachmentUrl.js";
import {
  getSpeechPreferences,
  markdownToConciseSpeech,
  parseVoiceApprovalCommand,
  setSpeechPreferences,
  speechSynthesisSupported,
  speechToneInstructions,
} from "../speech.js";
import { controller } from "../store/useStore.js";
import { clearComposerDraft, composerDraftKey, holdComposerAttachments, restoreComposerDraft, writeComposerDraft, type PendingAttachmentMetadata } from "../composerDraft.js";
import { setComposerLifecycle } from "../pwaLifecycle.js";
import { isImeKey } from "../ime.js";
import { longPasteName } from "../longPaste.js";
import { fileMentionAt, insertFileMention, insertSessionMention, sessionMentionMatches } from "../fileMention.js";
import { useFileSearch } from "../useFileSearch.js";
import { sentPrompts, stepPromptHistory, type HistoryPosition } from "../promptHistory.js";

/** "model-to-send": Send was pressed before a model was chosen. */
type Picker = "repo" | "agent" | "model" | "model-to-send" | "sandbox" | "actions" | null;

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 12;
const MAX_ATTACHMENTS_BYTES = 40 * 1024 * 1024;
const TEXT_ATTACHMENT_BYTES = 512 * 1024;
/** How long typing pauses before the draft is shared with your other devices. */
const DRAFT_PUBLISH_MS = 1500;
const TEXT_EXT = /\.(md|txt|json|ya?ml|csv|ts|tsx|js|jsx|css|html|xml|py|rb|go|rs|java|c|cpp|h|hpp|sh|sql)$/i;

function readDataUrl(file: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result || ""));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(file);
  });
}
function readText(file: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result || ""));
    r.onerror = () => rej(r.error);
    r.readAsText(file);
  });
}

// Mirrors the app's own mobile breakpoint (styles.css: `.only-mobile`, the
// drawer-sidebar media query). On a phone, Enter should behave like every
// native messaging app — insert a newline — since there's no keyboard
// modifier available to distinguish "send" from "new line" and the on-screen
// send button is always one tap away. Desktop keeps Enter=send/Shift+Enter=
// newline.
function isMobileViewport(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(max-width: 720px), (pointer: coarse)").matches;
}

/** Whether it's safe to programmatically move focus into the composer. Agent
 *  activity churns `disabled` and re-renders, which fires the composer's refocus
 *  effects; if the user is meanwhile typing in another field (e.g. a Settings
 *  search/input rendered in a portal above the app) we must NOT yank the caret
 *  out from under them. Only steal focus when nothing editable — and no open
 *  dialog — currently owns it. */
function canGrabFocus(target: HTMLElement | null): boolean {
  if (typeof document === "undefined") return true;
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body || el === target) return true;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable) return false;
  // A modal/dialog (Settings, pickers, terminal overlay) owns focus — leave it.
  if (el.closest?.('[role="dialog"], .settings-modal')) return false;
  return true;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Reconstruct a displayable data URL from an image attachment's raw base64
 *  (the composer strips the `data:` prefix at read time). */
function imageDataUrl(a: PromptAttachment): string | null {
  if (a.kind !== "image" || !a.data) return null;
  return `data:${a.mimeType || "image/png"};base64,${a.data}`;
}

/** A drag carrying real files (not just text/links) — so we only light up the
 *  drop zone for actual file drops. */
function hasFiles(dt: DataTransfer | null): boolean {
  return Boolean(dt && Array.from(dt.types || []).includes("Files"));
}

function GhGlyph() {
  return (
    <svg className="pill-gh" viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

export function MicGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 15.5a3 3 0 003-3V6a3 3 0 10-6 0v6.5a3 3 0 003 3z" />
      <path d="M6 11.5v1a6 6 0 0012 0v-1M12 18.5V21M9 21h6" />
    </svg>
  );
}

/** Line-art paperclip that matches MicGlyph's stroked style (same viewBox,
 *  weight and rounded caps) instead of the mismatched 📎 emoji. */
export function AttachGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  );
}

/** A bolt: a plugin's one-tap actions. Same stroked style as the other pills. */
function ActionsGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z" />
    </svg>
  );
}

function AgentGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="8" r="3" /><path d="M5.5 20a6.5 6.5 0 0 1 13 0" />
    </svg>
  );
}

function ModelGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="m12 3 1.4 4.1L17.5 8.5l-4.1 1.4L12 14l-1.4-4.1-4.1-1.4 4.1-1.4L12 3Z" /><path d="m18.5 14 .8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2Z" />
    </svg>
  );
}

/** The model pill's visible text, minus a leading word it shares with the agent
 *  pill beside it ("Claude Opus 5.5" next to "Claude Code SDK" → "Opus 5.5"),
 *  so both fit a phone-width row without truncating. The full name stays in
 *  the pill's title and in the picker. */
export function compactModelLabel(model: string, agent: string): string {
  const [first, ...rest] = model.split(" ");
  const agentFirst = agent.split(" ")[0];
  return rest.length && first && agentFirst && first.toLowerCase() === agentFirst.toLowerCase() ? rest.join(" ") : model;
}

export function Composer({
  state,
  disabled,
  disabledHint,
  working,
  pendingApproval,
  onResolveApproval,
  onSend,
  onAbort,
  onError,
}: {
  state: AppState;
  disabled: boolean;
  disabledHint?: string;
  working: boolean;
  pendingApproval?: ApprovalRequest;
  onResolveApproval?: (id: string, approved: boolean) => void;
  onSend: (text: string, attachments?: PromptAttachment[]) => void;
  onAbort: () => void;
  onError?: (message: string) => void;
}) {
  const initialDraft = useRef<ReturnType<typeof restoreComposerDraft> | null>(null);
  if (!initialDraft.current) initialDraft.current = restoreComposerDraft(localStorage, state.activeSession.activeSessionId);
  const [text, setText] = useState(() => initialDraft.current?.text ?? "");
  const [picker, setPicker] = useState<Picker>(null);
  const pluginActions = usePluginUi().actions;
  const [attachments, setAttachments] = useState<PromptAttachment[]>(() => initialDraft.current?.attachments ?? []);
  const [recoveredAttachments, setRecoveredAttachments] = useState<PendingAttachmentMetadata[]>(() => initialDraft.current?.recovered ?? []);
  const [menuIndex, setMenuIndex] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [caret, setCaret] = useState(0);
  const [recording, setRecording] = useState<null | DictationEngine>(null);
  const [handsFreeActive, setHandsFreeActive] = useState(false);
  const [readingReply, setReadingReply] = useState(false);
  const handsFreeRef = useRef(false);
  handsFreeRef.current = handsFreeActive;
  const stopSpeechRef = useRef<(() => void) | null>(null);
  const speechGenRef = useRef(0);
  const wasWorkingRef = useRef(working);
  const lastSpokenEntryRef = useRef<string | null>(null);
  const lastAnnouncedApprovalRef = useRef<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopTimedOut, setStopTimedOut] = useState(false);
  // Reading a large/multiple file(s) (base64-encoding images, slurping text)
  // can take a visible moment with zero prior feedback — the paperclip button
  // just sat there looking unresponsive. Tracks a plain count so multiple
  // concurrent picks (unlikely, but the file input allows it) don't clobber
  // each other's "done" transition.
  const [readingCount, setReadingCount] = useState(0);
  const [viewing, setViewing] = useState<string | null>(null);
  const dragDepth = useRef(0);

  useEffect(() => {
    if (!working) {
      setStopping(false);
      setStopTimedOut(false);
      return;
    }
    if (!stopping) return;
    const timer = window.setTimeout(() => setStopTimedOut(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [stopping, working]);

  const requestStop = () => {
    if (stopping) return;
    setStopping(true);
    setStopTimedOut(false);
    onAbort();
  };

  // ACP agents can discover selectable models after the static catalog was
  // built. Refine its conservative flag using only this runtime's live list.
  const currentRuntimeId = state.activeSession.activeRuntimeId ?? state.catalogs.selectedAgentId;
  const currentRuntime = state.catalogs.runtimes.find((r) => r.id === currentRuntimeId);
  const currentCaps = currentRuntime?.capabilities as
    | { modelSelection?: boolean; commands?: SlashCommand[] }
    | undefined;
  // Cloud drafts use the account-backed catalog preview, so selection must
  // remain available before a Machine connects. Only an in-flight launch waits
  // for its destination catalog (and uses the launch-specific model picker).
  const pendingLaunch = state.sessionIndex.sessions.find(session => session.sessionId === state.activeSession.activeSessionId)?.pendingLaunch;
  const destinationCatalogPending = Boolean(pendingLaunch);
  const modelSelectable = !destinationCatalogPending && modelSelectionAvailable(
    currentRuntimeId, currentCaps?.modelSelection, state.catalogs.modelsRuntimeId, state.catalogs.models,
  );
  // The active agent's own slash commands (e.g. Claude Code's `/compact`). These
  // are advertised PER SESSION (session.created / session.capabilities → the
  // store's commandsBySession), so we read the *active session's* set — never a
  // shared runtime row, which two sessions on the same runtime would clobber.
  // For a pre-session draft there's no session yet, so we fall back to the
  // selected runtime's static catalog commands (e.g. a shim's seeded set). They
  // join the composer's autocomplete and, when invoked, are either forwarded to
  // the agent as a prompt (mode "prompt") or dispatched via command.invoke
  // (mode "protocol") rather than run as a Bivy control command.
  const sessionCommands = state.activeSession.activeSessionId ? state.sessionIndex.commandsBySession[state.activeSession.activeSessionId] : undefined;
  const runtimeCommands: SlashCommand[] = Array.isArray(currentCaps?.commands) ? currentCaps.commands : [];
  const agentCommands: SlashCommand[] = sessionCommands ?? (state.activeSession.activeSessionId ? [] : runtimeCommands);
  // A message sent mid-turn steers the running turn. An agent that never
  // advertised steer support can't take one, so it only offers Stop until idle.
  const blockedByTurn = working && !controller.supportsSteering();
  const taRef = useRef<HTMLTextAreaElement>(null);
  const transcript = state.activeSession.transcript;
  const prompts = useMemo(() => sentPrompts(transcript), [transcript]);
  const [historyPosition, setHistoryPosition] = useState<HistoryPosition>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const isDraft = !state.activeSession.activeSessionId;
  // Only a standby copy of this session lives here (warm replication).
  const activeSessionEntry = state.sessionIndex.sessions.find((s) => s.sessionId === state.activeSession.activeSessionId);
  const standby = standbyCopyOf(activeSessionEntry?.source, state.connection.nodes);
  // A session on a sleeping Cloud Runner: say when the runner will be deleted.
  const sleepingRunner = isRunnerNodeId(activeSessionEntry?.nodeId) && !state.connection.nodes.some((n) => n.id === activeSessionEntry?.nodeId && n.online)
    ? activeSessionEntry!.nodeId
    : undefined;
  const activeDraftKey = useRef(composerDraftKey(state.activeSession.activeSessionId));
  const activeDraftSession = useRef(state.activeSession.activeSessionId);
  const textRef = useRef(text);
  const attachmentsRef = useRef(attachments);
  const recoveredRef = useRef(recoveredAttachments);
  useEffect(() => { textRef.current = text; }, [text]);
  useEffect(() => { attachmentsRef.current = attachments; }, [attachments]);
  useEffect(() => { recoveredRef.current = recoveredAttachments; }, [recoveredAttachments]);

  // Persist text plus byte-less attachment metadata per Session. File bytes and
  // extracted text deliberately stay in page memory (held across navigation);
  // after reload the user sees what was pending and must re-select the files.
  useEffect(() => {
    const nextKey = composerDraftKey(state.activeSession.activeSessionId);
    if (activeDraftKey.current === nextKey) return;
    writeComposerDraft(localStorage, activeDraftSession.current, textRef.current, [
      ...attachmentsRef.current,
      ...recoveredRef.current as PromptAttachment[],
    ]);
    holdComposerAttachments(activeDraftSession.current, attachmentsRef.current);
    const saved = restoreComposerDraft(localStorage, state.activeSession.activeSessionId);
    setText(saved.text);
    setAttachments(saved.attachments);
    setRecoveredAttachments(saved.recovered);
    setMenuDismissed(false);
    setMenuIndex(0);
    requestAnimationFrame(autosize);
    activeDraftKey.current = nextKey;
    activeDraftSession.current = state.activeSession.activeSessionId;
  }, [state.activeSession.activeSessionId]);

  useEffect(() => {
    writeComposerDraft(localStorage, activeDraftSession.current, text, [
      ...attachments,
      ...recoveredAttachments as PromptAttachment[],
    ]);
    holdComposerAttachments(activeDraftSession.current, attachments);
    setComposerLifecycle({
      hasDraft: Boolean(text.trim()),
      pendingAttachments: attachments.length + recoveredAttachments.length,
      readingAttachments: readingCount > 0,
    });
  }, [text, attachments, recoveredAttachments, readingCount]);

  useEffect(() => () => setComposerLifecycle({ hasDraft: false, pendingAttachments: 0, readingAttachments: false }), []);

  // Share this session's unsent text with the node (debounced), so another of
  // your devices can pick it up with "Continue draft" (device handoff).
  const publishedDraft = useRef(new Map<string, string>());
  useEffect(() => {
    const sessionId = state.activeSession.activeSessionId;
    if (!sessionId) return;
    const timer = setTimeout(() => {
      const published = publishedDraft.current.get(sessionId) ?? "";
      if (published === text) return;
      publishedDraft.current.set(sessionId, text);
      controller.publishDraft(sessionId, text);
    }, DRAFT_PUBLISH_MS);
    return () => clearTimeout(timer);
  }, [text, state.activeSession.activeSessionId]);

  // Keep the textarea height in sync with its content on EVERY text change, not
  // just keystrokes. Programmatic updates — restoring a saved draft, or the long
  // handoff summary an agent switch drops into a fresh draft — set `text` without
  // an onChange, so without this they'd render collapsed to a single row. A
  // layout effect measures after the DOM commit (so scrollHeight is correct) and
  // before paint (so there's no single-line flash).
  useLayoutEffect(() => {
    autosize();
  }, [text]);

  // Publish the composer's live height as --composer-h so bottom sheets (tool
  // activity, pickers) can reserve that strip and never tuck their lower rows
  // behind the input. The composer grows with multi-line text and attachment
  // chips, so we track it rather than hard-code a guess.
  useEffect(() => {
    const el = formRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const root = document.documentElement;
    const publish = () => root.style.setProperty("--composer-h", `${Math.round(el.offsetHeight)}px`);
    publish();
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => {
      ro.disconnect();
      root.style.removeProperty("--composer-h");
    };
  }, []);

  // Preserve the caret across a disable→enable flip. If the connection drops all
  // the way to offline the textarea disables, and the browser blurs a disabled
  // field — so without this the composer silently loses focus mid-thought and the
  // user has to tap back in once it recovers. We remember that they were typing
  // (intent survives the disable-induced blur, which never clears it) and restore
  // focus the instant the field is typable again.
  const wantsFocusRef = useRef(false);
  useEffect(() => {
    if (!disabled && wantsFocusRef.current && canGrabFocus(taRef.current)) taRef.current?.focus();
  }, [disabled]);

  // Starting a new session (the sidebar "+ New" button or the "/new" command)
  // should drop the cursor straight into the composer so the user can type
  // immediately. The controller fires this after resetting to a fresh draft.
  useEffect(() => {
    return controller.onComposerFocus(() => {
      // Remember the intent so a disable→enable flip (offline blip) refocuses too.
      wantsFocusRef.current = true;
      requestAnimationFrame(() => {
        if (canGrabFocus(taRef.current)) taRef.current?.focus();
      });
    });
  }, []);

  // Contextual actions draft text instead of silently spending an agent turn.
  // Append rather than replace so an in-progress thought is never discarded.
  useEffect(() => {
    return controller.onComposerPrefill((draft, added) => {
      const clean = draft.trim();
      if (added.length) setAttachments((previous) => [...previous, ...added]);
      if (!clean && !added.length) return;
      // A draft that ends on a blank line (a quote) leaves the cursor below it.
      const below = draft.endsWith("\n\n") ? "\n\n" : "";
      if (clean) setText((previous) => (previous.trim() ? `${previous.trimEnd()}\n\n${clean}` : clean) + below);
      setMenuDismissed(false);
      wantsFocusRef.current = true;
      requestAnimationFrame(() => {
        autosize();
        const input = taRef.current;
        if (!canGrabFocus(input)) return;
        input?.focus();
        input?.setSelectionRange(input.value.length, input.value.length);
      });
    });
  }, []);

  // The "/" pill (top-right, above the composer) asks us to open the slash-command
  // menu. Seed a lone "/" so matchSlashCommands lists every advertised command,
  // clear any prior dismissal, and focus the input — the menu renders reactively,
  // so a session whose commands are still arriving (a just-reopened one) fills in
  // as soon as they land. Preserve a command the user was already mid-typing.
  useEffect(() => {
    return controller.onOpenSlash(() => {
      setText((prev) => (prev.trimStart().startsWith("/") ? prev : "/"));
      setMenuDismissed(false);
      setMenuIndex(0);
      wantsFocusRef.current = true;
      requestAnimationFrame(() => {
        autosize();
        if (canGrabFocus(taRef.current)) taRef.current?.focus();
      });
    });
  }, []);

  // An error card's "Choose another model" opens the same picker as the pill.
  // An agent that picks its own model can't switch here, so it offers agents.
  const modelSelectableRef = useRef(modelSelectable);
  modelSelectableRef.current = modelSelectable;
  useEffect(() => controller.onOpenModelPicker(() => setPicker(modelSelectableRef.current ? "model" : "agent")), []);

  // Escape closes the image viewer — coordinated through the shared modal stack
  // so only the topmost open layer responds (matches the pickers/sheets).
  useModalEscape(() => setViewing(null), Boolean(viewing));

  // Pull the voice-input config once so we can point the user at Settings when
  // they try to dictate with no provider key stored, instead of prompting for
  // the mic and then failing.
  useEffect(() => {
    if (!disabled && !state.settings.sttConfig) controller.getSttConfig();
  }, [disabled, state.settings.sttConfig]);
  const stopHandsFreeSpeech = () => {
    speechGenRef.current += 1;
    stopSpeechRef.current?.();
    stopSpeechRef.current = null;
    setReadingReply(false);
  };

  useEffect(() => () => { stopHandsFreeSpeech(); }, []);

  const speakHandsFree = (spoken: string, onDone?: () => void) => {
    stopHandsFreeSpeech();
    const trimmed = spoken.trim();
    if (!trimmed) { onDone?.(); return; }
    const prefs = getSpeechPreferences();
    const gen = ++speechGenRef.current;
    setReadingReply(true);
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      stopSpeechRef.current = null;
      setReadingReply(false);
      if (speechGenRef.current === gen) onDone?.();
    };
    if (prefs.reader === "openai") {
      let audio: HTMLAudioElement | null = null;
      let blobUrl: string | null = null;
      stopSpeechRef.current = () => {
        if (audio) { audio.pause(); audio = null; }
        if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
      };
      void controller.synthesize(trimmed, prefs.openaiVoice, speechToneInstructions(prefs.tone))
        .then((res) => {
          if (speechGenRef.current !== gen) return;
          blobUrl = base64ToBlobUrl(res.audio, res.mimeType);
          if (!blobUrl) { finish(); return; }
          audio = new Audio(blobUrl);
          audio.onended = () => { if (blobUrl) URL.revokeObjectURL(blobUrl); finish(); };
          audio.onerror = () => { if (blobUrl) URL.revokeObjectURL(blobUrl); finish(); };
          return audio.play().catch(() => finish());
        })
        .catch(() => finish());
      return;
    }
    if (!speechSynthesisSupported()) { finish(); return; }
    const synth = window.speechSynthesis;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(trimmed);
    utter.rate = prefs.rate;
    if (prefs.browserVoice) {
      utter.voice = synth.getVoices().find((v) => v.voiceURI === prefs.browserVoice || v.name === prefs.browserVoice) ?? null;
    }
    utter.onend = finish;
    utter.onerror = finish;
    stopSpeechRef.current = () => { synth.cancel(); };
    synth.speak(utter);
  };

  const openMic = () => {
    if (disabled) return;
    const engine = dictationEngine(state.settings.sttConfig);
    if (engine) setRecording(engine);
    else onError?.(NO_DICTATION);
  };

  // Pick the transcription engine (see dictationEngine); only error when
  // neither the node nor the browser can dictate.
  function startRecording() {
    if (disabled) return;
    stopHandsFreeSpeech();
    if (getSpeechPreferences().handsFree) setHandsFreeActive(true);
    openMic();
  }

  function exitHandsFree() {
    setHandsFreeActive(false);
    setRecording(null);
    stopHandsFreeSpeech();
  }

  function toggleHandsFreeFromBar() {
    const next = !handsFreeActive;
    setHandsFreeActive(next);
    const prefs = getSpeechPreferences();
    setSpeechPreferences({ ...prefs, handsFree: next });
    if (!next) stopHandsFreeSpeech();
  }

  // Drop the transcript into the composer at the caret (or append), then refocus.
  // In Hands-Free mode, resolve pending voice approvals or auto-send immediately.
  function insertTranscript(transcript: string) {
    const clean = transcript.trim();
    if (!clean) return;
    if (handsFreeRef.current) {
      const prefs = getSpeechPreferences();
      if (pendingApproval && prefs.voiceApprovals) {
        const decision = parseVoiceApprovalCommand(clean);
        if (decision === "approve") {
          const formatted = formatApproval(pendingApproval);
          if (formatted.severity === "critical") {
            speakHandsFree("That action is marked critical. Please confirm it on screen.");
            return;
          }
          onResolveApproval?.(pendingApproval.id, true);
          speakHandsFree("Approved.");
          return;
        }
        if (decision === "deny") {
          onResolveApproval?.(pendingApproval.id, false);
          speakHandsFree("Denied.");
          return;
        }
      }
      onSend(clean);
      return;
    }
    setText((prev) => {
      const needsSpace = prev && !/\s$/.test(prev);
      return `${prev}${needsSpace ? " " : ""}${clean}`;
    });
    requestAnimationFrame(() => {
      autosize();
      taRef.current?.focus();
    });
  }

  // Hands-Free loop: when an assistant turn finishes, read a concise summary
  // aloud (if enabled) and automatically re-open the mic for the next command.
  useEffect(() => {
    const prevWorking = wasWorkingRef.current;
    wasWorkingRef.current = working;
    if (!handsFreeActive || disabled || working || !prevWorking) return;
    const latest = [...state.activeSession.transcript].reverse().find(
      (entry) => entry.role === "assistant" && !entry.tool && entry.text?.trim(),
    );
    if (!latest || latest.id === lastSpokenEntryRef.current) return;
    lastSpokenEntryRef.current = latest.id;
    const prefs = getSpeechPreferences();
    const resumeMic = () => { if (handsFreeRef.current && !disabled) openMic(); };
    if (prefs.autoReadReplies) {
      const summary = markdownToConciseSpeech(latest.text);
      if (summary) { speakHandsFree(summary, resumeMic); return; }
    }
    resumeMic();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working, handsFreeActive, disabled, state.activeSession.transcript]);

  // Hands-Free approval announcement: read non-critical approvals and listen for Approve / Deny.
  useEffect(() => {
    if (!handsFreeActive || disabled || !pendingApproval) return;
    if (lastAnnouncedApprovalRef.current === pendingApproval.id) return;
    lastAnnouncedApprovalRef.current = pendingApproval.id;
    if (!getSpeechPreferences().voiceApprovals) return;
    const formatted = formatApproval(pendingApproval);
    if (formatted.severity === "critical") {
      speakHandsFree("Critical approval requested. Please check your screen.");
      return;
    }
    speakHandsFree(`Approval needed: ${formatted.title}. Say approve or deny.`, () => {
      if (handsFreeRef.current && !disabled) openMic();
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handsFreeActive, disabled, pendingApproval]);

  // The slash-command autocomplete list, shown while the user is still typing
  // the command word (no space yet) and hasn't dismissed it with Escape.
  const slashMenu = !disabled && !menuDismissed ? matchSlashCommands(text, agentCommands) : [];
  // Whether the user is in the command word (typed "/" with no space yet), so we
  // can show an empty-state instead of silence when nothing matches — otherwise
  // an agent that advertises no commands (e.g. Codex) looks like it has no slash
  // support at all, and a typo just vanishes with no feedback.
  const inSlashWord = (() => {
    if (disabled || menuDismissed) return false;
    const p = text.trimStart();
    return p.startsWith("/") && !/\s/.test(p);
  })();
  const slashEmpty = inSlashWord && slashMenu.length === 0;
  // A picked command that takes arguments says what to type after it.
  const argsFor = !disabled ? pendingCommandArguments(text, agentCommands) : null;
  // The @ picker: an `@word` at the caret in a session finds files in its workspace.
  const mentionSessionId = state.activeSession.activeSessionId || undefined;
  const mention = !disabled && !menuDismissed && mentionSessionId && slashMenu.length === 0 && !inSlashWord ? fileMentionAt(text, caret) : null;
  const fileSearch = useFileSearch(mentionSessionId, mention ? mention.query : null);
  const fileMatches = mention && (fileSearch.status === "done" || fileSearch.status === "loading") ? fileSearch.entries : [];
  // Other sessions on this machine, by title: the agent gets their conversation.
  const sessionMatches = mention && mentionSessionId ? sessionMentionMatches(state.sessionIndex.sessions, mention.query, { sessionId: mentionSessionId, nodeId: activeSessionEntry?.nodeId }) : [];
  const mentionCount = sessionMatches.length + fileMatches.length;

  function autosize() {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
  }

  async function addFiles(files: FileList | readonly File[] | null) {
    if (!files || !files.length) return;
    setReadingCount((n) => n + 1);
    try {
      const next: PromptAttachment[] = [];
      let acceptedBytes = attachments.reduce((sum, attachment) => sum + Number(attachment.size || 0), 0);
      let acceptedCount = attachments.length;
      for (const file of Array.from(files)) {
        if (acceptedCount >= MAX_ATTACHMENTS) {
          onError?.(`A message can include at most ${MAX_ATTACHMENTS} attachments.`);
          break;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          onError?.(`${file.name} is larger than ${fmtBytes(MAX_ATTACHMENT_BYTES)} and was not attached.`);
          continue;
        }
        if (acceptedBytes + file.size > MAX_ATTACHMENTS_BYTES) {
          onError?.(`Attachments are limited to ${fmtBytes(MAX_ATTACHMENTS_BYTES)} per message.`);
          continue;
        }
        acceptedBytes += file.size;
        acceptedCount += 1;
        try {
          if (file.type.startsWith("image/")) {
            const url = await readDataUrl(file);
            const data = url.includes(",") ? url.split(",").pop() || "" : url;
            next.push({ kind: "image", name: file.name, size: file.size, mimeType: file.type || "image/png", data });
            continue;
          }
          const isText = file.type.startsWith("text/") || TEXT_EXT.test(file.name);
          if (!isText) {
            // Any non-text file (binary, PDF, .pem, …): send the raw bytes as
            // base64 so the node can materialize it on disk for the agent to
            // read. Previously these were dropped with `omitted: true`.
            const url = await readDataUrl(file);
            const data = url.includes(",") ? url.split(",").pop() || "" : url;
            next.push({ kind: "file", name: file.name, size: file.size, mimeType: file.type || "application/octet-stream", data });
            continue;
          }
          const body = await readText(file);
          next.push({
            kind: "file",
            name: file.name,
            size: file.size,
            mimeType: file.type || "text/plain",
            text: body.slice(0, TEXT_ATTACHMENT_BYTES),
            truncated: body.length > TEXT_ATTACHMENT_BYTES,
          });
        } catch {
          acceptedBytes -= file.size;
          acceptedCount -= 1;
          onError?.(`Could not read ${file.name}.`);
        }
      }
      if (next.length) {
        setAttachments((prev) => [...prev, ...next]);
        setRecoveredAttachments((previous) => previous.filter((metadata) => !next.some((attachment) => attachment.name === metadata.name)));
      }
      if (fileRef.current) fileRef.current.value = "";
    } finally {
      setReadingCount((n) => Math.max(0, n - 1));
    }
  }

  function removeAttachment(i: number) {
    setAttachments((prev) => prev.filter((_, idx) => idx !== i));
  }

  function clearComposer() {
    clearComposerDraft(localStorage, activeDraftSession.current);
    setText("");
    setAttachments([]);
    setRecoveredAttachments([]);
    setMenuDismissed(false);
    setMenuIndex(0);
    requestAnimationFrame(autosize);
  }

  // Invoke an advertised agent-native command. A "protocol"-mode command routes
  // through the dedicated command.invoke channel; a "prompt"-mode command (the
  // default, used by Pi/Claude) is forwarded as an ordinary prompt so the agent's
  // own parser runs it.
  // A "skill" command (a skill installed on the machine) sends a prompt asking
  // the agent to use it, which works the same for every agent.
  function invokeAgentCommand(cmd: SlashCommand, args: string): void {
    if (cmd.mode === "protocol") controller.invokeAgentCommand(cmd.name, args);
    else if (cmd.mode === "skill") onSend(skillPrompt(cmd, args));
    else onSend(args ? `${cmd.name} ${args}` : cmd.name);
  }

  // A plugin action writes its prompt: sent at once when it says so and the
  // composer could send right now, otherwise put in the box to edit first.
  function runAction(action: PluginAction) {
    setPicker(null);
    if (action.send && !disabled && !blockedByTurn && !text.trim() && !attachments.length && !isDraft) {
      onSend(action.prompt);
      return;
    }
    setText((previous) => (previous.trim() ? `${previous.trimEnd()}\n\n${action.prompt}` : action.prompt));
    requestAnimationFrame(() => {
      autosize();
      taRef.current?.focus();
    });
  }

  function chooseFromMenu(cmd: SlashCommand) {
    // Every menu entry is an agent-native command; it may take arguments (e.g.
    // "/model sonnet"), so we drop "/name " into the composer and keep focus
    // rather than firing it blind.
    setText(`${cmd.name} `);
    setMenuDismissed(true);
    setMenuIndex(0);
    requestAnimationFrame(() => {
      autosize();
      taRef.current?.focus();
    });
  }

  function chooseMention(index: number) {
    if (!mention) return;
    const session = sessionMatches[index];
    const entry = fileMatches[index - sessionMatches.length];
    const next = session ? insertSessionMention(text, mention, session.sessionId) : entry ? insertFileMention(text, mention, entry) : null;
    if (!next) return;
    setText(next.text);
    setCaret(next.caret);
    setMenuIndex(0);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (ta) { ta.focus(); ta.setSelectionRange(next.caret, next.caret); }
      autosize();
    });
  }

  // Choosing a model from the picker Send opened sends the message it held.
  const sendOnModel = useRef(false);
  const chosenModelId = state.catalogs.currentModel?.id || state.catalogs.currentModelId;
  useEffect(() => {
    if (!sendOnModel.current || !chosenModelId || chosenModelId === "unknown") return;
    sendOnModel.current = false;
    submit();
  });

  function submit() {
    const value = text.trim();
    if ((!value && !attachments.length) || disabled || blockedByTurn) return;
    const modelId = state.catalogs.currentModel?.id || state.catalogs.currentModelId;
    if (isDraft && modelSelectable && (!modelId || modelId === "unknown")) {
      setPicker("model-to-send");
      return;
    }
    // Dispatch a slash line (see resolveSlash): an advertised agent command is
    // invoked. An unknown slash is rejected with feedback WHEN the active session
    // advertised a command catalog — otherwise we stay permissive and forward the
    // raw line (older runtimes that parse slashes themselves rely on this).
    if (isSlashInput(value)) {
      const parsed = parseSlash(value);
      if (parsed) {
        const res = resolveSlash(parsed, agentCommands);
        if (res.kind === "agent") { invokeAgentCommand(res.command, res.args); clearComposer(); return; }
        if (res.hasCatalog) {
          onError?.(`Unknown command ${res.name}. Type / to see this agent's commands.`);
          return;
        }
        // No catalog advertised — fall through and forward the raw slash line.
      }
    }
    onSend(value, attachments.length ? attachments : undefined);
    setText("");
    setAttachments([]);
    requestAnimationFrame(autosize);
  }

  const modelLabel = destinationCatalogPending
    ? "Choose model"
    // A node with no model set reports the id "unknown"; that is a choice still to make.
    : state.catalogs.currentModel?.id === "unknown"
      ? "Choose a model"
      : state.catalogs.currentModel?.label || state.catalogs.currentModel?.id || "Choose a model";
  const agentLabel = String(currentRuntime?.displayName || currentRuntime?.name || currentRuntime?.id || state.catalogs.currentAgentName || "Choose an agent");
  // The repo pill also carries the chosen remote branch (#466) — picked from
  // the arrow on a repo row in the repo picker, not a separate pill. A blank
  // branch means "the repo's default branch", so we only append "@ <branch>"
  // when a specific one was chosen.
  const repoLabel = state.draft.repo
    ? state.draft.branch
      ? `${state.draft.repo} @ ${state.draft.branch}`
      : state.draft.repo
    : "Choose repository";
  const repoTitle = state.draft.repo
    ? state.draft.branch
      ? `Repository ${state.draft.repo} (branch ${state.draft.branch})`
      : `Repository ${state.draft.repo} (default branch)`
    : "Choose repository";
  // The next session's sandbox tier: an explicit draft choice, else the node
  // default (shown by name when known). Chosen up front on the draft; a running
  // session shows it read-only in Session settings.
  const draftTier = SANDBOX_TIERS.find((t) => t.id === state.draft.sandbox);
  const nodeDefaultTier = SANDBOX_TIERS.find((t) => t.id === state.settings.nodeSettings?.defaultSandbox);
  // Keep this decision labelled on mobile: the glyph alone does not explain
  // that the control chooses the session's protection level.
  const sandboxLabel = draftTier
    ? draftTier.label
    : nodeDefaultTier
      ? nodeDefaultTier.label
      : state.settings.nodeSettings?.defaultSandbox ?? "Machine default";
  const selectedRuntime = state.catalogs.runtimes.find((runtime) => runtime.id === state.catalogs.selectedAgentId);
  const sandboxTitle = runtimeEnforcesProtection(selectedRuntime)
    ? (draftTier ? draftTier.hint : "Protection for this session (machine default)")
    : `${state.catalogs.currentAgentName || "This agent"} can't ask for approval — treated as full access`;
  const canSend = !disabled && !blockedByTurn && (Boolean(text.trim()) || attachments.length > 0);
  const firstIsolatedRun = isDraft && Boolean(state.draft.ephemeralConfig);

  return (
    <>
      {isDraft && (
        <div className="composer-lead" aria-label="Session setup">
          <button type="button" className="btn sm ghost repo-pill" onClick={() => setPicker("repo")} title={repoTitle}>
            <GhGlyph />
            <span className="pill-label">{repoLabel}</span>
          </button>
          <button type="button" className="btn sm ghost sandbox-pill" onClick={() => setPicker("sandbox")} title={sandboxTitle} aria-label={`Protection: ${sandboxLabel}`}>
            <span className="pill-glyph"><ShieldIcon size={15} /></span>
            <span className="pill-label">{sandboxLabel}</span>
          </button>
        </div>
      )}

      {standby && state.activeSession.activeSessionId && (() => {
        const sessionId = state.activeSession.activeSessionId;
        return (
          <StandbyNotice
            standby={standby}
            onOpenOnOwner={() => controller.openSessionOnNode(sessionId, undefined, standby.ownerId)}
            onContinueHere={async () => {
              try {
                await controller.promoteSession(sessionId, state.connection.currentNodeId ?? "");
                controller.store.setNotice("Continuing this session on this machine.");
              } catch (err) {
                controller.store.setError(err instanceof Error ? err.message : String(err));
              }
            }}
          />
        );
      })()}
      {sleepingRunner && <RunnerSleepNotice nodeId={sleepingRunner} />}
      {state.activeSession.activeSessionId && (
        <HandoffBanner
          sessionId={state.activeSession.activeSessionId}
          composerEmpty={!text.trim()}
          onUseDraft={(draft) => {
            setText(draft);
            requestAnimationFrame(() => { autosize(); taRef.current?.focus(); });
          }}
        />
      )}
      {stopTimedOut && (
        <div className="banner" data-tone="warn" role="alert">
          <span className="banner-text">The agent didn&apos;t confirm it stopped.</span>
          <button type="button" className="btn sm banner-action" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      )}
      <form
        ref={formRef}
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div
          className={`composer-card${dragging ? " dragging" : ""}`}
          onDragEnter={(e) => {
            if (disabled || !hasFiles(e.dataTransfer)) return;
            e.preventDefault();
            dragDepth.current += 1;
            setDragging(true);
          }}
          onDragOver={(e) => {
            if (disabled || !hasFiles(e.dataTransfer)) return;
            e.preventDefault(); // required so the browser fires `drop` here
          }}
          onDragLeave={() => {
            if (dragDepth.current === 0) return;
            dragDepth.current -= 1;
            if (dragDepth.current === 0) setDragging(false);
          }}
          onDrop={(e) => {
            if (disabled || !hasFiles(e.dataTransfer)) return;
            e.preventDefault();
            dragDepth.current = 0;
            setDragging(false);
            void addFiles(e.dataTransfer.files);
          }}
        >
          {dragging && (
            <div className="composer-drop" aria-hidden>
              <span>Drop files to attach</span>
            </div>
          )}
          {slashMenu.length > 0 && (
            <div className="menu slash-menu" role="listbox" aria-label="Commands">
              {slashMenu.map((cmd, i) => {
                const activeIndex = Math.min(menuIndex, slashMenu.length - 1);
                return (
                <button
                  type="button"
                  key={cmd.name}
                  className={`menu-item slash-item${i === activeIndex ? " active" : ""}`}
                  role="option"
                  aria-selected={i === activeIndex}
                  // onMouseDown (not onClick) so the textarea doesn't blur and
                  // swallow the tap before the handler runs.
                  onMouseDown={(e) => { e.preventDefault(); chooseFromMenu(cmd); }}
                >
                  <span className="slash-name">{cmd.name}</span>
                  <span className="slash-desc">
                    {cmd.argumentHint && <span className="slash-hint">{cmd.argumentHint}</span>}
                    {cmd.description}
                  </span>
                </button>
                );
              })}
            </div>
          )}
          {mentionCount > 0 && (
            <div className="menu slash-menu" role="listbox" aria-label="Mention a session or file">
              {sessionMatches.map((session, i) => (
                <button
                  type="button"
                  key={`session:${session.sessionId}`}
                  className={`menu-item slash-item file-mention-item${i === Math.min(menuIndex, mentionCount - 1) ? " active" : ""}`}
                  role="option"
                  aria-selected={i === Math.min(menuIndex, mentionCount - 1)}
                  onMouseDown={(e) => { e.preventDefault(); chooseMention(i); }}
                >
                  <span className="slash-name">{session.name || "Untitled session"}</span>
                  <span className="slash-desc">Session{session.agentName ? ` · ${session.agentName}` : ""}</span>
                </button>
              ))}
              {fileMatches.map((entry, j) => {
                const i = sessionMatches.length + j;
                const active = i === Math.min(menuIndex, mentionCount - 1);
                const slash = entry.path.lastIndexOf("/");
                return (
                  <button
                    type="button"
                    key={entry.path}
                    className={`menu-item slash-item file-mention-item${active ? " active" : ""}`}
                    role="option"
                    aria-selected={active}
                    onMouseDown={(e) => { e.preventDefault(); chooseMention(i); }}
                  >
                    <span className="slash-name">{entry.path.slice(slash + 1)}{entry.type === "dir" ? "/" : ""}</span>
                    {slash > 0 && <span className="slash-desc">{entry.path.slice(0, slash)}</span>}
                  </button>
                );
              })}
            </div>
          )}
          {mention && mentionCount === 0 && fileSearch.status !== "idle" && (
            <div className="menu slash-menu slash-empty" role="status">
              {fileSearch.status === "error" ? fileSearch.error : fileSearch.status === "loading" ? "Finding files…" : "No matching sessions or files."}
            </div>
          )}
          {slashEmpty && (
            <div className="menu slash-menu slash-empty" role="status">
              {agentCommands.length === 0
                ? "This agent has no slash commands."
                : "No matching command — press Esc to send as a message."}
            </div>
          )}
          {argsFor && (
            <div className="menu slash-menu slash-empty" role="status">
              <span><span className="slash-name">{argsFor.name}</span> <span className="slash-hint">{argsFor.argumentHint}</span></span>
            </div>
          )}
          {recoveredAttachments.length > 0 && (
            <div className="attachment-recovery" role="status">
              <span>Reload preserved metadata for {recoveredAttachments.map((attachment) => attachment.name).join(", ")}, not file contents. Re-select before sending.</span>
              <button type="button" className="btn ghost" onClick={() => setRecoveredAttachments([])}>Clear</button>
            </div>
          )}
          {(attachments.length > 0 || readingCount > 0) && (
            <div className="attach-chips">
              {readingCount > 0 && (
                <span className="attach-chip reading" aria-live="polite">
                  <Spinner size="xs" />
                  Reading file{readingCount > 1 ? "s" : ""}…
                </span>
              )}
              {attachments.map((a, i) => {
                const thumb = imageDataUrl(a);
                return (
                  <span key={`${a.name}-${i}`} className={`attach-chip${a.omitted ? " omitted" : ""}${thumb ? " has-thumb" : ""}`} title={a.omitted ? "File could not be read — not attached" : a.name}>
                    {thumb ? (
                      <button type="button" className="attach-thumb-btn" onClick={() => setViewing(thumb)} aria-label={`View ${a.name}`} title={`View ${a.name}`}>
                        <img className="attach-thumb" src={thumb} alt={a.name} />
                      </button>
                    ) : (
                      <span className="attach-glyph">{a.kind === "image" ? <ImageIcon size={14} /> : <FileIcon size={14} />}</span>
                    )}
                    <span className="attach-name">{a.name}</span>
                    <button type="button" className="attach-remove" onClick={() => removeAttachment(i)} aria-label={`Remove ${a.name}`}>
                      <CloseIcon size={12} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}
          {handsFreeActive && (
            <div className="hands-free-strip" role="status" aria-live="polite">
              <span className="hands-free-label">
                <StatusDot status={readingReply || working || Boolean(recording) ? "working" : "online"} />
                <span>
                  {readingReply
                    ? "Hands-free · Reading summary…"
                    : pendingApproval
                      ? "Hands-free · Say Approve or Deny"
                      : working
                        ? "Hands-free · Agent working…"
                        : recording
                          ? "Hands-free · Auto-sends after pause"
                          : "Hands-free · Ready"}
                </span>
              </span>
              <span className="hands-free-actions">
                {readingReply && (
                  <button type="button" className="btn sm ghost" onClick={() => { stopHandsFreeSpeech(); if (!disabled) openMic(); }}>
                    Skip
                  </button>
                )}
                {!recording && !readingReply && !working && !disabled && (
                  <button type="button" className="btn sm" onClick={openMic}>
                    Listen
                  </button>
                )}
                <button type="button" className="btn sm ghost" onClick={exitHandsFree}>
                  Exit
                </button>
              </span>
            </div>
          )}
          {recording && (
            <Dictation
              engine={recording}
              autoStopOnSilence={handsFreeActive}
              handsFree={handsFreeActive}
              onToggleHandsFree={toggleHandsFreeFromBar}
              onResult={insertTranscript}
              onCancel={() => setRecording(null)}
              onError={(m) => onError?.(m)}
            />
          )}
          <textarea
            ref={taRef}
            className="composer-input"
            placeholder={disabled ? disabledHint || "Connecting…" : firstIsolatedRun ? "Describe your first task…" : "Message your agent…"}
            rows={2}
            hidden={Boolean(recording)}
            value={text}
            disabled={disabled}
            onFocus={() => { wantsFocusRef.current = true; controller.signalPresence("composer"); }}
            // A genuine user blur clears the intent; a disable-induced blur leaves
            // `disabled` true here, so we keep the intent and refocus on recovery.
            onBlur={() => { if (!disabled) wantsFocusRef.current = false; }}
            onPaste={(e) => {
              // Pasted images (screenshots) attach like a drop; text pastes fall
              // through to the default textarea behaviour.
              const files = e.clipboardData?.files;
              if (files && files.length && Array.from(files).some((f) => f.type.startsWith("image/"))) {
                e.preventDefault();
                void addFiles(files);
                return;
              }
              // A very long text paste attaches as a Markdown file instead.
              const pasted = e.clipboardData?.getData("text/plain") ?? "";
              const name = longPasteName(pasted, attachments.map((attachment) => attachment.name ?? ""));
              if (name) {
                e.preventDefault();
                void addFiles([new File([pasted], name, { type: "text/markdown" })]);
              }
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setMenuDismissed(false);
              setMenuIndex(0);
              autosize();
            }}
            onKeyDown={(e) => {
              if (isImeKey(e)) return; // the key belongs to an IME candidate, not the composer
              // While the slash menu is open, arrows move the highlight and
              // Enter/Tab accept it — so a command is one keystroke to run.
              if (slashMenu.length > 0) {
                if (e.key === "ArrowDown") { e.preventDefault(); setMenuIndex((i) => Math.min(i + 1, slashMenu.length - 1)); return; }
                if (e.key === "ArrowUp") { e.preventDefault(); setMenuIndex((i) => Math.max(i - 1, 0)); return; }
                if (e.key === "Escape") { e.preventDefault(); setMenuDismissed(true); return; }
                if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                  e.preventDefault();
                  const cmd = slashMenu[Math.min(menuIndex, slashMenu.length - 1)];
                  if (cmd) chooseFromMenu(cmd);
                  return;
                }
              }
              if (mentionCount > 0) {
                if (e.key === "ArrowDown") { e.preventDefault(); setMenuIndex((i) => Math.min(i + 1, mentionCount - 1)); return; }
                if (e.key === "ArrowUp") { e.preventDefault(); setMenuIndex((i) => Math.max(i - 1, 0)); return; }
                if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
                  e.preventDefault();
                  chooseMention(Math.min(menuIndex, mentionCount - 1));
                  return;
                }
              }
              if (mention && e.key === "Escape") { e.preventDefault(); setMenuDismissed(true); return; }
              // ↑/↓ in an empty composer step through this session's sent prompts.
              if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && attachments.length === 0) {
                const input = e.currentTarget;
                const next = stepPromptHistory({ prompts, position: historyPosition, key: e.key, text, caret: input.selectionStart ?? 0 });
                if (next !== undefined) {
                  e.preventDefault();
                  const value = next === null ? "" : prompts[next] ?? "";
                  setHistoryPosition(next);
                  setText(value);
                  setCaret(value.length);
                  // A recalled "/command" or "@file" shouldn't reopen its menu.
                  setMenuDismissed(true);
                  requestAnimationFrame(() => {
                    taRef.current?.setSelectionRange(value.length, value.length);
                    autosize();
                  });
                  return;
                }
              }
              if (e.key !== "Enter" || e.shiftKey) return;
              if (isMobileViewport()) return; // let Enter insert a newline; tap Send to submit
              e.preventDefault();
              submit();
            }}
          />
          <div className="composer-actions" hidden={Boolean(recording)}>
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(e) => void addFiles(e.target.files)}
            />
            <div className="composer-meta">
              <button
                type="button"
                className="btn sm ghost attach-pill"
                onClick={() => fileRef.current?.click()}
                disabled={disabled}
                title="Attach files"
                aria-label="Attach files"
              >
                <span className="pill-glyph"><AttachGlyph /></span>
              </button>
              {pluginActions.length > 0 && (
                <button
                  type="button"
                  className="btn sm ghost attach-pill actions-pill"
                  onClick={() => setPicker("actions")}
                  disabled={disabled}
                  title="Actions from plugins"
                  aria-label="Actions from plugins"
                >
                  <span className="pill-glyph"><ActionsGlyph /></span>
                </button>
              )}
              <button type="button" className="btn sm ghost agent-pill" onClick={() => setPicker("agent")} title={`Agent: ${agentLabel}`}>
                <span className="pill-glyph"><AgentGlyph /></span>
                <span className="pill-label">{agentLabel}</span>
              </button>
              <button
                type="button"
                className="btn sm ghost model-pill"
                data-pending-model={destinationCatalogPending || undefined}
                onClick={() => { if (modelSelectable) setPicker("model"); }}
                disabled={!modelSelectable}
                title={modelSelectable ? `Model: ${modelLabel}` : destinationCatalogPending ? "Choose a model after startup, before your saved first message is sent" : "This agent uses its own default model"}
              >
                <span className="pill-glyph"><ModelGlyph /></span>
                <span className="pill-label">{state.catalogs.currentModel && !destinationCatalogPending ? compactModelLabel(modelLabel, agentLabel) : modelLabel}</span>
              </button>
            </div>

            {/* Voice input sits just left of Send — tap to dictate (server
                transcription when a key is set, on-device Web Speech otherwise). */}
            <button
              type="button"
              className="composer-btn mic"
              onClick={startRecording}
              disabled={disabled}
              title="Voice input"
              aria-label="Voice input"
            >
              <MicGlyph />
            </button>

            {/* Keep Stop available for an empty composer; once the user has
                typed something to steer with, the Send button takes its place. */}
            {working && !canSend && (
              <button
                type="button"
                className={`composer-btn stop${stopping ? " is-stopping" : ""}`}
                onClick={requestStop}
                title={stopping ? "Stopping" : "Stop"}
                aria-label={stopping ? "Stopping current turn" : "Stop current turn"}
                disabled={stopping}
              >
                {stopping ? <><span className="working-dots" aria-hidden><i /><i /><i /></span><span>Stopping…</span></> : (
                  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden><rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor" /></svg>
                )}
              </button>
            )}
            {(!working || canSend) && (
              <button
                type="submit"
                className="composer-btn send"
                disabled={!canSend}
                title={working ? "Steer the current turn" : firstIsolatedRun ? "Launch Machine and send task" : "Send"}
                aria-label={firstIsolatedRun ? "Launch Machine and send task" : working ? "Steer the current turn" : "Send"}
              >
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 19V5" /><path d="m5 12 7-7 7 7" /></svg>
              </button>
            )}
          </div>
        </div>
      </form>
      {picker === "repo" && <RepoPicker state={state} onClose={() => setPicker(null)} />}
      {picker === "sandbox" && <SandboxPicker state={state} onClose={() => setPicker(null)} />}
      {picker === "agent" && <AgentPicker state={state} onClose={() => setPicker(null)} />}
      {picker === "actions" && <ActionsPicker actions={pluginActions} onChoose={runAction} onClose={() => setPicker(null)} />}
      {(picker === "model" || picker === "model-to-send") && modelSelectable && (
        <ModelPicker
          state={state}
          hint={picker === "model-to-send" ? "Choose a model to send your message." : undefined}
          onClose={() => setPicker(null)}
          onChosen={picker === "model-to-send" ? () => { sendOnModel.current = true; } : undefined}
        />
      )}
      {/* Portal to <body>. Like the pickers' Sheet, the viewer is
          `position: fixed` but rendered from deep inside the `.chat` scroll
          container. On iOS a fixed element does NOT escape a scrolling ancestor
          — it anchors to the scrolled content, and its stale compositor layer
          keeps swallowing taps on the composer after it closes, so the
          attachment thumbnails become unclickable ("can't reopen"). At <body>
          it is truly viewport-fixed and tears down cleanly. */}
      {viewing && <ImageViewer key={viewing} src={viewing} name="Attachment preview" onClose={() => setViewing(null)} />}
    </>
  );
}
