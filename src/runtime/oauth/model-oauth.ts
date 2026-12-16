// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// Bivy-owned OAuth engine for subscription model providers.
//
// Login (authorization-code + PKCE with a local callback server and manual-paste
// fallback, or RFC-8628 device-code) and token refresh are performed here,
// natively, with no dependency on Pi. Verified provider configs live in
// model-oauth-providers.ts. Credentials are persisted through Bivy's own store.
//
// The interaction contract (prompt/notify) is Bivy-owned here too, so the OAuth
// UX layer (server.ts, bivy-login.ts) no longer imports any Pi type.

import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, webcrypto } from "node:crypto";
import { createPkce } from "../../integrations/oauth.js";
import { createCredentialVault, type OAuthCredential } from "../credential-store.js";
import { DEFAULT_LABEL, type SyncPolicy } from "../../credentials/records.js";
import { getModelOAuthProvider, isOAuthClientConfigured, resolveOAuthClient, type ModelOAuthProvider } from "./model-oauth-providers.js";
import { loginAntigravityCli } from "../antigravity-auth.js";
import { oauthRefreshAllowed, refreshCoordinator, type RefreshTurn } from "./refresh-policy.js";

// --- Bivy-owned login interaction (same shape Pi used, now ours) -------------

export type AuthPrompt = { signal?: AbortSignal } & (
  | { type: "text"; message: string; placeholder?: string }
  | { type: "secret"; message: string; placeholder?: string }
  | { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[] }
  | { type: "manual_code"; message: string; placeholder?: string }
);

export type AuthEvent =
  | { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number }
  | { type: "progress"; message: string };

export interface AuthInteraction {
  signal?: AbortSignal;
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: AuthEvent): void;
}

export interface DpopJwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
  d: string;
}

interface OAuthTokens {
  access: string;
  refresh: string;
  /** Absolute expiry, epoch ms (skew already applied). */
  expires: number;
  /** Wall-clock epoch ms this set was minted — the monotonic tiebreak used by the
   *  cross-node merge (see credential-store `preferIncomingCredential`). */
  refreshedAt: number;
  accountId?: string;
  /** When the sign-in itself ends (see OAuthCredential.signInEndsAt). */
  signInEndsAt?: number;
  /** RFC 9449 DPoP private JWK bound to the refresh token (Google AI Ultra). */
  dpopKey?: DpopJwk;
  /** Latest server-issued DPoP-Nonce for refresh proofs. */
  dpopNonce?: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- HTTP helpers ------------------------------------------------------------

/** A failed token/device response that keeps the machine-readable OAuth `error`
 *  code separate from the human `error_description`. The device poll matches on
 *  the code (e.g. `authorization_pending`) — providers like xAI return a friendly
 *  description ("User has not yet authorized") that would otherwise mask it. */
export type OAuthRefreshState = "fresh" | "expired" | "transient_failure" | "reconnect_required";
export interface OAuthRefreshResult { state: OAuthRefreshState; access?: string; error?: string; }

class OAuthTokenError extends Error {
  constructor(readonly status: number, readonly code: string, readonly description: string) {
    super(`OAuth token request failed (${status}): ${description || code || "unknown error"}`);
    this.name = "OAuthTokenError";
  }
}

async function postToken(url: string, encoding: "json" | "form", body: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers:
      encoding === "json"
        ? { "content-type": "application/json", accept: "application/json" }
        : { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: encoding === "json" ? JSON.stringify(body) : new URLSearchParams(body).toString(),
  });
  const text = await res.text();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`Token endpoint returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const code = typeof payload.error === "string" ? payload.error : "";
    const description = (typeof payload.error_description === "string" ? payload.error_description : "") || text.slice(0, 200);
    throw new OAuthTokenError(res.status, code, description);
  }
  return payload;
}

/** Decode a JWT and read `claimPath` → `field` (used for OpenAI's chatgpt_account_id). */
function jwtClaim(token: string, claimPath: string, field: string): string | undefined {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const claim = payload[claimPath];
    if (claim && typeof claim === "object") {
      const value = (claim as Record<string, unknown>)[field];
      return typeof value === "string" ? value : undefined;
    }
  } catch {
    // malformed token — treat as no claim
  }
  return undefined;
}

function tokensFrom(
  provider: ModelOAuthProvider,
  payload: Record<string, unknown>,
  prev?: { refresh?: string; accountId?: string; signInEndsAt?: number },
): OAuthTokens {
  const access = typeof payload.access_token === "string" ? payload.access_token : "";
  if (!access) throw new Error("OAuth token response is missing access_token");
  const rotated = typeof payload.refresh_token === "string" ? payload.refresh_token : "";
  const refresh = rotated || prev?.refresh || "";
  const expiresIn = Number(payload.expires_in) || 3600;
  const now = Date.now();
  const expires = now + expiresIn * 1000 - provider.refreshSkewMs;

  let accountId: string | undefined = prev?.accountId;
  if (provider.accountIdClaim) {
    accountId = jwtClaim(access, provider.accountIdClaim.path, provider.accountIdClaim.field) ?? accountId;
    if (!accountId) throw new Error(`Could not extract account id for "${provider.id}" from the OAuth token`);
  }
  const signInEndsAt = signInEnd(payload, now, prev?.signInEndsAt);
  return { access, refresh, expires, refreshedAt: now, ...(accountId ? { accountId } : {}), ...(signInEndsAt ? { signInEndsAt } : {}) };
}

/**
 * When the sign-in ends, from the token response's `refresh_token_expires_in`
 * (seconds; any provider may send it). A refresh can only bring the end
 * closer: renewing the access token never extends the sign-in.
 */
function signInEnd(payload: Record<string, unknown>, now: number, previous?: number): number | undefined {
  const seconds = Number(payload.refresh_token_expires_in);
  const reported = Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1000 : undefined;
  const known = Number.isFinite(previous) && Number(previous) > 0 ? Number(previous) : undefined;
  if (reported && known) return Math.min(reported, known);
  return reported ?? known;
}

/** The vault credential for a token set. */
function credentialFrom(tokens: OAuthTokens): OAuthCredential {
  return {
    type: "oauth",
    access: tokens.access,
    refresh: tokens.refresh,
    expires: tokens.expires,
    refreshedAt: tokens.refreshedAt,
    ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
    ...(tokens.signInEndsAt ? { signInEndsAt: tokens.signInEndsAt } : {}),
    ...(tokens.dpopKey ? { dpopKey: tokens.dpopKey } : {}),
    ...(tokens.dpopNonce ? { dpopNonce: tokens.dpopNonce } : {}),
  };
}

// --- Authorization-code flow (browser + callback server + manual paste) ------

function buildAuthorizeUrl(provider: ModelOAuthProvider, opts: { challenge: string; state: string; redirectUri: string }): string {
  const url = new URL(provider.authorizeUrl!);
  for (const [k, v] of Object.entries(provider.authorizeParams ?? {})) url.searchParams.set(k, v);
  url.searchParams.set("client_id", provider.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("scope", provider.scopes);
  url.searchParams.set("code_challenge", opts.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", opts.state);
  return url.toString();
}

/** Pull the bare authorization code out of a pasted redirect URL / `code#state` / raw code. */
export function extractAuthCode(value: string): string {
  const v = value.trim();
  if (!v) throw new Error("No authorization code provided");
  if (v.includes("://")) {
    try {
      const code = new URL(v).searchParams.get("code");
      if (code) return code;
    } catch {
      // not a URL after all — fall through
    }
  }
  const hash = v.indexOf("#");
  return hash > 0 ? v.slice(0, hash) : v;
}

export function escapeOAuthHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

function respondHtml(res: http.ServerResponse, status: number, title: string, body: string) {
  const safeTitle = escapeOAuthHtml(title);
  const safeBody = escapeOAuthHtml(body);
  res.statusCode = status;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(`<!doctype html><meta charset="utf-8"><title>${safeTitle}</title><body style="font:16px system-ui;margin:3rem;max-width:32rem"><h2>${safeTitle}</h2><p>${safeBody}</p><p>You can close this tab and return to Bivy.</p></body>`);
}

/** Local HTTP listener that resolves the authorization code from the provider redirect. */
function startCallbackServer(host: string, port: number, pathName: string, expectedState: string, signal?: AbortSignal): { promise: Promise<string>; ready: Promise<number>; close: () => void } {
  let server: http.Server | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { server?.close(); } catch { /* ignore */ }
  };
  let resolveReady!: (boundPort: number) => void;
  let rejectReady!: (err: unknown) => void;
  const ready = new Promise<number>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const promise = new Promise<string>((resolve, reject) => {
    server = http.createServer((req, res) => {
      let url: URL;
      try {
        url = new URL(req.url ?? "", `http://${host}:${port}`);
      } catch {
        res.statusCode = 400;
        res.end("bad request");
        return;
      }
      if (url.pathname !== pathName) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      const error = url.searchParams.get("error");
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (error) {
        respondHtml(res, 400, "Sign-in failed", `The provider returned: ${error}`);
        close();
        reject(new Error(`OAuth error: ${error}`));
        return;
      }
      if (!code) {
        respondHtml(res, 400, "Sign-in failed", "No authorization code in the callback.");
        return;
      }
      if (expectedState && state && state !== expectedState) {
        respondHtml(res, 400, "Sign-in failed", "Authorization state did not match.");
        return;
      }
      respondHtml(res, 200, "Signed in", "Bivy received your authorization.");
      close();
      resolve(code);
    });
    server.on("error", (err) => {
      // e.g. the callback port is busy — the manual-paste path still works.
      close();
      rejectReady(err);
      reject(err);
    });
    server.on("listening", () => {
      const addr = server?.address() as AddressInfo | null;
      resolveReady(addr && typeof addr.port === "number" ? addr.port : port);
    });
    signal?.addEventListener("abort", () => { close(); rejectReady(new Error("Login aborted")); reject(new Error("Login aborted")); }, { once: true });
    server.listen(port, host);
  });
  // Avoid unhandled rejections when callers only await `promise` (fixed-port flows).
  ready.catch(() => {});
  return { promise, ready, close };
}

async function loginAuthCode(provider: ModelOAuthProvider, interaction: AuthInteraction): Promise<OAuthTokens> {
  const { verifier, challenge } = createPkce();
  const state = provider.stateIsVerifier ? verifier : randomBytes(16).toString("hex");
  const redirectUri = provider.redirectUri ?? `http://${provider.callback!.redirectHost}:${provider.callback!.port}${provider.callback!.path}`;
  const authorizeUrl = buildAuthorizeUrl(provider, { challenge, state, redirectUri });

  interaction.notify({
    type: "auth_url",
    url: authorizeUrl,
    instructions: "Sign in in your browser. If it doesn't return automatically, paste the redirect URL (or the code) back here.",
  });

  const bindHost = process.env.PI_OAUTH_CALLBACK_HOST || "127.0.0.1";
  const sources: Promise<string>[] = [];
  const closers: Array<() => void> = [];
  if (provider.callback) {
    const server = startCallbackServer(bindHost, provider.callback.port, provider.callback.path, state, interaction.signal);
    closers.push(server.close);
    sources.push(server.promise);
  }
  sources.push(interaction.prompt({ type: "manual_code", message: "Paste the redirect URL or authorization code:", signal: interaction.signal }));

  let raw: string;
  try {
    raw = await Promise.any(sources);
  } catch (error) {
    // Every source failed (callback error + paste rejected/cancelled).
    if (error instanceof AggregateError) {
      const last = error.errors[error.errors.length - 1];
      throw last instanceof Error ? last : new Error("Sign-in did not complete");
    }
    throw error;
  } finally {
    for (const close of closers) close();
  }

  const code = extractAuthCode(raw);
  const body: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: provider.clientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  };
  if (provider.tokenEncoding === "json") body.state = state; // Anthropic includes state
  const payload = await postToken(provider.tokenUrl, provider.tokenEncoding, body);
  return tokensFrom(provider, payload);
}

// --- Device-code flow (RFC 8628) ---------------------------------------------

async function loginDeviceCode(provider: ModelOAuthProvider, interaction: AuthInteraction): Promise<OAuthTokens> {
  const start = await postToken(provider.deviceAuthUrl!, "form", {
    client_id: provider.clientId,
    scope: provider.scopes,
    ...(provider.deviceParams ?? {}),
  });
  const deviceCode = String(start.device_code ?? "");
  const userCode = String(start.user_code ?? "");
  const verificationUri = String(start.verification_uri_complete ?? start.verification_uri ?? "");
  let interval = (Number(start.interval) || 5) * 1000;
  const deadline = Date.now() + (Number(start.expires_in) || 900) * 1000;
  if (!deviceCode || !userCode) throw new Error("Device authorization did not return a device/user code");

  interaction.notify({
    type: "device_code",
    userCode,
    verificationUri,
    intervalSeconds: Number(start.interval) || 5,
    expiresInSeconds: Number(start.expires_in) || undefined,
  });

  // Providers that use device-code sleep one interval before the first poll.
  await sleep(interval);
  for (;;) {
    if (interaction.signal?.aborted) throw new Error("Login aborted");
    if (Date.now() > deadline) throw new Error("Device login timed out. Please try again.");
    let payload: Record<string, unknown>;
    try {
      payload = await postToken(provider.tokenUrl, "form", {
        grant_type: provider.deviceGrantType ?? "urn:ietf:params:oauth:grant-type:device_code",
        client_id: provider.clientId,
        device_code: deviceCode,
      });
    } catch (error) {
      // Prefer the machine-readable OAuth `error` code; fall back to the message
      // for providers (xAI) that return a friendly description like "User has not
      // yet authorized" instead of the RFC-8628 `authorization_pending` code.
      const code = error instanceof OAuthTokenError ? error.code : "";
      const message = error instanceof Error ? error.message : String(error);
      if (code === "authorization_pending" || /authorization_pending|not yet authorized/i.test(message)) {
        await sleep(interval);
        continue;
      }
      if (code === "slow_down" || /slow_down/i.test(message)) {
        interval += 5000;
        await sleep(interval);
        continue;
      }
      throw error; // access_denied / expired_token / other
    }
    return tokensFrom(provider, payload);
  }
}

async function postJsonObject(url: string, body: Record<string, string>, signal?: AbortSignal): Promise<{ status: number; ok: boolean; payload: Record<string, unknown>; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const text = await res.text();
  let payload: Record<string, unknown> = {};
  try { payload = JSON.parse(text) as Record<string, unknown>; } catch { /* non-JSON error body */ }
  return { status: res.status, ok: res.ok, payload, text };
}

function nestedOAuthErrorCode(payload: Record<string, unknown>): string {
  const error = payload.error;
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const code = (error as Record<string, unknown>).code;
    return typeof code === "string" ? code : "";
  }
  return "";
}

async function loginOpenAICodexDeviceCode(provider: ModelOAuthProvider, interaction: AuthInteraction): Promise<OAuthTokens> {
  const started = await postJsonObject(provider.deviceAuthUrl!, { client_id: provider.clientId }, interaction.signal);
  if (!started.ok) throw new Error(`OpenAI Codex device authorization failed (${started.status}): ${started.text.slice(0, 200)}`);
  const deviceAuthId = typeof started.payload.device_auth_id === "string" ? started.payload.device_auth_id : "";
  const userCode = typeof started.payload.user_code === "string" ? started.payload.user_code : "";
  const rawInterval = Number(started.payload.interval);
  const interval = Number.isFinite(rawInterval) && rawInterval >= 0 ? rawInterval : 5;
  if (!deviceAuthId || !userCode) throw new Error(`Invalid OpenAI Codex device authorization response: ${JSON.stringify(started.payload)}`);

  const expiresInSeconds = 15 * 60;
  interaction.notify({
    type: "device_code",
    userCode,
    verificationUri: "https://auth.openai.com/codex/device",
    intervalSeconds: interval,
    expiresInSeconds,
  });

  const deadline = Date.now() + expiresInSeconds * 1000;
  let authorizationCode = "";
  let codeVerifier = "";
  let waitMs = interval * 1000;
  await sleep(waitMs);
  while (Date.now() <= deadline) {
    if (interaction.signal?.aborted) throw new Error("Login aborted");
    const polled = await postJsonObject(provider.deviceTokenUrl!, { device_auth_id: deviceAuthId, user_code: userCode }, interaction.signal);
    if (polled.ok) {
      authorizationCode = typeof polled.payload.authorization_code === "string" ? polled.payload.authorization_code : "";
      codeVerifier = typeof polled.payload.code_verifier === "string" ? polled.payload.code_verifier : "";
      if (!authorizationCode || !codeVerifier) throw new Error(`Invalid OpenAI Codex device token response: ${JSON.stringify(polled.payload)}`);
      break;
    }
    const errorCode = nestedOAuthErrorCode(polled.payload);
    if (polled.status === 403 || polled.status === 404 || errorCode === "deviceauth_authorization_pending") {
      await sleep(waitMs);
      continue;
    }
    if (errorCode === "slow_down") {
      waitMs += 5000;
      await sleep(waitMs);
      continue;
    }
    throw new Error(`OpenAI Codex device authorization failed (${polled.status}): ${polled.text.slice(0, 200)}`);
  }
  if (!authorizationCode || !codeVerifier) throw new Error("OpenAI Codex device login timed out. Please try again.");

  const payload = await postToken(provider.tokenUrl, provider.tokenEncoding, {
    grant_type: "authorization_code",
    client_id: provider.clientId,
    code: authorizationCode,
    code_verifier: codeVerifier,
    redirect_uri: "https://auth.openai.com/deviceauth/callback",
  });
  return tokensFrom(provider, payload);
}

// --- Google Desktop OAuth + PKCE + DPoP (RFC 9449, Google AI Ultra) ----------

const textEncoder = new TextEncoder();
const subtle = globalThis.crypto?.subtle ?? webcrypto.subtle;

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");
}

async function createDpopKey(): Promise<DpopJwk> {
  const { privateKey } = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const { kty, crv, x, y, d } = await subtle.exportKey("jwk", privateKey);
  if (!kty || !crv || !x || !y || !d) throw new Error("Failed to export DPoP key");
  return { kty, crv, x, y, d };
}

function readDpopKey(credential: OAuthCredential): DpopJwk | undefined {
  const key = credential.dpopKey as Partial<DpopJwk> | undefined;
  if (!key || typeof key !== "object") return undefined;
  const fields = [key.kty, key.crv, key.x, key.y, key.d];
  if (!fields.every((field) => typeof field === "string" && field.length > 0)) return undefined;
  return key as DpopJwk;
}

/** Sign an RFC 9449 DPoP proof (ES256 raw R||S 64-byte signature). */
async function createDpopProof(key: DpopJwk, htu: string, claims: { jti: string; nonce?: string; iat?: number }): Promise<string> {
  const { kty, crv, x, y } = key;
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty, crv, x, y } };
  const iat = claims.iat ?? Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    jti: claims.jti,
    htm: "POST",
    htu,
    iat,
    ...(claims.nonce ? { nonce: claims.nonce } : {}),
  };
  const input = `${base64url(textEncoder.encode(JSON.stringify(header)))}.${base64url(textEncoder.encode(JSON.stringify(payload)))}`;
  const signingKey = await subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, textEncoder.encode(input));
  return `${input}.${base64url(signature)}`;
}

async function postDpopToken(
  url: string,
  client: { clientId: string; clientSecret?: string },
  params: Record<string, string>,
  dpop: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown>; nonce?: string; serverTime?: number }> {
  const form: Record<string, string> = {
    ...params,
    client_id: client.clientId,
    ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
  };
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", DPoP: dpop },
    body: new URLSearchParams(form).toString(),
    signal,
  });
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { error: `HTTP ${res.status}`, error_description: text.slice(0, 200) };
  }
  const dateHeader = typeof res.headers?.get === "function" ? res.headers.get("date") : null;
  const parsedDate = dateHeader ? Date.parse(dateHeader) : NaN;
  const nonce = (typeof res.headers?.get === "function" ? res.headers.get("dpop-nonce") : null) ?? undefined;
  return {
    status: res.status,
    body,
    nonce,
    serverTime: Number.isNaN(parsedDate) ? undefined : Math.floor(parsedDate / 1000),
  };
}

function checkGoogleIdToken(idToken: unknown, nonce: string, clientId: string): void {
  if (typeof idToken !== "string" || !idToken) throw new Error("Google sign-in returned no ID token");
  const parts = idToken.split(".");
  if (parts.length < 2 || !parts[1]) throw new Error("Google sign-in returned a malformed ID token");
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new Error("Google sign-in returned an unreadable ID token");
  }
  const issuerOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  const exp = Number(claims.exp ?? 0);
  const notExpired = Number.isFinite(exp) && exp * 1000 > Date.now() - 60_000;
  if (!issuerOk || claims.aud !== clientId || claims.nonce !== nonce || !notExpired) {
    throw new Error("Google sign-in returned an ID token that failed validation");
  }
}

async function loginGoogleDpopAuthCode(provider: ModelOAuthProvider, interaction: AuthInteraction): Promise<OAuthTokens> {
  const client = resolveOAuthClient(provider);
  const { verifier, challenge } = createPkce();
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const dpopKey = await createDpopKey();

  const callbackPath = provider.callback?.path ?? "/oauth2callback";
  const redirectHost = provider.callback?.redirectHost ?? "127.0.0.1";
  const bindHost = process.env.PI_OAUTH_CALLBACK_HOST || "127.0.0.1";
  const sources: Promise<string>[] = [];
  const closers: Array<() => void> = [];
  let port = provider.callback?.port ?? 0;

  const server = startCallbackServer(bindHost, port, callbackPath, state, interaction.signal);
  closers.push(server.close);
  try {
    port = await server.ready;
    sources.push(server.promise);
  } catch {
    // Callback bind failed (e.g. restricted environment); manual paste still works.
    // Silence server.promise since the same error also rejected it.
    server.promise.catch(() => {});
    port = port || 51121;
  }

  const redirectUri = `http://${redirectHost}:${port}${callbackPath}`;
  const authorizeUrl = new URL(provider.authorizeUrl!);
  for (const [k, v] of Object.entries(provider.authorizeParams ?? {})) authorizeUrl.searchParams.set(k, v);
  authorizeUrl.searchParams.set("client_id", client.clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("scope", provider.scopes);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("nonce", nonce);

  interaction.notify({
    type: "auth_url",
    url: authorizeUrl.toString(),
    instructions: "Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar back here.",
  });
  if (provider.signInNotice) {
    interaction.notify({ type: "info", message: provider.signInNotice.message, links: provider.signInNotice.links });
  }

  sources.push(interaction.prompt({
    type: "manual_code",
    message: "Paste the redirect URL or authorization code:",
    placeholder: redirectUri,
    signal: interaction.signal,
  }));

  let raw: string;
  try {
    raw = await Promise.any(sources);
  } catch (error) {
    if (error instanceof AggregateError) {
      const last = error.errors[error.errors.length - 1];
      throw last instanceof Error ? last : new Error("Sign-in did not complete");
    }
    throw error;
  } finally {
    for (const close of closers) close();
  }

  const trimmed = raw.trim();
  let code: string;
  if (trimmed.includes("://")) {
    let pasted: URL;
    try {
      pasted = new URL(trimmed);
    } catch {
      throw new Error("Invalid redirect URL. Paste the full redirect URL or authorization code.");
    }
    const pastedState = pasted.searchParams.get("state");
    if (pastedState && pastedState !== state) throw new Error("Sign-in state mismatch");
    const err = pasted.searchParams.get("error");
    if (err === "access_denied") throw new Error("Sign-in was canceled");
    if (err) throw new Error(`Google sign-in failed: ${err}`);
    code = pasted.searchParams.get("code") ?? "";
    if (!code) throw new Error("Missing authorization code");
  } else {
    code = extractAuthCode(trimmed);
  }

  interaction.notify({ type: "progress", message: "Finishing sign-in…" });
  const jti = base64url(await subtle.digest("SHA-256", textEncoder.encode(code)));
  const proof = await createDpopProof(dpopKey, provider.tokenUrl, { jti });
  const { status, body } = await postDpopToken(provider.tokenUrl, client, {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  }, proof, interaction.signal);

  if (status !== 200 || typeof body.access_token !== "string" || !body.access_token || typeof body.refresh_token !== "string" || !body.refresh_token) {
    const errCode = typeof body.error === "string" ? body.error : "";
    const description = typeof body.error_description === "string" ? body.error_description : "";
    throw new OAuthTokenError(status, errCode, description || `Google sign-in failed (${status})`);
  }
  if (provider.requiredScope) {
    const granted = typeof body.scope === "string" ? body.scope.split(" ") : [];
    if (!granted.includes(provider.requiredScope)) {
      throw new Error(`Google did not grant access to ${provider.displayName}. Try signing in again.`);
    }
  }
  checkGoogleIdToken(body.id_token, nonce, client.clientId);

  const tokens = tokensFrom(provider, body);
  const signInEndsAt = tokens.signInEndsAt ?? (provider.signInLifetimeMs ? tokens.refreshedAt + provider.signInLifetimeMs : undefined);
  return { ...tokens, ...(signInEndsAt ? { signInEndsAt } : {}), dpopKey };
}

async function refreshGoogleDpopTokens(provider: ModelOAuthProvider, current: OAuthCredential, turn?: RefreshTurn): Promise<OAuthTokens> {
  if (!turn && !oauthRefreshAllowed()) {
    throw new Error(`This machine doesn't refresh sign-ins; "${provider.id}" is refreshed by the machine that owns the login`);
  }
  const refresh = typeof current.refresh === "string" ? current.refresh : "";
  if (!refresh) throw new OAuthTokenError(401, "invalid_grant", `No refresh token stored for "${provider.id}"`);
  const dpopKey = readDpopKey(current);
  if (!dpopKey) {
    throw new OAuthTokenError(401, "invalid_grant", `Your ${provider.displayName} sign-in is missing its DPoP key. Sign in again.`);
  }
  const client = resolveOAuthClient(provider);
  const proofClaims: { nonce?: string; iat?: number } = {
    ...(typeof current.dpopNonce === "string" && current.dpopNonce ? { nonce: current.dpopNonce } : {}),
  };

  const send = async () => {
    const proof = await createDpopProof(dpopKey, provider.tokenUrl, {
      jti: randomBytes(24).toString("base64url"),
      ...proofClaims,
    });
    return postDpopToken(provider.tokenUrl, client, {
      grant_type: "refresh_token",
      refresh_token: refresh,
    }, proof);
  };

  let result = await send();
  for (let retry = 0; retry < 2; retry += 1) {
    if (result.body.error === "use_dpop_nonce" && result.nonce && proofClaims.nonce !== result.nonce) {
      proofClaims.nonce = result.nonce;
    } else if (result.body.error === "invalid_dpop_proof" && proofClaims.iat === undefined && result.serverTime) {
      proofClaims.iat = result.serverTime;
    } else {
      break;
    }
    result = await send();
  }

  const { status, body, nonce } = result;
  if (status !== 200 || typeof body.access_token !== "string" || !body.access_token) {
    const code = typeof body.error === "string" ? body.error : "";
    const description = typeof body.error_description === "string" ? body.error_description : "";
    throw new OAuthTokenError(status, code, description || `Google token refresh failed (${status})`);
  }

  const tokens = tokensFrom(provider, body, {
    refresh,
    accountId: typeof current.accountId === "string" ? current.accountId : undefined,
    signInEndsAt: typeof current.signInEndsAt === "number" ? current.signInEndsAt : undefined,
  });
  const dpopNonce = nonce ?? proofClaims.nonce;
  return { ...tokens, dpopKey, ...(dpopNonce ? { dpopNonce } : {}) };
}

// --- Public API --------------------------------------------------------------

/** Provider ids Bivy can natively drive a subscription login for. */
export { isNativeOAuthProvider, nativeOAuthProviderIds } from "./model-oauth-providers.js";

/**
 * Run a provider's OAuth login natively and persist the credential into Bivy's
 * store. The interaction (prompt/notify) is caller-supplied; the whole flow —
 * PKCE, callback server, token exchange — is Bivy's. `sync: "node"` keeps the
 * login on this machine: it is never part of the account's synced vault.
 */
export async function loginModelOAuth(credsDir: string, providerId: string, interaction: AuthInteraction, label: string = DEFAULT_LABEL, sync?: SyncPolicy): Promise<void> {
  const provider = getModelOAuthProvider(providerId);
  if (!provider) throw new Error(`Provider "${providerId}" does not support subscription login`);
  if (provider.flow === "google_dpop_auth_code" && !isOAuthClientConfigured(provider.id)) {
    // When no deployment Google Desktop OAuth client is configured, drive the
    // Antigravity CLI (`agy login --no-browser`) through the same browser +
    // paste-back UI so Google AI Pro/Ultra/Workspace sign-in works from the app.
    await loginAntigravityCli(interaction);
    return;
  }
  const tokens =
    provider.flow === "device_code" ? await loginDeviceCode(provider, interaction)
    : provider.flow === "openai_codex_device_code" ? await loginOpenAICodexDeviceCode(provider, interaction)
    : provider.flow === "google_dpop_auth_code" ? await loginGoogleDpopAuthCode(provider, interaction)
    : await loginAuthCode(provider, interaction);
  await createCredentialVault(credsDir).modifyRecord(providerId, label, async () => credentialFrom(tokens), sync);
}

/** Exchange the refresh token for a fresh credential (network call; throws on failure). */
async function refreshTokens(provider: ModelOAuthProvider, current: OAuthCredential, turn?: RefreshTurn): Promise<OAuthTokens> {
  if (provider.flow === "google_dpop_auth_code") return refreshGoogleDpopTokens(provider, current, turn);
  if (!turn && !oauthRefreshAllowed()) throw new Error(`This machine doesn't refresh sign-ins; "${provider.id}" is refreshed by the machine that owns the login`);
  const refresh = typeof current.refresh === "string" ? current.refresh : "";
  if (!refresh) throw new Error(`No refresh token stored for "${provider.id}"`);
  const payload = await postToken(provider.tokenUrl, provider.tokenEncoding, {
    grant_type: "refresh_token",
    client_id: provider.clientId,
    refresh_token: refresh,
  });
  return tokensFrom(provider, payload, {
    refresh: provider.refreshRotates ? undefined : refresh,
    accountId: typeof current.accountId === "string" ? current.accountId : undefined,
    signInEndsAt: typeof current.signInEndsAt === "number" ? current.signInEndsAt : undefined,
  });
}

/**
 * Ensure a fresh OAuth access token for a provider and return it. The refresh
 * runs inside the store's per-provider lock, and re-checks expiry there, so
 * concurrent callers (and other processes) can't double-spend a rotating refresh
 * token — the single-flight guarantee. Returns undefined if the provider has no
 * stored OAuth credential or isn't natively supported.
 */
export async function refreshModelOAuthState(
  credsDir: string,
  providerId: string,
  label: string = DEFAULT_LABEL,
  rejectedAccess?: string,
  /** Also refresh a token that would expire within this long (ms). */
  minValidityMs = 0,
): Promise<OAuthRefreshResult> {
  const provider = getModelOAuthProvider(providerId);
  if (!provider) return { state: "reconnect_required", error: "Provider does not support OAuth refresh" };
  const vault = createCredentialVault(credsDir);
  const needsRefresh = (current: { type?: string; expires?: unknown; access?: unknown } | undefined) =>
    Boolean(current && current.type === "oauth"
      && (Number(current.expires) <= Date.now() + minValidityMs || (rejectedAccess !== undefined && current.access === rejectedAccess)));
  // A sign-in synced to the account is refreshed by one machine at a time
  // (refresh-policy.ts): take the turn first, outside the store lock, because
  // taking it may import a token another machine already refreshed.
  let turn: RefreshTurn | undefined;
  let refreshed = false;
  const stored = async () => {
    const record = await vault.readRecord(providerId, label).catch(() => undefined);
    return { sync: record?.sync, cred: record?.source.kind === "stored" ? record.source.cred : undefined };
  };
  const before = await stored();
  const coordinator = before.sync === "account" && needsRefresh(before.cred) ? refreshCoordinator() : undefined;
  if (coordinator) {
    const taken = await coordinator.take(provider.id, label, async () => !needsRefresh((await stored()).cred));
    if (taken === "busy") {
      const latest = (await stored()).cred;
      if (latest?.type === "oauth" && !needsRefresh(latest)) return { state: "fresh", access: latest.access };
      return { state: "transient_failure", error: "Another of your machines is refreshing this sign-in; try again in a moment" };
    }
    turn = taken;
  }
  try {
    let found = false;
    let wasExpired = false;
    const result = await vault.modifyRecord(providerId, label, async (current) => {
      if (!current || current.type !== "oauth") return current;
      found = true;
      const expired = Number(current.expires) <= Date.now() + minValidityMs;
      // Normal reads refresh on expiry. A 401 may revoke an otherwise unexpired
      // access token, so refresh that exact rejected token too. If another
      // process already replaced it while we waited for the lock, keep the
      // replacement instead of rotating its refresh token again.
      if (!expired && (!rejectedAccess || current.access !== rejectedAccess)) return current;
      wasExpired = expired;
      const next = credentialFrom(await refreshTokens(provider, current, turn));
      refreshed = true;
      return next;
    });
    if (!found || !result || result.type !== "oauth") return { state: "reconnect_required", error: "No OAuth credential is stored" };
    return { state: wasExpired ? "expired" : "fresh", access: result.access };
  } catch (error) {
    const reconnect = error instanceof OAuthTokenError && (error.code === "invalid_grant" || error.code === "invalid_token" || error.code === "unauthorized_client" || error.status === 401);
    return { state: reconnect ? "reconnect_required" : "transient_failure", error: error instanceof Error ? error.message : String(error) };
  } finally {
    await turn?.finish(refreshed).catch(() => undefined);
  }
}

export async function refreshModelOAuth(
  credsDir: string,
  providerId: string,
  label: string = DEFAULT_LABEL,
  rejectedAccess?: string,
): Promise<string | undefined> {
  const result = await refreshModelOAuthState(credsDir, providerId, label, rejectedAccess);
  if (result.state === "transient_failure") throw new Error(result.error ?? "OAuth refresh temporarily failed");
  if (result.state === "reconnect_required" && result.error !== "No OAuth credential is stored") throw new Error(result.error ?? "OAuth reconnect required");
  return result.access;
}
