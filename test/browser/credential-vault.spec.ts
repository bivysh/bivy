// SPDX-License-Identifier: MIT
import path from "node:path";
import { expect, test, themes, type WebApp } from "./fixtures.js";

let server: WebApp;
let origin: string;
test.beforeAll(async ({ webApp }) => {
  server = webApp;
  origin = webApp.origin;
});

for (const theme of themes) {
  test(`credential vault subscriptions, renewal, and custom endpoint presets (${theme})`, async ({ page }, testInfo) => {
    const html = await server.transformIndexHtml("/credential-vault-test", `<html data-theme="${theme}"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="padding:16px;background:var(--bg);color:var(--ink)"><div id="root"></div><script type="module">
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { CredentialVault } from '/src/components/CredentialVault.tsx';
      import { controller, useAppState } from '/src/store/useStore.ts';
      import '/@fs/${path.resolve("packages/ui/tokens.css")}';
      import '/src/styles.css';

      for (const method of ['listProviders', 'listCredentialRecords', 'getCredentialPresets', 'listLocalModels', 'listRepos']) {
        controller[method] = () => {};
      }
      controller.listEphemeralModelKeys = async () => [];
      controller.getOAuthBrowserRecovery = () => true;
      window.oauthStarts = [];
      controller.startOauth = (provider, label, sync) => {
        window.oauthStarts.push({ provider, label, sync });
        controller.store.apply({
          type: 'provider.oauth.started',
          id: 'oauth-1',
          provider,
          deviceCode: { userCode: 'BIVY-9421', verificationUri: 'https://auth.example/device' },
        });
        controller.store.apply({
          type: 'auth.oauth.progress',
          id: 'oauth-1',
          message: 'Waiting for browser approval…',
        });
      };

      const now = Date.now();
      const base = structuredClone(controller.store.getState());
      base.connection.status = 'online';
      base.connection.signedIn = true;
      base.connection.currentNodeId = 'node-1';
      base.connection.nodes = [
        { id: 'node-1', name: 'MacBook Pro', online: true },
        { id: 'node-2', name: 'Bivy Cloud', online: false },
      ];
      base.catalogs.providers = [
        { id: 'anthropic', name: 'Anthropic', oauth: true, configured: true, kind: 'oauth' },
        { id: 'openai-codex', name: 'OpenAI — ChatGPT subscription', oauth: true, configured: true, kind: 'oauth' },
        { id: 'google-ai-ultra', name: 'Google — AI Pro / Ultra subscription', oauth: true, configured: false },
        { id: 'groq', name: 'Groq', configured: true, kind: 'api_key' },
      ];
      base.settings.credentialRecords = [
        { provider: 'anthropic', label: 'default', kind: 'oauth', origin: 'bivy', sync: 'account', signInEndsAt: now + 2 * 86_400_000, testable: true },
        { provider: 'openai-codex', label: 'default', kind: 'oauth', origin: 'bivy', sync: 'account', signInEndsAt: now + 30 * 86_400_000, lastVerifiedOk: true, testable: true },
        { provider: 'groq', label: 'default', kind: 'api_key', sync: 'account', lastVerifiedOk: true, testable: true },
      ];
      base.settings.credentialPresets = { presets: { default: { anthropic: 'default', 'openai-codex': 'default', groq: 'default' } } };
      controller.store.state = base;

      function Harness() {
        const live = useAppState();
        return React.createElement(CredentialVault, { state: live });
      }
      createRoot(document.getElementById('root')).render(React.createElement(Harness));
    </script></body></html>`);

    await page.route(`${origin}/credential-vault-test`, (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(`${origin}/credential-vault-test`);

    // List view: expiry banner, grouped sections, unconnected Google quick-connect card
    await expect(page.getByRole("heading", { name: "Your model access" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Renew Claude" })).toBeVisible();
    await expect(page.getByText("Add a subscription")).toBeVisible();
    await expect(page.getByRole("button", { name: /Google.*AI Pro or Ultra/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`vault-list-${testInfo.project.name}-${theme}.png`), fullPage: true });

    // 1-click Renew from banner launches OAuth immediately and renders reactive OauthStep with device code
    await page.getByRole("button", { name: "Renew Claude" }).click();
    await expect(page.getByText("BIVY-9421")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy code" })).toBeVisible();
    await expect(page.getByRole("status")).toContainText("Waiting for browser approval");
    expect(await page.evaluate(() => (window as any).oauthStarts)).toEqual([{ provider: "anthropic", label: "default", sync: "account" }]);
    await page.screenshot({ path: testInfo.outputPath(`vault-oauth-${testInfo.project.name}-${theme}.png`), fullPage: true });

    // Cancel returns cleanly to Detail view without a false "renewed" banner
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Renew sign-in" })).toBeVisible();
    await expect(page.getByText("Subscription sign-in renewed.")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "+ Add another account" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`vault-detail-${testInfo.project.name}-${theme}.png`), fullPage: true });

    // Back -> Add -> Custom endpoint presets
    await page.getByRole("button", { name: "‹ Credentials" }).click();
    await page.getByRole("button", { name: "+ Add" }).click();
    await page.getByRole("button", { name: /Local server or custom endpoint/ }).click();
    await page.getByRole("button", { name: "Ollama" }).click();
    await expect(page.getByLabel("Endpoint URL")).toHaveValue("http://localhost:11434/v1");
    await page.screenshot({ path: testInfo.outputPath(`vault-custom-${testInfo.project.name}-${theme}.png`), fullPage: true });
  });
}
