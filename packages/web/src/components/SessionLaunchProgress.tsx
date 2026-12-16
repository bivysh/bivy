// SPDX-License-Identifier: MIT
import { useEffect, useState } from "react";
import type { ModelInfo, SessionLaunchCheckpointId, SessionLaunchProgress } from "@bivy/core";
import { Spinner } from "./Spinner.js";
import { LaunchModelChoice } from "./LaunchModelChoice.js";
import { useAppSelector } from "../store/useStore.js";

const CHECKPOINTS: ReadonlyArray<{ id: SessionLaunchCheckpointId; label: string; skippedLabel?: string }> = [
  { id: "account", label: "Checking account and provider access" },
  { id: "capacity", label: "Reserving Bivy Cloud capacity" },
  { id: "machine", label: "Creating the isolated Machine" },
  { id: "service", label: "Starting the secure Bivy service" },
  { id: "credentials", label: "Checking model credentials" },
  { id: "repository", label: "Preparing the repository", skippedLabel: "No repository selected" },
  { id: "agent", label: "Starting the agent and session" },
  { id: "message", label: "Delivering your first message" },
];

const PHASES: ReadonlyArray<{
  id: string;
  label: string;
  skippedLabel?: string;
  ids: ReadonlyArray<SessionLaunchCheckpointId>;
}> = [
  { id: "workspace", label: "Starting cloud workspace", ids: ["account", "capacity", "machine", "service", "credentials"] },
  { id: "repo", label: "Preparing repository", skippedLabel: "No repository selected", ids: ["repository"] },
  { id: "agent", label: "Starting agent and sending prompt", ids: ["agent", "message"] },
];

function summarizePhase(
  progress: SessionLaunchProgress,
  ids: ReadonlyArray<SessionLaunchCheckpointId>,
): { state: "done" | "failed" | "skipped" | "active" | "waiting"; error?: string } {
  const states = ids.map((id) => {
    const cp = progress.checkpoints[id];
    const st = progress.failedAt && cp?.state === "active" ? "waiting" : cp?.state ?? "waiting";
    return { st, error: cp?.error };
  });
  const failed = states.find((s) => s.st === "failed");
  if (failed) return { state: "failed", error: failed.error };
  if (states.some((s) => s.st === "active")) return { state: "active" };
  if (states.every((s) => s.st === "skipped")) return { state: "skipped" };
  if (states.every((s) => s.st === "done" || s.st === "skipped")) return { state: "done" };
  return { state: "waiting" };
}

function elapsedLabel(startedAt: number, endedAt: number): string {
  const seconds = Math.max(0, Math.floor((endedAt - startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return minutes ? `${minutes}:${String(remainder).padStart(2, "0")}` : `${remainder}s`;
}

export function SessionLaunchProgressView({
  progress,
  onSetupCredentials,
  onRetryLaunch,
  onChooseModel,
  onRefreshModels,
}: {
  progress: SessionLaunchProgress;
  onChooseModel?: (model: ModelInfo) => Promise<void>;
  onRefreshModels?: () => void;
  onSetupCredentials?: () => Promise<void>;
  onRetryLaunch?: () => Promise<void>;
}) {
  const choice = progress.modelChoice;
  // When the chat already shows the failure as an error card (with its fixes),
  // the failed step points there instead of repeating the message.
  const errorShownBelow = useAppSelector((s) => s.activeSession.transcript.some((entry) => entry.role === "error"));
  const needsCredentials = progress.checkpoints.account?.errorCode === "managed_credentials_required";
  const terminalAt = progress.firstResponseAt ?? progress.failedAt;
  const [now, setNow] = useState(() => terminalAt ?? Date.now());
  const [startingSetup, setStartingSetup] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  useEffect(() => {
    if (terminalAt) {
      setNow(terminalAt);
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [terminalAt]);

  const duration = elapsedLabel(progress.startedAt, terminalAt ?? now);
  const title = progress.firstResponseAt
    ? `Agent responded in ${duration}`
    : progress.failedAt
      ? `Startup failed after ${duration}`
      : choice ? choice.loading ? "Loading models from this machine" : choice.selecting ? "Confirming model selection" : "Choose a model before your first message"
      : progress.checkpoints.message?.state === "done"
        ? `Waiting for agent response · ${duration} elapsed`
        : `Starting Bivy Cloud · ${duration} elapsed`;

  return (
    <section className="session-launch-progress" aria-label="Bivy Cloud startup progress">
      <div className="session-launch-progress-title" aria-live="polite">{title}</div>
      {choice && <LaunchModelChoice choice={choice} onChoose={onChooseModel} onRefresh={onRefreshModels} onSetupCredentials={onSetupCredentials} />}
      <ol className="session-launch-checkpoints">
        {PHASES.map(({ id, label, skippedLabel, ids }) => {
          const { state, error } = summarizePhase(progress, ids);
          const text = state === "skipped" && skippedLabel ? skippedLabel : label;
          return (
            <li key={id} className={`session-launch-checkpoint state-${state}`}>
              <span className="session-launch-checkpoint-mark" aria-hidden="true">
                {state === "done" ? "✓" : state === "failed" ? "!" : state === "skipped" ? "–" : state === "active" ? <Spinner size="xs" /> : "○"}
              </span>
              <span>
                <span className="session-launch-checkpoint-label">{text}</span>
                {state === "failed" && error && <span className="session-launch-checkpoint-error">{errorShownBelow ? "See the error below." : error}</span>}
              </span>
              <span className="sr-only"> — {state}</span>
            </li>
          );
        })}
      </ol>
      <details className="settings-disclosure" open={detailsOpen} onToggle={(e) => setDetailsOpen(e.currentTarget.open)}>
        <summary className="settings-disclosure-summary">Startup details</summary>
        {detailsOpen && (
          <ol className="session-launch-checkpoints">
            {CHECKPOINTS.map(({ id, label, skippedLabel }) => {
              const checkpoint = progress.checkpoints[id];
              const state = progress.failedAt && checkpoint?.state === "active" ? "waiting" : checkpoint?.state ?? "waiting";
              const text = state === "skipped" && skippedLabel ? skippedLabel : label;
              return (
                <li key={id} className={`session-launch-checkpoint state-${state}`}>
                  <span className="session-launch-checkpoint-mark" aria-hidden="true">
                    {state === "done" ? "✓" : state === "failed" ? "!" : state === "skipped" ? "–" : state === "active" ? <Spinner size="xs" /> : "○"}
                  </span>
                  <span>
                    <span className="session-launch-checkpoint-label">{text}</span>
                    {state === "failed" && checkpoint?.error && <span className="session-launch-checkpoint-error">{errorShownBelow ? "See the error below." : checkpoint.error}</span>}
                  </span>
                  <span className="sr-only"> — {state}</span>
                </li>
              );
            })}
          </ol>
        )}
      </details>
      {progress.failedAt && needsCredentials && onSetupCredentials && (
        <button
          type="button"
          className="btn primary session-launch-action"
          disabled={startingSetup}
          onClick={() => {
            setStartingSetup(true);
            void onSetupCredentials().finally(() => setStartingSetup(false));
          }}
        >
          {startingSetup ? "Opening setup…" : "Set up model credentials"}
        </button>
      )}
      {progress.failedAt && !needsCredentials && onRetryLaunch && (
        <button
          type="button"
          className="btn primary session-launch-action"
          disabled={startingSetup}
          onClick={() => {
            setStartingSetup(true);
            void onRetryLaunch().finally(() => setStartingSetup(false));
          }}
        >
          {startingSetup ? "Retrying…" : "Retry this launch"}
        </button>
      )}
    </section>
  );
}
