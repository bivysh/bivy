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
  test(`hands-free voice settings and composer toggle (${theme})`, async ({ page }, testInfo) => {
    const html = await server.transformIndexHtml("/voice-hands-free-test", `<html data-theme="${theme}"><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body style="padding:16px;background:var(--bg);color:var(--ink)"><div id="root"></div><script type="module">
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { VoiceSettings } from '/src/components/VoiceSettings.tsx';
      import { controller } from '/src/store/useStore.ts';
      import '/@fs/${path.resolve("packages/ui/tokens.css")}';
      import '/src/styles.css';

      controller.getSttConfig = () => {};
      controller.setSttProvider = () => {};
      const state = structuredClone(controller.store.getState());
      state.settings.sttConfig = {
        provider: 'groq',
        providers: [
          { id: 'groq', label: 'Groq', model: 'whisper-large-v3-turbo', configured: true },
          { id: 'openai', label: 'OpenAI', model: 'gpt-4o-mini-transcribe', configured: false },
        ],
      };
      createRoot(document.getElementById('root')).render(
        React.createElement(VoiceSettings, { state, onManageKey: () => {} })
      );
    </script></body></html>`);

    await page.route(`${origin}/voice-hands-free-test`, (route) => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(`${origin}/voice-hands-free-test`);

    const hfSwitch = page.getByRole("switch", { name: "Start mic in hands-free mode" });
    await expect(hfSwitch).toBeVisible();
    await expect(hfSwitch).toHaveAttribute("aria-checked", "false");
    await hfSwitch.click();
    await expect(hfSwitch).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("switch", { name: "Read concise summaries aloud" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("switch", { name: "Voice Approve or Deny" })).toHaveAttribute("aria-checked", "true");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`voice-settings-${testInfo.project.name}-${theme}.png`), fullPage: true });
  });
}
