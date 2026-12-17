// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { activationFromState, authProviderForRuntime, cancelAutomationRun, deriveApps, deriveArtifacts, fetchAutomationRun, githubIssueRefFromSource, recordProductMetric, repoFromSource, retryAutomationRun, type GithubQueueItem, type NotificationPreferences, type PromptAttachment, type SessionSummary } from "@bivy/core";
import { useAppState } from "./store/useStore.js";
import { SessionList } from "./components/SessionList.js";
import { BivyMark } from "./components/BivyMark.js";
import { ChatView } from "./components/ChatView.js";
import { SessionLaunchProgressView } from "./components/SessionLaunchProgress.js";
import { Composer } from "./components/Composer.js";
import { ApprovalStack } from "./components/ApprovalCard.js";
import { QuestionStack } from "./components/QuestionCard.js";
import { TurnAttentionCard } from "./components/TurnAttentionCard.js";
import { UpdatePrompt } from "./components/UpdatePrompt.js";
import { SetupNotice } from "./components/SetupNotice.js";
import { NodeSwitcher, TailnetSwitcher } from "./components/NodeSwitcher.js";
import { runtimeBoolean } from "./runtime-config.js";
import { closeSettings, getSettingsRoute, openSettings, setSettingsView, subscribeSettingsRoute } from "./settingsRoute.js";
import { closeAutomations, getAutomationsRoute, openAutomations, setAutomationsSection, subscribeAutomationsRoute } from "./automationsRoute.js";
import { closeLibrary, getLibraryRoute, openLibrary, subscribeLibraryRoute } from "./libraryRoute.js";
import { requestMessageJump } from "./messageJump.js";
// openAutomations({ setup }) is the sole entry for source connection lifecycle.
import { closeRun, getRunRoute, openRun, subscribeRunRoute } from "./runRoute.js";
import { dismissSignInRequest, getSignInRequest, subscribeSignInRequest } from "./signInRequest.js";
import { RunDetails } from "./components/RunDetails.js";
import { SessionMenu } from "./components/SessionMenu.js";
import { TuiLockedView } from "./components/TuiLockedView.js";
import { GithubPill } from "./components/GithubPill.js";
import { RunPill } from "./components/RunPill.js";
import { AppsPill } from "./components/AppsPill.js";
import { classifySource, indexSessionSources, isLiveRunSession, isRunLogSession } from "./sessionSource.js";
import { runtimeSupportsTerminalTakeover } from "./terminalTakeover.js";
import { indexRunEvidence, failingCheckNames } from "./runEvidence.js";
import { SessionChangesSheet, countUniqueEditedFiles } from "./components/SessionChangesSheet.js";
import { ShareDestinationSheet } from "./components/ShareDestinationSheet.js";
import { clearPendingShare, peekPendingShare, peekPendingShareFiles, previewShareLine, seedSessionDraft } from "./shareTarget.js";
import { dropShare, readShare, type SharedItems } from "./shareInbox.js";
import { afterModalHistory } from "./modalHistory.js";
import { usePreviewLanding } from "./usePreviewLanding.js";
import { ForkProgressDialog } from "./components/ForkProgressDialog.js";
import { ArtifactsSheet } from "./components/ArtifactsSheet.js";
import { FilesSheet } from "./components/FilesSheet.js";
import type { FileRef } from "./filePaths.js";
import { AppsSheet } from "./components/AppsSheet.js";
import { ForkSheet } from "./components/ForkSheet.js";
import { useSessionApps } from "./useSessionApps.js";
import { useNewNotes } from "./notesSeen.js";
import { ErrorToast } from "./components/ErrorToast.js";
import { NoticeToast } from "./components/NoticeToast.js";
import { Spinner } from "./components/Spinner.js";
import { StatusDot } from "./components/StatusDot.js";
import { FirstRunModelAuthSheet } from "./components/FirstRunModelAuth.js";
import { NodePicker } from "./components/Pickers.js";
import { ConnectRunner } from "./components/ConnectRunner.js";
import { ConnectAI } from "./components/ConnectAI.js";
import { connectAiDone, readRunPlace, rememberRunPlace, type RunPlace } from "./onboarding.js";
import { EPHEMERAL_MACHINES_ENABLED } from "./flags.js";
import { PwaLifecycleNotice } from "./components/PwaLifecycleNotice.js";
import { clearQueuedPrompts, markPromptQueued, setTurnActive } from "./pwaLifecycle.js";
// The terminal pulls in xterm + its GPU/search/link addons (~a third of the JS
// bundle). It's an on-demand overlay, so load it lazily to keep the initial app
// paint fast; the chunk is fetched the first time the user opens a terminal.
const TerminalOverlay = lazy(() =>
  import("./components/Terminal.js").then((m) => ({ default: m.TerminalOverlay })),
);
const ReadinessChecklist = lazy(() =>
  import("./components/ReadinessChecklist.js").then((m) => ({ default: m.ReadinessChecklist })),
);
// Settings and Automations are URL-backed overlays most sessions never open;
// each is one of the largest components in the app, so they load on demand too.
const Settings = lazy(() => import("./components/Settings.js").then((m) => ({ default: m.Settings })));
const AutomationsView = lazy(() =>
  import("./components/AutomationsView.js").then((m) => ({ default: m.AutomationsView })),
);
const LibraryView = lazy(() => import("./components/LibraryView.js").then((m) => ({ default: m.LibraryView })));
import { onAppVisible } from "./onAppVisible.js";
import { useEdgeSwipe } from "./useEdgeSwipe.js";
import { useModalEscape } from "./modalStack.js";
import { SessionViewToggle, type SessionPaneView } from "./components/SessionViewToggle.js";
import { readSessionView, writeSessionView, type SessionView } from "./sessionView.js";
import { CloseIcon, PanelRightIcon, SearchIcon } from "./components/UiIcons.js";
import { SidePane } from "./components/SidePane.js";
import { PluginPanelView } from "./components/PluginPanel.js";
import { usePluginUi } from "./pluginUi.js";
import { useSidePane, type SidePaneTabId } from "./useSidePane.js";
import { ResizeHandle } from "./components/ResizeHandle.js";
import { SIDEBAR_SIZE, SIDE_PANE_SIZE, usePanelWidth } from "./usePanelWidth.js";
import { controller } from "./store/useStore.js";
import { onAppsSheetRequest, type AppsSheetRequest } from "./appsSheetRequest.js";
import { attentionRank, isUnseen, runStatusLabel, statusClass, type SessionStatusInput } from "./sessionStatus.js";
import { getAppIconBadgeEnabled, getNotificationPreferencesSnapshot, setNotificationPreferencesSnapshot, subscribeNotificationSettings } from "./notificationSettings.js";

const DRAWER_FOCUSABLE = 'a[href],button:not(:disabled),textarea:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex]:not([tabindex="-1"])';

function notificationAllowsAttentionBadge(session: SessionStatusInput, prefs: NotificationPreferences | null): boolean {
  if (!prefs) return true;
  if (session.needsAction || session.status === "needs_action") return prefs.question_asked || prefs.approval_requested;
  if (session.status === "failed") return prefs.session_error;
  if (isUnseen(session)) return prefs.session_done;
  return false;
}

export function App() {
  const state = useAppState();
  const previewLanding = usePreviewLanding();
  const appIconBadgeEnabled = useSyncExternalStore(subscribeNotificationSettings, getAppIconBadgeEnabled);
  const notificationPreferences = useSyncExternalStore(subscribeNotificationSettings, getNotificationPreferencesSnapshot);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Session search + filter stay out of the sidebar until asked for.
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const drawerRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const burgerRef = useRef<HTMLButtonElement>(null);
  // The automation suggestion is a first-mile nudge, not a permanent session
  // control. Once the user has reached activation (the first real assistant
  // answer), consume it immediately so it cannot follow them into later turns
  // or sessions. Keep the old key for backwards compatibility with users who
  // already dismissed it.
  // Settings is URL-backed (#78) — `settingsRoute` mirrors the `/settings` /
  // `/settings/:view` route the same way useAppState mirrors the session
  // store, and is null whenever the URL is on anything else (Settings closed).
  const settingsRoute = useSyncExternalStore(subscribeSettingsRoute, getSettingsRoute);
  // Automations is a first-class destination reached from the sidebar foot,
  // URL-backed the same overlay way Settings is (see automationsRoute.ts).
  const automationsOpen = useSyncExternalStore(subscribeAutomationsRoute, getAutomationsRoute);
  // The Artifacts / Apps pages, the same overlay way (see libraryRoute.ts).
  const libraryOpen = useSyncExternalStore(subscribeLibraryRoute, getLibraryRoute);
  // The routable Run detail screen (/runs/:runId), URL-backed the same overlay
  // way Settings and Automations are (see runRoute.ts). Null whenever the URL is
  // on anything else. A copied Run URL restores this directly on cold load.
  const runRoute = useSyncExternalStore(subscribeRunRoute, getRunRoute);
  // Returning from a GitHub App redirect reloads the SPA — finish in Automations
  // (the sole place for source connections), not Settings.
  const githubAppReturning = state.presentation.githubApp?.returning;
  useEffect(() => {
    if (githubAppReturning) openAutomations({ setup: "github" });
  }, [githubAppReturning]);
  // Full-session file changes sheet — opened from the run pill / summary sheet
  // ("N files edited"), not a card stacked above the composer.
  // On a narrow screen (no side pane) the session's changes can take the main
  // column: a third choice in the Chat | Terminal switch. Not remembered.
  const [changesView, setChangesView] = useState(false);
  useEffect(() => setChangesView(false), [state.activeSession.activeSessionId]);
  // Session/Run artifacts sheet — opened from the run pill ("N artifacts"),
  // mirroring the changes sheet above. The projection itself is a pure fold
  // over the transcript the store already holds (see deriveArtifacts) — no
  // extra round trip to the node.
  const [artifactsSheetOpen, setArtifactsSheetOpen] = useState(false);
  const [filesSheetOpen, setFilesSheetOpen] = useState(false);
  // A plugin panel open as a sheet (narrow screens), by key.
  const [panelSheet, setPanelSheet] = useState<string | null>(null);
  const pluginPanels = usePluginUi().panels;
  // Session apps sheet — opened from the run pill ("N apps"), so a published
  // app stays reachable after its inline launcher card scrolls out of the
  // transcript. Same pure-fold approach as artifacts (see deriveApps). Also
  // where transcript cards and notifications open it, at an app or a view.
  const [appsSheet, setAppsSheet] = useState<AppsSheetRequest | null>(null);
  useEffect(() => onAppsSheetRequest(setAppsSheet), []);
  // On a wide screen these surfaces dock beside the chat instead (see
  // useSidePane); every way of opening one goes through `sidePane.show`.
  const sidePane = useSidePane();
  // A file the agent named in the chat, to show in this session's Files viewer.
  const [filesAt, setFilesAt] = useState<{ sessionId: string; path: string; line?: number; nonce: number } | null>(null);
  const openFilesRef = useRef<() => void>(() => {});
  const activeSessionIdRef = useRef<string | null>(null);
  const openFileAt = useCallback((ref: FileRef) => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    setFilesAt({ sessionId, ...ref, nonce: Date.now() });
    openFilesRef.current();
  }, []);
  const [sidebarWidth, setSidebarWidth] = usePanelWidth(SIDEBAR_SIZE);
  const [paneWidth, setPaneWidth] = usePanelWidth(SIDE_PANE_SIZE);
  const showInSidePane = sidePane.show;
  // An apps request (a transcript card, a notification, the first task's app)
  // lands in the pane's Apps tab when the pane is how apps are shown.
  useEffect(() => { if (appsSheet) showInSidePane("apps"); }, [appsSheet, showInSidePane]);
  // Leaving the session closes it; coming back must not reopen it.
  useEffect(() => setAppsSheet(null), [state.activeSession.activeSessionId]);
  // Fork sheet opened from an inline notice (e.g. "reached its usage limit —
  // Fork to another agent"), so the way past a limit is one tap from the chat.
  const [forkSheetOpen, setForkSheetOpen] = useState(false);
  // A share-sheet landing stashed its payload before mount (see shareTarget.ts
  // / main.tsx); the destination sheet below lets the user pick where it goes.
  // Shares always arrive via a full page load, so a mount-time read is enough.
  const [pendingShare, setPendingShare] = useState<string | null>(() => peekPendingShare(sessionStorage));
  const listMachineApps = useCallback(() => controller.listMachineApps(), []);
  // Shared images wait in the device's share inbox (shareInbox.ts) until placed.
  const [sharedFiles, setSharedFiles] = useState<{ id: string; items: SharedItems } | null>(null);
  useEffect(() => {
    const id = peekPendingShareFiles(sessionStorage);
    if (!id) return;
    void readShare(id).then((items) => { if (items) setSharedFiles({ id, items }); else clearPendingShare(sessionStorage); }, () => clearPendingShare(sessionStorage));
  }, []);
  // Images go to the chosen session's composer once it's showing (text can be
  // stored ahead of time, attachments can't): retried until a composer takes them.
  const [shareDelivery, setShareDelivery] = useState<{ sessionId: string | null; text: string; attachments: PromptAttachment[]; inbox: string } | null>(null);
  useEffect(() => {
    if (!shareDelivery || (state.activeSession.activeSessionId ?? null) !== shareDelivery.sessionId) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = () => {
      if (controller.prefillComposer(shareDelivery.text, shareDelivery.attachments)) { void dropShare(shareDelivery.inbox); setShareDelivery(null); }
      else if (++tries < 50) timer = setTimeout(attempt, 100);
    };
    timer = setTimeout(attempt, 0);
    return () => clearTimeout(timer);
  }, [shareDelivery, state.activeSession.activeSessionId]);
  const artifacts = useMemo(() => deriveArtifacts(state.activeSession.transcript), [state.activeSession.transcript]);
  const apps = useMemo(() => deriveApps(state.activeSession.transcript), [state.activeSession.transcript]);
  // The node's live count also covers adopted servers and detected ones not
  // previewed yet, so a dev server any agent starts shows on the run pill.
  const currentSession = state.sessionIndex.sessions.find((s) => s.sessionId === state.activeSession.activeSessionId);
  const liveApps = useSessionApps(currentSession?.sessionId, currentSession ? statusClass(currentSession) === "working" : false);
  const newNotes = useNewNotes(currentSession?.sessionId, liveApps.noteTimes);
  const [terminalOpen, setTerminalOpen] = useState(false);
  /** A live `bivy run` PTY selected from the sidebar; null means open the
   * ordinary shell terminal for the active chat/node. */
  const [terminalTarget, setTerminalTarget] = useState<string | null>(null);
  /** True when the open/opening terminal is the standalone (session-less)
   *  one — always the selected node's default workspace, never the active
   *  chat's cwd. See #460. */
  const [terminalStandalone, setTerminalStandalone] = useState(false);
  /** "Continue in terminal": the overlay hands the active chat session off to
   *  the runtime's interactive TUI (the reverse of "continue in chat"). */
  const [terminalTui, setTerminalTui] = useState(false);
  // A command a question card asks the user to run (`bivy ask --run`), typed
  // into a fresh session terminal when it opens.
  const [terminalInput, setTerminalInput] = useState<string | null>(null);
  /** A live run-terminal the user picked from the sidebar, before they choose
   *  Open terminal vs Use chat. The first screen for an in-terminal session —
   *  mirrors TuiLockedView for chat sessions that already have a TUI open. */
  const [pendingRunTerm, setPendingRunTerm] = useState<{ termId: string; nodeId?: string } | null>(null);
  // Node picker for the standalone terminal button — only shown when there's
  // more than one node to choose from (see openStandaloneTerminal).
  const [terminalNodePicker, setTerminalNodePicker] = useState(false);
  // Polled at the app level so the GitHub Queue settings panel has data ready
  // the moment it opens — see #388. Hosted-only: the queue is account-level
  // control-plane state, unavailable in direct mode.
  const [githubQueue, setGithubQueue] = useState<GithubQueueItem[] | null>(null);
  // Ids of attention items the user has already looked at (opened the mobile
  // session drawer since they arrived). Drives the red dot on the ☰ burger:
  // it lights only for attention that appeared while the list was out of view.
  // In-memory by design — a reload re-surfaces current attention, which is the
  // safe default (better to re-show than to silently swallow a blocked agent).
  const [seenAttn, setSeenAttn] = useState<Set<string>>(() => new Set());
  const refreshGithubQueue = useCallback(() => {
    if (controller.direct || !state.connection.signedIn) return;
    controller.fetchGithubQueue().then(setGithubQueue).catch(() => {});
  }, [state.connection.signedIn]);
  useEffect(() => {
    if (controller.direct || !state.connection.signedIn) return;
    const refresh = refreshGithubQueue;
    refresh();
    const stopObserving = onAppVisible(refresh);
    const id = setInterval(() => {
      if (document.visibilityState !== "hidden") refresh();
    }, 30000);
    return () => { clearInterval(id); stopObserving(); };
  }, [refreshGithubQueue, state.connection.signedIn]);
  // Being in the app is the cue to wake a sleeping cloud computer, so it is up
  // before the first message rather than after it (controller.signalPresence
  // decides whether this person works on one). The node list is what says a
  // computer exists and sleeps, so the open signal waits for it.
  const nodesKnown = state.connection.nodes.length > 0;
  useEffect(() => {
    if (controller.direct || !state.connection.signedIn || !nodesKnown) return;
    controller.signalPresence("app-open");
    return onAppVisible(() => controller.signalPresence("app-visible"));
  }, [state.connection.signedIn, nodesKnown]);
  useEffect(() => {
    if (controller.direct || !state.connection.signedIn) return;
    controller.getNotificationPreferences().then(setNotificationPreferencesSnapshot).catch(() => {});
  }, [state.connection.signedIn]);
  // sessionId → the run that produced it, joined from the queue's evidence.
  // Feeds the sidebar's exception hints and the run pill's outcome. Declared up
  // here (not by activeSession below) so the hook stays above any early return.
  const runEvidence = useMemo(() => indexRunEvidence(githubQueue), [githubQueue]);
  const sessionSources = useMemo(() => indexSessionSources(githubQueue), [githubQueue]);
  // The session list replaced the Inbox. Count its Needs attention rows, not
  // legacy adverts, provider expiry, or historical automation/queue failures
  // that have no corresponding attention row in the app. Count each session
  // once, across all machines (independent of drawer search/filter state).
  const attentionSessions = useMemo(() => state.sessionIndex.sessions.filter(
    (session) => attentionRank(session) > 0,
  ), [state.sessionIndex.sessions]);
  const appIconBadgeCount = useMemo(() => {
    if (!appIconBadgeEnabled) return 0;
    return attentionSessions.filter((session) => notificationAllowsAttentionBadge(session, notificationPreferences)).length;
  }, [appIconBadgeEnabled, attentionSessions, notificationPreferences]);
  // Something needs the user that they haven't seen yet → the ☰ burger wears a
  // red dot. Opening the session drawer (openDrawer) marks the current set seen.
  const attnUnseen = attentionSessions.some((session) => !seenAttn.has(session.sessionId));
  const openDrawer = useCallback(() => {
    setDrawerOpen(true);
    setSeenAttn(new Set(attentionSessions.map((session) => session.sessionId)));
  }, [attentionSessions]);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  // Attention must remain visible when Bivy is a background tab or installed
  // PWA. Mirror the session list's content-free attention count into browser
  // chrome, while the OS app badge follows the user's notification/badge choices
  // (including zero to remove old Inbox badges).
  useEffect(() => {
    const titleCount = attentionSessions.length;
    const badgeCount = appIconBadgeCount;
    document.title = titleCount > 0 ? `(${titleCount}) Bivy` : "Bivy";
    const badge = navigator as Navigator & {
      setAppBadge?: (contents?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    const syncBadge = () => {
      const update = badgeCount > 0 ? badge.setAppBadge?.(badgeCount) : badge.clearAppBadge?.();
      void update?.catch(() => {}); // unsupported/blocked badge APIs are non-fatal
    };
    syncBadge();
    // An installed PWA can resume without a React count change. Retry even
    // zero: an OS badge may outlive a suspended/blocked background update.
    const stopObserving = onAppVisible(syncBadge);
    return () => {
      stopObserving();
      document.title = "Bivy";
      // Do not clear here: effect cleanup also runs before a count update,
      // and that asynchronous clear can race the replacement setAppBadge.
    };
  }, [appIconBadgeCount, attentionSessions.length]);
  // Signed in on the hosted app but no node yet: poll for a newly-installed
  // machine so the empty state advances to the live app the moment the node
  // dials in — the user shouldn't have to hit "Refresh nodes" after running the
  // installer. Stops as soon as a node is selected (the card disappears).
  const awaitingNode = !controller.direct && state.connection.signedIn && !state.connection.currentNodeId;
  useEffect(() => {
    if (!awaitingNode) return;
    const refresh = () => {
      if (document.visibilityState !== "hidden") void controller.refreshNodes();
    };
    refresh();
    const id = setInterval(refresh, 4000);
    const stopObserving = onAppVisible(refresh);
    return () => { clearInterval(id); stopObserving(); };
  }, [awaitingNode]);
  const online = state.connection.status === "online";
  useEffect(() => setTurnActive(state.activeSession.working), [state.activeSession.working]);
  useEffect(() => { if (online) clearQueuedPrompts(); }, [online]);
  const activation = useMemo(() => activationFromState({
    direct: controller.direct,
    signedIn: state.connection.signedIn,
    status: state.connection.status,
    runtimes: state.catalogs.runtimes,
    readiness: state.catalogs.activationReadiness,
  }), [state.catalogs.activationReadiness, state.catalogs.runtimes, state.connection.signedIn, state.connection.status]);
  // Latch: has this client ever had a live connection this run? Once true, we
  // treat the WHOLE transient reconnect window as still-composable — not just the
  // brief "reconnecting" beat, but the redial's "connecting" and any re-pair
  // "linking"/"pairing" phases it passes through on the way back. A ref (not
  // state) because it only ever flips false→true and must never itself force a
  // render; status changes already re-render.
  const everConnectedRef = useRef(false);
  if (online) everConnectedRef.current = true;

  // A node blip flips the status through "reconnecting" → "connecting" → back to
  // "online" (often several times as the backoff loop retries). Don't tear the
  // composer out from under the user for that: keep it typable and let a send
  // queue on the transport (it flushes the moment the socket is back), exactly
  // like a messaging app that stays composable through a signal drop.
  //
  // Crucially this must span the *entire* reconnect, including the redial's
  // "connecting" phase. Earlier this only spared "reconnecting", so every redial
  // still flipped the textarea `disabled` true for its "connecting" leg — and a
  // disabled field is blurred by the browser (mobile also drops the keyboard),
  // which can't be re-summoned programmatically without a user gesture. That was
  // the "composer loses focus / keyboard disappears, several times in short
  // order" churn. Keeping `disabled` stable across the reconnect means focus is
  // never lost in the first place.
  //
  // The textarea only truly locks when we're offline, or still doing the very
  // first connect (no prior live pipe, nothing to preserve, and typing can't be
  // queued to a node we've never reached).
  const transientReconnect =
    state.connection.status === "reconnecting" ||
    (everConnectedRef.current &&
      (state.connection.status === "connecting" || state.connection.status === "linking" || state.connection.status === "pairing"));
  // The active session is being driven by its interactive TUI (single writer):
  // chat sends are refused by the node until the TUI exits. Rather than let a
  // send fail with an error, lock the composer and show a banner offering to
  // jump to the terminal or take the session back into chat.
  const activeTuiLocked = Boolean(state.activeSession.activeSessionId && state.sessionIndex.tuiSessions.includes(state.activeSession.activeSessionId));
  // The open session's runtime can hand itself to its native interactive TUI on
  // the node (capability `interactiveTui`, online). Prefer the live session's
  // runtime identity; older/remote summaries may omit runtimeId, so fall back to
  // the active-session projection. Used by the Chat | Terminal toggle below.
  const activeSession = state.sessionIndex.sessions.find((s) => s.sessionId === state.activeSession.activeSessionId);
  const activeRuntimeId = activeSession?.runtimeId ?? state.activeSession.activeRuntimeId;
  const activeRuntimeCaps = state.catalogs.runtimes.find((r) => r.id === activeRuntimeId)?.capabilities as
    | { interactiveTui?: boolean }
    | undefined;
  const canContinueInTerminal = online && Boolean(activeRuntimeCaps?.interactiveTui);
  // Chat | Terminal for the open session (topbar toggle). Terminal is the LIVE
  // agent, not a bare shell: it resumes or attaches to the session's interactive
  // TUI on the node (single writer — the composer locks while it runs), so both
  // views drive the same conversation. Switching back to Chat takes the session
  // back (stops the TUI; the node rebuilds it from disk and the composer unlocks).
  const activeSessionId = state.activeSession.activeSessionId;
  // The chosen view, tracked with the session it belongs to. The stored choice is
  // read during render (not in an effect) so switching sessions never leaves one
  // render showing the previous session's view — which would briefly mount the
  // terminal and resume a TUI for a session that should have opened in chat.
  const [viewState, setViewState] = useState<{ id: string | null; view: SessionView }>(
    () => ({ id: activeSessionId, view: readSessionView(sessionStorage, activeSessionId) }));
  let sessionView = viewState.view;
  if (viewState.id !== activeSessionId) {
    sessionView = readSessionView(sessionStorage, activeSessionId);
    setViewState({ id: activeSessionId, view: sessionView });
  }
  const setSessionView = useCallback((view: SessionView) => {
    if (activeSessionId) writeSessionView(sessionStorage, activeSessionId, view);
    // Leaving Terminal for Chat hands the session back: stop the single-writer TUI
    // so the composer unlocks (only when one is actually live for this session).
    if (view === "chat" && activeSessionId && state.sessionIndex.tuiSessions.includes(activeSessionId)) {
      controller.closeSessionTui(activeSessionId);
    }
    setViewState({ id: activeSessionId, view });
  }, [activeSessionId, state.sessionIndex.tuiSessions]);
  // Only offered when the runtime advertises an interactive TUI and we're online,
  // so the toggle always means "the live agent." The lock (activeTuiLocked) does
  // NOT hide it — the user needs it to switch back to Chat while the TUI runs.
  const canToggleSessionView = Boolean(activeSessionId) && canContinueInTerminal && !pendingRunTerm;
  // Render the embedded terminal whenever the user has chosen it — independent of
  // the TUI lock, so the view we launched isn't swapped out for the lock banner
  // once `terminal.tui {active:true}` arrives from our own TUI.
  const showSessionTerminal = canToggleSessionView && sessionView === "terminal";
  // Served by the node over Tailscale: switch between your tailnet's machines.
  const showTailnetSwitcher = controller.direct && runtimeBoolean("directNode", false);
  const showNodeSwitcher = (!controller.direct && !controller.solo) || showTailnetSwitcher;
  // When the node is an offline-but-resumable ephemeral machine (a suspended
  // Sprite we hold the key for), keep the composer usable: sending IS the resume
  // gesture — controller.sendPrompt wakes the machine and replays the message.
  // A picked-but-unlaunched ephemeral runner also keeps the composer usable:
  // sending IS the launch — controller.sendPrompt provisions the machine, binds
  // the session, and replays the message once it's online (no launch button).
  // A guest who can only view a teammate's session reads it but can't type.
  const viewOnlyGuest = activeSession?.guestMode === "view";
  const canCompose = (online || transientReconnect || controller.isCurrentNodeResumable() || Boolean(state.draft.ephemeralConfig)) && !activeTuiLocked && !viewOnlyGuest;

  // Left-edge swipe opens the sidebar drawer; swipe-left closes it (mobile).
  useEdgeSwipe({ isOpen: drawerOpen, onOpen: openDrawer, onClose: closeDrawer, maxWidth: 900 });
  useModalEscape(closeDrawer, drawerOpen);

  // The mobile sidebar obscures the main pane, so it behaves as a modal
  // navigation drawer: focus enters it, cannot tab into the covered composer,
  // and returns to the burger after dismissal. `inert` also removes the main
  // pane from the accessibility tree while the drawer is open.
  useEffect(() => {
    if (!drawerOpen) return;
    const drawer = drawerRef.current;
    const main = mainRef.current;
    const burger = burgerRef.current;
    main?.setAttribute("inert", "");
    const focusables = () => drawer ? Array.from(drawer.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE)) : [];
    const frame = requestAnimationFrame(() => {
      (drawer?.querySelector<HTMLElement>(".sidebar-close") ?? drawer)?.focus();
    });
    const containFocus = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const items = focusables();
      if (!items.length) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !drawer?.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !drawer?.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", containFocus);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", containFocus);
      main?.removeAttribute("inert");
      burger?.focus();
    };
  }, [drawerOpen]);

  // Run an inline notice action button (e.g. a node-emitted "/new"). Declared
  // before any early return so hook order stays stable across renders (stable
  // identity too — controller is a singleton — so ChatView's memoized entries
  // aren't forced to re-render on every update).
  const runCommand = useCallback((name: string, _args?: string) => {
    if (name.startsWith("connect-provider:")) {
      const provider = name.slice("connect-provider:".length);
      const nodeId = state.connection.currentNodeId;
      if (provider && nodeId) controller.store.setNeedsModelAuth({ nodeId, provider });
      return;
    }
    // "My credential is broken" — raise the sign-in sheet for the provider we
    // could name (subscription OAuth or API key, whichever that provider
    // offers), else Settings → Providers & credentials, which covers every one.
    if (name === "fix-auth" || name.startsWith("fix-auth:")) {
      const provider = name.startsWith("fix-auth:") ? name.slice("fix-auth:".length) : "";
      const nodeId = state.connection.currentNodeId;
      if (provider && nodeId) controller.store.setNeedsModelAuth({ nodeId, provider });
      else openSettings("providers");
      return;
    }
    // A new turn makes the agent re-read its credential (refreshing an expired
    // sign-in on the way), then picks the interrupted work back up.
    if (name === "retry-auth") {
      controller.sendPrompt("Continue — your previous request failed to authenticate. Pick up exactly where you left off.");
      return;
    }
    if (name.startsWith("retry-at-reset:")) { controller.setLimitRetry(true); return; }
    if (name === "choose-model") { controller.openModelPicker(); return; }
    switch (name) {
      case "/new": controller.newSession(); break;
      case "fork": setForkSheetOpen(true); break;
      // The conversation no longer fits the agent's context window: carry it
      // into a new session of the same agent as the bounded hand-off summary.
      case "continue-fresh": {
        const sessionId = controller.store.getState().activeSession.activeSessionId;
        if (sessionId) void controller.forkSession(sessionId, { fresh: true }).catch(() => {});
        break;
      }
      case "cancel-resume": controller.setLimitRetry(false); break;
      case "/resume":
        // Manual resume: continue the turn a restart interrupted. Sent as a normal
        // prompt to the active session so it streams and re-arms the turn state.
        controller.sendPrompt(
          "Please continue — your previous turn was interrupted by a restart before it finished. Pick up exactly where you left off and finish what you were doing.",
        );
        break;
    }
  }, [state.connection.currentNodeId]);

  // Where a credential-shaped error should send the user. Agents report most
  // auth failures as prose ("Failed to authenticate: OAuth session expired…")
  // with no provider attached, so resolve it from the agent running the session
  // and the provider behind its model; with neither, the error still gets a
  // route — Settings → Providers & credentials (see runCommand).
  const authAction = useMemo(() => {
    const runtimeId = state.activeSession.activeRuntimeId ?? state.catalogs.selectedAgentId;
    const modelProvider = state.catalogs.currentModel?.provider;
    const provider = authProviderForRuntime(runtimeId, typeof modelProvider === "string" ? modelProvider : undefined);
    return provider ? `fix-auth:${provider}` : "fix-auth";
  }, [state.activeSession.activeRuntimeId, state.catalogs.selectedAgentId, state.catalogs.currentModel]);

  // Standalone (session-less) terminal: opened from the sidebar button, always
  // scoped to a node's default workspace rather than any chat session. Skips
  // straight to that node when there's only one to choose from — direct/local
  // mode always has exactly one, and a fresh relay account often does too —
  // otherwise it opens a node picker (defaulting to the current node) so the
  // user can send it to a different node. See #460.
  const openStandaloneTerminal = useCallback(() => {
    setDrawerOpen(false);
    // Same lazy-refresh guard as the sidebar's node filter (SessionList): the
    // node list is fetched once on connect, but refresh it defensively here too
    // so a stale-empty list can't be misread as "only one node" and wrongly
    // skip the picker.
    if (!controller.direct && state.connection.nodes.length === 0) void controller.refreshNodes();
    if (controller.direct || state.connection.nodes.length <= 1) {
      setTerminalTarget(null);
      setTerminalStandalone(true);
      setTerminalTui(false);
      setTerminalOpen(true);
      return;
    }
    setTerminalNodePicker(true);
  }, [state.connection.nodes]);

  const runInTerminal = useCallback((command: string) => {
    setTerminalTarget(null);
    setTerminalStandalone(false);
    setTerminalTui(false);
    setTerminalInput(command);
    setTerminalOpen(true);
  }, []);

  const pickTerminalNode = useCallback(
    (nodeId: string) => {
      setTerminalNodePicker(false);
      if (!controller.direct && nodeId !== state.connection.currentNodeId) controller.switchNode(nodeId);
      setTerminalTarget(null);
      setTerminalStandalone(true);
      setTerminalTui(false);
      setTerminalOpen(true);
      setDrawerOpen(false);
    },
    [state.connection.currentNodeId],
  );

  // A `bivy run` terminal picked from the sidebar (SessionList's runTerminals
  // rows) now carries the id of whichever node owns it — that row may not
  // belong to the currently connected node at all, since the sidebar shows
  // every node's terminals (issue #99). Attaching sends over the live
  // transport, so a cross-node pick must switch (and wait for the new node to
  // come online) before opening the overlay, the same way openSessionOnNode
  // does for chat sessions.
  //
  // We do NOT open the terminal overlay immediately: a live run is a
  // single-writer conversation, so the first screen is the same choice the
  // TUI-locked chat path shows — Open terminal / Use chat (when takeover is
  // supported). Auto-opening the PTY was the regression that skipped that
  // handoff and hid "Continue in chat".
  const pickTerminal = useCallback(
    (termId: string, nodeId?: string, targetSessionId?: string, targetEpoch?: number) => {
      const select = () => {
        if (targetSessionId && !controller.isCurrentSessionTarget(targetSessionId, targetEpoch)) return;
        setPendingRunTerm({ termId, nodeId });
        setTerminalOpen(false);
        setTerminalTarget(null);
        setTerminalStandalone(false);
        setTerminalTui(false);
      };
      setDrawerOpen(false);
      if (!controller.direct && nodeId && nodeId !== state.connection.currentNodeId) {
        void controller.connectToNode(nodeId).then(select).catch((err) => {
          if (!targetSessionId || controller.isCurrentSessionTarget(targetSessionId, targetEpoch)) {
            controller.store.setError(err instanceof Error ? err.message : String(err));
          }
        });
        return;
      }
      select();
    },
    [state.connection.currentNodeId],
  );

  // A finished `bivy run` that kept only its terminal scrollback (source
  // "cli:log"): show that log read-only in the terminal overlay. The overlay
  // attaches by id; the node replays the stored output and the exit, so no
  // shell is opened and nothing can be typed into it. Cross-node rows switch
  // first, like pickTerminal.
  const openRunLog = useCallback(
    (sessionId: string, nodeId?: string, targetEpoch?: number) => {
      const show = () => {
        if (!controller.isCurrentSessionTarget(sessionId, targetEpoch)) return;
        setPendingRunTerm(null);
        setTerminalTarget(sessionId);
        setTerminalStandalone(true);
        setTerminalTui(false);
        setTerminalOpen(true);
      };
      setDrawerOpen(false);
      if (!controller.direct && nodeId && nodeId !== state.connection.currentNodeId) {
        void controller.connectToNode(nodeId).then(show).catch((err) => {
          controller.store.setError(err instanceof Error ? err.message : String(err));
        });
        return;
      }
      show();
    },
    [state.connection.currentNodeId],
  );

  const openPendingRunTerminal = useCallback(() => {
    if (!pendingRunTerm) return;
    setTerminalTarget(pendingRunTerm.termId);
    setTerminalStandalone(false);
    setTerminalTui(false);
    setTerminalOpen(true);
    // Keep pendingRunTerm so closing the overlay returns to the handoff screen
    // rather than dumping the user on an empty chat.
  }, [pendingRunTerm]);

  const takeoverPendingRun = useCallback(() => {
    if (!pendingRunTerm) return;
    // Clear the handoff immediately so the next openSession (from
    // terminal.takeover.result) paints the chat rather than this screen.
    const pending = pendingRunTerm;
    setPendingRunTerm(null);
    // If the node can't take it over, the run is still live: come back to its
    // handoff screen (the error shows as a toast) instead of an empty draft.
    const off = controller.onTerminal((event) => {
      const result = event as { type?: string; termId?: string; ok?: boolean };
      if (result.type !== "terminal.takeover.result" || result.termId !== pending.termId) return;
      off();
      if (!result.ok) setPendingRunTerm(pending);
    });
    controller.sendTerminal({ kind: "terminal.takeover", termId: pending.termId });
  }, [pendingRunTerm]);

  // Drop the run-terminal handoff if its live PTY disappears (exited/takeover).
  useEffect(() => {
    if (!pendingRunTerm) return;
    if (!state.sessionIndex.runTerminals.some((t) => t.termId === pendingRunTerm.termId)) {
      setPendingRunTerm(null);
    }
  }, [pendingRunTerm, state.sessionIndex.runTerminals]);

  // "Continue in terminal": open the overlay bound to the active chat session in
  // interactive-TUI mode. The overlay sends `terminal.open.tui`, which resumes
  // this same conversation in the runtime's native CLI — the reverse of the
  // terminal's "continue in chat" (takeover). Gated on the session runtime's
  // `interactiveTui` capability at the Chat | Terminal toggle.
  const continueInTerminal = useCallback(() => {
    setTerminalTarget(null);
    setTerminalStandalone(false);
    setTerminalTui(true);
    setTerminalOpen(true);
  }, []);

  // "Take over in chat" from the TUI lock banner: ask the node to stop the TUI
  // that owns the active session; it rebuilds the session from disk and
  // broadcasts `terminal.tui {active:false}`, which unlocks the composer.
  const takeoverInChat = useCallback(() => {
    if (state.activeSession.activeSessionId) controller.closeSessionTui(state.activeSession.activeSessionId);
  }, [state.activeSession.activeSessionId]);

  // A "finished" notification for a run that changed the app lands on its review card.
  useEffect(() => {
    const review = new URLSearchParams(location.search).get("review");
    if (review && state.activeSession.activeSessionId) requestMessageJump(state.activeSession.activeSessionId, { reviewId: review });
  }, [state.activeSession.activeSessionId]);
  // …and opens its live preview straight away, once the card is loaded; closing
  // the preview leaves you on the card.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const reviewId = params.get("review");
    if (!reviewId || !state.activeSession.activeSessionId || state.connection.status !== "online") return;
    const review = state.activeSession.transcript.find((entry) => entry.review?.id === reviewId)?.review;
    if (!review) return;
    params.delete("review");
    history.replaceState(history.state, "", `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`);
    setAppsSheet({ sessionId: review.sessionId, appId: review.appId, openView: { viewId: review.viewId, path: review.path } });
  }, [state.activeSession.activeSessionId, state.activeSession.transcript, state.connection.status]);
  // A "reviewer notes" notification opens the Apps sheet at that app, once.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const appId = params.get("apps");
    if (!appId || !state.activeSession.activeSessionId) return;
    params.delete("apps");
    history.replaceState(history.state, "", `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`);
    if (!/^[a-f0-9]{32}$/.test(appId)) return;
    setAppsSheet({ sessionId: state.activeSession.activeSessionId, appId });
  }, [state.activeSession.activeSessionId]);
  // "Show me the app" on a finished notification: capture it now, once.
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const sessionId = state.activeSession.activeSessionId;
    if (params.get("show") !== "1" || !sessionId || state.connection.status !== "online") return;
    params.delete("show");
    history.replaceState(history.state, "", `${location.pathname}${params.size ? `?${params}` : ""}${location.hash}`);
    void controller.appCommand("apps.showMe", sessionId).catch((e: unknown) => controller.store.setError(e instanceof Error ? e.message : "Couldn't show the app"));
  }, [state.activeSession.activeSessionId, state.connection.status]);

  // Push taps and copied inbox links use the same `attention` target. Wait until
  // the owning session's live card has arrived, then reveal and focus it.
  useEffect(() => {
    const attention = new URLSearchParams(location.search).get("attention");
    if (!attention || !state.activeSession.activeSessionId) return;
    const target = document.getElementById(`attention-${encodeURIComponent(attention)}`);
    if (!target) return;
    target.scrollIntoView({ block: "center" });
    target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  }, [state.activeSession.activeSessionId, state.activeSession.approvals, state.activeSession.questions, state.activeSession.turnAttentions]);

  // Approval/question cards render inline in the active session's chat scroll.
  // Keep these hooks before the auth gate so every render calls hooks in the
  // same order, including the sign-in → app-shell transition.
  const activeApprovals = useMemo(
    () => state.activeSession.approvals.filter((a) => !a.sessionId || a.sessionId === state.activeSession.activeSessionId),
    [state.activeSession.approvals, state.activeSession.activeSessionId],
  );
  const activeQuestions = useMemo(
    () => state.activeSession.questions.filter((q) => !q.sessionId || q.sessionId === state.activeSession.activeSessionId),
    [state.activeSession.questions, state.activeSession.activeSessionId],
  );
  const activeTurnAttention = useMemo(
    () => state.activeSession.turnAttentions.find((a) => a.sessionId === state.activeSession.activeSessionId),
    [state.activeSession.turnAttentions, state.activeSession.activeSessionId],
  );
  // The agent asking for something lives in the chat: bring it back into view.
  const needsAnswer = activeApprovals.length + activeQuestions.length + (activeTurnAttention ? 1 : 0);
  useEffect(() => { if (needsAnswer > 0) setChangesView(false); }, [needsAnswer]);
  const attentionFooterRef = useRef<HTMLDivElement>(null);
  const attentionKey = [activeApprovals[0]?.id, activeQuestions[0]?.id, activeTurnAttention?.sessionId].filter(Boolean).join(":");
  useEffect(() => {
    if (!attentionKey) return;
    requestAnimationFrame(() => attentionFooterRef.current?.querySelector<HTMLElement>("[data-attention-card]")?.focus());
  }, [attentionKey]);

  // Keep header/footer element identities stable across unrelated App renders so
  // memo(ChatView) and its auto-follow useLayoutEffect skip redundant work.
  const activeLaunchProgress = activeSession?.launchProgress;
  const activePendingLaunch = activeSession?.pendingLaunch;
  const activeRowSessionId = activeSession?.sessionId;
  const chatHeader = useMemo(
    () => activeLaunchProgress && activeRowSessionId ? (
      <SessionLaunchProgressView
        progress={activeLaunchProgress}
        onChooseModel={model => controller.chooseLaunchModel(activeRowSessionId, model)}
        onRefreshModels={() => controller.refreshLaunchModels(activeRowSessionId)}
        onSetupCredentials={async () => {
          try {
            await controller.setupManagedCredentials();
          } catch (error) {
            controller.store.setError(error instanceof Error ? error.message : String(error));
          }
        }}
        onRetryLaunch={activePendingLaunch ? async () => {
          try {
            await controller.retryPendingLaunch(activeRowSessionId);
          } catch (error) {
            controller.store.setError(error instanceof Error ? error.message : String(error));
          }
        } : undefined}
      />
    ) : undefined,
    [activeLaunchProgress, activePendingLaunch, activeRowSessionId],
  );
  const chatFooter = useMemo(
    () => (
      <div className="attention-footer" ref={attentionFooterRef} role="region" aria-live="polite" aria-label="Agent needs your response">
        <ApprovalStack approvals={activeApprovals} onResolve={(id, ok, remember) => controller.resolveApproval(id, ok, remember)} />
        <QuestionStack
          questions={activeQuestions}
          onAnswer={(id, sessionId, answers) => controller.answerQuestion(id, sessionId, answers)}
          onCancel={(id, sessionId) => controller.cancelQuestion(id, sessionId)}
          onRunInTerminal={runInTerminal}
        />
        {activeTurnAttention && (
          <TurnAttentionCard
            attention={activeTurnAttention}
            onResolve={(sessionId, action) => controller.resolveTurnAttention(sessionId, action)}
          />
        )}
      </div>
    ),
    [activeApprovals, activeQuestions, activeTurnAttention, runInTerminal],
  );

  // Auth/setup gates, derived from reactive store fields (not read live off
  // localStorage) so signing in swaps the sign-in screen for the app shell the
  // instant the token lands — no page reload needed. `direct` (local/loopback
  // mode) never gates on a control-plane session.
  const needsAuth = !controller.direct && !controller.solo && !state.connection.signedIn;
  // A solo pairing never hits the auth gate, but account-only surfaces
  // (Automations, cloud machine profiles) can summon the sign-in screen on
  // demand — see signInRequest.ts. Dismissable, unlike the boot-time gate.
  const signInRequested = useSyncExternalStore(subscribeSignInRequest, getSignInRequest);
  // A first session starts by connecting a real machine. Workspace choice comes
  // afterward: the default/local workspace needs no GitHub authorization, while
  // the repo picker can authorize GitHub only when the user requests it.
  const needsNode = !controller.direct && state.connection.signedIn && !state.connection.currentNodeId;

  // First run: agents run on Bivy Cloud when the deployment offers it and the
  // account has no computer of its own (the user can switch to their own), then
  // the AI accounts they use, asked once before the first session.
  const firstRun = !state.activeSession.activeSessionId && state.sessionIndex.sessions.length === 0;
  const [runPlace, setRunPlace] = useState<RunPlace | null>(readRunPlace);
  const [aiDone, setAiDone] = useState(connectAiDone);
  const [readinessDismissed, setReadinessDismissed] = useState(false);
  useEffect(() => { setReadinessDismissed(false); }, [state.connection.currentNodeId]);
  // null until the deployment says whether it offers a cloud, so the install
  // screen (which creates an install command) never flashes before the choice.
  const [cloudAvailable, setCloudAvailable] = useState<boolean | null>(null);
  // Non-null while the cloud machine is being started, with the error if it failed.
  const [cloudStart, setCloudStart] = useState<{ error?: string } | null>(null);
  const askCloud = EPHEMERAL_MACHINES_ENABLED && !controller.direct && state.connection.signedIn && firstRun;
  useEffect(() => {
    if (!askCloud) return;
    let live = true;
    controller.centralGithubApp().then(
      (view) => { if (live) setCloudAvailable(view.managedComputeAvailable === true); },
      () => { if (live) setCloudAvailable(false); },
    );
    return () => { live = false; };
  }, [askCloud]);
  const startCloud = useCallback(() => {
    rememberRunPlace("cloud");
    setRunPlace("cloud");
    setCloudStart({});
    controller.startCloudOnboarding().then(
      () => setCloudStart(null),
      (error: unknown) => setCloudStart({ error: error instanceof Error ? error.message : String(error) }),
    );
  }, []);
  const cloudDefault = cloudAvailable === true && (runPlace === "cloud" || (runPlace === null && !state.connection.nodes.some((node) => !node.id.startsWith("eph-"))));
  // Connect to the cloud computer once it is online, or start it (once): on the
  // first run, and again after a reload or a failed start.
  const cloudNodeOnline = state.connection.nodes.find((node) => node.id.startsWith("eph-") && node.online)?.id;
  const cloudResumed = useRef(false);
  useEffect(() => {
    if (!needsNode || !cloudDefault) return;
    if (cloudNodeOnline) {
      controller.switchNode(cloudNodeOnline);
      setCloudStart(null);
    } else if (!cloudStart && !cloudResumed.current) {
      cloudResumed.current = true;
      startCloud();
    }
  }, [needsNode, cloudDefault, cloudNodeOnline, cloudStart, startCloud]);
  // Before the first session: the AI sign-in, then any setup check still
  // failing. Once both pass, the composer leads.
  const setupCard = !needsNode && !state.draft.ephemeralConfig && firstRun && state.activeSession.transcript.length === 0
    && (!aiDone || activation.blockingCheckId === "credential_valid" || (!activation.activated && !readinessDismissed));
  const needsNodeTitle = cloudDefault || cloudStart ? "Get started" : "Connect a Machine";
  const useOwnComputer = useCallback(() => {
    rememberRunPlace("own");
    setRunPlace("own");
    setCloudStart(null);
  }, []);

  // Hosted control plane, not signed in yet: show the sign-in screen instead of a
  // dead shell. Once signed in we always render the normal app — a node is picked
  // in-place from the header NodeSwitcher, not behind a separate full-screen gate,
  // so a refresh lands on the sidebar rather than a "Choose a node" wall.
  if (needsAuth || signInRequested) {
    return (
      <>
        <SetupNotice onDismiss={needsAuth ? undefined : dismissSignInRequest} />
        <div className="toast-stack">
          <NoticeToast />
          <UpdatePrompt />
        </div>
      </>
    );
  }

  // Every active session shows the run card (source + live status) in the band
  // above the composer; `null` for a draft (no session yet) falls back to the
  // plain GitHub pill.
  const activeRunSource = activeSession ? sessionSources.get(activeSession.sessionId) ?? classifySource(activeSession.source) : null;
  // A forked session's sheet gets its own "Forked from" row. The parent's name
  // is resolved from the local session list when known; it may live on
  // another node or be gone by now, so this degrades to a bare id.
  const activeForkedFrom = activeSession?.forkedFrom
    ? (() => {
        const source = state.sessionIndex.sessions.find((s) => s.sessionId === activeSession.forkedFrom);
        return { sessionId: activeSession.forkedFrom, name: source?.name, nodeId: source?.nodeId, openable: Boolean(source) };
      })()
    : undefined;
  const activeSessionNodeId = activeSession?.nodeId || state.connection.currentNodeId || undefined;
  const activeSessionNode = state.connection.nodes.find((node) => node.id === activeSessionNodeId);
  const activeSessionNodeLabel = activeSessionNode
    ? `${activeSessionNode.name || activeSessionNode.id} (${activeSessionNode.id})`
    : activeSessionNodeId;
  const isRepoSession = Boolean(activeSession?.source && String(activeSession.source).startsWith("repo:"));
  const activeSessionRepo = repoFromSource(activeSession?.source) || githubIssueRefFromSource(activeSession?.source)?.repo || undefined;
  // A remembered plugin panel that is no longer installed opens nothing.
  const storedTab = sidePane.tab?.startsWith("panel:") && !pluginPanels.some((panel) => `panel:${panel.key}` === sidePane.tab) ? null : sidePane.tab;
  const paneTab: SidePaneTabId | null = sidePane.wide && activeSession && !needsNode ? storedTab : null;
  const paneOpenPanel = paneTab?.startsWith("panel:") ? pluginPanels.find((panel) => `panel:${panel.key}` === paneTab) : undefined;
  const sheetPanel = panelSheet ? pluginPanels.find((panel) => panel.key === panelSheet) : undefined;
  const changedFiles = countUniqueEditedFiles(state.activeSession.changesHistory);
  // Offered once there is something to show. It covers whatever the column
  // shows (chat, the agent's TUI, the lock notice), which stays mounted.
  const canShowChangesView = !sidePane.wide && Boolean(activeSession) && !needsNode && changedFiles > 0 && !pendingRunTerm;
  const showChangesView = canShowChangesView && changesView;
  const openChanges = () => { if (!sidePane.show("changes")) setChangesView(true); };
  const paneViews: SessionPaneView[] = [
    ...(canToggleSessionView ? ["chat", "terminal"] as const : canShowChangesView ? ["chat"] as const : []),
    ...(canShowChangesView ? ["changes"] as const : []),
  ];
  const pickPaneView = (view: SessionPaneView) => {
    setChangesView(view === "changes");
    if (view !== "changes") setSessionView(view);
  };
  const openArtifacts = () => { if (!sidePane.show("artifacts")) setArtifactsSheetOpen(true); };
  const openFiles = () => { if (!sidePane.show("files")) setFilesSheetOpen(true); };
  openFilesRef.current = openFiles;
  activeSessionIdRef.current = activeSession && !needsNode ? activeSession.sessionId : null;
  const filesOpenAt = filesAt && filesAt.sessionId === activeSession?.sessionId ? filesAt : undefined;
  const openPanel = (key: string) => { if (!sidePane.show(`panel:${key}`)) setPanelSheet(key); };

  return (
    <div
      className={`app${paneTab ? " has-pane" : ""}`}
      style={{
        ...(sidebarWidth !== null && { "--sidebar-col": `${sidebarWidth}px` }),
        ...(paneWidth !== null && { "--pane-col": `${paneWidth}px` }),
      } as CSSProperties}
    >
      <div
        ref={drawerRef}
        className={`sidebar${drawerOpen ? " open" : ""}${sessionSearchOpen ? " is-searching" : ""}`}
        role={drawerOpen ? "dialog" : "complementary"}
        aria-modal={drawerOpen ? "true" : undefined}
        aria-label="Sessions and workspace"
        tabIndex={drawerOpen ? -1 : undefined}
      >
        <ResizeHandle label="Resize sidebar" edge="end" size={SIDEBAR_SIZE} width={sidebarWidth} onResize={setSidebarWidth} />
        <div className="sidebar-head">
          <span className="brand"><BivyMark className="brand-mark" />Bivy</span>
          <div className="sidebar-head-actions">
            <button
              className="btn ghost icon sidebar-search-toggle"
              onClick={() => setSessionSearchOpen(true)}
              aria-label="Search sessions"
              title="Search sessions"
            >
              <SearchIcon size={18} aria-hidden />
            </button>
            <button className="btn ghost icon only-mobile sidebar-close" onClick={closeDrawer} aria-label="Close sessions">
              <CloseIcon />
            </button>
          </div>
        </div>
        <SessionList
          searchOpen={sessionSearchOpen}
          onSearchOpenChange={setSessionSearchOpen}
          runEvidence={runEvidence}
          sessionSources={sessionSources}
          automationsActive={Boolean(automationsOpen)}
          onOpenTerminal={openStandaloneTerminal}
          terminalDisabled={!online}
          onOpenAutomations={() => {
            openAutomations();
            closeDrawer();
          }}
          libraryActive={libraryOpen}
          onOpenLibrary={(view) => {
            openLibrary(view);
            closeDrawer();
          }}
          onPick={(id, path, nodeId) => {
            // Set the prompt destination synchronously. Live-run detection below
            // is asynchronous (and may switch machines), so waiting to call
            // openSessionOnNode would leave the composer targeting the old/top
            // session if the user sends during that handoff.
            const targetEpoch = controller.selectSessionTarget(id);
            setPendingRunTerm(null);
            closeDrawer();
            // A `bivy run` session whose PTY is still alive (advertised by its
            // node as source cli + working — typically learned via the account
            // list, from a node we aren't connected to) is a running terminal:
            // hand off to it like a Running row, never resume it as a chat on
            // top of the live TUI. If the PTY turns out to be gone, the run
            // ended and its saved session opens as a normal chat.
            const row = state.sessionIndex.sessions.find((s) => s.sessionId === id);
            // A finished run that only kept its terminal scrollback: open the
            // log read-only in the terminal overlay (the node replays it on
            // attach), on the node that owns it.
            if (row && isRunLogSession(row)) {
              openRunLog(id, nodeId, targetEpoch);
              return;
            }
            if (row && isLiveRunSession(row)) {
              void controller.findLiveRunTerminal(id, nodeId)
                .then((term) => {
                  if (!controller.isCurrentSessionTarget(id, targetEpoch)) return;
                  if (term) pickTerminal(term.termId, term.nodeId ?? nodeId, id, targetEpoch);
                  else controller.openSessionOnNode(id, path, nodeId);
                })
                .catch((err) => {
                  if (controller.isCurrentSessionTarget(id, targetEpoch)) controller.store.setError(err instanceof Error ? err.message : String(err));
                });
              return;
            }
            controller.openSessionOnNode(id, path, nodeId);
          }}
          onPickTerminal={pickTerminal}
        />
        {/* The one primary action floats at the foot, in thumb reach on a phone;
            Settings is the low-attention utility beside it. Importing a
            provider-native session (#156) lives in Settings → Import session. */}
        <div className="sidebar-foot">
          <button
            className="btn primary new-session-btn"
            onClick={() => {
              setPendingRunTerm(null);
              controller.newSession();
              closeDrawer();
            }}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 20h9" />
              <path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
            <span>New session</span>
          </button>
          <button
            className="btn icon settings-gear"
            onClick={() => {
              openSettings();
              closeDrawer();
            }}
            title="Settings"
            aria-label="Settings"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
          </button>
        </div>
      </div>

      {drawerOpen && <div className="scrim" onClick={closeDrawer} />}

      <main ref={mainRef} className={`main${needsNode ? " needs-node" : ""}${showChangesView ? " changes-section" : ""}`}>
        <header className="topbar">
          <button
            ref={burgerRef}
            className="btn ghost icon only-mobile burger-btn"
            onClick={openDrawer}
            aria-label={attnUnseen ? "Open sessions — something needs your attention" : "Open sessions"}
          >
            ☰
            {attnUnseen && <span className="attn-indicator" aria-hidden><StatusDot status="needs-action" /></span>}
          </button>
          <div className="topbar-title">
            <div className="topbar-title-row">
              {/* No status dot here: the run pill above the composer states the
                  live status in words, one place, not twice. */}
              <h1 className="title" title={needsNode ? needsNodeTitle : state.activeSession.activeTitle}>
                {needsNode ? needsNodeTitle : state.activeSession.activeTitle}
              </h1>
            </div>
            {/* Node stays below the title as a plain subtitle line — but it's
                still the real switcher button underneath, so it's selectable
                on a brand-new/draft session exactly as it is on a live one. */}
            {showNodeSwitcher && (
              <div className="topbar-subline">
                {showTailnetSwitcher ? <TailnetSwitcher /> : <NodeSwitcher />}
              </div>
            )}
          </div>
          <div className="topbar-actions">
            {/* The view switch (chat / terminal / app / changes) sits with the
                session's other controls, so the title keeps one line. */}
            {paneViews.length > 1 && (
              <SessionViewToggle
                views={paneViews}
                value={showChangesView ? "changes" : canToggleSessionView ? sessionView : "chat"}
                onChange={pickPaneView}
                changes={changedFiles}
              />
            )}
            {sidePane.wide && activeSession && !needsNode && (
              <button
                className="btn ghost icon side-pane-toggle"
                onClick={() => sidePane.setTab(paneTab ? null : "changes")}
                aria-pressed={Boolean(paneTab)}
                aria-label={paneTab ? "Hide side pane" : "Show changes, files, apps, artifacts and terminal"}
                title={paneTab ? "Hide side pane" : "Show changes, files, apps, artifacts and terminal"}
              >
                <PanelRightIcon size={18} />
              </button>
            )}
            {state.activeSession.activeSessionId && (
              <SessionMenu
                sessionId={state.activeSession.activeSessionId}
                name={state.activeSession.activeTitle}
                isRepo={isRepoSession}
                repo={activeSessionRepo}
                node={activeSessionNodeLabel}
                agent={activeSession?.agentName || activeSession?.runtimeId}
                workspace={activeSession?.workspace}
                worktree={activeSession?.worktree}
                branch={activeSession?.branch}
                sessionFile={activeSession?.path}
                auditHealth={activeSession?.auditHealth}
                eventLogHealth={activeSession?.eventLogHealth}
                onBrowseFiles={activeSession && !needsNode ? openFiles : undefined}
                panels={activeSession && !needsNode ? pluginPanels : undefined}
                onOpenPanel={openPanel}
              />
            )}
          </div>
        </header>

        {/* Device pairing/linking is a deliberate, one-time flow, so it keeps its
            full-width banner. A transient reconnect/connect, by contrast, used to
            drop this same bar in — pushing the whole page down on every network
            blip, which on mobile is constant and jarring. That state is now shown
            as a quiet spinner on the node status indicator (see NodeSwitcher)
            instead of reflowing the layout. */}
        {(state.connection.status === "pairing" || state.connection.status === "linking") && (
          <div className="banner" data-tone="neutral" role="status">
            <Spinner size="xs" />
            Linking this device…
          </div>
        )}

        {/* The connected node is running an older Bivy than the latest release.
            One tap runs `bivy update` on the node (it restarts on the new build;
            this banner clears itself once the socket reconnects up to date). */}
        {state.connection.nodeUpdate && !activeSession?.pendingLaunch && (
          <div className="banner" data-tone="accent" role="status">
            <span className="banner-text">
              This machine runs Bivy {state.connection.nodeUpdate.current} — {state.connection.nodeUpdate.latest} is available.
            </span>
            <button
              className="btn sm primary banner-action"
              onClick={() => controller.updateNode()}
              disabled={state.connection.nodeUpdating}
            >
              {state.connection.nodeUpdating ? "Updating…" : "Update this machine"}
            </button>
          </div>
        )}

        {setupCard && (
          <Suspense fallback={null}>
            {/* A missing AI sign-in is always asked for the same way, also after
                "Set up later" and on a newly added machine (own machines keep
                their sign-ins to themselves). */}
            {!aiDone || activation.blockingCheckId === "credential_valid" ? (
              <ConnectAI state={state} place={runPlace} startError={cloudStart?.error} onRetry={startCloud} onDone={() => setAiDone(true)} onUseOwn={useOwnComputer} deferrable={!aiDone} />
            ) : <ReadinessChecklist
              activation={activation}
              onDismiss={() => setReadinessDismissed(true)}
              onRemediate={{
                connect_machine: () => (document.querySelector(".node-switcher-btn") as HTMLButtonElement | null)?.click(),
                install_agent: () => (document.querySelector(".agent-pill") as HTMLButtonElement | null)?.click(),
                authenticate_credential: () => (document.querySelector(".model-pill") as HTMLButtonElement | null)?.click(),
                grant_repository: () => (document.querySelector(".repo-pill") as HTMLButtonElement | null)?.click(),
              }}
            />}
          </Suspense>
        )}

        {needsNode && (
          <div className="connect-runner-scroll">
            {cloudStart || cloudDefault ? (
              <ConnectAI state={state} place="cloud" startError={cloudStart?.error} onRetry={startCloud} onDone={() => setAiDone(true)} onUseOwn={useOwnComputer} />
            ) : askCloud && cloudAvailable === null ? null : (
              <ConnectRunner
                nodes={state.connection.nodes}
                onPickNode={(nodeId) => controller.switchNode(nodeId)}
                onRefresh={() => controller.refreshNodes()}
                onUseCloud={cloudAvailable === true ? startCloud : undefined}
              />
            )}
          </div>
        )}

        {pendingRunTerm && !terminalOpen ? (
          (() => {
            const run = state.sessionIndex.runTerminals.find((t) => t.termId === pendingRunTerm.termId);
            const runName = run?.name || run?.label || run?.agent || "Terminal session";
            const runNode = state.connection.nodes.find((n) => n.id === (run?.nodeId || pendingRunTerm.nodeId));
            // Same capability gate the Terminal overlay uses for "Continue in chat".
            const canTakeover = Boolean(run?.sessionId) || runtimeSupportsTerminalTakeover(run?.agent, state.catalogs.runtimes);
            // The agent in a run asks (`bivy ask`) as its pinned session id, else as its terminal id.
            const asker = run?.sessionId || pendingRunTerm.termId;
            const runQuestions = state.activeSession.questions.filter((q) => q.sessionId === asker);
            return (
              <TuiLockedView
                sessionId={run?.sessionId}
                sessionName={runName}
                nodeLabel={runNode?.name}
                online={state.connection.status !== "offline"}
                onOpenTerminal={openPendingRunTerminal}
                onUseChat={canTakeover ? takeoverPendingRun : undefined}
              >
                {runQuestions.length > 0 && (
                  <div className="tui-locked-attention" role="region" aria-live="polite" aria-label="Agent needs your response">
                    <QuestionStack
                      questions={runQuestions}
                      onAnswer={(id, sessionId, answers) => controller.answerQuestion(id, sessionId, answers)}
                      onCancel={(id, sessionId) => controller.cancelQuestion(id, sessionId)}
                    />
                  </div>
                )}
              </TuiLockedView>
            );
          })()
        ) : showSessionTerminal ? (
          // The live agent as its interactive TUI: resumes the session, or attaches
          // to the TUI if one is already running (reused by the node). Checked before
          // the lock branch so our own `terminal.tui {active:true}` doesn't swap this
          // view out for the lock banner.
          <Suspense fallback={null}>
            <TerminalOverlay
              key={activeSessionId}
              embedded
              tui
              sessionId={activeSessionId}
              onClose={() => setSessionView("chat")}
            />
          </Suspense>
        ) : activeTuiLocked ? (
          // Locked by a TUI opened elsewhere (another device) while
          // this view is on Chat: offer to jump to it or take the session back.
          <TuiLockedView
            sessionId={state.activeSession.activeSessionId ?? undefined}
            sessionName={state.activeSession.activeTitle}
            nodeLabel={activeSessionNode?.name}
            online={state.connection.status !== "offline"}
            onOpenTerminal={continueInTerminal}
            onUseChat={takeoverInChat}
          />
        ) : (
          <>
            <ChatView
              entries={state.activeSession.transcript}
              working={state.activeSession.working}
              workingLabel={state.activeSession.workingLabel}
              // Whether there's no real session behind the current view — driven by
              // the session store rather than the URL, since the URL now moves to
              // `/settings/*` while Settings is open without changing (or clearing)
              // whatever session is open behind it.
              draftRoute={!state.activeSession.activeSessionId}
              greeting={setupCard ? undefined : "What should we work on?"}
              opening={state.activeSession.opening}
              sessionKey={state.activeSession.activeSessionId}
              onAction={runCommand}
              authAction={authAction}
              onOpenFile={activeSession && !needsNode ? openFileAt : undefined}
              header={chatHeader}
              footer={chatFooter}
            />




            {sheetPanel && !sidePane.wide && activeSession && (
              <PluginPanelView panel={sheetPanel} sessionId={activeSession.sessionId} onClose={() => setPanelSheet(null)} />
            )}

            {filesSheetOpen && !sidePane.wide && activeSession && (
              <FilesSheet sessionId={activeSession.sessionId} openFile={filesOpenAt} refreshKey={state.activeSession.changesHistory.length} readOnly={Boolean(activeSession.guestMode)} onClose={() => setFilesSheetOpen(false)} />
            )}

            {artifactsSheetOpen && !sidePane.wide && (
              <ArtifactsSheet artifacts={artifacts} onClose={() => setArtifactsSheetOpen(false)} />
            )}

            {appsSheet && !sidePane.wide && appsSheet.sessionId === activeSession?.sessionId && (
              <AppsSheet key={`${appsSheet.sessionId}:${appsSheet.appId ?? ""}:${appsSheet.openView?.viewId ?? ""}:${appsSheet.openView?.scenario ?? ""}:${appsSheet.openOfferPort ?? ""}`} {...appsSheet} onClose={() => setAppsSheet(null)} />
            )}

            {forkSheetOpen && activeSession && (
              <ForkSheet sessionId={activeSession.sessionId} onClose={() => setForkSheetOpen(false)} />
            )}

            <div className="composer-gh">
              {/* The run card now stands for every active session — an automation
                  trigger, a fork, or a plain hand-opened one — carrying whatever
                  applies: source, live status, token usage, fork lineage, file
                  edits, and (in its sheet) the run evidence and GitHub links.
                  Only a draft (no session yet) falls back to the bare GithubPill. */}
              {activeSession && activeRunSource ? (
                <RunPill
                  anchorId={`attention-${activeSession.sessionId}`}
                  source={activeRunSource}
                  statusClass={statusClass(activeSession)}
                  statusLabel={runStatusLabel(activeSession)}
                  gh={state.activeSession.github}
                  evidence={runEvidence.get(activeSession.sessionId)}
                  finishedAt={activeSession.finishedAt}
                  usage={state.activeSession.usage}
                  forkedFrom={activeForkedFrom}
                  delegatedFrom={activeSession?.delegatedFrom}
                  filesEdited={countUniqueEditedFiles(state.activeSession.changesHistory)}
                  onOpenChanges={openChanges}
                  artifactsCount={artifacts.length}
                  onOpenArtifacts={openArtifacts}
                  onOpenRun={(runId) => openRun(runId)}
                  onRecover={(kind) => {
                    // C2: recover a terminal run using existing capabilities. fix/retry
                    // send a targeted prompt to this session; fork branches it off.
                    const sid = activeSession.sessionId;
                    const ev = runEvidence.get(sid);
                    const failed = ev ? failingCheckNames(ev) : [];
                    if (kind === "fork") { void controller.forkSession(sid); return; }
                    if (kind === "fix") {
                      controller.sendPrompt(failed.length
                        ? `The deterministic checks failed (${failed.join(", ")}). Please investigate the failures and fix them, then confirm the checks pass.`
                        : "This run did not finish cleanly. Please investigate what went wrong and fix it.");
                      return;
                    }
                    // retry
                    controller.sendPrompt(failed.length
                      ? `Please re-run the ${failed.join(", ")} check(s) and address anything that still fails.`
                      : "Please re-run the project checks and address anything that fails.");
                  }}
                />
              ) : (
                <GithubPill gh={state.activeSession.github} />
              )}
              {activeSession && (
                <AppsPill
                  apps={liveApps.published ?? apps.length}
                  serverPorts={liveApps.offers.map((offer) => offer.port)}
                  newNotes={newNotes}
                  onOpen={() => {
                    const publishedCount = liveApps.published ?? apps.length;
                    const singlePort = publishedCount === 0 && liveApps.offers.length === 1 ? liveApps.offers[0]!.port : undefined;
                    if (singlePort) {
                      setAppsSheet({ sessionId: activeSession.sessionId, openOfferPort: singlePort });
                      sidePane.show("apps");
                      return;
                    }
                    if (!sidePane.show("apps")) setAppsSheet({ sessionId: activeSession.sessionId });
                  }}
                />
              )}
            </div>

            <PwaLifecycleNotice
              status={state.connection.status}
              hasCachedTranscript={state.activeSession.transcript.length > 0}
              machineName={activeSessionNode?.name || undefined}
              cloud={Boolean(activeSessionNode?.id.startsWith("eph-"))}
            />
            <Composer
              state={state}
              disabled={!canCompose}
              disabledHint={
                viewOnlyGuest
                  ? "You were invited to view this session"
                  : state.connection.status === "offline"
                  ? activeSessionNode?.name
                    ? `${activeSessionNode.name} is offline — run bivy status there`
                    : "Machine offline — run bivy status on it"
                  : activeSessionNode?.name
                    ? `Connecting to ${activeSessionNode.name}…`
                    : "Connecting…"
              }
              working={state.activeSession.working}
              pendingApproval={activeApprovals[0]}
              onResolveApproval={(id, ok) => controller.resolveApproval(id, ok)}
              onSend={(text, attachments) => {
                if (state.connection.status !== "online") markPromptQueued();
                setTurnActive(true); // close the pre-`working` update-activation race
                controller.sendPrompt(text, attachments);
              }}
              onAbort={() => controller.abort()}
              onError={(message) => controller.store.setError(message)}
            />
          </>
        )}
        {/* Changes in place of the column's view. That view (chat and
            composer, or the agent's TUI) stays mounted underneath, hidden,
            so scroll position, a draft or a live terminal survive. */}
        {showChangesView && (
          <div className="main-changes">
            <SessionChangesSheet
              docked
              history={state.activeSession.changesHistory}
              github={state.activeSession.github}
              checks={activeSession ? runEvidence.get(activeSession.sessionId)?.checks?.map((c) => ({ name: c.name, status: c.status })) : undefined}
              onClose={() => setChangesView(false)}
              onComposerFilled={() => setChangesView(false)}
            />
          </div>
        )}
      </main>

      {paneTab && activeSession && (
        <SidePane
          handle={<ResizeHandle label="Resize side pane" edge="start" size={SIDE_PANE_SIZE} width={paneWidth} onResize={setPaneWidth} />}
          tabs={[
            { id: "changes", label: "Changes", count: changedFiles },
            { id: "files", label: "Files" },
            { id: "apps", label: "Apps", count: liveApps.published ?? apps.length },
            { id: "artifacts", label: "Artifacts", count: artifacts.length },
            { id: "terminal", label: "Terminal" },
            ...pluginPanels.map((panel) => ({ id: `panel:${panel.key}` as const, label: panel.title })),
          ]}
          active={paneTab}
          // A request scoped the Apps tab to one app or view; picking a tab
          // yourself goes back to everything.
          onSelect={(tab) => { setAppsSheet(null); sidePane.setTab(tab); }}
          onClose={() => sidePane.setTab(null)}
        >
          {paneOpenPanel && (
            <PluginPanelView docked panel={paneOpenPanel} sessionId={activeSession.sessionId} onClose={() => sidePane.setTab(null)} />
          )}
          {paneTab === "changes" && (
            <SessionChangesSheet
              docked
              history={state.activeSession.changesHistory}
              github={state.activeSession.github}
              checks={runEvidence.get(activeSession.sessionId)?.checks?.map((c) => ({ name: c.name, status: c.status }))}
              onClose={() => sidePane.setTab(null)}
            />
          )}
          {paneTab === "files" && (
            <FilesSheet docked key={activeSession.sessionId} sessionId={activeSession.sessionId} openFile={filesOpenAt} refreshKey={state.activeSession.changesHistory.length} readOnly={Boolean(activeSession.guestMode)} onClose={() => sidePane.setTab(null)} />
          )}
          {paneTab === "apps" && (() => {
            const request = appsSheet?.sessionId === activeSession.sessionId ? appsSheet : { sessionId: activeSession.sessionId };
            return <AppsSheet docked key={`${request.sessionId}:${request.appId ?? ""}:${request.openView?.viewId ?? ""}:${request.openView?.scenario ?? ""}:${request.openOfferPort ?? ""}`} {...request} onClose={() => setAppsSheet(null)} />;
          })()}
          {paneTab === "artifacts" && (
            <ArtifactsSheet docked artifacts={artifacts} onClose={() => sidePane.setTab(null)} />
          )}
          {/* A shell in the session's workspace, beside the chat. It keeps its
              own scope, so it never collides with the agent's TUI (the
              Chat | Terminal toggle); switching tabs detaches and coming back
              reattaches. Ending the shell returns to Changes. */}
          {paneTab === "terminal" && (
            <Suspense fallback={null}>
              <TerminalOverlay
                key={activeSession.sessionId}
                embedded
                sessionId={activeSession.sessionId}
                onClose={() => sidePane.setTab("changes")}
              />
            </Suspense>
          )}
        </SidePane>
      )}

      {automationsOpen && (
        <Suspense fallback={null}>
        <AutomationsView
          state={state}
          section={automationsOpen.section}
          onSectionChange={setAutomationsSection}
          githubQueue={githubQueue}
          onRefreshGithubQueue={refreshGithubQueue}
          onOpenRun={(runId) => {
            // Land on the Run route: dismiss Automations onto the session behind
            // it first (replace, no extra history), then push /runs/:runId so
            // Back returns to that session rather than stacking two overlays.
            closeAutomations(state.activeSession.activeSessionId ? { kind: "session", id: state.activeSession.activeSessionId } : { kind: "new" });
            openRun(runId);
          }}
          onClose={() =>
            closeAutomations(
              state.activeSession.activeSessionId ? { kind: "session", id: state.activeSession.activeSessionId } : { kind: "new" },
            )
          }
          onOpenSession={(sessionId) => {
            // Deep-link a run into the chat session it produced. Resolve the
            // owning node/path from the unified session list so a cross-node
            // session opens the same way the sidebar and Settings do; then
            // dismiss Automations onto that session's route.
            const s = state.sessionIndex.sessions.find((x) => x.sessionId === sessionId);
            controller.openSessionOnNode(sessionId, s?.path, s?.nodeId);
            closeAutomations({ kind: "session", id: sessionId });
            closeDrawer();
          }}
        />
        </Suspense>
      )}

      {libraryOpen && (
        <Suspense fallback={null}>
          <LibraryView
            view={libraryOpen}
            onClose={() => closeLibrary(state.activeSession.activeSessionId ? { kind: "session", id: state.activeSession.activeSessionId } : { kind: "new" })}
            onShowInChat={(sessionId, target, nodeId) => {
              // Open the session on the machine the item lives on (switching if
              // needed) and let ChatView land on the message once history arrives.
              // Replace the page's history entry first, so Back skips it.
              requestMessageJump(sessionId, target);
              closeLibrary({ kind: "session", id: sessionId });
              const rows = state.sessionIndex.sessions.filter((x) => x.sessionId === sessionId);
              const s = rows.find((x) => x.nodeId === nodeId) ?? rows[0];
              controller.openSessionOnNode(sessionId, s?.path, nodeId ?? s?.nodeId);
              closeDrawer();
            }}
          />
        </Suspense>
      )}

      {runRoute && (
        <RunDetails
          runId={runRoute.runId}
          load={(id) => fetchAutomationRun(controller.local, id)}
          onCancel={async (id) => { await cancelAutomationRun(controller.local, id); refreshGithubQueue(); }}
          onRetry={async (id) => { await retryAutomationRun(controller.local, id); refreshGithubQueue(); }}
          onReauthenticate={async (provider, machineId, reason) => {
            const targetNode = machineId || state.connection.currentNodeId;
            if (!targetNode) throw new Error("The Machine for this Run is not available.");
            await controller.connectToNode(targetNode);
            controller.store.setNeedsModelAuth({ nodeId: targetNode, provider, reason });
          }}
          resolveMachineName={(machineId) => state.connection.nodes.find((n) => n.id === machineId)?.name || undefined}
          isSessionResolvable={(sessionId) => state.sessionIndex.sessions.some((s) => s.sessionId === sessionId)}
          onReceiptReviewed={() => { void recordProductMetric(controller.local, "receipt_reviewed", matchMedia("(max-width: 700px)").matches ? "mobile" : "desktop").catch(() => {}); }}
          onOpenSession={(sessionId) => {
            const s = state.sessionIndex.sessions.find((x) => x.sessionId === sessionId);
            controller.openSessionOnNode(sessionId, s?.path, s?.nodeId);
            closeRun({ kind: "session", id: sessionId });
            closeDrawer();
          }}
          onClose={() =>
            closeRun(
              state.activeSession.activeSessionId ? { kind: "session", id: state.activeSession.activeSessionId } : { kind: "new" },
            )
          }
        />
      )}

      {settingsRoute && (
        <Suspense fallback={null}>
        <Settings
          state={state}
          view={settingsRoute.view}
          onViewChange={setSettingsView}
          onImported={(id) => {
            // importNativeSession already opened + navigated to the new session
            // (with its resume ref); just dismiss Settings onto that route.
            closeSettings({ kind: "session", id });
            closeDrawer();
          }}
          onRedirectToAutomations={(view) => {
            // Integrations + automation/policy sections moved to the Automations
            // hub. A stale `/settings/:view` deep link bounces there: source
            // connections open the connect sheet; the rest land on their tab.
            closeSettings(
              state.activeSession.activeSessionId ? { kind: "session", id: state.activeSession.activeSessionId } : { kind: "new" },
            );
            if (view === "github" || view === "linear" || view === "slack") {
              openAutomations({ setup: view });
            } else if (view === "queue" || view === "rulesets") {
              openAutomations({ section: view === "queue" ? "runs" : view });
            } else {
              // Other stale sections (e.g. the removed Webhooks tab) land on Overview.
              openAutomations();
            }
            closeDrawer();
          }}
          onClose={() =>
            closeSettings(
              state.activeSession.activeSessionId ? { kind: "session", id: state.activeSession.activeSessionId } : { kind: "new" },
            )
          }
        />
        </Suspense>
      )}
      {state.presentation.forkProgress && <ForkProgressDialog progress={state.presentation.forkProgress} onClose={() => controller.store.setForkProgress(null)} />}
      {state.presentation.needsModelAuth && <FirstRunModelAuthSheet state={state} />}
      {terminalNodePicker && (
        <NodePicker
          state={state}
          currentNodeId={state.connection.currentNodeId}
          onPick={pickTerminalNode}
          onClose={() => setTerminalNodePicker(false)}
        />
      )}
      {terminalOpen && (
        <Suspense fallback={null}>
          <TerminalOverlay
            sessionId={terminalStandalone ? null : state.activeSession.activeSessionId}
            attachTermId={terminalTarget}
            standalone={terminalStandalone}
            tui={terminalTui}
            initialInput={terminalInput ?? undefined}
            onClose={() => {
              setTerminalOpen(false);
              setTerminalInput(null);
              setTerminalTarget(null);
              setTerminalStandalone(false);
              setTerminalTui(false);
              // Leaving a run-terminal overlay returns to the handoff screen when
              // that run was the selection; clear it only when the user dismisses
              // the handoff itself (new session / other pick).
            }}
          />
        </Suspense>
      )}

      {previewLanding && <div className="banner" data-tone="accent" role="status">{previewLanding}</div>}
      {(pendingShare || sharedFiles) && (
        <ShareDestinationSheet
          text={[sharedFiles?.items.text, pendingShare].filter(Boolean).join("\n\n")}
          images={sharedFiles?.items.attachments}
          sessions={state.sessionIndex.sessions}
          listApps={listMachineApps}
          onDeliver={(target: SessionSummary | null, preview) => {
            const files = sharedFiles;
            const text = [previewShareLine(files?.items.attachments.length ?? 0, preview), files?.items.text, pendingShare].filter(Boolean).join("\n\n");
            setPendingShare(null);
            setSharedFiles(null);
            clearPendingShare(sessionStorage);
            if (files?.items.attachments.length) {
              // Real attachments, through the composer like any image the user adds.
              setShareDelivery({ sessionId: target?.sessionId ?? null, text, attachments: files.items.attachments, inbox: files.id });
              // Once the sheet's history step is done, or it would undo this.
              if (target) afterModalHistory(() => controller.openSessionOnNode(target.sessionId, target.path, target.nodeId));
              else if (state.activeSession.activeSessionId) afterModalHistory(() => controller.newSession());
              return;
            }
            if (target) {
              // Seed the stored draft BEFORE opening: the Composer reloads the
              // draft on session switch, so the shared text is waiting there.
              seedSessionDraft(localStorage, target.sessionId, text);
              afterModalHistory(() => controller.openSessionOnNode(target.sessionId, target.path, target.nodeId));
            } else if (state.activeSession.activeSessionId) {
              // "New session" picked while a real session is active (a reload
              // restored the stash mid-session): seed the new draft, then go.
              seedSessionDraft(localStorage, null, text);
              afterModalHistory(() => controller.newSession());
            } else if (!controller.prefillComposer(text)) {
              // No composer mounted to receive it — persist to the new draft.
              seedSessionDraft(localStorage, null, text);
            }
          }}
        />
      )}

      {/* Shared fixed-position stack: ErrorToast and UpdatePrompt can
          legitimately both be showing at once — each used to independently be
          `position: fixed` at the same spot, so more than one showing at a
          time meant overlapping, illegible toasts. This wrapper stacks them
          instead. */}
      <div className="toast-stack">
        <NoticeToast />
        <ErrorToast />
        <UpdatePrompt />
      </div>
    </div>
  );
}
