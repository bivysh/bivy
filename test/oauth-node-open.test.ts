// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import assert from "node:assert/strict";
import { openOAuthLoginOnNode } from "../src/runtime/oauth/oauth-node-open.js";

let opened = "";
const opener = (url: string) => { opened = url; return true; };

assert.deepEqual(openOAuthLoginOnNode(undefined, opener), { opened: false, error: "Login is no longer waiting for authorization." });
assert.deepEqual(
  openOAuthLoginOnNode({ provider: "anthropic", status: "done", authUrl: "https://claude.com/cai/oauth/authorize" }, opener),
  { opened: false, error: "Login is no longer waiting for authorization." },
);
assert.equal(
  openOAuthLoginOnNode({ provider: "anthropic", status: "waiting", authUrl: "https://evil.example/steal" }, opener).opened,
  false,
  "a remote client cannot turn the command into an arbitrary URL opener",
);
assert.equal(opened, "");
const result = openOAuthLoginOnNode({
  provider: "anthropic",
  status: "waiting",
  authUrl: "https://claude.com/cai/oauth/authorize?client_id=test&state=opaque",
}, opener);
assert.deepEqual(result, { opened: true });
assert.match(opened, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);

assert.deepEqual(
  openOAuthLoginOnNode({ provider: "openai-codex", status: "waiting", authUrl: "https://auth.openai.com/oauth/authorize?state=x" }, () => false),
  { opened: false, error: "This machine cannot open a graphical browser." },
);
assert.deepEqual(
  openOAuthLoginOnNode({ provider: "google-ai-ultra", status: "waiting", authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test" }, opener),
  { opened: true },
);
assert.deepEqual(
  openOAuthLoginOnNode({ provider: "google-ai-ultra", status: "waiting", authUrl: "https://accounts.google.com/o/oauth2/auth?client_id=test" }, opener),
  { opened: true },
);
assert.equal(
  openOAuthLoginOnNode({ provider: "google-ai-ultra", status: "waiting", authUrl: "https://accounts.google.com/evil?client_id=test" }, opener).opened,
  false,
);

console.log("oauth-node-open: all tests passed");
