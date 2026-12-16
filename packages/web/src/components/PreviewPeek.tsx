// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { controller, useAppSelector } from "../store/useStore.js";
import { seedSessionDraft } from "../shareTarget.js";
import { Panel } from "./Panel.js";
import { Dictation, dictationEngine, NO_DICTATION } from "./Dictation.js";
import { Spinner } from "./Spinner.js";
import { MoreIcon } from "./UiIcons.js";
import type { PromptAttachment } from "@bivy/core";

/** Marks drawn in the preview, as the shell hands them over (see apps.annotate). */
type Mark = { path?: string; viewport: { width: number; height: number }; scroll?: { x: number; y: number }; elementScrolls?: { selector: string; x: number; y: number }[]; dpr?: number; theme?: string; strokes: unknown[]; compare?: number; signals?: Record<string, boolean>;
  /** What the marks named, so a pin can look for them again later. */
  selectors?: string[];
  /** One entry per note, each with its own words: one pin each. */
  notes?: { n: number; words: string; selectors: string[]; strokes: unknown[] }[];
  /** The page's DOM as it looked, so the picture shows that rather than a reload. */
  html?: string };
type Annotated = { image?: { data: string; mimeType: string; name: string }; approximate: boolean; screenshotsOff?: boolean };
const APPROXIMATE = "Picture: retaken on the machine, so it may not show this page’s state (a cart, a sign-in, an open menu). The marks and elements are exact.";

const BLOCKED_KEY = "bivy.previewPeekBlocked";
const BLOCKED_FOR = 7 * 24 * 60 * 60_000;

/** True once this browser refused preview cookies inside Bivy; previews then
 *  open straight in a tab instead of failing in the drawer first. Kept for a
 *  week and only for this browser version: an update (Safari re-enabled
 *  partitioned cookies in 26.2) or a one-off failure gets the drawer back. */
export function peekBlocked(): boolean {
  try {
    const blocked = JSON.parse(localStorage.getItem(BLOCKED_KEY) ?? "null") as { agent?: unknown; at?: unknown } | null;
    return blocked?.agent === navigator.userAgent && typeof blocked.at === "number" && Date.now() - blocked.at < BLOCKED_FOR;
  } catch { return false; }
}
function rememberBlocked(): void {
  try { localStorage.setItem(BLOCKED_KEY, JSON.stringify({ agent: navigator.userAgent, at: Date.now() })); } catch { /* storage unavailable */ }
}

/** An app preview in a drawer over the chat. The framed shell is a separate,
 *  trusted Bivy origin; its messages are drafts for this session's composer
 *  (never sent from here), a report that the browser blocks framed cookies,
 *  or a request to listen. Voice is captured here, never on the preview
 *  origin: audio goes to the node over the encrypted session channel (or
 *  stays in the browser's own dictation), and only the transcript goes back
 *  to the shell's draft box, where it stays editable. */
export function PreviewPeek({ url, name, sessionId, appId, viewId, onClose, onOpenInTab, access, onManage, revoked, docked }: {
  url: string; name: string; sessionId: string; onClose: () => void; onOpenInTab: () => void;
  /** The view shown: Draw asks the machine for a picture of it. */
  appId?: string; viewId?: string;
  access?: ReactNode; onManage?: () => void; revoked?: boolean;
  /** In the side pane beside the chat (see Panel) rather than over it. */
  docked?: boolean;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [blocked, setBlocked] = useState(false);
  const sttConfig = useAppSelector((s) => s.settings.sttConfig);
  const engine = dictationEngine(sttConfig);
  // `stop` counts releases: bumping it finishes the recording like ✓.
  const [listening, setListening] = useState<{ stop: number } | null>(null);
  const origin = new URL(url).origin;
  // Draw: the marked-up picture is being made, or needs the user's choice.
  const [marking, setMarking] = useState<null | { state: "working" } | { state: "off" | "failed"; text: string; mark: Mark; message?: string }>(null);

  const toShell = useCallback((message: Record<string, unknown>) => {
    frame.current?.contentWindow?.postMessage({ source: "bivy", ...message }, origin);
  }, [origin]);
  const canDraw = Boolean(appId && viewId);
  const capabilities = useCallback(() => { toShell({ type: "voice", available: Boolean(engine) }); toShell({ type: "draw", available: canDraw }); }, [engine, canDraw, toShell]);
  // Tell the shell whether it may show its mic and Draw (again when that changes).
  useEffect(() => { capabilities(); }, [capabilities]);

  /** `marked`: these words came from marks, so they become a pin if they are
   *  sent. Staging rather than creating keeps the rule that nothing reaches the
   *  chat, or the agent, until the person sends it. */
  const deliver = useCallback((text: string, attachments: PromptAttachment[] = [], marked = false) => {
    if (!controller.prefillComposer(text, attachments)) seedSessionDraft(localStorage, sessionId, text);
    // The marks' own context, which the message must still carry to be the one
    // these marks went into.
    if (marked && appId && viewId) controller.stagePin({ sessionId, appId, viewId, context: text.trim().slice(-80) });
    setMarking(null);
    onClose();
  }, [sessionId, appId, viewId, onClose]);
  /** The user's words and marks, plus a picture of what they marked: made on
   *  the machine and fetched over the session channel, never the preview's. */
  const addMarked = useCallback(async (text: string, mark: Mark) => {
    if (!appId || !viewId) return deliver(text);
    setMarking({ state: "working" });
    try {
      const result = await controller.appCommand("apps.annotate", sessionId, { appId, viewId, ...mark }) as unknown as Annotated;
      if (result.screenshotsOff || !result.image) { setMarking({ state: "off", text, mark }); return; }
      const image = result.image;
      const attachment: PromptAttachment = { kind: "image", mimeType: image.mimeType, data: image.data, size: Math.round((image.data.length * 3) / 4),
        name: result.approximate ? image.name.replace(/\.png$/, " (approximate).png") : image.name };
      deliver(result.approximate ? `${text}\n${APPROXIMATE}` : text, [attachment], true);
    } catch (e) { setMarking({ state: "failed", text, mark, message: e instanceof Error ? e.message : "Couldn’t take the picture." }); }
  }, [appId, viewId, sessionId, deliver]);
  // Turning screenshots on is the user's explicit choice here, never automatic.
  const enableShots = async (text: string, mark: Mark) => {
    setMarking({ state: "working" });
    try { await controller.setNodeSettings({ appScreenshots: true }); await addMarked(text, mark); }
    catch (e) { setMarking({ state: "failed", text, mark, message: e instanceof Error ? e.message : "Couldn’t turn on screenshots." }); }
  };

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin || event.source !== frame.current?.contentWindow) return;
      const data = event.data as { source?: unknown; type?: unknown; text?: unknown; state?: unknown } | null;
      if (data?.source !== "bivy-preview") return;
      if (data.type === "draft" && typeof data.text === "string") {
        const text = data.text.slice(0, 8000);
        if (!controller.prefillComposer(text)) seedSessionDraft(localStorage, sessionId, text);
        onClose();
      } else if (data.type === "blocked") {
        rememberBlocked();
        setBlocked(true);
      } else if (data.type === "hello") {
        capabilities();
      } else if (data.type === "annotation" && typeof data.text === "string" && (data as { mark?: unknown }).mark) {
        void addMarked(data.text.slice(0, 8000), (data as unknown as { mark: Mark }).mark);
      } else if (data.type === "listen") {
        if (data.state === "start") {
          if (engine) setListening((current) => current ?? { stop: 0 });
          else toShell({ type: "transcript", error: NO_DICTATION });
        } else if (data.state === "stop") setListening((current) => current && { stop: current.stop + 1 });
        else if (data.state === "cancel") setListening(null);
      }
    };
    addEventListener("message", onMessage);
    return () => removeEventListener("message", onMessage);
  }, [origin, sessionId, onClose, engine, toShell, capabilities, addMarked]);

  const done = () => { setListening(null); toShell({ type: "listening", on: false }); };
  return <Panel docked={docked} title={name} ariaLabel={`Preview: ${name}`} onClose={onClose} size="full" autoFocusSearch={false}
    headExtra={<div className="preview-head-actions">
      <button className="btn ghost icon" onClick={onOpenInTab} aria-label="Open in tab ↗" title="Open in tab · Only you"><span aria-hidden>↗</span></button>
      {access}
      {onManage && <button className="btn ghost icon" onClick={onManage} aria-label="App options" title="App options"><MoreIcon size={18} /></button>}
    </div>}>
    {revoked ? <div className="changes-binary" role="status">Access revoked. Open a new preview to continue.</div> : blocked
      ? <div className="changes-binary" role="status">This browser doesn’t allow app previews inside Bivy, so previews will open in a tab on this device. <button className="btn sm" onClick={onOpenInTab}>Open in tab ↗</button></div>
      : <div className="preview-peek-stage">
          {listening && engine && <div className="preview-voice">
            <Dictation engine={engine} stop={listening.stop}
              onResult={(text) => toShell({ type: "transcript", text: text.slice(0, 4000) })}
              onCancel={done} onError={(message) => toShell({ type: "transcript", error: message })} />
          </div>}
          <iframe ref={frame} className="preview-peek" src={url} title={name} referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox"
            // Delegated to Bivy's preview shell, which passes it only to desktop-app viewers.
            allow="clipboard-read; clipboard-write" onLoad={capabilities} />
          {marking && <div className="preview-marking" role={marking.state === "working" ? "status" : "alert"}>
            {marking.state === "working"
              ? <div className="banner inline" data-tone="neutral"><Spinner size="sm" /><span className="banner-text">Adding a picture of what you marked…</span></div>
              : <div className="banner inline" data-tone={marking.state === "off" ? "neutral" : "danger"}>
                  <span className="banner-text">{marking.state === "off"
                    ? "Screenshots are off on this machine, so there’s no picture. Your marks and the elements you marked still go with your words."
                    : `Couldn’t add the picture: ${marking.message}`}</span>
                  <span className="banner-actions">
                    {marking.state === "off"
                      ? <button className="btn primary" onClick={() => void enableShots(marking.text, marking.mark)}>Turn on and add picture</button>
                      : <button className="btn" onClick={() => void addMarked(marking.text, marking.mark)}>Try again</button>}
                    <button className="btn ghost" onClick={() => deliver(marking.text, [], true)}>Add without picture</button>
                  </span>
                </div>}
          </div>}
        </div>}
  </Panel>;
}
