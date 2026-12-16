// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
//
// Run-terminal / PTY subsystem, extracted from server.ts. Owns daemon-owned
// `bivy run` / `bivy attach` PTYs: the live-run registry, per-viewer output
// unicast, the quiet-agent idle + terminal-bell push hints, "continue as chat"
// takeover, and the transport-agnostic `terminal.*` message router.
//
// Unlike socket-owned terminals these live in the daemon independent of the
// client that started them (close your laptop, reattach from a phone). The
// TerminalManager singleton and the deep session-lifecycle callbacks
// (refreshRecordAfterTui, broadcastTuiState) stay server-owned and are injected;
// everything the subsystem itself owns (runTerminals, runViewers, the idle/bell
// timer maps, the agent lookup tables) moves here. Credential projection follows
// the unified agent-integration model (#433): only an integration that declares
// bivy/mixed auth receives Bivy vault projections.

import { randomUUID } from "node:crypto";
import { provisionAgentRun } from "../runtime/credential-provisioning.js";
import { ingestAgentCredentials } from "../runtime/credential-ingest.js";
import { discoverCodexSessionForCwd } from "../runtime/codex-sessions.js";
import { discoverGrokSessionForCwd } from "../runtime/grok-sessions.js";
import { discoverGeminiFamilySessionForCwd } from "../runtime/gemini-sessions.js";
import { discoverOpenCodeSessionForCwd } from "../runtime/opencode-sessions.js";
import { discoverPiSessionForCwd } from "../runtime/pi-session-discovery.js";
import { bivySessionEnv } from "../runtime/session-env.js";
import { listMultiplexerSessions, attachCommand, type MultiplexerKind } from "../multiplexer.js";
import type { TerminalManager } from "../terminal.js";
import type { ProgramStatus } from "../terminal-signals.js";
import type { RunResumeStore, SuspendedRun } from "./run-resume-store.js";
import fs from "node:fs";
import path from "node:path";
import type { WebSocket } from "ws";

type TuiSpec = { command: string; args: string[]; env?: Record<string, string> };

/** The session fields the run-terminal subsystem reads/writes (TUI lifecycle). */
export interface RunSession {
  id: string;
  runtimeId?: string;
  sessionFile?: string;
  workspace: string;
  worktree?: { path?: string };
  tuiTermId?: string;
  tuiRefreshing?: boolean;
  // Method syntax (bivariant) so a concrete RuntimeSession satisfies this. The TUI
  // command may resolve sync or async (RuntimeSession returns spec | Promise | null);
  // the caller awaits it either way.
  session: { cwd?: string; getName(): string | undefined; interactiveTuiCommand?(): TuiSpec | Promise<TuiSpec | null> | null };
}

export interface RunTerminalSpec {
  command: string;
  args: string[];
  agent?: string;
  label?: string;
  name?: string;
  model?: string;
  mux?: string;
  workspace?: string;
  cols?: number;
  rows?: number;
  clientId?: string;
  sessionId?: string;
  /** Extra environment: the display a desktop app view runs on, or a chat
   *  session's own TUI launch spec. */
  env?: Record<string, string>;
  /** Owned by something else (an app view): see TerminalMeta.background. */
  background?: boolean;
  /** Reopen under this terminal id and start time: a run restored after a
   *  node restart, so its session is still found from when it first began. */
  termId?: string;
  createdAt?: number;
}

/** What a run leaves behind when its agent exposed no session of its own:
 *  the terminal scrollback plus how it ended. */
export interface RunLog {
  data: string;
  code: number;
  exitedAt: number;
}

export interface RunTerminalDeps {
  terminals: TerminalManager;
  broadcast(payload: unknown): void;
  sendRelayEvent(event: unknown): void;
  /** `targetSessionId`: the session row a pinned run appears as, so a tap opens it. */
  sendNotificationHint(hint: { kind: string; title: string; body: string; sessionId?: string; targetSessionId?: string }): void;
  createSession(workspace: string, sessionFile: string | undefined, opts: { runtimeId: string; makeActive?: boolean; source?: string }): Promise<{ id: string }>;
  resolveSession(sessionId?: unknown): RunSession | undefined;
  /** The open chat session a run's pinned id belongs to (by Bivy id or the
   *  runtime's own session ref), if any. Never falls back to the active session. */
  findOpenSession(ref: string): RunSession | undefined;
  sessionBusy(record: RunSession): boolean;
  sessionTerminalsRecord(sessionId: string, val: { termId: string }): Promise<void>;
  sessionTerminalsForget(sessionId: string): Promise<void>;
  upsertSessionMetadata(patch: Record<string, unknown>): void;
  /** The durable session list changed outside the chat path (a run pinned to a
   *  session id started, or a run ended and its session became resumable). The
   *  server pushes the authoritative list to every client and re-advertises to
   *  the control plane, so the sidebar converges everywhere without a poll. */
  sessionListChanged(): void;
  /** Keep a run's terminal scrollback as its durable record when the agent left
   *  no resumable session behind (no pinned id, nothing discoverable). Returns
   *  the stored log's path, or undefined when nothing could be kept. */
  saveRunLog(termId: string, log: RunLog): string | undefined;
  /** The stored log for an ended run, keyed by the run's terminal id. */
  loadRunLog(termId: string): RunLog | undefined;
  listAllSessions(): Promise<Array<{ id: string; path?: string; name?: string }>>;
  listProvidersUnified(): Promise<unknown>;
  pushModelAuthToControlPlane(): Promise<unknown>;
  /** Pi's durable session index (runtimeHost.listSessions(getRuntime("pi"))). */
  listPiSessions(): Promise<unknown[]>;
  /** Which side owns this agent's auth ("agent" | "bivy" | "mixed"), from the
   *  unified agent-integration registry (#433). "agent" → no Bivy projection. */
  resolveAuthOwner(agent: string | undefined): string;
  broadcastTuiState(sessionId: string, active: boolean): void;
  /** Re-send a session's still-pending cards (its `bivy ask` questions) to
   *  clients that connected after they were raised. */
  replayPendingInteractions(sessionId: string): void;
  refreshRecordAfterTui(record: RunSession): void;
  isEmptyUntitledTitle(name: string | undefined): boolean;
  getActiveSession(): { session?: { cwd?: string }; worktree?: { path?: string }; workspace?: string } | undefined;
  defaultWorkspace: string;
  credsDir: string;
  piDir: string;
  maxRunTerminals: number;
  /** Runs to bring back after the node restarts (see run-resume-store.ts). */
  resumeStore?: RunResumeStore;
  /** Test/diagnostic override for lazy native-session discovery retries during terminal takeover. */
  takeoverDiscoveryAttempts?: number;
  /** Test/diagnostic override for the delay between lazy native-session discovery attempts. */
  takeoverDiscoveryDelayMs?: number;
}

/** A live run as the agent inside it knows itself: `sessionId` is the
 *  $BIVY_SESSION_ID it was given (its pinned session id, else its terminal id). */
export interface LiveRun {
  termId: string;
  sessionId: string;
  workspace: string;
  name?: string;
  agent?: string;
}

export interface RunTerminals {
  runTerminalList(): Promise<unknown[]>;
  openRunTerminal(spec: RunTerminalSpec, emit: (event: unknown) => void): Promise<string | undefined>;
  takeoverRunTerminal(opts: { termId?: string; sessionId?: string }): Promise<{ ok: true; sessionId: string; runtimeId: string; resumeCommand?: string } | { ok: false; status: number; error: string }>;
  handleTerminalMessage(msg: TerminalClientMessage, emit: (event: unknown) => void, owned: Set<string>, clientId: string, viewRun?: (termId: string) => void): boolean;
  addRunViewer(termId: string, socket: WebSocket): void;
  dropRunViewer(socket: WebSocket): void;
  hasRunTerminal(id: string): boolean;
  /** True while a live `bivy run` PTY is pinned to this session id. */
  hasLiveRunForSession(sessionId: string): boolean;
  /** A chat session just opened while a live run is pinned to it: lock the chat
   *  to that terminal, so the two never write the same conversation at once. */
  adoptLiveRun(record: RunSession): void;
  /** The live run an agent's `bivy notify`/`ask`/`app` names: by the session id
   *  it was given, or by its terminal id. */
  liveRun(ref: string): LiveRun | undefined;
  /** The node is stopping: runs that end from here on are restored at the next start. */
  suspendRuns(): void;
  /** Reopen the runs the last stop, crash or update cut short. Returns how many. */
  restoreRuns(): Promise<number>;
}

type TerminalClientMessage = { kind?: string; termId?: unknown; data?: unknown; cols?: unknown; rows?: unknown; workspace?: unknown; sessionId?: unknown; agent?: unknown; label?: unknown; name?: unknown; model?: unknown; command?: unknown; args?: unknown; mux?: unknown; standalone?: unknown };

// Agents whose pinned run-terminal session can be reopened as a governed chat.
const TAKEOVER_RUNTIME_BY_AGENT: Record<string, string> = {
  claude: "claude-code-sdk",
  pi: "pi",
  codex: "codex-approvals",
  grok: "grok",
  // Pinned at launch (`gemini --session-id <uuid>`); the gemini runtime's resume
  // template (`-r {id}`) reopens it as a governed chat.
  gemini: "gemini",
  qwen: "qwen",
  // Discovered at exit from OpenCode's own store (discoverOpenCodeSessionForCwd);
  // the opencode runtime's resume template (`run -s {id}`) continues it.
  opencode: "opencode",
};
// The arguments that continue an agent's session in its TUI: the "continue in
// a terminal" hint after a takeover, and how a run comes back after a node
// restart when its program didn't report a resume command itself (OSC 7577).
const RESUME_ARGS_BY_AGENT: Record<string, (id: string) => string[]> = {
  claude: (id) => ["--resume", id],
  codex: (id) => ["resume", id],
  grok: (id) => ["--resume", id],
  antigravity: (id) => ["--conversation", id],
  agy: (id) => ["--conversation", id],
  gemini: (id) => ["--resume", id],
  qwen: (id) => ["--resume", id],
  opencode: (id) => ["--session", id],
  pi: (id) => ["--session", id],
};
/** Runs older than this are not brought back. */
const RESTORE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// When no resumable session id can be found, why — and what to do about it.
const TAKEOVER_EMPTY_HINT_BY_AGENT: Record<string, string> = {
  codex: "Codex writes its session only after the first message. Send one message in the terminal, then continue as chat.",
  pi: "Pi assigns its session once the conversation starts. Send one message in the terminal, then continue as chat.",
  grok: "Grok writes its session once the conversation starts. Send one message in the terminal, then continue as chat.",
  gemini: "Gemini records its session after the conversation starts. Send one message in the terminal, then continue as chat.",
  qwen: "Qwen records its session after the conversation starts. Send one message in the terminal, then continue as chat.",
  opencode: "OpenCode records its session as the TUI starts; if it isn't found yet, give it a moment and try again.",
};

/** Synthesize a default session name for a plain `bivy run` from agent + workspace. */
function defaultRunName(agent: string | undefined, commandLine: string, workspace: string): string {
  const base = agent || commandLine.split(/\s+/)[0] || "run";
  const folder = workspace.split("/").filter(Boolean).pop() || workspace;
  return `${base} · ${folder}`;
}

const ACTIVITY_PING_INTERVAL = 2000;
const IDLE_NOTIFY_INTERVAL = Number(process.env.BIVY_RUN_IDLE_NOTIFY_MS) || 30_000;
const BELL_QUIET_INPUT_MS = Number(process.env.BIVY_TERM_BELL_QUIET_MS) || 8_000;
const BELL_NOTIFY_COOLDOWN_MS = Number(process.env.BIVY_TERM_BELL_COOLDOWN_MS) || 45_000;

/**
 * The push a program's reported status (OSC 7501) earns, keyed by state, or
 * `blocked:<kind>`. `idle` straight after `working` is a finished turn too
 * (Codex reports idle, not done). Bodies name the session, never the
 * program's own text: hints leave the machine.
 */
const STATUS_PUSHES: Record<string, { kind: string; title: (who: string) => string; body: (who: string) => string }> = {
  "blocked:permission": { kind: "approval_requested", title: () => "Approval needed", body: (who) => `${who} wants to run something — tap to approve or deny.` },
  "blocked:question": { kind: "question_asked", title: () => "Bivy needs your input", body: (who) => `${who} is asking a question — tap to answer.` },
  "blocked:auth": { kind: "agent_waiting", title: (who) => `${who} needs you to sign in`, body: (who) => `${who} is waiting for a sign-in — tap to open it.` },
  blocked: { kind: "agent_waiting", title: (who) => `${who} is waiting`, body: (who) => `${who} is waiting for you — tap to open it.` },
  done: { kind: "session_done", title: () => "Session finished", body: (who) => `${who} finished — tap to review the result.` },
  error: { kind: "session_error", title: () => "Session hit an error", body: (who) => `${who} stopped with an error — tap to see what went wrong.` },
};

function statusPushKey(previous: ProgramStatus | undefined, next: ProgramStatus | undefined): string | undefined {
  if (!next) return undefined;
  if (next.state === "blocked") return next.kind ? `blocked:${next.kind}` : "blocked";
  if (next.state === "idle") return previous?.state === "working" ? "done" : undefined;
  return next.state === "working" ? undefined : next.state;
}

const TAKEOVER_DISCOVERY_ATTEMPTS = 10;
const TAKEOVER_DISCOVERY_DELAY_MS = 200;

export function createRunTerminals(deps: RunTerminalDeps): RunTerminals {
  const { terminals } = deps;
  // Native agents' on-disk session, located by cwd + terminal start time for
  // agents that assign their id lazily (Codex/Pi/Grok).
  const SESSION_DISCOVERY_BY_AGENT: Record<string, (cwd: string, since: number) => string | undefined | Promise<string | undefined>> = {
    codex: (cwd, since) => discoverCodexSessionForCwd(cwd, since)?.id,
    pi: async (cwd, since) => {
      const match = discoverPiSessionForCwd(await deps.listPiSessions() as Parameters<typeof discoverPiSessionForCwd>[0], cwd, since) as { path?: string; id?: string } | undefined;
      return match?.path || match?.id;
    },
    grok: (cwd, since) => discoverGrokSessionForCwd(cwd, since)?.id,
    gemini: (cwd, since) => discoverGeminiFamilySessionForCwd("gemini", cwd, since)?.id,
    qwen: (cwd, since) => discoverGeminiFamilySessionForCwd("qwen", cwd, since)?.id,
    opencode: (cwd, since) => discoverOpenCodeSessionForCwd(cwd, since)?.id,
  };

  const runTerminals = new Set<string>();
  const runViewers = new Map<string, Set<WebSocket>>();
  const lastActivityPing = new Map<string, number>();
  const runIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const lastBellNotify = new Map<string, number>();
  const lastProgramStatus = new Map<string, ProgramStatus | undefined>();
  /** When each status push last went out, per terminal and push key. */
  const lastStatusPush = new Map<string, Map<string, number>>();

  function hasRunTerminal(id: string): boolean {
    return runTerminals.has(id);
  }

  function hasLiveRunForSession(sessionId: string): boolean {
    if (!sessionId) return false;
    for (const id of runTerminals) {
      if (terminals.meta(id)?.sessionId === sessionId) return true;
    }
    return false;
  }

  // One conversation, one writer. A run pinned to a session that is also open as
  // a chat owns it while the PTY lives: the chat locks (and says so on every
  // device), and when the PTY ends the chat reloads what the terminal wrote.
  function bindRun(record: RunSession, termId: string): void {
    record.tuiTermId = termId;
    void deps.sessionTerminalsRecord(record.id, { termId }).catch(() => {});
    deps.broadcastTuiState(record.id, true);
  }

  function releaseRun(record: RunSession, termId: string): void {
    if (record.tuiTermId !== termId) return;
    record.tuiTermId = undefined;
    void deps.sessionTerminalsForget(record.id).catch(() => {});
    record.tuiRefreshing = true;
    deps.broadcastTuiState(record.id, false);
    void deps.refreshRecordAfterTui(record);
  }

  function liveRun(ref: string): LiveRun | undefined {
    if (!ref) return undefined;
    const run = terminals.list((m) => m.kind === "run" && !m.mux)
      .find((t) => runTerminals.has(t.id) && (t.id === ref || t.meta.sessionId === ref));
    return run && { termId: run.id, sessionId: run.meta.sessionId ?? run.id, workspace: run.workspace, name: run.meta.name, agent: run.meta.agent };
  }

  function adoptLiveRun(record: RunSession): void {
    if (record.tuiTermId) return;
    for (const id of runTerminals) {
      const pinned = terminals.meta(id)?.sessionId;
      if (pinned && (pinned === record.id || pinned === record.sessionFile)) { bindRun(record, id); return; }
    }
  }

  /** Stop a run because its session is continuing as a chat. Tells every viewer
   *  where the session went first, so a terminal attached elsewhere (a laptop's
   *  `bivy run`) can offer to take it back instead of just printing "ended". */
  function handRunToChat(termId: string, sessionId: string): void {
    deps.broadcast({ type: "terminal.closed", termId, reason: "chat", sessionId });
    terminals.close(termId);
    runTerminals.delete(termId);
    runViewers.delete(termId);
    deps.broadcast({ type: "terminal.closed", termId });
  }

  async function runTerminalList(): Promise<unknown[]> {
    const runs = terminals.list((meta) => meta.kind === "run" && !meta.background).filter((t) => runTerminals.has(t.id));
    let saved: Array<{ id: string; path?: string; name?: string }> = [];
    if (runs.some((t) => t.meta.autoName)) {
      try { saved = await deps.listAllSessions(); } catch { /* best-effort listing */ }
    }
    const out = [];
    for (const t of runs) {
      let sessionRef = t.meta.sessionId;
      if (!sessionRef) {
        try { sessionRef = await SESSION_DISCOVERY_BY_AGENT[t.meta.agent ?? ""]?.(t.workspace, t.createdAt); }
        catch { /* agent may still be starting */ }
      }
      const native = sessionRef ? saved.find((s) => s.id === sessionRef || s.path === sessionRef) : undefined;
      const nativeName = native?.name?.trim();
      if (t.meta.autoName && nativeName && !deps.isEmptyUntitledTitle(nativeName)) t.meta.name = nativeName;
      const { autoName: _autoName, ...publicMeta } = t.meta;
      out.push({ termId: t.id, workspace: t.workspace, createdAt: t.createdAt, lastActivityAt: t.lastActivityAt, pid: terminals.pid(t.id), ...publicMeta, ...(t.programStatus ? { status: t.programStatus } : {}), takeoverReady: Boolean(sessionRef) });
    }
    // Discovery/name lookup above is asynchronous. A takeover can close a PTY
    // while this list is being assembled; never let that older list resolve
    // afterward and resurrect the closed terminal in the sidebar.
    return out.filter((terminal) => runTerminals.has((terminal as { termId: string }).termId));
  }

  function broadcastRunTerminalList(): void {
    void runTerminalList().then((listed) => deps.broadcast({ type: "terminal.list", terminals: listed })).catch(() => {});
  }

  function armRunIdleNotify(id: string, displayName: string | undefined) {
    const existing = runIdleTimers.get(id);
    if (existing) clearTimeout(existing);
    runIdleTimers.set(id, setTimeout(() => {
      runIdleTimers.delete(id);
      if (!runTerminals.has(id)) return;
      deps.broadcast({ type: "terminal.idle", termId: id, at: Date.now() });
      broadcastRunTerminalList();
      const who = displayName || "An agent";
      deps.sendNotificationHint({ kind: "agent_waiting", title: `${who} is waiting`, body: `${who} has been quiet for a bit — it may be waiting for your input.`, ...runTarget(id) });
    }, IDLE_NOTIFY_INTERVAL));
  }

  function clearRunIdleNotify(id: string) {
    const t = runIdleTimers.get(id);
    if (t) { clearTimeout(t); runIdleTimers.delete(id); }
  }

  function maybeNotifyBell(id: string) {
    if (terminals.programStatus(id)) return; // a program reporting status: its pushes cover this
    const now = Date.now();
    const lastInput = terminals.lastInput(id);
    if (lastInput != null && now - lastInput < BELL_QUIET_INPUT_MS) return;
    const lastNotify = lastBellNotify.get(id) ?? 0;
    if (now - lastNotify < BELL_NOTIFY_COOLDOWN_MS) return;
    lastBellNotify.set(id, now);
    const who = terminalName(id, "A terminal");
    deps.sendNotificationHint({ kind: "terminal_bell", title: "Terminal bell", body: `${who} rang the terminal bell — it may be waiting for you.`, ...runTarget(id) });
  }

  function runTarget(id: string): { sessionId?: string; targetSessionId?: string } {
    const sessionId = terminals.meta(id)?.sessionId;
    return sessionId ? { sessionId, targetSessionId: sessionId } : {};
  }

  function clearBellNotify(id: string) {
    lastBellNotify.delete(id);
    lastProgramStatus.delete(id);
    lastStatusPush.delete(id);
  }

  function terminalName(id: string, fallback: string): string {
    const meta = terminals.meta(id);
    return meta?.name?.trim() || meta?.label?.trim() || fallback;
  }

  /** A program said what it's doing. Tell clients (run terminals), and call the
   *  person back when it needs them or finished while they were away. */
  function onProgramStatus(id: string, status: ProgramStatus | undefined) {
    const previous = lastProgramStatus.get(id);
    lastProgramStatus.set(id, status);
    if (runTerminals.has(id)) {
      // The program speaks for itself now; the quiet-timer guess stands down.
      clearRunIdleNotify(id);
      deps.broadcast({ type: "terminal.status", termId: id, status: status ?? null, at: Date.now() });
    }
    const key = statusPushKey(previous, status) ?? "";
    const push = STATUS_PUSHES[key];
    if (!push) return;
    const now = Date.now();
    const lastInput = terminals.lastInput(id);
    if (lastInput != null && now - lastInput < BELL_QUIET_INPUT_MS) return; // they're at the keyboard
    // Anything the PTY prints can carry a status report (a file the agent cats,
    // a test's output), so states that flip back and forth must not fan out
    // into a push each time: one push per kind per cooldown, like the bell.
    const sent = lastStatusPush.get(id) ?? new Map<string, number>();
    if (now - (sent.get(key) ?? -Infinity) < BELL_NOTIFY_COOLDOWN_MS) return;
    sent.set(key, now);
    lastStatusPush.set(id, sent);
    const who = terminalName(id, "An agent");
    deps.sendNotificationHint({ kind: push.kind, title: push.title(who), body: push.body(who), ...runTarget(id) });
  }

  /** A program posted a desktop notification (OSC 9 / 777 / 99): same gate as the bell. */
  function onProgramNotify(id: string) {
    if (terminals.programStatus(id)) return; // its status pushes already speak for it
    const now = Date.now();
    const lastInput = terminals.lastInput(id);
    if (lastInput != null && now - lastInput < BELL_QUIET_INPUT_MS) return;
    if (now - (lastBellNotify.get(id) ?? 0) < BELL_NOTIFY_COOLDOWN_MS) return;
    lastBellNotify.set(id, now);
    const who = terminalName(id, "A terminal");
    deps.sendNotificationHint({ kind: "terminal_bell", title: "Terminal notification", body: `${who} posted a notification — it may need you.`, ...runTarget(id) });
  }

  function addRunViewer(termId: string, socket: WebSocket) {
    let set = runViewers.get(termId);
    if (!set) { set = new Set(); runViewers.set(termId, set); }
    set.add(socket);
  }

  function dropRunViewer(socket: WebSocket) {
    for (const [id, set] of runViewers) {
      set.delete(socket);
      if (set.size === 0) runViewers.delete(id);
    }
  }

  function emitRunOutput(termId: string, data: string) {
    const viewers = runViewers.get(termId);
    if (viewers && viewers.size) {
      const payload = JSON.stringify({ type: "terminal.output", termId, data });
      for (const s of viewers) { if (s.readyState === 1 /* OPEN */) s.send(payload); }
    }
    deps.sendRelayEvent({ type: "terminal.output", termId, data });
  }

  function runTerminalForMux(target: string): string | undefined {
    if (!target) return undefined;
    for (const id of runTerminals) {
      if (terminals.meta(id)?.mux === target) return id;
    }
    return undefined;
  }

  async function openRunTerminal(spec: RunTerminalSpec, emit: (event: unknown) => void): Promise<string | undefined> {
    const label = spec.label ?? spec.agent;
    if (spec.mux) {
      const existing = runTerminalForMux(spec.mux);
      if (existing) {
        if (spec.clientId && (spec.cols !== undefined || spec.rows !== undefined)) terminals.setClientSize(existing, spec.clientId, spec.cols || 80, spec.rows || 24);
        emit({ type: "terminal.attached", termId: existing, data: terminals.snapshot(existing) ?? "" });
        return existing;
      }
    }
    if (Number.isFinite(deps.maxRunTerminals) && deps.maxRunTerminals > 0 && runTerminals.size >= deps.maxRunTerminals) {
      emit({ type: "terminal.error", error: `Too many run terminals open (${runTerminals.size}/${deps.maxRunTerminals}). Close one (e.g. 'bivy kill') or raise BIVY_MAX_RUN_TERMINALS.` });
      return undefined;
    }
    const owner = spec.sessionId && !spec.mux ? deps.findOpenSession(spec.sessionId) : undefined;
    if (owner?.tuiTermId && runTerminals.has(owner.tuiTermId)) {
      // Already open in a terminal: join it rather than start a second writer.
      if (spec.clientId && (spec.cols !== undefined || spec.rows !== undefined)) terminals.setClientSize(owner.tuiTermId, spec.clientId, spec.cols || 80, spec.rows || 24);
      emit({ type: "terminal.attached", termId: owner.tuiTermId, data: terminals.snapshot(owner.tuiTermId) ?? "" });
      return owner.tuiTermId;
    }
    if (owner && deps.sessionBusy(owner)) {
      emit({ type: "terminal.error", sessionId: owner.id, error: "This session is mid-turn in chat. Stop or finish the turn, then open it in the terminal." });
      return undefined;
    }
    const active = deps.getActiveSession();
    const workspace = spec.workspace || active?.session?.cwd || active?.worktree?.path || active?.workspace || deps.defaultWorkspace;
    // Agent-owned integrations keep their native login untouched. Only an
    // integration that explicitly declares bivy/mixed auth receives projections
    // from Bivy's vault (#433). A mux attach always reuses its existing environment.
    const authOwner = deps.resolveAuthOwner(spec.agent);
    const credentialEnv = spec.mux || authOwner === "agent" ? {} : await provisionAgentRun(deps.credsDir, deps.piDir, spec.agent, workspace).catch((error) => {
      console.warn(`[provision] credential projection for "${spec.agent}" failed:`, (error as Error).message);
      return {};
    });
    const commandLine = [spec.command, ...spec.args].join(" ");
    const explicitName = spec.name?.trim();
    const name = explicitName || (spec.mux ? undefined : defaultRunName(spec.agent, commandLine, workspace));
    // A mux attach or an app's own program is not a session of its own.
    const isSession = !spec.mux && !spec.background;
    const createdAt = spec.createdAt ?? Date.now();
    // The agent inside gets the same session env a chat session's agent does, so
    // `bivy notify`/`ask`/`app` reach this run: under its pinned session id, else
    // under the terminal's own id (see liveRun). A mux attach joins a shell that
    // already has its environment.
    const termId = spec.termId ?? `term-${randomUUID()}`;
    // A session run launched as a plain command can be brought back after a
    // node restart. A chat's TUI (its own env) reopens as that chat instead.
    const restorable = isSession && !spec.env;
    const suspended: SuspendedRun = { termId, workspace, command: spec.command, agent: spec.agent, label: spec.label, name: explicitName, model: spec.model, sessionId: spec.sessionId, createdAt, savedAt: createdAt };
    const keepSuspended = (resume = suspended.resume) => {
      if (!restorable || !deps.resumeStore) return;
      suspended.resume = resume;
      suspended.savedAt = Date.now();
      try { deps.resumeStore.save(suspended); } catch (error) { console.warn("[run-resume] could not save run:", (error as Error).message); }
    };
    const sessionEnv = spec.mux ? {} : bivySessionEnv(spec.sessionId ?? termId);
    try {
      const id = terminals.open({
        id: termId,
        createdAt,
        workspace,
        command: spec.command,
        args: spec.args,
        env: { ...credentialEnv, ...sessionEnv, ...spec.env },
        cols: spec.cols,
        rows: spec.rows,
        clientId: spec.clientId,
        meta: { kind: "run", agent: spec.agent, model: spec.model, label, name, autoName: !explicitName && !spec.mux, command: commandLine, mux: spec.mux, sessionId: spec.sessionId, background: spec.background },
        onData: (data) => {
          emitRunOutput(id, data);
          const at = Date.now();
          if (at - (lastActivityPing.get(id) ?? 0) >= ACTIVITY_PING_INTERVAL) {
            lastActivityPing.set(id, at);
            deps.broadcast({ type: "terminal.activity", termId: id, at });
          }
          if (isSession && !terminals.reportsStatus(id)) armRunIdleNotify(id, name);
        },
        onStatus: isSession ? (status) => onProgramStatus(id, status) : undefined,
        onResume: restorable ? (resume) => keepSuspended(resume) : undefined,
        onExit: (code, _signal, scrollback) => {
          // Ended on its own or closed by the person: nothing to bring back.
          if (restorable && !suspending) deps.resumeStore?.remove(termId);
          lastProgramStatus.delete(id);
          lastStatusPush.delete(id);
          runTerminals.delete(id);
          runViewers.delete(id);
          lastActivityPing.delete(id);
          clearRunIdleNotify(id);
          deps.broadcast({ type: "terminal.exit", termId: id, code });
          deps.broadcast({ type: "terminal.closed", termId: id });
          // A run that owned an open chat hands the conversation back to it; the
          // chat keeps its own record, so none of the run bookkeeping below applies.
          const bound = spec.sessionId ? deps.findOpenSession(spec.sessionId) : undefined;
          if (bound?.tuiTermId === id) {
            releaseRun(bound, id);
            try { deps.sessionListChanged(); } catch { /* best-effort */ }
            return;
          }
          if (isSession) {
            // The durable record of this run, in order of fidelity: the agent's
            // own session (pinned at launch), the session discovered in the
            // agent's store, else — for any agent at all — the terminal
            // scrollback kept as a read-only run log. No run simply vanishes.
            const agentId = spec.agent ?? commandLine.split(/\s+/)[0] ?? "run";
            void (async () => {
              let sessionRef = spec.sessionId;
              if (!sessionRef && spec.agent) {
                try { sessionRef = await SESSION_DISCOVERY_BY_AGENT[spec.agent]?.(workspace, createdAt); }
                catch { /* agent may never have written a session */ }
              }
              if (sessionRef) {
                const runtimeId = TAKEOVER_RUNTIME_BY_AGENT[agentId] ?? agentId;
                try { deps.upsertSessionMetadata({ id: sessionRef, runtimeId, agentName: agentId, workspace, name: name || undefined, source: "cli", status: "saved" }); }
                catch { /* best-effort */ }
              } else if (scrollback?.trim()) {
                try {
                  const runLog = deps.saveRunLog(id, { data: scrollback, code, exitedAt: Date.now() });
                  // `source: "cli:log"` is how every client (including ones that only
                  // see the control-plane advert) knows this row opens as a terminal
                  // log rather than a chat — see isRunLogSession in the web app.
                  if (runLog) deps.upsertSessionMetadata({ id, runtimeId: agentId, agentName: agentId, workspace, name: name || undefined, source: "cli:log", status: "saved", runLog, createdAt: new Date(createdAt).toISOString() });
                } catch { /* best-effort */ }
              }
              // The "Running" row just left every sidebar (terminal.closed above);
              // push the list so its saved, resumable session takes the row's place
              // right away — and, for a pinned run, so the row flips from
              // "working" to "saved" instead of lingering as live.
              try { deps.sessionListChanged(); } catch { /* best-effort */ }
            })();
          }
          if (isSession) {
            void ingestAgentCredentials(spec.agent, deps.credsDir, deps.piDir)
              .then(async (imported) => {
                if (imported > 0) {
                  deps.broadcast({ type: "providers.list", providers: await deps.listProvidersUnified() });
                  await deps.pushModelAuthToControlPlane();
                }
              })
              .catch(() => {});
          }
        },
      });
      runTerminals.add(id);
      keepSuspended();
      if (owner) bindRun(owner, id);
      if (spec.sessionId && spec.agent && !spec.mux && !owner) {
        const runtimeId = TAKEOVER_RUNTIME_BY_AGENT[spec.agent] ?? spec.agent;
        try { deps.upsertSessionMetadata({ id: spec.sessionId, runtimeId, agentName: spec.agent, workspace, name: name || undefined, source: "cli", status: "working" }); }
        catch { /* best-effort: a metadata write must never block the run launch */ }
      }
      emit({ type: "terminal.opened", termId: id, workspace, mode: "run", agent: spec.agent, label, name });
      if (!spec.background) deps.broadcast({ type: "terminal.created", terminal: { termId: id, workspace, createdAt, lastActivityAt: createdAt, kind: "run", agent: spec.agent, model: spec.model, label, name, command: commandLine, mux: spec.mux, sessionId: spec.sessionId, pid: terminals.pid(id) } });
      // A pinned run is now a durable session too: push the authoritative list
      // (status "working" while this PTY lives) and re-advertise, so clients on
      // other nodes — which never see this node's terminal.created — still get
      // the row without waiting for the 60 s resync or a node re-select.
      if (spec.sessionId && spec.agent && !spec.mux) {
        try { deps.sessionListChanged(); } catch { /* best-effort */ }
      }
      return id;
    } catch (error) {
      emit({ type: "terminal.error", workspace, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  async function discoverForTakeover(agent: string, workspace: string, createdAt: number): Promise<string | undefined> {
    const discover = SESSION_DISCOVERY_BY_AGENT[agent];
    if (!discover) return undefined;
    const attempts = Math.max(1, Math.floor(deps.takeoverDiscoveryAttempts ?? TAKEOVER_DISCOVERY_ATTEMPTS));
    const delayMs = Math.max(0, Math.floor(deps.takeoverDiscoveryDelayMs ?? TAKEOVER_DISCOVERY_DELAY_MS));
    for (let attempt = 0; attempt < attempts; attempt++) {
      const ref = await discover(workspace, createdAt);
      if (ref) return ref;
      if (delayMs > 0 && attempt + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return undefined;
  }

  async function takeoverRunTerminal(opts: { termId?: string; sessionId?: string }): Promise<{ ok: true; sessionId: string; runtimeId: string; resumeCommand?: string } | { ok: false; status: number; error: string }> {
    const runs = terminals.list((m) => m.kind === "run").filter((t) => runTerminals.has(t.id));
    const entry = opts.termId
      ? runs.find((t) => t.id === opts.termId)
      : opts.sessionId
        ? runs.find((t) => t.meta.sessionId === opts.sessionId)
        : undefined;
    if (!entry) return { ok: false, status: 404, error: "No matching live run-terminal." };
    // The chat already exists (the terminal was opened from it, or joined it):
    // stopping the PTY is the whole handoff — its exit reloads the chat.
    const owner = entry.meta.sessionId ? deps.findOpenSession(entry.meta.sessionId) : undefined;
    if (owner?.tuiTermId === entry.id) {
      handRunToChat(entry.id, owner.id);
      return { ok: true, sessionId: owner.id, runtimeId: owner.runtimeId ?? "" };
    }
    const agent = entry.meta.agent ?? "";
    const runtimeId = TAKEOVER_RUNTIME_BY_AGENT[agent];
    if (!runtimeId) return { ok: false, status: 409, error: `"Continue as chat" isn't supported for "${agent || "this agent"}" yet.` };
    // Several CLIs assign/persist their session id asynchronously after the
    // first turn. Give their store a short bounded window to settle instead of
    // making an immediate takeover spuriously fail.
    const discovered = entry.meta.sessionId ? undefined : await discoverForTakeover(agent, entry.workspace, entry.createdAt);
    const pinned = entry.meta.sessionId ?? discovered;
    if (!pinned) {
      const hint = TAKEOVER_EMPTY_HINT_BY_AGENT[agent] ?? `Start it via the shim (or \`bivy run\`), or continue it in a terminal.`;
      return { ok: false, status: 409, error: `Couldn't find a ${agent || "session"} session to continue yet. ${hint}` };
    }
    const workspace = entry.workspace;
    // Prepare and validate the governed resume BEFORE stopping the native TUI.
    // Runtime openSession paths only read/bind durable state; they do not start a
    // second agent process until the next prompt. If preparation fails, the
    // terminal remains live and the user loses nothing.
    const record = await deps.createSession(workspace, pinned, { runtimeId, makeActive: true, source: "takeover" });
    handRunToChat(entry.id, record.id);
    const resumeArgs = RESUME_ARGS_BY_AGENT[agent]?.(pinned);
    const resumeCommand = resumeArgs ? [agent, ...resumeArgs].join(" ") : undefined;
    return { ok: true, sessionId: record.id, runtimeId, resumeCommand };
  }

  function handleTerminalMessage(msg: TerminalClientMessage, emit: (event: unknown) => void, owned: Set<string>, clientId: string, viewRun?: (termId: string) => void): boolean {
    switch (msg.kind) {
      case "terminal.list":
        // Every client asks on connect: also re-send what live runs are waiting
        // on, as a chat's history request does for its own cards.
        void runTerminalList().then((listed) => {
          emit({ type: "terminal.list", terminals: listed });
          for (const t of listed as Array<{ termId: string; sessionId?: string; mux?: string }>) {
            if (!t.mux) deps.replayPendingInteractions(t.sessionId ?? t.termId);
          }
        });
        return true;
      case "terminal.takeover": {
        const takeoverTermId = typeof msg.termId === "string" && msg.termId ? msg.termId : undefined;
        const takeoverSessionId = typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : undefined;
        void takeoverRunTerminal({ termId: takeoverTermId, sessionId: takeoverSessionId })
          .then((r) => r.ok
            ? emit({ type: "terminal.takeover.result", ok: true, termId: takeoverTermId, sessionId: r.sessionId, runtimeId: r.runtimeId, resumeCommand: r.resumeCommand })
            : emit({ type: "terminal.takeover.result", ok: false, termId: takeoverTermId, error: r.error }))
          .catch((error) => emit({ type: "terminal.takeover.result", ok: false, termId: takeoverTermId, error: error instanceof Error ? error.message : String(error) }));
        return true;
      }
      case "terminal.multiplexers":
        void listMultiplexerSessions().then((sessions) => emit({ type: "multiplexer.list", sessions })).catch(() => emit({ type: "multiplexer.list", sessions: [] }));
        return true;
      case "terminal.open.run": {
        const command = typeof msg.command === "string" ? msg.command.trim() : "";
        if (!command) { emit({ type: "terminal.error", error: "terminal.open.run requires a command." }); return true; }
        void openRunTerminal({
          command,
          args: Array.isArray(msg.args) ? msg.args.map(String) : [],
          agent: typeof msg.agent === "string" ? msg.agent : undefined,
          label: typeof msg.label === "string" ? msg.label : undefined,
          name: typeof msg.name === "string" ? msg.name : undefined,
          model: typeof msg.model === "string" ? msg.model : undefined,
          mux: typeof msg.mux === "string" && msg.mux ? msg.mux : undefined,
          workspace: typeof msg.workspace === "string" && msg.workspace ? msg.workspace : undefined,
          cols: Number(msg.cols) || undefined,
          rows: Number(msg.rows) || undefined,
          clientId,
          sessionId: typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : undefined,
        }, emit).then((runId) => { if (runId) viewRun?.(runId); });
        return true;
      }
      case "terminal.open.mux": {
        const kind = String(msg.agent || "") as MultiplexerKind;
        const name = typeof msg.label === "string" ? msg.label : "";
        if (!["tmux", "zellij", "screen"].includes(kind) || !name) { emit({ type: "terminal.error", error: "terminal.open.mux requires a multiplexer and session name." }); return true; }
        const spec = attachCommand(kind, name);
        void openRunTerminal({ command: spec.command, args: spec.args, agent: kind, label: `${kind}:${name}`, mux: `${kind}:${name}`, cols: Number(msg.cols) || undefined, rows: Number(msg.rows) || undefined, clientId }, emit).then((muxId) => { if (muxId) viewRun?.(muxId); });
        return true;
      }
      case "terminal.open": {
        const standalone = Boolean(msg.standalone);
        const record = standalone ? undefined : deps.resolveSession(msg.sessionId);
        const active = deps.getActiveSession();
        const workspace = record
          ? (record.session.cwd || record.worktree?.path || record.workspace)
          : standalone
            ? deps.defaultWorkspace
            : (typeof msg.workspace === "string" && msg.workspace ? msg.workspace : (active?.session?.cwd || active?.worktree?.path || active?.workspace || deps.defaultWorkspace));
        try {
          const id = terminals.open({
            workspace,
            cols: Number(msg.cols) || undefined,
            rows: Number(msg.rows) || undefined,
            clientId,
            onData: (data) => emit({ type: "terminal.output", termId: id, data }),
            onBell: () => maybeNotifyBell(id),
            onStatus: (status) => onProgramStatus(id, status),
            onNotify: () => onProgramNotify(id),
            onExit: (code) => { owned.delete(id); clearBellNotify(id); emit({ type: "terminal.exit", termId: id, code }); },
          });
          owned.add(id);
          emit({ type: "terminal.opened", termId: id, workspace, sessionId: record?.id });
        } catch (error) {
          emit({ type: "terminal.error", workspace, sessionId: record?.id, error: error instanceof Error ? error.message : String(error) });
        }
        return true;
      }
      case "terminal.open.tui": {
        // "Open in terminal" for a chat session: its runtime's own interactive
        // TUI, resuming the same conversation, as a daemon-owned run pinned to the
        // session — so it outlives the device that opened it, every device can
        // watch it, and the chat stays locked until it ends (single writer).
        void (async () => {
          const record = typeof msg.sessionId === "string" && msg.sessionId ? deps.findOpenSession(msg.sessionId) : undefined;
          if (!record) { emit({ type: "terminal.error", error: "Session not found for TUI." }); return; }
          const cols = Number(msg.cols) || undefined;
          const rows = Number(msg.rows) || undefined;
          const live = record.tuiTermId && runTerminals.has(record.tuiTermId) ? record.tuiTermId : undefined;
          if (!live && deps.sessionBusy(record)) { emit({ type: "terminal.error", sessionId: record.id, error: "Finish or stop the current turn before opening the TUI." }); return; }
          let spec: TuiSpec | null = null;
          if (!live) {
            try { spec = record.session.interactiveTuiCommand ? await record.session.interactiveTuiCommand() : null; }
            catch (error) { emit({ type: "terminal.error", sessionId: record.id, error: error instanceof Error ? error.message : String(error) }); return; }
            if (!spec) { emit({ type: "terminal.error", sessionId: record.id, error: "This runtime has no interactive TUI available on this node." }); return; }
          }
          const id = await openRunTerminal({
            command: spec?.command ?? "",
            args: spec?.args ?? [],
            env: spec?.env,
            name: record.session.getName() || undefined,
            workspace: record.session.cwd || record.worktree?.path || record.workspace,
            sessionId: record.id,
            cols,
            rows,
            clientId,
          }, emit);
          if (id) viewRun?.(id);
        })();
        return true;
      }
      case "terminal.close.tui": {
        // "Use chat": hand the session's terminal back to its chat.
        const record = typeof msg.sessionId === "string" && msg.sessionId ? deps.findOpenSession(msg.sessionId) : undefined;
        const termId = record?.tuiTermId;
        if (record && termId && runTerminals.has(termId)) handRunToChat(termId, record.id);
        else if (record) deps.broadcastTuiState(record.id, false);
        return true;
      }
      case "terminal.attach": {
        if (typeof msg.termId === "string") {
          const snapshot = terminals.snapshot(msg.termId);
          if (snapshot != null) {
            if (viewRun && runTerminals.has(msg.termId)) viewRun(msg.termId);
            else owned.add(msg.termId);
            if (typeof msg.cols !== "undefined" || typeof msg.rows !== "undefined") terminals.setClientSize(msg.termId, clientId, Number(msg.cols) || 80, Number(msg.rows) || 24);
            emit({ type: "terminal.attached", termId: msg.termId, data: snapshot });
            return true;
          }
          // An ended run that kept its scrollback as a run log replays read-only:
          // the stored output, then the exit the client already knows how to
          // render (status "Exited", input released) — no fresh shell is opened.
          let runLog: RunLog | undefined;
          try { runLog = deps.loadRunLog(msg.termId); } catch { /* unreadable log → gone */ }
          if (runLog) {
            emit({ type: "terminal.attached", termId: msg.termId, data: runLog.data, replay: true });
            emit({ type: "terminal.exit", termId: msg.termId, code: runLog.code, replay: true });
          } else {
            emit({ type: "terminal.gone", termId: msg.termId });
          }
        }
        return true;
      }
      case "terminal.input":
        if (typeof msg.termId === "string" && typeof msg.data === "string") terminals.write(msg.termId, msg.data);
        return true;
      case "terminal.resize":
        if (typeof msg.termId === "string") terminals.setClientSize(msg.termId, clientId, Number(msg.cols) || 80, Number(msg.rows) || 24);
        return true;
      case "terminal.detach":
        if (typeof msg.termId === "string") terminals.dropClientSize(msg.termId, clientId);
        return true;
      case "terminal.close":
        if (typeof msg.termId === "string") { terminals.close(msg.termId); owned.delete(msg.termId); clearBellNotify(msg.termId); }
        return true;
      default:
        return false;
    }
  }

  let suspending = false;
  function suspendRuns(): void {
    suspending = true;
  }

  /** How a suspended run comes back: what its program reported, if that is the
   *  same program; else the agent's own resume arguments for its session, once
   *  the agent has written it (a pinned id with no conversation has none). */
  async function resumeArgv(run: SuspendedRun, saved: () => Promise<Array<{ id: string; path?: string }>>): Promise<{ argv: string[]; cwd: string } | undefined> {
    const reported = run.resume;
    if (reported && path.basename(reported.argv[0]!) === path.basename(run.command)) {
      return { argv: reported.argv, cwd: reported.cwd ?? run.workspace };
    }
    const args = RESUME_ARGS_BY_AGENT[run.agent ?? ""];
    if (!args) return undefined;
    let ref = run.sessionId;
    if (!ref) {
      try { ref = await SESSION_DISCOVERY_BY_AGENT[run.agent ?? ""]?.(run.workspace, run.createdAt); }
      catch { /* the agent never wrote a session */ }
    }
    if (!ref || !(await saved()).some((s) => s.id === ref || s.path === ref)) return undefined;
    return { argv: [run.command, ...args(ref)], cwd: run.workspace };
  }

  async function restoreRuns(): Promise<number> {
    const store = deps.resumeStore;
    if (!store) return 0;
    let restored = 0;
    let sessions: Promise<Array<{ id: string; path?: string }>> | undefined;
    const saved = () => (sessions ??= deps.listAllSessions().catch(() => []));
    for (const run of store.takeAll()) {
      if (Date.now() - run.savedAt > RESTORE_MAX_AGE_MS || runTerminals.has(run.termId)) continue;
      const plan = await resumeArgv(run, saved);
      if (!plan || !fs.statSync(plan.cwd, { throwIfNoEntry: false })?.isDirectory()) continue;
      const [command, ...args] = plan.argv;
      let failure: string | undefined;
      const id = await openRunTerminal(
        { command: command!, args, agent: run.agent, label: run.label, name: run.name, model: run.model, workspace: plan.cwd, sessionId: run.sessionId, termId: run.termId, createdAt: run.createdAt },
        (event) => { const e = event as { type?: string; error?: string }; if (e.type === "terminal.error") failure = e.error; },
      );
      if (id) restored++;
      else console.warn(`[run-resume] could not restore ${run.termId}: ${failure ?? "unknown error"}`);
    }
    if (restored) console.log(`[run-resume] restored ${restored} run${restored === 1 ? "" : "s"} after restart`);
    return restored;
  }

  return { runTerminalList, openRunTerminal, takeoverRunTerminal, handleTerminalMessage, addRunViewer, dropRunViewer, hasRunTerminal, hasLiveRunForSession, adoptLiveRun, liveRun, suspendRuns, restoreRuns };
}
