import { inspectorScript } from '../../src/apps/inspector.js';
import { previewShell } from '../../src/apps/preview-shell.js';
import { test, expect, themes } from './fixtures.js';

for (const theme of themes) test(`public preview sends boxed and lined annotations as notes (${theme})`, async ({ page, context, webApp }, info) => {
  const origin = webApp.origin;
  const submissions: any[] = [];
  let fail = true, screenshot = true;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${origin}/__bivy/tokens.css`, route => route.fulfill({ path: 'packages/ui/tokens.css', contentType: 'text/css' }));
  await page.route(`${origin}/__bivy/styles.css`, route => route.fulfill({ path: 'packages/web/src/styles.css', contentType: 'text/css' }));
  await page.route(`${origin}/shell`, route => route.fulfill({ contentType: 'text/html', body: previewShell('test').replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`) }));
  await page.route('http://preview.test/**', async route => {
    if (route.request().url().endsWith('/__bivy/notes')) {
      submissions.push(route.request().postDataJSON());
      await pending;
      return route.fulfill({ status: fail ? 429 : 200, contentType: 'application/json', body: JSON.stringify({ screenshot }) });
    }
    if (route.request().url().includes('/__bivy/')) return route.fulfill({ status: 503 });
    return route.fulfill({ contentType: 'text/html', body: `<h1>Review this app</h1><button>Buy a ticket</button><script>${inspectorScript(origin, true)}</script>` });
  });
  await context.addInitScript(() => sessionStorage.setItem('bivy-preview', JSON.stringify({ name: 'Public website preview', origin: 'http://preview.test', reviewer: true, badge: true })));
  await page.goto(`${origin}/shell`);

  const annotateBtn = page.getByRole('button', { name: 'Annotate' });
  await expect(annotateBtn).toBeEnabled();

  // "Made with Bivy" sits under the app, and the floating tools stay clear of it.
  const badge = page.getByRole('link', { name: /Made with Bivy/ });
  await expect(badge).toHaveAttribute('href', 'https://bivy.sh/?ref=preview');
  const [bar, tools, stage] = await Promise.all([badge.boundingBox(), page.locator('#dock nav').boundingBox(), page.locator('#stage').boundingBox()]);
  expect(tools!.y + tools!.height).toBeLessThanOrEqual(bar!.y);
  expect(stage!.y + stage!.height).toBeLessThanOrEqual(bar!.y);
  await expect(page.locator('#back')).toBeHidden();
  await expect(page.locator('#mic')).toBeHidden();
  await expect(page.locator('#compare-btn')).toBeHidden();
  await expect(page.locator('#update')).toBeHidden();
  await page.screenshot({ path: info.outputPath(`public-controls-${theme}.png`) });

  // Open Annotate, draw a box and a line, require a comment before sending.
  await annotateBtn.click();
  await page.mouse.move(20, 20); await page.mouse.down();
  await page.mouse.move(220, 90, { steps: 6 }); await page.mouse.up();
  await expect(page.locator('#ink rect.mark')).toHaveCount(1);

  await page.getByRole('radio', { name: 'Line' }).click();
  await page.mouse.move(20, 120); await page.mouse.down();
  await page.mouse.move(180, 120, { steps: 6 }); await page.mouse.up();
  await expect(page.locator('#ink line.mark')).toHaveCount(1);

  const comment = page.getByRole('textbox', { name: 'Comment on annotation' });
  await expect(comment).toBeFocused();
  await expect(page.locator('#mic')).toBeHidden();

  await page.locator('#draw-send').click();
  await expect(page.locator('#comment-status')).toContainText('Add a comment');
  expect(submissions).toHaveLength(0);

  await comment.fill('Make the button stand out more');
  await page.getByRole('tab', { name: /Annotation 1/ }).click();
  await comment.fill('Tighten the heading');
  await page.screenshot({ path: info.outputPath(`public-draft-${theme}.png`) });

  await page.locator('#draw-send').click();
  await expect(page.locator('#draw-send')).toBeDisabled();
  await expect(comment).toBeDisabled();
  release();
  await expect(page.locator('#comment-status')).toContainText('wait a moment');
  expect(submissions[0].mark.strokes.map((stroke: any) => stroke.tool)).toEqual(['box', 'line']);
  expect(submissions[0].mark.notes).toHaveLength(2);

  fail = false;
  await page.locator('#draw-send').click();
  await expect(page.locator('#comment-card')).toBeHidden();
  await expect(page.locator('#status')).toContainText('picture sent');
  await expect(page.locator('#ink')).toBeHidden();

  // Tapping an element in Box mode snaps a box around it cleanly.
  await annotateBtn.click();
  await page.getByRole('radio', { name: 'Box' }).click();
  const buy = (await page.frameLocator('#app').getByRole('button', { name: 'Buy a ticket' }).boundingBox())!;
  await page.mouse.click(buy.x + buy.width / 2, buy.y + buy.height / 2);
  await expect(page.locator('#ink rect.mark')).toHaveCount(1);
  await expect(comment).toBeFocused();
  screenshot = false;
  await comment.fill('Use a clearer label');
  await page.locator('#draw-send').click();
  await expect(page.locator('#comment-card')).toBeHidden();
  expect(submissions.at(-1).mark.strokes[0].tool).toBe('box');
  expect(submissions.at(-1).context).toContain('Buy a ticket');
  expect(submissions.at(-1).selector).toBe('button');
  await expect(page.locator('#status')).toContainText('without a picture');
  await page.screenshot({ path: info.outputPath(`public-sent-${theme}.png`) });
});
