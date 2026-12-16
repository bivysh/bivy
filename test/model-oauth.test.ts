// Unit tests for Bivy's native model-provider OAuth engine
// (src/runtime/oauth/model-oauth.ts). These stub `fetch`, so they exercise the
// token-exchange / refresh / device-poll logic without a network call or a live
// provider — the mockable surface. The live browser callback flow is the
// documented manual gate (needs real subscription accounts).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCredentialVault } from "../src/runtime/credential-store.js";
import { setRefreshCoordinator } from "../src/runtime/oauth/refresh-policy.js";
import { refreshSyncedSignIns } from "../src/runtime/oauth/sign-in-refresh.js";
import { exportSyncableRecords } from "../src/credentials/api.js";
import {
  extractAuthCode,
  escapeOAuthHtml,
  isNativeOAuthProvider,
  nativeOAuthProviderIds,
  loginModelOAuth,
  refreshModelOAuth,
  refreshModelOAuthState,
  type AuthInteraction,
} from "../src/runtime/oauth/model-oauth.js";

let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL  ${name}\n      ${(error as Error).stack ?? (error as Error).message}`);
  }
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bivy-model-oauth-"));
}

/** A silent interaction that answers a manual_code prompt with `pasted`. */
function pasteInteraction(pasted: string): AuthInteraction {
  return { notify: () => {}, prompt: async () => pasted };
}

/** Minimal fake JWT whose OpenAI auth claim carries an account id. */
function fakeJwt(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } })).toString("base64url");
  return `${header}.${payload}.sig`;
}

/**
 * Run `fn` with timers firing immediately, returning the delays it asked for.
 * Device-code polling waits real provider intervals (≥ 5s by default), which
 * made this suite the slowest in CI while testing nothing about the wait.
 */
async function withInstantTimers(fn: () => Promise<void>): Promise<number[]> {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return original(callback, 0);
  }) as typeof setTimeout;
  try {
    await fn();
  } finally {
    globalThis.setTimeout = original;
  }
  return delays;
}

type FetchStub = { url: string; body: string; headers?: Record<string, string> };
function stubFetch(handler: (call: FetchStub) => { ok?: boolean; status?: number; json: unknown; headers?: Record<string, string> }): () => FetchStub[] {
  const calls: FetchStub[] = [];
  (globalThis as { fetch: unknown }).fetch = async (input: unknown, init?: { body?: string; headers?: Record<string, string> }) => {
    const call = { url: String(input), body: String(init?.body ?? ""), headers: init?.headers };
    calls.push(call);
    const r = handler(call);
    const resHeaders = new Headers(r.headers ?? {});
    return { ok: r.ok ?? (r.status ? r.status >= 200 && r.status < 300 : true), status: r.status ?? 200, headers: resHeaders, text: async () => JSON.stringify(r.json) } as unknown as Response;
  };
  return () => calls;
}

await check("registry lists the natively-owned subscription providers", async () => {
  const ids = nativeOAuthProviderIds().sort();
  assert.deepEqual(ids, ["anthropic", "google-ai-ultra", "openai-codex", "xai"]);
  assert.ok(isNativeOAuthProvider("anthropic"));
  assert.ok(isNativeOAuthProvider("google-ai-ultra"));
  assert.ok(isNativeOAuthProvider("OpenAI-Codex"), "id match is case-insensitive");
  assert.ok(!isNativeOAuthProvider("github-copilot"), "copilot is not natively owned");
});

await check("extractAuthCode handles a redirect URL, code#state, and a raw code", async () => {
  assert.equal(extractAuthCode("https://localhost:1455/auth/callback?code=abc123&state=xyz"), "abc123");
  assert.equal(extractAuthCode("thecode#thestate"), "thecode");
  assert.equal(extractAuthCode("  plaincode  "), "plaincode");
});

await check("OAuth callback HTML escapes provider-controlled text", async () => {
  assert.equal(
    escapeOAuthHtml(`<script>alert("x")</script> & 'quoted'`),
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;quoted&#39;",
  );
});

await check("Anthropic auth-code login persists a labeled OAuth account", async () => {
  const dir = tmpDir();
  const calls = stubFetch((call) => {
    assert.equal(call.url, "https://platform.claude.com/v1/oauth/token");
    const body = JSON.parse(call.body) as Record<string, string>;
    assert.equal(body.grant_type, "authorization_code");
    assert.equal(body.code, "acode");
    assert.ok(body.code_verifier, "sends the PKCE verifier");
    assert.equal(body.state, body.code_verifier, "Anthropic state equals the verifier");
    return { json: { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 } };
  });

  await loginModelOAuth(dir, "anthropic", pasteInteraction("acode#somestate"), "work");
  assert.equal(calls().length, 1);
  const record = await createCredentialVault(dir).readRecord("anthropic", "work");
  const cred = record?.source.kind === "stored" ? record.source.cred : undefined;
  assert.equal(cred?.type, "oauth");
  assert.equal((cred as { access?: string }).access, "at-1");
  assert.equal((cred as { refresh?: string }).refresh, "rt-1");
  assert.equal(await createCredentialVault(dir).read("anthropic"), undefined, "a named OAuth account does not overwrite the default");
});

await check("a login kept on this machine never joins the account's synced vault", async () => {
  const dir = tmpDir();
  stubFetch(() => ({ json: { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 } }));
  await loginModelOAuth(dir, "anthropic", pasteInteraction("acode#somestate"), "default", "node");
  assert.equal((await createCredentialVault(dir).readRecord("anthropic", "default"))?.sync, "node");
  assert.deepEqual(Object.keys(await exportSyncableRecords(dir)), []);
});

await check("OpenAI Codex device-code login extracts the account id from the JWT access token", async () => {
  const dir = tmpDir();
  let sawDeviceCode = false;
  stubFetch((call) => {
    if (call.url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
      assert.equal(call.body, JSON.stringify({ client_id: "app_EMoamEEZ73f0CkXaXp7hrann" }));
      return { json: { device_auth_id: "dev", user_code: "OPENAI-CODE", interval: 0 } };
    }
    if (call.url === "https://auth.openai.com/api/accounts/deviceauth/token") {
      return { json: { authorization_code: "auth-code", code_verifier: "verifier" } };
    }
    assert.equal(call.url, "https://auth.openai.com/oauth/token");
    assert.ok(call.body.includes("grant_type=authorization_code"), "form-encoded body");
    assert.ok(call.body.includes("redirect_uri=https%3A%2F%2Fauth.openai.com%2Fdeviceauth%2Fcallback"), "uses OpenAI device callback redirect");
    return { json: { access_token: fakeJwt("acct-42"), refresh_token: "rt", expires_in: 3600 } };
  });
  await loginModelOAuth(dir, "openai-codex", { notify: (e) => { if (e.type === "device_code") sawDeviceCode = true; }, prompt: async () => "" });
  assert.ok(sawDeviceCode, "surfaced the device code to the user");
  const cred = await createCredentialVault(dir).read("openai-codex");
  assert.equal((cred as { accountId?: string }).accountId, "acct-42");
});

await check("xAI device-code login requests a code, polls, and persists", async () => {
  const dir = tmpDir();
  let polls = 0;
  stubFetch((call) => {
    if (call.url === "https://auth.x.ai/oauth2/device/code") {
      return { json: { device_code: "dev", user_code: "USER-CODE", verification_uri: "https://x.ai/device", interval: 0, expires_in: 300 } };
    }
    // token poll
    polls += 1;
    if (polls < 2) return { ok: false, status: 400, json: { error: "authorization_pending" } };
    return { json: { access_token: "xai-at", refresh_token: "xai-rt", expires_in: 3600 } };
  });
  let sawDeviceCode = false;
  const interaction: AuthInteraction = { notify: (e) => { if (e.type === "device_code") sawDeviceCode = true; }, prompt: async () => "" };
  const delays = await withInstantTimers(() => loginModelOAuth(dir, "xai", interaction).then(() => {}));
  // interval 0 is treated as absent: polling keeps the RFC 8628 5s default
  // rather than spinning against the provider.
  assert.ok(delays.length >= 2 && delays.every((ms) => ms >= 5000), `poll waits ${delays.join(", ")}`);
  assert.ok(sawDeviceCode, "surfaced the device code to the user");
  assert.ok(polls >= 2, "polled through the pending state");
  const cred = await createCredentialVault(dir).read("xai");
  assert.equal((cred as { access?: string }).access, "xai-at");
});

await check("xAI device poll treats a friendly \"not yet authorized\" 400 as pending, not a fatal error", async () => {
  // xAI returns a human error_description ("User has not yet authorized") with
  // HTTP 400 for the still-pending state instead of the RFC-8628
  // `authorization_pending` code — the poll must keep waiting, not abort.
  const dir = tmpDir();
  let polls = 0;
  stubFetch((call) => {
    if (call.url === "https://auth.x.ai/oauth2/device/code") {
      return { json: { device_code: "dev", user_code: "USER-CODE", verification_uri: "https://x.ai/device", interval: 0, expires_in: 300 } };
    }
    polls += 1;
    if (polls < 3) return { ok: false, status: 400, json: { error_description: "User has not yet authorized" } };
    return { json: { access_token: "xai-at", refresh_token: "xai-rt", expires_in: 3600 } };
  });
  await withInstantTimers(() => loginModelOAuth(dir, "xai", { notify: () => {}, prompt: async () => "" }).then(() => {}));
  assert.ok(polls >= 3, "polled through the friendly pending responses instead of throwing");
  const cred = await createCredentialVault(dir).read("xai");
  assert.equal((cred as { access?: string }).access, "xai-at");
});

await check("refresh rotates the token, persists it, and returns the fresh access token", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("anthropic", async () => ({ type: "oauth", access: "old", refresh: "old-rt", expires: Date.now() - 1000 }));
  const calls = stubFetch((call) => {
    const body = JSON.parse(call.body) as Record<string, string>;
    assert.equal(body.grant_type, "refresh_token");
    assert.equal(body.refresh_token, "old-rt");
    return { json: { access_token: "new-at", refresh_token: "new-rt", expires_in: 3600 } };
  });

  const token = await refreshModelOAuth(dir, "anthropic");
  assert.equal(token, "new-at");
  assert.equal(calls().length, 1);
  const cred = await store.read("anthropic");
  assert.equal((cred as { access?: string }).access, "new-at");
  assert.equal((cred as { refresh?: string }).refresh, "new-rt", "rotated refresh token is persisted");
});

await check("the sign-in end comes from refresh_token_expires_in and a refresh never pushes it later", async () => {
  const dir = tmpDir();
  const day = 86_400;
  let response: Record<string, unknown> = { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, refresh_token_expires_in: 30 * day };
  stubFetch(() => ({ json: response }));
  const before = Date.now();
  await loginModelOAuth(dir, "anthropic", pasteInteraction("acode#somestate"));
  const endsAt = async () => Number((await createCredentialVault(dir).read("anthropic"))?.signInEndsAt);
  const signedIn = await endsAt();
  assert.ok(signedIn >= before + 30 * day * 1000 && signedIn <= Date.now() + 30 * day * 1000, "30 days from sign-in");

  // A refresh that doesn't say keeps the end; one that says later keeps the earlier end.
  for (const next of [{ access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 }, { access_token: "at-3", refresh_token: "rt-3", expires_in: 3600, refresh_token_expires_in: 90 * day }]) {
    response = next;
    await refreshModelOAuth(dir, "anthropic", "default", (await createCredentialVault(dir).read("anthropic"))?.access as string);
    assert.equal(await endsAt(), signedIn);
  }
});

await check("a rejected unexpired access token refreshes immediately", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("anthropic", async () => ({ type: "oauth", access: "revoked", refresh: "rt", expires: Date.now() + 3_600_000 }));
  let exchanges = 0;
  stubFetch(() => {
    exchanges += 1;
    return { json: { access_token: "fresh", refresh_token: "fresh-rt", expires_in: 3600 } };
  });

  const [a, b] = await Promise.all([
    refreshModelOAuth(dir, "anthropic", "default", "revoked"),
    refreshModelOAuth(dir, "anthropic", "default", "revoked"),
  ]);
  assert.equal(exchanges, 1, "concurrent 401 handlers rotate the rejected token only once");
  assert.equal(a, "fresh");
  assert.equal(b, "fresh");
});

await check("xAI refresh keeps the previous refresh token when the response omits one", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("xai", async () => ({ type: "oauth", access: "old", refresh: "keep-me", expires: Date.now() - 1000 }));
  stubFetch(() => ({ json: { access_token: "new-at", expires_in: 3600 } })); // no refresh_token
  await refreshModelOAuth(dir, "xai");
  const cred = await store.read("xai");
  assert.equal((cred as { refresh?: string }).refresh, "keep-me", "non-rotating provider keeps its refresh token");
});

await check("refresh state distinguishes transient failure from reconnect required", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("anthropic", async () => ({ type: "oauth", access: "old", refresh: "rt", expires: Date.now() - 1000 }));
  stubFetch(() => ({ ok: false, status: 503, json: { error: "temporarily_unavailable" } }));
  assert.equal((await refreshModelOAuthState(dir, "anthropic")).state, "transient_failure");
  stubFetch(() => ({ ok: false, status: 400, json: { error: "invalid_grant" } }));
  assert.equal((await refreshModelOAuthState(dir, "anthropic")).state, "reconnect_required");
});

await check("concurrent refresh is single-flight — only one network exchange", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("anthropic", async () => ({ type: "oauth", access: "old", refresh: "rt", expires: Date.now() - 1000 }));
  let exchanges = 0;
  stubFetch(() => {
    exchanges += 1;
    return { json: { access_token: `at-${exchanges}`, refresh_token: `rt-${exchanges}`, expires_in: 3600 } };
  });
  const [a, b] = await Promise.all([refreshModelOAuth(dir, "anthropic"), refreshModelOAuth(dir, "anthropic")]);
  assert.equal(exchanges, 1, "the second caller reused the first refresh instead of exchanging again");
  assert.equal(a, b, "both callers see the same fresh token");
});

await check("a runner never spends the refresh token: an expired sign-in stays with its owner", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("anthropic", async () => ({ type: "oauth", access: "old", refresh: "rt", expires: Date.now() - 1000 }));
  let exchanges = 0;
  stubFetch(() => { exchanges += 1; return { json: { access_token: "new", refresh_token: "rt-2", expires_in: 3600 } }; });
  process.env.BIVY_OAUTH_REFRESH = "0";
  try {
    assert.equal((await refreshModelOAuthState(dir, "anthropic")).state, "transient_failure");
  } finally {
    delete process.env.BIVY_OAUTH_REFRESH;
  }
  assert.equal(exchanges, 0, "no token exchange");
  assert.equal((await store.read("anthropic"))?.refresh, "rt", "the stored refresh token is untouched");
});

await check("a runner holding the refresh turn refreshes an account sign-in and publishes it", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("anthropic", async () => ({ type: "oauth", access: "old", refresh: "rt", expires: Date.now() - 1000 }));
  let exchanges = 0;
  stubFetch(() => { exchanges += 1; return { json: { access_token: "new", refresh_token: "rt-2", expires_in: 3600 } }; });
  const finished: boolean[] = [];
  setRefreshCoordinator({ take: async () => ({ finish: async (refreshed) => void finished.push(refreshed) }) });
  process.env.BIVY_OAUTH_REFRESH = "0";
  try {
    assert.equal((await refreshModelOAuthState(dir, "anthropic")).access, "new");
  } finally {
    delete process.env.BIVY_OAUTH_REFRESH;
    setRefreshCoordinator(undefined);
  }
  assert.equal(exchanges, 1);
  assert.deepEqual(finished, [true], "the refreshed sign-in is published before the turn is given up");
});

await check("a second machine takes the sign-in the first one refreshed instead of spending the old token", async () => {
  // Two machines hold copies of one account sign-in. The stand-in coordinator
  // plays the control plane's lease and the vault: the holder publishes, and
  // the next machine imports what was published before it decides.
  const machines = [tmpDir(), tmpDir()];
  for (const dir of machines) {
    await createCredentialVault(dir).modify("anthropic", async () => ({ type: "oauth", access: "old", refresh: "rt", expires: Date.now() - 1000 }));
  }
  let published: { access: string; refresh: string; expires: number } | undefined;
  let exchanges = 0;
  stubFetch((call) => {
    exchanges += 1;
    assert.match(call.body, /rt(?!-)/, "only the unspent refresh token is ever exchanged");
    return { json: { access_token: "new", refresh_token: "rt-2", expires_in: 3600 } };
  });
  const coordinatorFor = (dir: string) => ({
    take: async (_provider: string, _label: string, isFresh: () => Promise<boolean>) => {
      if (published) await createCredentialVault(dir).modify("anthropic", async () => ({ type: "oauth", ...published! }));
      if (await isFresh()) return "busy" as const;
      return {
        finish: async () => {
          const cred = await createCredentialVault(dir).read("anthropic") as { access: string; refresh: string; expires: number };
          published = { access: cred.access, refresh: cred.refresh, expires: cred.expires };
        },
      };
    },
  });
  try {
    setRefreshCoordinator(coordinatorFor(machines[0]));
    assert.equal((await refreshModelOAuthState(machines[0], "anthropic")).access, "new");
    setRefreshCoordinator(coordinatorFor(machines[1]));
    const second = await refreshModelOAuthState(machines[1], "anthropic");
    assert.deepEqual([second.state, second.access], ["fresh", "new"]);
  } finally {
    setRefreshCoordinator(undefined);
  }
  assert.equal(exchanges, 1, "the rotated refresh token was spent once, by one machine");
  assert.equal((await createCredentialVault(machines[1]).read("anthropic"))?.refresh, "rt-2");
});

await check("a refresh-only machine refreshes every synced sign-in now, and leaves machine-only ones alone", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  const valid = { type: "oauth" as const, access: "still-valid", refresh: "rt", expires: Date.now() + 3600_000 };
  await store.modifyRecord("anthropic", "default", async () => valid, "account");
  await store.modifyRecord("openai-codex", "default", async () => valid, "node");
  const exchanged: string[] = [];
  stubFetch((call) => { exchanged.push(call.url); return { json: { access_token: "rotated", refresh_token: "rt-2", expires_in: 3600 } }; });
  const result = await refreshSyncedSignIns(dir);
  assert.deepEqual(result, { refreshed: ["anthropic:default"], failed: [] });
  assert.equal(exchanged.length, 1, "only the account-synced sign-in was refreshed, though it hadn't expired");
  assert.equal((await store.read("anthropic"))?.refresh, "rt-2");
  assert.equal((await createCredentialVault(dir).readRecord("openai-codex", "default"))?.source.kind === "stored" && ((await createCredentialVault(dir).readRecord("openai-codex", "default"))!.source as { cred: { refresh: string } }).cred.refresh, "rt");
});

await check("a token that would expire within the asked window is refreshed ahead of time", async () => {
  const dir = tmpDir();
  const store = createCredentialVault(dir);
  await store.modify("anthropic", async () => ({ type: "oauth", access: "soon", refresh: "rt", expires: Date.now() + 30 * 60_000 }));
  let exchanges = 0;
  stubFetch(() => { exchanges += 1; return { json: { access_token: "fresh", refresh_token: "rt-2", expires_in: 8 * 3600 } }; });
  assert.equal((await refreshModelOAuthState(dir, "anthropic")).state, "fresh", "still valid: no refresh by default");
  assert.equal(exchanges, 0);
  assert.equal((await refreshModelOAuthState(dir, "anthropic", undefined, undefined, 4 * 3600_000)).state, "expired");
  assert.equal(exchanges, 1);
  assert.equal((await store.read("anthropic"))?.access, "fresh");
});

await check("Google AI Ultra DPoP login persists dpopKey + 7-day grant end and refreshes with DPoP nonce retry", async () => {
  const dir = tmpDir();
  const prevId = process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID;
  const prevSecret = process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET;
  delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID;
  delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET;
  try {
    await assert.rejects(
      () => loginModelOAuth(dir, "google-ai-ultra", pasteInteraction("unused")),
      /BIVY_GOOGLE_AI_ULTRA_CLIENT_ID/,
      "missing Google OAuth client env surfaces an actionable message",
    );

    process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID = "test-google-client.apps.googleusercontent.com";
    process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET = "test-google-client-secret-placeholder";

    let authUrl = "";
    let sawNotice = false;
    const calls = stubFetch((call) => {
      assert.equal(call.url, "https://oauth2.googleapis.com/token");
      assert.ok(call.headers?.DPoP, "sends a DPoP proof header");
      const [headerB64, payloadB64] = String(call.headers?.DPoP ?? "").split(".");
      const header = JSON.parse(Buffer.from(headerB64!, "base64url").toString("utf8")) as Record<string, unknown>;
      const payload = JSON.parse(Buffer.from(payloadB64!, "base64url").toString("utf8")) as Record<string, unknown>;
      assert.equal(header.typ, "dpop+jwt");
      assert.equal(header.alg, "ES256");
      assert.equal(payload.htm, "POST");
      assert.equal(payload.htu, "https://oauth2.googleapis.com/token");

      const params = new URLSearchParams(call.body);
      if (params.get("grant_type") === "authorization_code") {
        assert.equal(params.get("code"), "g-code");
        const nonce = new URL(authUrl).searchParams.get("nonce");
        const idHeader = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
        const idPayload = Buffer.from(JSON.stringify({
          iss: "https://accounts.google.com",
          aud: "test-google-client.apps.googleusercontent.com",
          nonce,
          exp: Math.floor(Date.now() / 1000) + 3600,
        })).toString("base64url");
        return {
          json: {
            access_token: "g-at-1",
            refresh_token: "g-rt-1",
            expires_in: 3600,
            scope: "openid email profile https://www.googleapis.com/auth/generative-language.peruserquota",
            id_token: `${idHeader}.${idPayload}.sig`,
          },
        };
      }
      // Refresh path: first require a DPoP nonce, then succeed when the retry carries it.
      if (!payload.nonce) {
        return {
          status: 400,
          ok: false,
          headers: { "dpop-nonce": "nonce-1" },
          json: { error: "use_dpop_nonce" },
        };
      }
      assert.equal(payload.nonce, "nonce-1");
      return {
        headers: { "dpop-nonce": "nonce-2" },
        json: { access_token: "g-at-2", expires_in: 3600 },
      };
    });

    await loginModelOAuth(dir, "google-ai-ultra", {
      notify(event) {
        if (event.type === "auth_url") authUrl = event.url;
        if (event.type === "info" && /Unpaid Services/.test(event.message)) sawNotice = true;
      },
      async prompt() {
        const u = new URL(authUrl);
        return `${u.searchParams.get("redirect_uri")}?code=g-code&state=${u.searchParams.get("state")}`;
      },
    });
    assert.ok(sawNotice, "surfaces Google's Unpaid Services notice at sign-in");
    const store = createCredentialVault(dir);
    const cred = await store.read("google-ai-ultra") as Record<string, unknown>;
    assert.equal(cred.access, "g-at-1");
    assert.equal(cred.refresh, "g-rt-1");
    assert.ok(cred.dpopKey && typeof (cred.dpopKey as Record<string, unknown>).d === "string", "persists the DPoP key");
    assert.ok(Number(cred.signInEndsAt) > Date.now() + 6 * 86_400_000, "records the 7-day grant end");

    // Force a refresh and verify the DPoP nonce retry + persistence.
    await store.modify("google-ai-ultra", async (current) => ({ ...current!, type: "oauth", access: "g-at-1", refresh: "g-rt-1", expires: Date.now() - 1000 }));
    const refreshed = await refreshModelOAuth(dir, "google-ai-ultra");
    assert.equal(refreshed, "g-at-2");
    const updated = await store.read("google-ai-ultra") as Record<string, unknown>;
    assert.equal(updated.dpopNonce, "nonce-2", "persists the latest server DPoP nonce");
    assert.equal(calls().length, 3, "1 login exchange + 1 nonce challenge + 1 retried refresh");
  } finally {
    if (prevId === undefined) delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID;
    else process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET;
    else process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET = prevSecret;
  }
});

if (failures > 0) {
  console.error(`model-oauth: ${failures} test(s) failed`);
  process.exit(1);
}
console.log("model-oauth: all tests passed");
