// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { useEffect, useState } from "react";
import { shallowEqual, useAppSelector, controller } from "../store/useStore.js";
import { StatusIcon, Toast } from "./Toast.js";
import { accountUnavailableMessage, accountPresentationMessage } from "../client-config.js";
import { showAccountExtension } from "../packaged-client.js";
import { useAccountAction } from "./useAccountAction.js";

// A non-blocking error toast pinned above the composer. Keep verbose command
// output collapsed initially so one failure cannot cover most of a phone screen;
// the full, scrollable diagnostic remains available on demand. Longer messages
// linger longer before auto-dismissing; the × closes it immediately.

// Auto-dismiss after enough time to read it: a short line goes in ~6s, a long
// multi-line error gets proportionally longer, capped at 30s.
function dismissDelay(raw: string): number {
  return Math.min(30000, Math.max(6000, raw.trim().length * 45));
}

export function ErrorToast() {
  const { error, errorActions } = useAppSelector(
    (s) => ({ error: s.presentation.error, errorActions: s.presentation.errorActions }),
    shallowEqual,
  );
  const [expanded, setExpanded] = useState(false);
  const accountAction = useAccountAction({
    onDone: (message) => { controller.store.setError(""); controller.store.setNotice(message); },
    onError: (message) => controller.store.setError(message),
  });

  useEffect(() => {
    setExpanded(false);
    if (!error || (showAccountExtension() && errorActions.length > 0)) return;
    const t = setTimeout(() => controller.store.setError(""), dismissDelay(error));
    return () => clearTimeout(t);
  }, [error, errorActions]);

  if (!error) return null;
  const message = !showAccountExtension() && errorActions.length > 0
    ? accountUnavailableMessage()
    : accountPresentationMessage(error.trim());
  const hasDetails = message.includes("\n") || message.length > 240;
  return (
    <Toast tone="danger" className={`error-toast${expanded ? " expanded" : ""}`} role="alert">
      <StatusIcon tone="danger">!</StatusIcon>
      {accountAction.dialog}
      <div className="error-toast-content">
        <span className="error-toast-text">{message}</span>
        {hasDetails && (
          <button className="error-toast-details" type="button" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
            {expanded ? "Hide details" : "Show details"}
          </button>
        )}
        {showAccountExtension() && errorActions.length > 0 && <div className="error-toast-actions">
          {errorActions.map((action) => <button
            key={action.id}
            className={`btn small${action.kind === "primary" ? " primary" : ""}`}
            type="button"
            disabled={accountAction.busy !== null}
            onClick={() => accountAction.run(action)}
          >{accountAction.busy === action.id ? "Working…" : action.label}</button>)}
        </div>}
      </div>
      <button type="button" className="btn ghost icon error-toast-close" onClick={() => controller.store.setError("")} aria-label="Dismiss">
        ×
      </button>
    </Toast>
  );
}
