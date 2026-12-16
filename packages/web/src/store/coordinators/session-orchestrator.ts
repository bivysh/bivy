// SPDX-License-Identifier: MIT
import type { Command, EphemeralNodeConfig, PromptAttachment, ServerEvent } from "@bivy/core";

const FORK_IMPORT_TIMEOUT_MS = 11 * 60 * 1000;

export interface SessionForkOptions {
  destNodeId?: string;
  /** Provision this managed profile as the destination after source export. */
  managedConfigId?: string;
  agentId?: string;
  sourceAgentId?: string;
  model?: { provider: string; id: string };
  retireSource?: boolean;
  /** Start the fork from the bounded hand-off summary, never the full history
   *  (the conversation no longer fits the agent's context window). */
  fresh?: boolean;
}

export interface SessionOrchestrationDependencies {
  reportForkProgress?(message: string): void;
  send(command: Command): void;
  sendRequest(command: Command): void;
  createRequestId(): string;
  createClientMessageId(): string;
  currentNodeId(): string;
  isDirect(): boolean;
  sessionRuntime(sessionId: string): string | undefined;
  switchNode(nodeId: string): void;
  waitForOnline(timeoutMs?: number): Promise<void>;
  /** Open a session, optionally hydrating it from the correlated creation reply.
   *  Fork replies already contain canonical history/runtime metadata; carrying
   *  that snapshot through avoids briefly repainting the source session while a
   *  second history request is in flight. */
  openSession(sessionId: string, path?: string, snapshot?: ServerEvent): void;
  addUserMessage(text: string, clientMessageId: string): void;
  transcriptUrl(sessionId: string): string;
  refreshAccountSessions(): void;
  launchManagedDestination(configId: string, runtimeId?: string): Promise<string>;
  /** Cross-node forks outlive the sheet that launched them because switching
   *  machines clears the active session (and unmounts that sheet). Surface their
   *  progress and outcome through app-level presentation instead. */
  reportCrossNodeFork?(status: "working" | "success" | "error", message: string): void;
}

export type SessionOrchestrationResult =
  | { type: "command-sent"; command: Command }
  | { type: "prompt-prepared"; requestId: string; clientMessageId: string; text: string; attachments?: PromptAttachment[] };

export interface PendingSessionPrompt {
  text: string;
  requestId: string;
  clientMessageId: string;
  attachments?: PromptAttachment[];
  frame: Command;
  provisionalId?: string;
}

export interface SessionWorkflowPort {
  navigateNew(): void;
  focusComposer(): void;
  clearPendingPromptAndFollowups(): void;
  resetActiveSession(): void;
  seedDraftDefaults(): void;
  listRuntimes(): void;
  listModels(): void;
  hasNodeSettings(): boolean;
  getNodeSettings(): void;
  listRepos(): void;
  draftRepo(): string | null;
  chooseRepo(slug: string): void;
  listBranches(repo: string): void;
  activeSessionId(): string | null;
  isPendingLaunch(id: string): boolean;
  sessionIsSaved(sessionId: string): boolean;
  openSession(sessionId: string, path?: string): void;
  appendPendingLaunchFollowup(id: string, prompt: { text: string; clientMessageId: string; attachments?: PromptAttachment[] }): void;
  addUserMessage(text: string, clientMessageId: string, attachments?: PromptAttachment[]): void;
  /** False while the active session is mid-turn on a runtime that can't steer. */
  canSendMidTurn(): boolean;
  shouldAutoResume(): boolean;
  bufferResume(prompt: { sessionId: string; text: string; clientMessageId: string; attachments?: PromptAttachment[] }): void;
  resumeNodeForSession(sessionId: string): void;
  hasPendingPrompt(): boolean;
  appendPendingFollowup(prompt: { text: string; clientMessageId: string; attachments?: PromptAttachment[] }): void;
  draftSessionFields(): Record<string, unknown>;
  setPendingPrompt(prompt: PendingSessionPrompt): void;
  draftEphemeralRunner(): EphemeralNodeConfig | null;
  startEphemeralLaunch(provisionalId: string, prompt: PendingSessionPrompt, runner: EphemeralNodeConfig): void;
  send(command: Command): void;
  resetDeletedActiveSession(): void;
  removeSessionLocal(sessionId: string): void;
  persistDeletedSessionTombstones(): void;
  deleteTranscriptCache(sessionId: string): void;
  refreshSessions(): void;
  resolveSessionId(sessionId?: string): string | null;
}

/** Owns multi-step session protocol workflows; browser navigation and state mutation are ports. */
export class SessionOrchestrator {
  private readonly pending = new Map<string, {
    resolve: (event: ServerEvent) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(
    private readonly deps: SessionOrchestrationDependencies,
    private readonly workflow?: SessionWorkflowPort,
  ) {}

  send(command: Command): SessionOrchestrationResult {
    this.deps.send(command);
    return { type: "command-sent", command };
  }

  preparePrompt(text: string, attachments?: PromptAttachment[]): SessionOrchestrationResult {
    return {
      type: "prompt-prepared",
      requestId: this.deps.createRequestId(),
      clientMessageId: this.deps.createClientMessageId(),
      text,
      ...(attachments?.length ? { attachments } : {}),
    };
  }

  /** Consume a correlated fork/promote reply. Returns true when handled. */
  handleEvent(event: ServerEvent): boolean {
    const id = String(event.requestId || "");
    const waiting = id ? this.pending.get(id) : undefined;
    if (!waiting) return false;
    clearTimeout(waiting.timer);
    this.pending.delete(id);
    const error = (event as { error?: unknown }).error;
    if (error) waiting.reject(new Error(String(error)));
    else waiting.resolve(event);
    return true;
  }

  /** `repo`: start the draft on this repository instead of the last-used one
   *  (e.g. "New session in this repo" from an open session). */
  newSession(opts: { navigate?: boolean; repo?: string } = {}): void {
    const port = this.workflowPort();
    if (opts.navigate !== false) port.navigateNew();
    port.focusComposer();
    port.clearPendingPromptAndFollowups();
    port.resetActiveSession();
    port.seedDraftDefaults();
    if (opts.repo) port.chooseRepo(opts.repo);
    port.listRuntimes();
    port.listModels();
    if (!port.hasNodeSettings()) port.getNodeSettings();
    port.listRepos();
    const repo = port.draftRepo();
    if (repo) port.listBranches(repo);
  }

  /** `start`: fields for a new session that override the draft (e.g. the
   *  folder a detected app runs in). Ignored when the prompt joins a session. */
  sendPrompt(text: string, attachments?: PromptAttachment[], start?: Record<string, unknown>): void {
    const port = this.workflowPort();
    const trimmed = text.trim();
    const files = attachments?.length ? attachments : undefined;
    if (!trimmed && !files) return;
    const requestId = this.deps.createRequestId();
    const clientMessageId = this.deps.createClientMessageId();
    const active = port.activeSessionId();

    if (active && port.isPendingLaunch(active)) {
      port.addUserMessage(trimmed, clientMessageId, files);
      port.appendPendingLaunchFollowup(active, { text: trimmed, clientMessageId, attachments: files });
      return;
    }
    if (active) {
      // A completed agent turn is no longer kept in memory by the node. Re-open it
      // before delivering the next prompt instead of treating the composer as a
      // new-session surface. The prompt remains explicitly session-scoped below;
      // opening first also gives the node a deterministic resume target when a
      // close event and a tap happen in the same reconnect window.
      if (port.sessionIsSaved?.(active)) port.openSession(active);
      // A prompt into a running turn steers it; the node picks that up from
      // the turn state. A runtime without steer support can't take one.
      if (!port.canSendMidTurn()) return;
      port.addUserMessage(trimmed, clientMessageId, files);
      if (port.shouldAutoResume()) {
        port.bufferResume({ sessionId: active, text: trimmed, clientMessageId, attachments: files });
        port.resumeNodeForSession(active);
      } else {
        port.send({ kind: "prompt", sessionId: active, text: trimmed, clientMessageId, attachments: files });
      }
      return;
    }
    if (port.hasPendingPrompt()) {
      port.addUserMessage(trimmed, clientMessageId, files);
      port.appendPendingFollowup({ text: trimmed, clientMessageId, attachments: files });
      return;
    }

    const frame: Command = {
      kind: "session.new",
      requestId,
      title: trimmed || undefined,
      prompt: trimmed || undefined,
      clientMessageId,
      ...(files ? { attachments: files } : {}),
      ...port.draftSessionFields(),
      ...start,
    };
    const prompt: PendingSessionPrompt = { text: trimmed, requestId, clientMessageId, attachments: files, frame };
    const runner = port.draftEphemeralRunner();
    if (runner) {
      const provisionalId = `starting-${requestId}`;
      prompt.provisionalId = provisionalId;
      // Ephemeral runner launches bind the session and send the prompt via their
      // own launch-and-bind handshake; keep `prompt` off their creation frame.
      delete prompt.frame.prompt;
      delete prompt.frame.clientMessageId;
      delete prompt.frame.attachments;
      // The launch owns this prompt until its exact acknowledgement. The
      // normal chat workflow must not flush it on a broadcast creation reply.
      port.addUserMessage(trimmed, clientMessageId, files);
      port.startEphemeralLaunch(provisionalId, prompt, runner);
      return;
    }
    port.setPendingPrompt(prompt);
    port.addUserMessage(trimmed, clientMessageId, files);
    port.send(frame);
  }

  deleteSession(sessionId: string, path?: string): void {
    const port = this.workflowPort();
    port.send({ kind: "session.delete", sessionId, path });
    if (sessionId === port.activeSessionId()) port.resetDeletedActiveSession();
    port.removeSessionLocal(sessionId);
    port.persistDeletedSessionTombstones();
    port.deleteTranscriptCache(sessionId);
    port.refreshSessions();
  }

  pauseSession(sessionId?: string): void {
    const port = this.workflowPort();
    const id = port.resolveSessionId(sessionId);
    if (id) port.send({ kind: "session.pause", sessionId: id });
  }

  resumeSession(sessionId?: string): void {
    const port = this.workflowPort();
    const id = port.resolveSessionId(sessionId);
    if (id) port.send({ kind: "session.resume", sessionId: id });
  }

  /** Start another session like `sourceSessionId` (same project, agent, model
   *  and safety) and send it `text`, without switching to it. Resolves with the
   *  new session's id once the node has created it. */
  async importNativeSession(runtimeId: string, ref: string, acceptDisclosure = false): Promise<ServerEvent> {
    return this.request({ kind: "session.import", runtimeId, ref, acceptDisclosure }, 60_000);
  }

  async promote(sessionId: string, standbyNodeId: string): Promise<{ epoch: number }> {
    if (standbyNodeId && standbyNodeId !== this.deps.currentNodeId()) {
      this.deps.switchNode(standbyNodeId);
      await this.deps.waitForOnline();
    }
    const reply = await this.request({ kind: "session.promote", sessionId }, 30_000);
    this.deps.refreshAccountSessions();
    return { epoch: Number((reply as { epoch?: unknown }).epoch ?? 0) };
  }

  async fork(sourceSessionId: string, opts: SessionForkOptions = {}): Promise<{
    sessionId: string;
    fidelity: string;
    missing: Array<{ label?: string; detail?: string }>;
  }> {
    const sourceNodeId = this.deps.currentNodeId();
    let destNodeId = opts.destNodeId ?? sourceNodeId;
    const managedDestination = Boolean(opts.managedConfigId);
    const crossNode = managedDestination || (!this.deps.isDirect() && Boolean(destNodeId) && destNodeId !== sourceNodeId);
    const sourceAgentId = opts.sourceAgentId ?? this.deps.sessionRuntime(sourceSessionId);
    const targetAgentId = opts.agentId ?? sourceAgentId;
    const crossAgent = Boolean(targetAgentId && (!sourceAgentId || targetAgentId !== sourceAgentId));

    if (!crossNode && !crossAgent && !opts.fresh) {
      this.deps.reportForkProgress?.("Copying the conversation and working files…");
      const done = await this.request(
        { kind: "session.fork.local", sessionId: sourceSessionId, ...(opts.model ? { model: opts.model } : {}) },
        FORK_IMPORT_TIMEOUT_MS,
      );
      const sessionId = String((done as { sessionId?: unknown }).sessionId || "");
      if (!sessionId) throw new Error("Local fork returned no session id");
      const result = this.forkResult(done, "full");
      this.deps.reportForkProgress?.("Loading the forked session…");
      this.deps.openSession(sessionId, undefined, done);
      if (opts.retireSource) this.deps.send({ kind: "session.delete", sessionId: sourceSessionId });
      return { sessionId, ...result };
    }

    this.deps.reportForkProgress?.("Preparing the conversation and working files…");
    const exported = await this.request({
      kind: "session.fork.export",
      sessionId: sourceSessionId,
      ...(targetAgentId ? { agent: targetAgentId } : {}),
      ...(crossNode ? { crossNode: true } : {}),
    }, 60_000);
    const bundle = (exported as { bundle?: unknown }).bundle;
    if (!bundle) throw new Error("Fork export returned no bundle");

    // Resolve source-addressed metadata before changing node identity. Besides
    // producing the correct link, this keeps the entire export result independent
    // of destination state. If destination stand-up fails, restore the source
    // node/session so the user never gets stranded on an empty machine view.
    const sourceTranscriptUrl = this.deps.transcriptUrl(sourceSessionId);
    let done: ServerEvent;
    try {
      if (opts.managedConfigId) {
        // Keep export authoritative before provisioning and retain main's
        // source recovery if destination launch or import fails.
        destNodeId = await this.deps.launchManagedDestination(opts.managedConfigId, opts.agentId);
      }
      if (crossNode) {
        this.deps.reportForkProgress?.("Connecting to the destination machine…");
        this.deps.switchNode(destNodeId!);
        // switchNode intentionally clears the source session, which also
        // unmounts ForkSheet. Without app-level feedback a slow or failed import
        // looks exactly like the button did nothing.
        this.deps.reportCrossNodeFork?.("working", "Creating the fork on the destination machine…");
        await this.deps.waitForOnline(managedDestination ? 120_000 : undefined);
      }
      this.deps.reportForkProgress?.("Creating the session in the destination agent…");
      done = await this.request({
        kind: "session.fork.import",
        bundle,
        transcriptUrl: sourceTranscriptUrl,
        sameNode: !crossNode,
        ...(opts.fresh ? { seedOnly: true } : {}),
        ...(targetAgentId ? { agent: targetAgentId } : {}),
        ...(opts.model ? { model: opts.model } : {}),
      }, FORK_IMPORT_TIMEOUT_MS);
    } catch (error) {
      if (crossNode) {
        this.deps.switchNode(sourceNodeId);
        await this.deps.waitForOnline().catch(() => {});
        this.deps.openSession(sourceSessionId);
        this.deps.reportCrossNodeFork?.("error", error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
    const sessionId = String((done as { sessionId?: unknown }).sessionId || "");
    if (!sessionId) {
      const error = new Error("Fork import returned no session id");
      if (crossNode) this.deps.reportCrossNodeFork?.("error", error.message);
      throw error;
    }
    const actualAgentId = String((done as { runtimeId?: unknown }).runtimeId || "");
    if (targetAgentId && actualAgentId && actualAgentId !== targetAgentId) {
      const error = new Error(`Fork requested agent ${targetAgentId}, but the destination used ${actualAgentId}`);
      if (crossNode) this.deps.reportCrossNodeFork?.("error", error.message);
      throw error;
    }
    // `session.fork.done` is also a complete history snapshot. Open from that
    // exact reply so the URL, transcript, and active agent switch atomically to
    // the fork instead of waiting for sessions.list/history to catch up.
    this.deps.reportForkProgress?.("Loading the forked session…");
    this.deps.openSession(sessionId, undefined, done);
    const seedPrompt = (done as { seedPrompt?: unknown }).seedPrompt;
    if (typeof seedPrompt === "string" && seedPrompt.trim()) {
      const id = this.deps.createClientMessageId();
      this.deps.addUserMessage(seedPrompt, id);
      this.deps.send({ kind: "prompt", sessionId, text: seedPrompt, clientMessageId: id });
    }

    if (opts.retireSource) {
      this.deps.reportForkProgress?.("Retiring the original session…");
      // Retire the MOVE's source with the confirmation-gated, idempotent command
      // (1A) — it carries the destination id so the source node refuses to retire
      // unless the move actually produced `sessionId`, and is safe to re-send.
      const retire = { kind: "session.fork.retire-source" as const, sourceSessionId, newSessionId: sessionId };
      if (crossNode) {
        let retireError: unknown;
        try {
          this.deps.switchNode(sourceNodeId);
          await this.deps.waitForOnline();
          this.deps.send(retire);
        } catch (error) {
          retireError = error;
        } finally {
          this.deps.switchNode(destNodeId!);
          await this.deps.waitForOnline();
          this.deps.reportForkProgress?.("Loading the forked session…");
          this.deps.openSession(sessionId, undefined, done);
        }
        if (retireError) {
          const error = new Error(`Fork created, but the original session could not be retired: ${retireError instanceof Error ? retireError.message : String(retireError)}`);
          this.deps.reportCrossNodeFork?.("error", error.message);
          throw error;
        }
      } else {
        this.deps.send(retire);
      }
    }
    const result = this.forkResult(done, "seeded");
    if (crossNode) {
      const warning = result.missing.map((item) => item.detail || item.label).find(Boolean);
      this.deps.reportCrossNodeFork?.(
        "success",
        warning
          ? `Fork created on the destination machine. ${warning}`
          : opts.retireSource
            ? "Session moved to the destination machine."
            : "Fork created on the destination machine.",
      );
    }
    return { sessionId, ...result };
  }

  private workflowPort(): SessionWorkflowPort {
    if (!this.workflow) throw new Error("SessionOrchestrator requires a workflow port");
    return this.workflow;
  }

  private forkResult(event: ServerEvent, fallback: string) {
    const missing = (event as { missing?: unknown }).missing;
    return {
      fidelity: String((event as { fidelity?: unknown }).fidelity || fallback),
      missing: Array.isArray(missing) ? missing as Array<{ label?: string; detail?: string }> : [],
    };
  }

  private request(command: Command, timeoutMs: number, timeoutMessage = "Fork request timed out"): Promise<ServerEvent> {
    const requestId = this.deps.createRequestId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      this.deps.sendRequest({ ...command, requestId });
    });
  }
}
