// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// Verified OAuth configs for Bivy-owned subscription providers.
//
// Every value here is ported VERBATIM from the shipped @earendil-works/pi-ai
// source (auth/oauth/*.js in 0.80.9) — real, verified client ids and endpoints,
// not guesses. Owning these lets Bivy run the OAuth login + token refresh itself,
// so no credential operation depends on Pi.
//
// Covered (fully Bivy-owned): Anthropic (Claude Pro/Max), OpenAI Codex (ChatGPT;
// device-code), Google AI Ultra (Google Desktop OAuth with PKCE + DPoP), xAI
// (Grok). GitHub Copilot (two-stage token + dynamic base URL entangled with
// Pi's request layer) and Radius (self-describing gateway) are intentionally not
// reimplemented here.

export type ModelOAuthFlow = "auth_code" | "device_code" | "openai_codex_device_code" | "google_dpop_auth_code";
export type TokenEncoding = "json" | "form";

export interface ModelOAuthProvider {
  id: string;
  /** Subscription-login label shown in the picker. */
  displayName: string;
  clientId: string;
  /** Optional public desktop-app client secret (e.g. Google Installed App OAuth). */
  clientSecret?: string;
  /** Env vars supplying a deployment-registered OAuth client (required when the
   *  provider approves each app's client separately, such as Google AI Ultra). */
  clientEnv?: { id: string; secret: string };
  scopes: string;
  /** Scope that must be present in the granted token response. */
  requiredScope?: string;
  flow: ModelOAuthFlow;
  tokenEncoding: TokenEncoding;
  /** Token endpoint — code exchange + refresh. */
  tokenUrl: string;
  /** Authorize endpoint (auth_code flow). */
  authorizeUrl?: string;
  /** Additional trusted authorize endpoints (e.g. CLI login flows using Google's
   *  `/o/oauth2/auth` endpoint alongside `/o/oauth2/v2/auth`). */
  alternateAuthorizeUrls?: readonly string[];
  /** Local callback listener (auth_code flow). `port: 0` binds an ephemeral loopback
   *  port. `redirectHost` is what goes into the redirect_uri sent to the provider. */
  callback?: { port: number; path: string; redirectHost: string };
  /** Hosted/non-loopback redirect URI for auth-code flows that display a paste-back code. */
  redirectUri?: string;
  /** Device-authorization endpoint (device_code flow). */
  deviceAuthUrl?: string;
  /** Provider-specific device-token polling endpoint, when it differs from tokenUrl. */
  deviceTokenUrl?: string;
  /** Extra params appended to the authorize URL. */
  authorizeParams?: Record<string, string>;
  /** `state` sent to authorize equals the PKCE verifier (Anthropic). */
  stateIsVerifier?: boolean;
  /** Extra params on the device-authorization request (form). */
  deviceParams?: Record<string, string>;
  /** grant_type used when polling the device flow. */
  deviceGrantType?: string;
  /** Notice surfaced to the user when starting sign-in (e.g. Google Unpaid Services terms). */
  signInNotice?: { message: string; links?: readonly { url: string; label?: string }[] };
  /** Fixed grant lifetime in ms when the provider does not send refresh_token_expires_in. */
  signInLifetimeMs?: number;
  /** Subtract from expiry so tokens refresh a little early. */
  refreshSkewMs: number;
  /** Provider rotates the refresh token on every grant. */
  refreshRotates: boolean;
  /** Access token is a JWT; extract an account id from this claim → subclaim. */
  accountIdClaim?: { path: string; field: string };
}

/** Anthropic uses a JSON token body; OpenAI/xAI use form-encoded. */
export const MODEL_OAUTH_PROVIDERS: Record<string, ModelOAuthProvider> = {
  anthropic: {
    id: "anthropic",
    displayName: "Anthropic (Claude Pro/Max)",
    clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
    // Claude Code's `setup-token` flow avoids localhost entirely: Anthropic hosts
    // the callback page and shows a code the user can paste back into Bivy. The
    // resulting long-lived token is inference-only, which is exactly what agent
    // model requests need and works well from a remote PWA/headless node.
    scopes: "user:inference",
    flow: "auth_code",
    tokenEncoding: "json",
    authorizeUrl: "https://claude.com/cai/oauth/authorize",
    tokenUrl: "https://platform.claude.com/v1/oauth/token",
    redirectUri: "https://platform.claude.com/oauth/code/callback",
    authorizeParams: { code: "true" },
    stateIsVerifier: true,
    refreshSkewMs: 5 * 60 * 1000,
    refreshRotates: true,
  },
  "openai-codex": {
    id: "openai-codex",
    displayName: "OpenAI (ChatGPT Plus/Pro)",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    scopes: "openid profile email offline_access",
    flow: "openai_codex_device_code",
    tokenEncoding: "form",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    callback: { port: 1455, path: "/auth/callback", redirectHost: "localhost" },
    deviceAuthUrl: "https://auth.openai.com/api/accounts/deviceauth/usercode",
    deviceTokenUrl: "https://auth.openai.com/api/accounts/deviceauth/token",
    authorizeParams: {
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "pi",
    },
    // Refresh a little early (like Anthropic/xAI) so Codex never bakes an
    // already-expired access token into ~/.codex/auth.json and 401s mid-turn.
    refreshSkewMs: 5 * 60 * 1000,
    refreshRotates: true,
    accountIdClaim: { path: "https://api.openai.com/auth", field: "chatgpt_account_id" },
  },
  "google-ai-ultra": {
    id: "google-ai-ultra",
    displayName: "Google (AI Pro / Ultra)",
    // Google approves each app's Desktop OAuth client separately for the Google
    // AI Ultra third-party coding agent quota (RFC 8252 + RFC 9449 DPoP), so
    // deployments supply their registered client credentials via env vars.
    // When unset, Bivy falls back to driving `agy login --no-browser` directly.
    clientId: "",
    clientEnv: {
      id: "BIVY_GOOGLE_AI_ULTRA_CLIENT_ID",
      secret: "BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET",
    },
    scopes: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
    requiredScope: "https://www.googleapis.com/auth/generative-language.peruserquota",
    flow: "google_dpop_auth_code",
    tokenEncoding: "form",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    alternateAuthorizeUrls: ["https://accounts.google.com/o/oauth2/auth"],
    tokenUrl: "https://oauth2.googleapis.com/token",
    callback: { port: 0, path: "/oauth2callback", redirectHost: "127.0.0.1" },
    signInNotice: {
      message: "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
      links: [{ label: "Unpaid Services terms", url: "https://ai.google.dev/gemini-api/terms#unpaid-services" }],
    },
    // Google AI Ultra grants expire after 7 days and require re-authentication.
    signInLifetimeMs: 7 * 24 * 60 * 60 * 1000,
    refreshSkewMs: 5 * 60 * 1000,
    refreshRotates: false,
  },
  xai: {
    id: "xai",
    displayName: "xAI (Grok / X subscription)",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    scopes: "openid profile email offline_access grok-cli:access api:access",
    flow: "device_code",
    tokenEncoding: "form",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    deviceAuthUrl: "https://auth.x.ai/oauth2/device/code",
    deviceParams: { referrer: "pi" },
    deviceGrantType: "urn:ietf:params:oauth:grant-type:device_code",
    refreshSkewMs: 5 * 60 * 1000,
    refreshRotates: false,
  },
};

/** Provider ids Bivy can natively drive an OAuth subscription login/refresh for. */
export function nativeOAuthProviderIds(): string[] {
  return Object.keys(MODEL_OAUTH_PROVIDERS);
}

/** Whether Bivy owns OAuth for this provider (vs. it being api-key or unsupported). */
export function isNativeOAuthProvider(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(MODEL_OAUTH_PROVIDERS, id.trim().toLowerCase());
}

export function getModelOAuthProvider(id: string): ModelOAuthProvider | undefined {
  return MODEL_OAUTH_PROVIDERS[id.trim().toLowerCase()];
}

/** Whether Bivy has the OAuth client credentials needed to drive login/refresh
 *  for `id` natively on this machine. False when a provider declares `clientEnv`
 *  and those env vars are not set. */
export function isOAuthClientConfigured(id: string): boolean {
  const provider = getModelOAuthProvider(id);
  if (!provider) return false;
  if (!provider.clientEnv) return Boolean(provider.clientId.trim());
  return Boolean(process.env[provider.clientEnv.id]?.trim() && process.env[provider.clientEnv.secret]?.trim());
}

/** Resolve the OAuth client id/secret for a provider, reading deployment env
 *  vars when the provider declares `clientEnv`. */
export function resolveOAuthClient(provider: ModelOAuthProvider): { clientId: string; clientSecret?: string } {
  const clientId = (provider.clientEnv ? process.env[provider.clientEnv.id]?.trim() : "") || provider.clientId.trim();
  const clientSecret = (provider.clientEnv ? process.env[provider.clientEnv.secret]?.trim() : "") || provider.clientSecret?.trim() || undefined;
  if (!clientId || (provider.clientEnv && !clientSecret)) {
    const vars = provider.clientEnv ? `${provider.clientEnv.id} and ${provider.clientEnv.secret}` : "the OAuth client credentials";
    throw new Error(
      `${provider.displayName} sign-in requires a registered Google Desktop OAuth client (${vars}), or sign in natively with Pi (\`bivy run pi\` -> \`/login\`), Antigravity (\`agy login\`), or a Gemini API key.`,
    );
  }
  return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}
