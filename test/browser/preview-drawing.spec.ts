import { inspectorScript } from '../../src/apps/inspector.js';
import { previewShell } from '../../src/apps/preview-shell.js';
import { test, expect, themes } from './fixtures.js';

for (const theme of themes) test(`preview annotations draw boxes, lines, and comments (${theme})`, async ({ page, context, webApp, isMobile, browserName }, info) => {
  const origin = webApp.origin;
  await page.route(`${origin}/__bivy/tokens.css`, route => route.fulfill({ path: 'packages/ui/tokens.css', contentType: 'text/css' }));
  await page.route(`${origin}/__bivy/styles.css`, route => route.fulfill({ path: 'packages/web/src/styles.css', contentType: 'text/css' }));
  await page.route(`${origin}/shell`, route => route.fulfill({ contentType: 'text/html', body: previewShell('test').replace('<html lang="en">', `<html lang="en" data-theme="${theme}">`) }));
  await page.route(`${origin}/host`, route => route.fulfill({ contentType: 'text/html', body: `<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}iframe{border:0;width:100vw;height:100dvh}</style><iframe src="/shell"></iframe><script>addEventListener('message', e => {if(e.data.type==='annotation')window.annotation=e.data;if(e.data.type==='hello'){e.source.postMessage({source:'bivy',type:'draw',available:true},location.origin);e.source.postMessage({source:'bivy',type:'voice',available:true},location.origin)}})</script>` }));
  await page.route('http://preview.test/**', route => route.request().url().includes('/__bivy/')
    ? route.fulfill({ status: 503 })
    : route.fulfill({ contentType: 'text/html', body: `<style>body{height:3000px;background:linear-gradient(white,lightblue)}</style><h1>Preview app</h1><p>Click here</p><div id="panel" style="position:absolute;left:210px;top:80px;width:100px;height:60px;overflow:auto"><div style="height:600px">Scrollable app panel</div></div><script>${inspectorScript(origin)}</script>` }));
  await context.addInitScript(({ origin }) => sessionStorage.setItem('bivy-preview', JSON.stringify({ name: 'Website preview', origin: 'http://preview.test', returnTo: origin + '/chat' })), { origin });
  await page.goto(`${origin}/host`);
  const shell = page.frameLocator('iframe');

  // Floating pill has one-tap Annotate + Preview options (no redundant title when framed).
  await expect(shell.locator('#dock nav button:visible')).toHaveCount(2);
  const annotateBtn = shell.getByRole('button', { name: 'Annotate' });
  await expect(annotateBtn).toBeVisible();

  const checkTargets = async () => {
    for (const button of await shell.locator('#dock nav button:visible, #draw-bar button:visible').all()) {
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(48);
      expect(box.height).toBeGreaterThanOrEqual(48);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    }
  };
  await checkTargets();
  // Dedicated dock tray sits cleanly below the app stage, never covering it.
  const [stageBox, dockBox] = await Promise.all([shell.locator('#stage').boundingBox(), shell.locator('#dock').boundingBox()]);
  expect(stageBox!.y + stageBox!.height).toBeLessThanOrEqual(dockBox!.y + 1);
  await page.screenshot({ path: info.outputPath(`controls-${theme}.png`) });

  // Press-and-hold in the app NEVER hijacks into annotation mode.
  const paragraph = (await shell.frameLocator('#app').getByText('Click here').boundingBox())!;
  await page.mouse.move(paragraph.x + paragraph.width / 2, paragraph.y + paragraph.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(600);
  await page.mouse.up();
  await expect(shell.locator('#ink')).toBeHidden();

  await shell.frameLocator('#app').locator('#panel').evaluate(el => { el.scrollTop = 220; });

  // One tap enters Annotate mode with Box selected by default.
  await annotateBtn.click();
  await expect(shell.getByRole('toolbar', { name: 'Annotation tools' })).toBeVisible();
  await expect(shell.getByRole('radio', { name: 'Box' })).toHaveAttribute('aria-checked', 'true');
  await expect(shell.locator('#draw-send')).toBeDisabled();
  await checkTargets();

  const ink = shell.locator('#ink');
  await expect(ink).toBeVisible();
  const cdp = browserName === 'chromium' && isMobile ? await context.newCDPSession(page) : null;

  // 1. Draw a Box directly over the page; inline comment box opens automatically.
  if (cdp) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 40, y: 80 }] });
    for (let i = 1; i <= 6; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 40 + i * 24, y: 80 + i * 14 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await page.mouse.move(40, 80); await page.mouse.down();
    await page.mouse.move(184, 164, { steps: 6 }); await page.mouse.up();
  }
  await expect(ink.locator('rect.mark')).toHaveCount(1);
  await expect(ink.locator('.pip-text')).toHaveText(['1']);
  const commentBox = shell.getByRole('textbox', { name: 'Comment on annotation' });
  await expect(commentBox).toBeFocused();
  await commentBox.fill('Give the heading more breathing room');
  await page.screenshot({ path: info.outputPath(`box-comment-${theme}.png`) });

  // 2. Switch to Line tool and draw a second annotation right away — comment #1 stays saved!
  await shell.getByRole('radio', { name: 'Line' }).click();
  await page.mouse.move(60, 240); await page.mouse.down();
  await page.mouse.move(260, 240, { steps: 6 }); await page.mouse.up();
  await expect(ink.locator('line.mark')).toHaveCount(1);
  await expect(ink.locator('.pip-text')).toHaveText(['1', '2']);
  await expect(commentBox).toHaveValue('');
  await commentBox.fill('Align this divider');
  await page.screenshot({ path: info.outputPath(`box-and-line-${theme}.png`) });

  // Toolbar can flip to the top edge while annotating, staying clear of the stage.
  await shell.getByRole('button', { name: 'Move toolbar to top' }).click();
  const [topDock, shiftedStage, shiftedInk] = await Promise.all([
    shell.locator('#dock').boundingBox(),
    shell.locator('#stage').boundingBox(),
    ink.boundingBox(),
  ]);
  expect(topDock!.y + topDock!.height).toBeLessThanOrEqual(shiftedStage!.y + 1);
  expect(Math.abs(shiftedInk!.y - shiftedStage!.y)).toBeLessThanOrEqual(2);
  await page.screenshot({ path: info.outputPath(`box-and-line-top-${theme}.png`) });
  await shell.getByRole('button', { name: 'Move toolbar to bottom' }).click();

  // Tapping tab 1 brings back comment #1 for editing without losing #2.
  await shell.getByRole('tab', { name: /Annotation 1/ }).click();
  await expect(commentBox).toHaveValue('Give the heading more breathing room');
  await shell.getByRole('tab', { name: /Annotation 2/ }).click();
  await expect(commentBox).toHaveValue('Align this divider');

  // 3. Switch to Freehand tool, draw a stroke, then undo it.
  await shell.getByRole('radio', { name: 'Freehand' }).click();
  await page.mouse.move(80, 320); await page.mouse.down();
  await page.mouse.move(176, 360, { steps: 6 }); await page.mouse.up();
  await expect(ink.locator('polyline.mark')).toHaveCount(1);
  await shell.getByRole('button', { name: 'Undo' }).click();
  await expect(ink.locator('polyline.mark')).toHaveCount(0);

  // Two-finger scroll works on mobile while annotating.
  const app = page.frames().find(frame => frame.url() === 'http://preview.test/')!;
  if (cdp) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 80, y: 200, id: 1 }, { x: 180, y: 200, id: 2 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 80, y: 120, id: 1 }, { x: 180, y: 120, id: 2 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => app.evaluate(() => scrollY)).toBeGreaterThan(0);
  }

  // Mobile keyboard-open check: comment box & toolbar stay visible and unobstructed.
  if (isMobile) {
    await page.setViewportSize({ width: 390, height: 400 });
    const field = (await shell.locator('#comment-text').boundingBox())!;
    const bar = (await shell.locator('#draw-bar').boundingBox())!;
    expect(field.y).toBeGreaterThanOrEqual(0);
    expect(field.y + field.height).toBeLessThanOrEqual(bar.y);
    expect(bar.y + bar.height).toBeLessThanOrEqual(400);
    await checkTargets();
    await page.screenshot({ path: info.outputPath(`comment-keyboard-${theme}.png`) });
    await page.setViewportSize({ width: 390, height: 844 });
  }

  // Send both annotations in one tap.
  await shell.locator('#draw-send').click();
  await expect.poll(() => page.evaluate(() => (window as any).annotation?.mark.notes?.length)).toBe(2);
  const result = await page.evaluate(() => (window as any).annotation);
  expect(result.mark.strokes.map((s: any) => s.tool)).toEqual(['box', 'line']);
  expect(result.mark.notes.map((n: any) => [n.n, n.words])).toEqual([
    [1, 'Give the heading more breathing room'],
    [2, 'Align this divider'],
  ]);
  expect(result.mark.elementScrolls).toEqual([{ selector: '#panel', x: 0, y: 220 }]);
  expect(result.text).toMatch(/1\. “Give the heading more breathing room”[\s\S]*2\. “Align this divider”/);
  await expect(ink).toBeHidden();
});
