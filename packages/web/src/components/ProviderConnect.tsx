// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { useId, useState } from "react";
import type { AppState } from "@bivy/core";
import { controller, useAppSelector } from "../store/useStore.js";
import { isPackagedClient, openPackagedExternal } from "../packaged-client.js";
import { writeClipboard } from "../clipboard.js";
import { AI_ACCOUNTS, signInSync } from "../onboarding.js";
import { Spinner } from "./Spinner.js";

/**
 * The device-code / callback-url step of an in-flight OAuth login
 * (`state.presentation.oauth`). Shared by the Settings "Providers & credentials" panel and the model
 * picker's inline connect flow — both just need to show whichever "waiting
 * for the node" or "paste this code back" step the current provider's login
 * is on, driven reactively by `controller.store`'s live `oauth` state.
 */
export function OauthStep({ onCancel }: { onCancel?: () => void } = {}) {
  const oauth = useAppSelector((s) => s.presentation.oauth);
  const currentNodeId = useAppSelector((s) => s.connection.currentNodeId);
  const [code, setCode] = useState("");
  const [copiedCode, setCopiedCode] = useState(false);
  const [deviceFallback, setDeviceFallback] = useState(false);
  const [openingOnNode, setOpeningOnNode] = useState(false);
  const [openedOnNode, setOpenedOnNode] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  if (!oauth) return null;
  const url = oauth.authUrl || oauth.deviceCode?.verificationUri;
  const deviceCode = Boolean(oauth.deviceCode);
  const canOpenOnNode = !deviceCode && oauth.canOpenOnNode === true;
  const machine = oauth.nodeName || "your machine";

  const cancel = () => {
    controller.store.clearOauth();
    onCancel?.();
  };

  const copyDeviceCode = async () => {
    const userCode = oauth.deviceCode?.userCode;
    if (!userCode) return;
    if (await writeClipboard(userCode)) {
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    }
  };

  const openOnNode = async () => {
    setOpeningOnNode(true);
    setOpenError(null);
    try {
      const result = await controller.openOauthOnNode(oauth.id);
      setOpenedOnNode(result.opened);
      if (!result.opened) {
        setOpenError(result.error || `Could not open a browser on ${machine}.`);
        setDeviceFallback(true);
      }
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : String(error));
      setDeviceFallback(true);
    } finally {
      setOpeningOnNode(false);
    }
  };

  const useThisDevice = () => {
    setDeviceFallback(true);
    if (!url) return;
    if (isPackagedClient) void openPackagedExternal(url).catch(() => setOpenError("Could not open the browser."));
    else window.open(url, "_blank", "noopener");
  };

  const pasteClipboard = async () => {
    try {
      const value = (await navigator.clipboard.readText()).trim();
      if (value) {
        setCode(value);
        controller.submitOauthCode(oauth.id, value);
      }
    } catch {
      setOpenError("Clipboard access was blocked. Paste the redirect URL below instead.");
    }
  };

  // A failed or expired login is over: its code and link are dead, so offer a
  // fresh start instead (the picker otherwise keeps showing this stale step).
  if (oauth.error) {
    const restart = () => controller.startOauth(String(oauth.provider ?? ""), undefined, signInSync(currentNodeId));
    return (
      <div className="settings-form vault-oauth-step">
        <div className="banner inline" data-tone="danger" role="alert">{oauth.error}</div>
        <div className="row-actions">
          <button type="button" className="btn primary" onClick={restart}>Try sign-in again</button>
          <button type="button" className="btn ghost" onClick={cancel}>Cancel</button>
        </div>
      </div>
    );
  }

  return (
    <div className="settings-form vault-oauth-step">
      {openError && <div className="banner inline" data-tone="danger" role="alert">{openError}</div>}

      {oauth.deviceCode?.userCode && (
        <div className="vault-device-code">
          <div>
            <span className="muted small">One-time verification code</span>
            <strong>{oauth.deviceCode.userCode}</strong>
          </div>
          <button type="button" className="btn sm" onClick={() => void copyDeviceCode()}>
            {copiedCode ? "Copied" : "Copy code"}
          </button>
        </div>
      )}
      {deviceCode && url && <a className="btn primary block" href={url} target="_blank" rel="noopener">Open verification page ↗</a>}

      {canOpenOnNode && !deviceFallback && <>
        <button type="button" className="btn primary block" disabled={openingOnNode || openedOnNode} onClick={() => void openOnNode()}>
          {openingOnNode ? "Opening…" : openedOnNode ? `Opened on ${machine}` : `Open sign-in on ${machine}`}
        </button>
        <p className="muted small">Approve in your browser on {machine}. This screen updates automatically once complete.</p>
        {!openedOnNode && <button type="button" className="btn link" onClick={useThisDevice}>Sign in from this device instead</button>}
      </>}

      {!deviceCode && (!canOpenOnNode || deviceFallback) && <>
        {!deviceFallback && url && <a className="btn primary block" href={url} target="_blank" rel="noopener">Continue sign-in in browser ↗</a>}
        <p className="muted small">After approving, copy the authorization code or full redirect URL and paste it below.</p>
        <label className="field-label" htmlFor="oauth-redirect-code">Redirect URL or authorization code</label>
        <input id="oauth-redirect-code" className="picker-search" placeholder="Paste redirect URL or code…" value={code} onChange={(e) => setCode(e.target.value)} />
        <div className="row-actions">
          <button type="button" className="btn primary" disabled={!code.trim()} onClick={() => controller.submitOauthCode(oauth.id, code.trim())}>Complete sign-in</button>
          {typeof navigator !== "undefined" && navigator.clipboard && <button type="button" className="btn" onClick={() => void pasteClipboard()}>Paste from clipboard</button>}
        </div>
      </>}

      <div className="vault-oauth-footer">
        <span className="vault-oauth-status muted small" role="status">
          <Spinner size="xs" />
          <span>{oauth.status || "Waiting for sign-in…"}</span>
        </span>
        <button type="button" className="btn ghost sm" onClick={cancel}>Cancel</button>
      </div>
    </div>
  );
}

/**
 * Minimal "connect this provider" form: an OAuth sign-in button (when the
 * provider supports it) plus an API-key input. Used inline by the model
 * picker (#390) so picking an unconnected model's "Connect" action doesn't
 * have to leave the picker and navigate to Settings. Deliberately smaller
 * than Settings' ProvidersPanel detail view (no reset/remove — that stays a
 * Settings-only action) since here the only goal is getting the model
 * selectable, not managing the credential long-term.
 */
export function ProviderConnectForm({
  state,
  providerId,
  apiKeyProvider,
  keyOnly = false,
}: {
  state: AppState;
  providerId: string;
  /** Where a pasted API key is saved, when it differs from the OAuth id — e.g.
   *  Codex signs in as `openai-codex` but its key lives under `openai`
   *  (OPENAI_API_KEY). Defaults to `providerId`. */
  apiKeyProvider?: string;
  /** Only the API-key field: the caller already offers the sign-in. */
  keyOnly?: boolean;
}) {
  // Read when the user acts, so the latest onboarding choice applies.
  const sync = () => signInSync(state.connection.currentNodeId);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keyId = useId();
  const provider = state.catalogs.providers.find((p) => p.id === providerId);
  // A plan people pay for reads as "Claude"/"ChatGPT", as in "Connect your AI".
  const name = AI_ACCOUNTS.find((account) => account.provider === providerId)?.name || provider?.name || providerId;
  const keyProvider = apiKeyProvider || providerId;

  if (provider?.configured) {
    // A "Connect" tap can race a connection that already landed (e.g. the
    // providers.list refresh from a previous save beat this mount) — reflect
    // that instead of showing a redundant sign-in form.
    return (
      <div className="settings-form">
        <p className="muted">{name} is already connected.</p>
      </div>
    );
  }

  if (state.presentation.oauth && state.presentation.oauth.provider === providerId) {
    return <OauthStep />;
  }

  const saveKey = async () => {
    if (!key.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Await the node's authoritative ack. A timer/re-list can make a
      // failed save look successful and is especially harmful in the
      // first-run auth path.
      const keep = sync();
      await controller.setCredential(keyProvider, "default", { key: key.trim(), ...(keep ? { sync: keep } : {}) });
      // Keep the account's device vault converged too, so the same item
      // can seed a first machine even when no peer node is online later.
      // A key kept on this machine stays out of it.
      if (!keep) await controller.setEphemeralModelKey(keyProvider, key.trim(), "account", "default").catch(() => {});
      setKey("");
      controller.listProviders();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="settings-form" onSubmit={(e) => { e.preventDefault(); void saveKey(); }}>
      {error && <div className="banner inline" data-tone="danger" role="alert">{error}</div>}
      {provider?.oauth && !keyOnly && (
        <button type="button" className="btn primary block" onClick={() => controller.startOauth(providerId, undefined, sync())}>
          Sign in with {name}
        </button>
      )}
      <label className="field-label" htmlFor={keyId}>{name} API key</label>
      <input
        id={keyId}
        className="picker-search"
        type="password"
        autoComplete="off"
        value={key}
        placeholder="Paste API key"
        onChange={(e) => setKey(e.target.value)}
      />
      <div className="row-actions">
        <button type="submit" className="btn primary" disabled={!key.trim() || busy}>
          {busy ? "Saving…" : "Save key"}
        </button>
      </div>
    </form>
  );
}
