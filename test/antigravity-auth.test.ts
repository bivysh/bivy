// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkAntigravityAuthStatus,
  invalidateAntigravityAuthCache,
  loginAntigravityCli,
  logoutAntigravityCli,
} from "../src/runtime/antigravity-auth.js";
import { loginModelOAuth, type AuthEvent } from "../src/runtime/oauth/model-oauth.js";
import { createCredentialVault } from "../src/runtime/credential-store.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bivy-agy-auth-"));
const stateFile = path.join(tmpDir, "agy-signed-in");
const codeLogFile = path.join(tmpDir, "agy-code.txt");
const mockAgy = path.join(tmpDir, "mock-agy");

fs.writeFileSync(
  mockAgy,
  `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(stateFile)};
const codeLogFile = ${JSON.stringify(codeLogFile)};

if (args[0] === "login" && args.includes("--status")) {
  if (fs.existsSync(stateFile)) {
    console.log("Signed in");
    process.exit(0);
  }
  console.error("Error: not signed in");
  process.exit(1);
}

if (args[0] === "logout") {
  try { fs.unlinkSync(stateFile); } catch {}
  process.exit(0);
}

if (args[0] === "login" && args.includes("--no-browser")) {
  if (process.env.MOCK_AGY_FAIL_EARLY === "1") {
    console.error("Error: keyring unavailable");
    process.exit(1);
  }
  console.log("Open this URL in a browser to sign in with Google:\\n");
  console.log("  https://accounts.google.com/o/oauth2/auth?client_id=test-agy&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s123\\n");
  console.log("Paste the authorization code (or full callback URL) and press Enter:");
  const rl = readline.createInterface({ input: process.stdin });
  rl.once("line", (line) => {
    const trimmed = line.trim();
    fs.writeFileSync(codeLogFile, trimmed);
    if (trimmed === "bad-code") {
      console.error("Error: invalid authorization code");
      process.exit(1);
    }
    fs.writeFileSync(stateFile, "ok");
    console.log("Signed in!");
    process.exit(0);
  });
  return;
}

console.error("unexpected args:", args);
process.exit(2);
`,
  { mode: 0o755 },
);

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}`);
    throw error;
  }
}

try {
  await check("drives agy login --no-browser, passes pasted code, updates --status, and logs out", async () => {
    invalidateAntigravityAuthCache();
    assert.equal(await checkAntigravityAuthStatus({ command: mockAgy }), false);

    const events: AuthEvent[] = [];
    await loginAntigravityCli(
      {
        notify: (event) => { events.push(event); },
        prompt: async (prompt) => {
          assert.equal(prompt.type, "manual_code");
          return "https://antigravity.google/oauth-callback?code=agy-auth-code-99&state=s123";
        },
      },
      { command: mockAgy },
    );

    const authEvent = events.find((e) => e.type === "auth_url");
    assert.ok(authEvent && authEvent.type === "auth_url");
    assert.match(authEvent.url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
    assert.equal(
      fs.readFileSync(codeLogFile, "utf8"),
      "https://antigravity.google/oauth-callback?code=agy-auth-code-99&state=s123",
    );
    assert.equal(await checkAntigravityAuthStatus({ command: mockAgy }), true);

    await logoutAntigravityCli({ command: mockAgy });
    assert.equal(await checkAntigravityAuthStatus({ command: mockAgy }), false);
  });

  await check("surfaces CLI errors cleanly on rejected authorization code or early exit", async () => {
    await assert.rejects(
      () => loginAntigravityCli(
        {
          notify: () => {},
          prompt: async () => "bad-code",
        },
        { command: mockAgy },
      ),
      /invalid authorization code/i,
    );

    await assert.rejects(
      () => loginAntigravityCli(
        {
          notify: () => {},
          prompt: async () => "unused",
        },
        { command: mockAgy, env: { ...process.env, MOCK_AGY_FAIL_EARLY: "1" } },
      ),
      /keyring unavailable/i,
    );
  });

  await check("throws actionable install error when agy binary is missing", async () => {
    await assert.rejects(
      () => loginAntigravityCli(
        { notify: () => {}, prompt: async () => "" },
        { command: "" },
      ),
      /Antigravity CLI.*not installed/i,
    );
  });

  await check("cancels running agy login cleanly when AbortSignal aborts", async () => {
    const controller = new AbortController();
    await assert.rejects(
      () => loginAntigravityCli(
        {
          signal: controller.signal,
          notify: (event) => {
            if (event.type === "auth_url") controller.abort();
          },
          prompt: () => new Promise<string>(() => {}),
        },
        { command: mockAgy },
      ),
      /Login cancelled/i,
    );
  });

  await check("loginModelOAuth('google-ai-ultra') falls back to agy login --no-browser when client env vars are unset", async () => {
    const prevId = process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID;
    const prevSecret = process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET;
    const prevCmd = process.env.BIVY_ANTIGRAVITY_CMD;
    delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID;
    delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET;
    process.env.BIVY_ANTIGRAVITY_CMD = mockAgy;
    const credsDir = fs.mkdtempSync(path.join(tmpDir, "creds-"));
    try {
      const events: AuthEvent[] = [];
      await loginModelOAuth(credsDir, "google-ai-ultra", {
        notify: (event) => { events.push(event); },
        prompt: async () => "code-from-app-ui",
      });
      assert.ok(events.some((e) => e.type === "auth_url" && e.url.startsWith("https://accounts.google.com/o/oauth2/auth?")));
      assert.equal(fs.readFileSync(codeLogFile, "utf8"), "code-from-app-ui");
      assert.equal(await checkAntigravityAuthStatus({ command: mockAgy }), true);
      // CLI login owns its own store and must not write a synthetic vault token.
      assert.equal(await createCredentialVault(credsDir).read("google-ai-ultra"), undefined);
    } finally {
      if (prevId !== undefined) process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID = prevId;
      else delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_ID;
      if (prevSecret !== undefined) process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET = prevSecret;
      else delete process.env.BIVY_GOOGLE_AI_ULTRA_CLIENT_SECRET;
      if (prevCmd !== undefined) process.env.BIVY_ANTIGRAVITY_CMD = prevCmd;
      else delete process.env.BIVY_ANTIGRAVITY_CMD;
    }
  });

  console.log("antigravity-auth: all tests passed");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
