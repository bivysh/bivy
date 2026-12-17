// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad

/** This document lives on a different origin from app code. Never put a
 * generated document on the shell host or let the frame navigate its parent.
 * Everything the app's inspector reports is untrusted: it is displayed and
 * turned into drafts the user reviews, never sent or acted on by itself. */
export function previewShell(nonce: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>Bivy · App preview</title>
<link rel="stylesheet" href="/__bivy/tokens.css"><link rel="stylesheet" href="/__bivy/styles.css">
<style nonce="${nonce}">
html,body { margin:0; width:100%; height:100%; overflow:hidden; }
body { display:flex; flex-direction:column; background:var(--surface-2); color:var(--ink); font-family:var(--font-sans); }
#stage { flex:1; min-height:0; display:flex; justify-content:center; order:0; }
iframe { width:100%; height:100%; border:0; background:var(--bg); }
#stage[data-lens="tablet"] iframe { max-width:768px; }
#stage[data-lens="phone"] iframe { max-width:390px; }
#stage:not([data-lens="full"]) iframe { border-inline:thin solid var(--line); box-shadow:var(--shadow-sm); }
#status { padding:var(--space-2) var(--space-4); margin:0; font-size:var(--text-sm); flex-shrink:0; order:-2; }
#down { flex-shrink:0; order:-3; }

/* Dedicated dock tray outside #stage so controls and annotation tools never
   cover the app viewport. Popovers anchor to it without resizing the iframe. */
#dock { order:1; flex-shrink:0; position:relative; z-index:calc(var(--z-sticky) + 1); display:flex; justify-content:center; align-items:center; padding:var(--space-1) var(--space-2) calc(var(--space-1) + env(safe-area-inset-bottom)); background:var(--surface-2); border-top:thin solid var(--line); box-sizing:border-box; touch-action:none; }
#dock[data-edge="top"] { order:-1; padding:calc(var(--space-1) + env(safe-area-inset-top)) var(--space-2) var(--space-1); border-top:0; border-bottom:thin solid var(--line); }
#dock:has(#draft:not([hidden])) { padding:0; border:0; background:transparent; }
body.badged #dock:not([data-edge="top"]) { padding-bottom:var(--space-1); }
#dock-pop { position:absolute; left:var(--space-2); right:var(--space-2); bottom:calc(100% + var(--space-2)); display:flex; flex-direction:column; align-items:center; gap:var(--space-2); pointer-events:none; }
#dock[data-edge="top"] #dock-pop { top:calc(100% + var(--space-2)); bottom:auto; flex-direction:column-reverse; }
#dock-pop > * { pointer-events:auto; }
#dock-pop > #draw-hint { pointer-events:none; }
#show[data-edge="top"] { top:calc(var(--space-3) + env(safe-area-inset-top)); bottom:auto; }

nav, #draw-bar { display:flex; flex-wrap:nowrap; justify-content:center; align-items:center; gap:var(--space-1); max-width:100%; padding:var(--space-1); background:var(--surface); border:thin solid var(--line); border-radius:var(--radius-full); box-shadow:var(--shadow-sm); box-sizing:border-box; }
nav { overflow-x:auto; scrollbar-width:none; }
nav::-webkit-scrollbar { display:none; }
nav .btn, #draw-bar .btn { flex-shrink:0; border-radius:var(--radius-full); }
#dock .btn, #show, #down .btn, #dock .menu-item { min-block-size:var(--space-7); font-size:var(--text-sm); }
#dock .btn, #show { min-inline-size:var(--space-7); }

/* Main pill identity & actions */
#name { display:flex; flex-direction:column; min-width:0; padding:0 var(--space-2); pointer-events:none; }
#title { font-size:var(--text-sm); font-weight:var(--weight-semibold); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:14em; }
#stamp { font-size:var(--text-xs); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:14em; }
#stamp:empty { display:none; }
body.embedded #name:not([data-status]) { display:none; }
body.embedded #name[data-status] #title { display:none; }
#annotate { gap:var(--space-1); padding-inline:var(--space-3); }
#error-pill { gap:var(--space-1); padding-inline:var(--space-2); color:var(--danger); border-color:color-mix(in srgb, var(--danger) 40%, var(--line)); background:var(--danger-soft); }
#error-pill:hover { background:color-mix(in srgb, var(--danger) 18%, var(--surface)); }
#more { position:relative; gap:var(--space-1); padding-inline:var(--space-2); }
#dock:not([data-edge="top"]) #more svg { transform:rotate(180deg); }

/* Annotation toolbar: Box, Line, Pen + Undo, Cancel, Send — fits 390px in 1 row. */
.tool-group { display:inline-flex; align-items:center; gap:2px; padding:2px; background:var(--surface-2); border-radius:var(--radius-full); }
.tool-btn { min-inline-size:var(--space-7); min-block-size:var(--space-7); padding:0; border:0; border-radius:var(--radius-full); background:transparent; color:var(--muted); cursor:pointer; display:inline-flex; align-items:center; justify-content:center; }
.tool-btn:hover { color:var(--ink); background:var(--hover-bg); }
.tool-btn[aria-checked="true"] { background:var(--accent); color:var(--accent-contrast); }
.tool-btn:focus-visible { outline:2px solid var(--focus-ring); outline-offset:1px; }
.bar-sep { inline-size:1px; block-size:20px; background:var(--line); flex-shrink:0; margin-inline:2px; }
#draw-undo, #draw-cancel { padding:0; }
#draw-send { padding-inline:var(--space-3); gap:var(--space-1); }
#draw-hint { padding:var(--space-1) var(--space-3); border-radius:var(--radius-full); background:var(--surface); border:thin solid var(--line); box-shadow:var(--shadow-sm); color:var(--muted); font-size:var(--text-xs); margin:0; }

/* Panels & menus */
.panel { width:min(540px, 100%); max-height:55dvh; overflow:auto; background:var(--surface); border:thin solid var(--line); border-radius:var(--radius-xl); box-shadow:var(--shadow-lg); padding:var(--space-3); box-sizing:border-box; }
.panel h2 { font-size:var(--text-sm); margin:0 0 var(--space-2); display:flex; align-items:center; justify-content:space-between; gap:var(--space-2); }
.panel-actions { display:flex; justify-content:flex-end; gap:var(--space-2); margin-top:var(--space-2); flex-wrap:wrap; }
#menu { align-self:center; max-width:min(320px, 100%); }
#menu kbd { flex:none; padding:0 var(--space-1); border:thin solid var(--line); border-radius:var(--radius-sm); color:var(--muted); font-family:var(--font-mono); font-size:var(--text-xs); }
#show { position:fixed; right:var(--space-3); bottom:calc(var(--space-3) + env(safe-area-inset-bottom)); z-index:var(--z-sticky); border-radius:var(--radius-full); box-shadow:var(--shadow-lg); padding-inline:var(--space-3); }

/* Inline comment card for the selected annotation */
#comment-card { width:min(480px, 100%); padding:var(--space-2) var(--space-3); display:flex; flex-direction:column; gap:var(--space-2); max-height:calc(100dvh - 88px); overflow:auto; }
.comment-head { display:flex; align-items:center; gap:var(--space-1); min-width:0; }
#comment-tabs { display:flex; align-items:center; gap:var(--space-1); flex-shrink:0; overflow-x:auto; max-width:42%; scrollbar-width:none; }
#comment-tabs::-webkit-scrollbar { display:none; }
.ann-chip { display:inline-flex; align-items:center; justify-content:center; gap:4px; min-inline-size:40px; block-size:40px; padding:0 var(--space-2); border:thin solid var(--line); border-radius:var(--radius-full); background:var(--surface-2); color:var(--ink); font:var(--weight-semibold) var(--text-xs)/1 var(--font-sans); cursor:pointer; flex-shrink:0; }
.ann-chip[aria-selected="true"] { background:var(--annotate); border-color:var(--annotate); color:var(--annotate-halo); }
.ann-chip-dot { inline-size:5px; block-size:5px; border-radius:var(--radius-full); background:currentColor; opacity:0.8; }
#comment-target { flex:1; min-width:0; font-size:var(--text-xs); color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.comment-head-actions { display:flex; align-items:center; gap:2px; flex-shrink:0; }
.comment-head-actions .btn { min-inline-size:44px; min-block-size:44px; padding:0; border-radius:var(--radius-full); }
#dock[data-edge="top"] #comment-edge svg { transform:rotate(180deg); }
#dock[data-edge="top"] #comment-hide svg { transform:rotate(180deg); }
#comment-row { display:flex; align-items:flex-end; gap:var(--space-2); }
/* 16px prevents iOS Safari from zooming on focus. */
#comment-text, #draft-text { width:100%; box-sizing:border-box; resize:none; font-size:16px; line-height:1.4; }
#comment-text { flex:1; min-width:0; min-height:2.8em; max-height:7em; }
#comment-details { margin:0; }
#comment-details summary { color:var(--muted); font-size:var(--text-xs); cursor:pointer; }
#comment-context, #draft-context { margin:var(--space-1) 0 0; padding:var(--space-2); background:var(--surface-2); border-radius:var(--radius-md); font-family:var(--font-mono); font-size:var(--text-xs); white-space:pre-wrap; overflow-wrap:anywhere; color:var(--muted); }
#comment-status, #voice-status, #note-status { font-size:var(--text-xs); margin:0; }
#comment-status:empty, #voice-status:empty, #note-status:empty { display:none; }
#comment-status[data-tone="danger"], #note-status[data-tone="danger"] { color:var(--danger); }

/* Hold-to-talk / tap-to-talk mic button */
#mic, #draft-mic { flex:none; inline-size:var(--space-7); block-size:var(--space-7); padding:0; border-radius:var(--radius-full); touch-action:none; user-select:none; -webkit-user-select:none; -webkit-touch-callout:none; }
#mic[aria-pressed="true"], #draft-mic[aria-pressed="true"] { background:var(--accent); border-color:var(--accent); color:var(--accent-contrast); }

/* Console error / generic note draft panel */
#dock:has(#draft:not([hidden])) nav, #dock:has(#draft:not([hidden])) #menu { display:none; }
#draft { display:flex; flex-direction:column; max-height:70dvh; overflow:hidden; padding:0; }
#draft-body { min-height:0; overflow:auto; padding:var(--space-3); display:flex; flex-direction:column; gap:var(--space-2); }
#draft .panel-actions { flex-shrink:0; margin:0; padding:var(--space-2) var(--space-3); border-top:thin solid var(--line); }
#draft-row { display:flex; align-items:flex-start; gap:var(--space-2); }
#draft-row #draft-text { flex:1; min-width:0; min-height:4.5em; resize:vertical; }
#draft summary { color:var(--muted); font-size:var(--text-xs); cursor:pointer; }
#draft-hint { font-size:var(--text-xs); margin:0; }

/* Compare panel */
#compare-stage { display:grid; justify-content:center; background:var(--surface-2); border-radius:var(--radius-md); overflow:hidden; }
#compare-stage img { grid-area:1 / 1; display:block; max-height:32vh; max-width:100%; }
#compare-slider { grid-area:2 / 1; width:100%; margin:var(--space-2) 0; accent-color:var(--accent); }
#compare-hint { font-size:var(--text-xs); margin:var(--space-1) 0 0; }
#compare-draw { margin-top:var(--space-2); }
#compare[data-drawing] #compare-stage img { max-height:min(60vh, 560px); }
#compare[data-drawing] #compare-slider, #compare[data-drawing] #compare-hint, #compare[data-drawing] #compare-draw { display:none; }

/* Console panel */
#entries { list-style:none; margin:0; padding:0; font-family:var(--font-mono); font-size:var(--text-xs); }
#entries li { display:flex; gap:var(--space-2); align-items:baseline; padding:var(--space-1) 0; border-top:thin solid var(--line); overflow-wrap:anywhere; }

/* Scenarios */
#scn { display:flex; align-items:center; gap:var(--space-1); min-width:0; padding-inline:var(--space-2); text-align:start; }
#scn[data-active] { background:color-mix(in srgb, var(--accent) 14%, var(--surface)); }
.scn-text { display:flex; flex-direction:column; min-width:0; }
#scn-title { font-weight:var(--weight-semibold); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:14em; }
#scn-sub { font-size:var(--text-xs); font-weight:var(--weight-normal); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:18em; }
#scn svg { flex:none; }
#dock:not([data-edge="top"]) #scn svg { transform:rotate(180deg); }
.scn-group { margin:var(--space-3) 0 var(--space-1); font-size:var(--text-xs); font-weight:var(--weight-semibold); color:var(--muted); }
.scn-group:first-of-type { margin-top:0; }
.scn-list { list-style:none; margin:0; padding:0; display:grid; grid-template-columns:repeat(auto-fill, minmax(200px, 1fr)); gap:var(--space-2); }
.scn-row { display:flex; align-items:flex-start; gap:var(--space-2); width:100%; height:100%; min-block-size:var(--space-7); box-sizing:border-box; padding:var(--space-2) var(--space-3); border:thin solid var(--line); border-radius:var(--radius-md); background:var(--surface); color:var(--ink); font:inherit; text-align:start; cursor:pointer; }
.scn-row:hover { background:var(--surface-2); }
.scn-row:focus-visible { outline:2px solid var(--focus-ring); outline-offset:1px; }
.scn-row[aria-current="true"] { border-color:var(--accent); box-shadow:0 0 0 1px var(--accent); }
.scn-row-text { flex:1; min-width:0; display:flex; flex-direction:column; gap:2px; }
.scn-row-name { font-size:var(--text-sm); font-weight:var(--weight-semibold); overflow-wrap:anywhere; }
.scn-row-sub { font-size:var(--text-xs); color:var(--muted); overflow-wrap:anywhere; }
.scn-row .badge { flex:none; }
#scn-fail-text { font-size:var(--text-sm); margin:0; overflow-wrap:anywhere; }

/* Annotation overlay canvas */
#ink { position:fixed; z-index:var(--z-sticky); touch-action:none; cursor:crosshair; user-select:none; -webkit-user-select:none; -webkit-touch-callout:none; }
#ink svg { display:block; width:100%; height:100%; pointer-events:none; }
#ink.frozen { pointer-events:none; cursor:default; }
#ink .halo { fill:none; stroke:var(--annotate-halo); stroke-width:7; stroke-linecap:round; stroke-linejoin:round; }
#ink .mark { fill:none; stroke:var(--annotate); stroke-width:3.5; stroke-linecap:round; stroke-linejoin:round; }
#ink .box-fill { fill:color-mix(in srgb, var(--annotate) 8%, transparent); stroke:none; }
#ink .box-fill.selected { fill:color-mix(in srgb, var(--annotate) 15%, transparent); }
#ink .dimmed { opacity:0.6; }
#ink .pip { fill:var(--annotate); stroke:var(--annotate-halo); stroke-width:2.5; }
#ink .pip.selected { stroke-width:3; }
#ink .pip-text { fill:var(--annotate-halo); font:var(--weight-semibold) 12px/1 var(--font-sans); text-anchor:middle; dominant-baseline:central; }

/* Responsive narrow adjustments */
.label-narrow { display:none; }
@media (max-width: 699px) {
  .wide-only { display:none; }
  .label-wide { display:none; }
  .label-narrow { display:inline; }
  #title, #scn-title { max-width:9em; }
  #scn-sub { max-width:12em; }
  #draw-bar { padding:2px; gap:2px; }
  .tool-group { padding:1px; gap:1px; }
  #draw-send { padding-inline:var(--space-2); }
}

/* "Made with Bivy": a quiet strip under a shared app, never over it. */
#made-with { order:2; flex-shrink:0; display:flex; align-items:center; justify-content:center; gap:var(--space-1); min-height:var(--space-6); padding:0 var(--space-3) env(safe-area-inset-bottom); box-sizing:border-box; background:var(--surface); border-top:thin solid var(--line); color:var(--muted); font-size:var(--text-xs); text-decoration:none; }
#made-with:hover, #made-with:focus-visible { color:var(--ink); }
[hidden] { display:none !important; }
</style></head><body>
<div class="banner" data-tone="warn" id="down" hidden><span class="banner-text" id="down-text" role="status"></span><span class="banner-actions"><button class="btn sm" id="ask" hidden>Ask agent to fix</button></span></div>
<p id="status" role="status">Opening app…</p>
<div id="stage" data-lens="full"><iframe id="app" title="App preview" hidden sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups" referrerpolicy="no-referrer"></iframe></div>
<a id="made-with" href="https://bivy.sh/?ref=preview" target="_blank" rel="noopener" hidden>Made with <strong>Bivy</strong><span aria-hidden="true">↗</span><span class="sr-only"> (opens in a new tab)</span></a>
<div id="ink" hidden aria-hidden="true"><svg id="ink-marks"></svg></div>
<div id="dock">
  <div id="dock-pop">
  <section class="panel" id="console" hidden aria-labelledby="console-title">
    <h2><span id="console-title">Console</span><button class="btn sm ghost" id="clear">Clear</button></h2>
    <p class="muted" id="console-empty">No errors or warnings since this page loaded, from the page or its server.</p>
    <ul id="entries"></ul>
    <div class="panel-actions"><button class="btn sm" id="send-errors" disabled>Send to agent…</button></div>
  </section>
  <section class="panel" id="compare" hidden aria-labelledby="compare-title">
    <h2 id="compare-title">Before and after the agent’s last change</h2>
    <div id="compare-stage"><img id="compare-after" alt="After the agent’s last change"><img id="compare-before" alt="Before the agent’s last change"><input type="range" id="compare-slider" min="0" max="100" value="50" aria-label="Show more of before or after"></div>
    <p class="muted" id="compare-hint">Left of the handle: before. Right: now. Screenshots at phone width.</p>
    <button class="btn sm" id="compare-draw" type="button" hidden>Annotate “now”</button>
  </section>
  <section class="panel" id="scenarios" hidden aria-labelledby="scenarios-title">
    <h2><span id="scenarios-title">Scenarios</span><button class="btn sm ghost" id="scenarios-close" type="button" aria-label="Close scenarios">✕</button></h2>
    <div id="scenarios-body"></div>
  </section>
  <section class="panel" id="scn-fail" hidden aria-labelledby="scn-fail-title" role="alertdialog">
    <h2 id="scn-fail-title">Couldn’t finish the scenario</h2>
    <p id="scn-fail-text"></p>
    <div class="panel-actions"><button class="btn sm ghost" id="scn-stay" type="button">Stay here</button><button class="btn sm primary" id="scn-fix" type="button">Ask agent to fix</button></div>
  </section>
  <section class="panel" id="draft" hidden aria-labelledby="draft-title">
    <div id="draft-body">
      <h2 id="draft-title">Note for the agent</h2>
      <div id="draft-row">
        <textarea class="field" id="draft-text" aria-label="Note" placeholder="Add a note…"></textarea>
        <button class="btn" id="draft-mic" type="button" hidden aria-pressed="false" aria-label="Speak" title="Hold to speak, or tap to start and stop"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15.5a3 3 0 003-3V6a3 3 0 10-6 0v6.5a3 3 0 003 3z"/><path d="M6 11.5v1a6 6 0 0012 0v-1M12 18.5V21M9 21h6"/></svg></button>
      </div>
      <p class="muted" id="note-status" role="status"></p>
      <p class="muted" id="draft-hint">Review in chat before sending.</p>
      <details id="draft-details"><summary>Preview context</summary><pre id="draft-context"></pre></details>
    </div>
    <div class="panel-actions"><button class="btn sm ghost" id="draft-cancel" type="button">Cancel</button><button class="btn sm primary" id="draft-add" type="button">Add to chat</button></div>
  </section>

  <section class="panel" id="comment-card" hidden aria-label="Annotation comment">
    <div class="comment-head">
      <div id="comment-tabs" role="tablist" aria-label="Annotations"></div>
      <span id="comment-target"></span>
      <div class="comment-head-actions">
        <button class="btn sm ghost" id="comment-edge" type="button" aria-label="Move toolbar to top" title="Move toolbar to top"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button>
        <button class="btn sm ghost" id="comment-delete" type="button" aria-label="Delete annotation" title="Delete this annotation"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4a1 1 0 011-1h4a1 1 0 011 1v3"/></svg></button>
        <button class="btn sm ghost" id="comment-hide" type="button" aria-label="Hide comment" title="Hide comment box"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>
      </div>
    </div>
    <div id="comment-row">
      <textarea class="field" id="comment-text" rows="2" aria-label="Comment on annotation" placeholder="Add a comment…"></textarea>
      <button class="btn" id="mic" type="button" hidden aria-pressed="false" aria-label="Speak" title="Hold to speak, or tap to start and stop"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15.5a3 3 0 003-3V6a3 3 0 10-6 0v6.5a3 3 0 003 3z"/><path d="M6 11.5v1a6 6 0 0012 0v-1M12 18.5V21M9 21h6"/></svg></button>
    </div>
    <p class="muted" id="voice-status" role="status"></p>
    <p class="muted" id="comment-status" role="status"></p>
    <details id="comment-details"><summary>Details</summary><pre id="comment-context"></pre></details>
  </section>

  <p id="draw-hint" role="status" hidden>Drag a box or tap an element</p>

  <div class="menu" id="menu" role="menu" aria-label="Preview options" hidden>
    <button class="menu-item" role="menuitem" id="mark" type="button" aria-keyshortcuts="a c" disabled><span class="menu-item-label">Annotate</span><kbd>A</kbd></button>
    <button class="menu-item" role="menuitemcheckbox" id="errors" type="button" aria-checked="false" disabled><span class="menu-item-label">Console</span></button>
    <button class="menu-item" role="menuitemcheckbox" id="compare-btn" type="button" aria-checked="false" hidden><span class="menu-item-label">Compare with before</span></button>
    <div class="menu-heading wide-only">Width</div>
    <button class="menu-item wide-only" role="menuitemradio" data-lens="full" type="button" aria-checked="true"><span class="menu-item-label">Full</span></button>
    <button class="menu-item wide-only" role="menuitemradio" data-lens="tablet" type="button" aria-checked="false"><span class="menu-item-label">Tablet</span></button>
    <button class="menu-item wide-only" role="menuitemradio" data-lens="phone" type="button" aria-checked="false"><span class="menu-item-label">Phone</span></button>
    <button class="menu-item separated" role="menuitem" id="reload" type="button" disabled><span class="menu-item-label">Reload</span></button>
    <button class="menu-item" role="menuitem" id="edge" type="button"><span class="menu-item-label">Move to top</span></button>
    <button class="menu-item" role="menuitem" id="hide" type="button"><span class="menu-item-label">Hide controls</span></button>
  </div>
  </div>

  <div id="draw-bar" role="toolbar" aria-label="Annotation tools" tabindex="-1" hidden>
    <div class="tool-group" role="radiogroup" aria-label="Drawing tool">
      <button class="tool-btn" id="tool-box" type="button" role="radio" data-tool="box" aria-checked="true" aria-label="Box" title="Box (1)"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="14" rx="2"/></svg></button>
      <button class="tool-btn" id="tool-line" type="button" role="radio" data-tool="line" aria-checked="false" aria-label="Line" title="Line (2)"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 19L19 5"/><circle cx="5" cy="19" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="5" r="1.5" fill="currentColor" stroke="none"/></svg></button>
      <button class="tool-btn" id="tool-pen" type="button" role="radio" data-tool="pen" aria-checked="false" aria-label="Freehand" title="Freehand (3)"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 17c3-6 5-10 8-10s2 8 5 8c1.5 0 2.5-1.5 3-3"/></svg></button>
    </div>
    <span class="bar-sep" aria-hidden="true"></span>
    <button class="btn sm ghost" id="draw-undo" type="button" aria-label="Undo" title="Undo" disabled><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M20 20v-7a4 4 0 00-4-4H4"/></svg></button>
    <button class="btn sm ghost" id="draw-cancel" type="button" aria-label="Cancel annotations" title="Cancel (Esc)"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
    <button class="btn sm primary" id="draw-send" type="button" disabled><span id="draw-send-label">Add to chat</span></button>
  </div>

  <nav aria-label="Bivy preview controls">
    <button class="btn sm ghost" id="back" aria-label="Back to chat">‹ <span class="label-wide">Chat</span></button>
    <span id="name"><span id="title">App preview</span><span id="stamp" class="muted" role="status"></span></span>
    <button class="btn sm ghost" id="scn" type="button" hidden aria-haspopup="dialog" aria-expanded="false" aria-controls="scenarios"><span class="scn-text"><span id="scn-title"></span><span id="scn-sub" class="muted" aria-live="polite"></span></span><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>
    <button class="btn sm ghost" id="scn-reset" type="button" hidden aria-label="Reset scenario" title="Start this scenario over"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg></button>
    <button class="btn sm ghost" id="annotate" type="button" aria-keyshortcuts="a c" title="Annotate (A)" disabled><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="2"/><path d="M13 19l7-7-2.5-2.5-7 7V19H13z"/></svg><span>Annotate</span></button>
    <button class="btn sm" id="error-pill" type="button" hidden aria-label="Console errors"><span id="error-count"></span></button>
    <button class="btn sm primary" id="update" type="button" hidden><span class="label-wide">Show new version</span><span class="label-narrow">New</span></button>
    <button class="btn sm ghost" id="more" type="button" aria-haspopup="menu" aria-expanded="false" aria-label="Preview options"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>
  </nav>
</div>
<button class="btn sm" id="show" hidden aria-label="Show Bivy controls">Bivy</button>
<script nonce="${nonce}">
const $=id=>document.getElementById(id);
const frame=$('app'),status=$('status'),back=$('back'),reload=$('reload'),stage=$('stage');
// "#ticket~page": a review card opens the preview on the page it shows.
// "#ticket~page~scenario": a review card's "Try it" opens the preview in a scenario.
const [ticket,startPage='',startAt='']=location.hash.slice(1).split('~');history.replaceState(null,'',location.pathname);
let pendingScenario=/^[a-z0-9][a-z0-9-]{0,63}$/.test(startAt)?startAt:'';
let metadata,currentPath='/';
// Peek: framed by a Bivy client, which owns closing and the composer.
const embedded=parent!==window;
if(embedded)document.body.classList.add('embedded');
// The framing client's own origin: a packaged app's differs from returnTo's.
const toBivy=m=>parent.postMessage(Object.assign({source:'bivy-preview'},m),location.ancestorOrigins?.[0]||new URL(metadata.returnTo).origin);
const storageKey='bivy-preview';
const safePath=p=>typeof p==='string'&&p.startsWith('/')&&!p.startsWith('//')&&p.length<=2048?p:'/';
const setStamp=text=>{$('stamp').textContent=text;$('name').toggleAttribute('data-status',Boolean(text));renderScenarioPill();};
const reviewerTools=ready=>{if(metadata?.reviewer)for(const id of ['mark','annotate','errors'])$(id).disabled=!ready;};
const open=(path,message)=>{status.hidden=false;status.textContent=message;resetConsole();reviewerTools(false);frame.src=metadata.origin+safePath(path);};

function show(data,launch){
  metadata=data;
  if(data.reviewer){
    drawOk=data.inspect!==false;back.hidden=true;
    $('draft-title').textContent='Note for the app’s owner';
    $('draft-text').maxLength=1000;
    $('comment-text').maxLength=1000;
    $('send-errors').textContent='Leave a note…';
  }
  $('dock').hidden=data.controls===false;
  $('made-with').hidden=!data.badge;
  document.body.classList.toggle('badged',Boolean(data.badge));
  $('title').textContent=data.name;
  $('title').title=data.name;
  document.title='Bivy · '+data.name;
  back.title=data.returnTo?'Return to '+new URL(data.returnTo).host:'Close preview';
  frame.title=data.name;
  frame.hidden=false;
  $('errors').hidden=data.inspect===false;
  if(data.inspect===false)frame.allow='clipboard-read; clipboard-write';
  frame.src=data.origin+(launch?'/__bivy/open#'+(embedded?'e:':'')+launch+(startPage?'~'+startPage:''):'/');
  back.hidden=Boolean(data.reviewer)||(embedded&&Boolean(data.returnTo));
  for(const b of [reload,$('errors'),markBtn,annotateBtn])b.disabled=false;
  reviewerTools(false);
  status.textContent='Loading app…';
  frame.onload=()=>{
    loads++;
    if(runner&&!runner.desktop)sendSteps();else status.hidden=true;
    if(metadata.inspect===false&&!scenariosLoaded)void loadScenarios();
    void loadCompare();
    if(restore){const at=restore;restore=null;frame.contentWindow?.postMessage(Object.assign({type:'bivy:restore'},at),metadata.origin);}
    if(!watching){watching=true;latest=-1;shown=null;watch();}else if(wake)wake();
    if(!serverPolling)void pollServer();
  };
  if(embedded&&data.returnTo)toBivy({type:'hello'});
  try{sessionStorage.setItem(storageKey,JSON.stringify(data));}catch{}
}

// Live revision polling: offer the new version without unexpectedly reloading under the user.
let shown=null,latest=null,watching=false,retry=0,wake=null,restore=null,newPath='/';
async function watch(){
  wake=null;
  try{
    const r=await fetch(metadata.origin+'/__bivy/revision?after='+latest,{credentials:'include',cache:'no-store'});
    if(!r.ok)throw Error();
    const d=await r.json();
    if(latest!==null&&latest!==-1&&d.revision!==latest)void loadScenarios();
    latest=d.revision;newPath=safePath(d.path);
    if(shown===null)shown=latest;
    waiting(latest!==shown);
    retry=0;setTimeout(watch,0);
  }catch{retry=Math.min(30000,(retry||1000)*2);const t=setTimeout(watch,retry);wake=()=>{clearTimeout(t);watch();};}
}
function waiting(on){
  if($('update').hidden===!on)return;
  $('update').hidden=!on;
  setStamp(on?'New version ready':'');
}
function pageState(){
  if(metadata.inspect===false)return Promise.resolve(null);
  return new Promise(resolve=>{
    const done=d=>{clearTimeout(timer);if(stateWaiter===done)stateWaiter=null;resolve(d||null);};
    const timer=setTimeout(()=>done(null),500);
    stateWaiter=done;
    frame.contentWindow?.postMessage({type:'bivy:draw'},metadata.origin);
  });
}
let stateWaiter=null;
function pageSnapshot(){
  if(metadata.inspect===false)return Promise.resolve(null);
  return new Promise(resolve=>{
    const done=html=>{clearTimeout(timer);if(snapshotWaiter===done)snapshotWaiter=null;resolve(typeof html==='string'?html:null);};
    const timer=setTimeout(()=>done(null),2000);
    snapshotWaiter=done;
    frame.contentWindow?.postMessage({type:'bivy:snapshot'},metadata.origin);
  });
}
let snapshotWaiter=null;
async function takeUpdate(){
  const at=await pageState();
  restore=at&&{scroll:at.scroll,elementScrolls:at.elementScrolls};
  shown=latest;waiting(false);
  open(currentPath!=='/'?currentPath:newPath,'Updating…');
  for(const ms of [5000,15000])setTimeout(()=>void loadCompare(),ms);
}

function toChat(text){
  if(embedded)return toBivy({type:'draft',text});
  const to=new URL(metadata.returnTo),session=to.pathname.split('/').pop();
  location.assign(to.origin+'/share?session='+encodeURIComponent(session)+'&text='+encodeURIComponent(text));
}

// Voice dictation (owned by the framing Bivy client; works in both annotation comments and console drafts).
const mic=$('mic'),draftMic=$('draft-mic'),voiceStatus=$('voice-status');
let voice=false,listening=false,heldAt=0,voiceTarget='comment';
const activeMic=()=>voiceTarget==='draft'?draftMic:mic;
const activeBox=()=>voiceTarget==='draft'?$('draft-text'):$('comment-text');
const activeVoiceStatus=()=>voiceTarget==='draft'?$('note-status'):voiceStatus;
const sayVoice=text=>{activeVoiceStatus().textContent=text;};
function setListening(on){
  listening=on;
  for(const b of [mic,draftMic]){
    const mine=on&&b===activeMic();
    b.setAttribute('aria-pressed',String(mine));
    b.setAttribute('aria-label',mine?'Stop and add what you said':'Speak');
  }
}
function startListening(target){
  if(!voice||listening)return;
  voiceTarget=target;
  setListening(true);
  sayVoice('Listening… let go, or tap the mic again, to add what you said.');
  toBivy({type:'listen',state:'start'});
}
function stopListening(){if(!listening)return;sayVoice('Turning speech into text…');toBivy({type:'listen',state:'stop'});}
function cancelListening(){if(listening)toBivy({type:'listen',state:'cancel'});setListening(false);voiceStatus.textContent='';if(!pendingNote)$('note-status').textContent='';}
function addSpoken(text){
  const box=activeBox(),said=String(text||'').trim().slice(0,4000);
  if(!said)return;
  box.value=box.value.trim()?box.value.trimEnd()+' '+said:said;
  box.dispatchEvent(new Event('input'));
  sayVoice('Added what you said.');
}
function wireMic(btn,target){
  btn.onpointerdown=e=>{
    e.preventDefault();
    if(listening){stopListening();heldAt=0;return;}
    heldAt=Date.now();try{btn.setPointerCapture(e.pointerId);}catch{}
    startListening(target);
  };
  btn.onpointerup=btn.onpointercancel=()=>{if(heldAt&&Date.now()-heldAt>400)stopListening();heldAt=0;};
  btn.onclick=e=>{if(e.detail===0){if(listening)stopListening();else startListening(target);}};
}
wireMic(mic,'comment');
wireMic(draftMic,'draft');

function fromBivy(d){
  if(d.type==='draw'){drawOk=d.available===true;$('compare-draw').hidden=!drawOk;}
  else if(d.type==='voice'){voice=d.available===true;mic.hidden=!voice;draftMic.hidden=!voice;if(!voice)cancelListening();}
  else if(d.type==='transcript'){setListening(false);if(typeof d.error==='string')sayVoice(d.error.slice(0,200));else addSpoken(d.text);}
  else if(d.type==='listening'&&d.on===false&&listening){setListening(false);if(activeVoiceStatus().textContent.startsWith('Listening'))sayVoice('');}
}

// Generic draft panel (used for sending Console errors to the agent/owner).
let pendingNote=null,noteSequence=0;
function openDraft(context){
  panels(null);
  $('draft-add').disabled=false;
  $('note-status').textContent='';
  $('note-status').removeAttribute('data-tone');
  $('draft-hint').textContent=metadata.reviewer?'Feedback only — no agent runs.':'Review in chat before sending.';
  $('draft-title').textContent=metadata.reviewer?'Note for the app’s owner':'Note for the agent';
  $('draft-add').textContent=metadata.reviewer?'Send note':metadata.returnTo?'Add to chat':'Copy';
  $('draft-context').textContent=context;
  $('draft-details').open=false;
  $('draft-text').value='';
  $('draft').hidden=false;
  $('draft-text').focus();
}
$('draft-cancel').onclick=()=>{cancelListening();$('draft').hidden=true;$('more').focus();};
$('draft-add').onclick=async()=>{
  cancelListening();
  const words=$('draft-text').value.trim();
  if(metadata.reviewer){
    if(!words){$('note-status').textContent='Write a note before sending.';$('note-status').dataset.tone='danger';$('draft-text').focus();return;}
    sendReviewerNote({note:words,context:$('draft-context').textContent,selector:'',text:'',path:currentPath,viewport:{width:frame.clientWidth,height:frame.clientHeight}},'draft');
    return;
  }
  const text=(words?words+'\\n\\n':'')+$('draft-context').textContent;
  if(metadata.returnTo){$('draft').hidden=true;return toChat(text);}
  try{await navigator.clipboard.writeText(text);$('draft-add').textContent='Copied';}catch{$('draft-text').select();}
};
$('draft-text').addEventListener('input',()=>{if(!pendingNote){$('note-status').textContent='';$('note-status').removeAttribute('data-tone');}});

function sendReviewerNote(payload,source){
  const id=++noteSequence;
  const setSending=on=>{
    if(source==='draft'){
      $('draft-add').disabled=on;$('draft-cancel').disabled=on;$('draft-text').disabled=on;
      $('draft-add').textContent=on?'Sending…':'Send note';
      if(on){$('note-status').textContent='Sending note…';$('note-status').removeAttribute('data-tone');}
    }else{
      $('draw-send').disabled=on;$('draw-cancel').disabled=on;$('comment-text').disabled=on;
      $('draw-send-label').textContent=on?'Sending…':sendLabel();
      if(on){$('comment-status').textContent='Sending feedback…';$('comment-status').removeAttribute('data-tone');}
    }
  };
  setSending(true);
  const timer=setTimeout(()=>finishNote({id,error:'No reply yet. Your feedback may have arrived; check the connection before retrying.'}),60000);
  pendingNote={id,timer,source,setSending};
  frame.contentWindow?.postMessage({type:'bivy:note',id,note:payload},metadata.origin);
}
function finishNote(d){
  if(!pendingNote||d.id!==pendingNote.id)return;
  const {timer,source,setSending}=pendingNote;
  clearTimeout(timer);pendingNote=null;
  setSending(false);
  if(d.error){
    const el=source==='draft'?$('note-status'):$('comment-status');
    el.textContent=String(d.error).slice(0,200);
    el.dataset.tone='danger';
    if(source==='annotate'){$('comment-card').hidden=false;}
    return;
  }
  if(source==='draft')$('draft').hidden=true;
  else endDraw();
  setStamp(d.screenshot?'Feedback and picture sent':'Feedback sent');
  status.hidden=false;status.textContent=(d.screenshot?'Feedback and approximate picture sent.':'Feedback sent without a picture.')+' The app’s owner will see it.';
  $('annotate').focus();
}

// Scenarios
let scenarios=[],activeScenario=null,runner=null,runSeq=0,loads=0,scenariosLoaded=false;
const scnBtn=$('scn'),scnReset=$('scn-reset');
async function loadScenarios(){
  if(!metadata||metadata.controls===false)return;
  try{
    const r=await fetch(metadata.origin+'/__bivy/scenarios',{credentials:'include',cache:'no-store'});if(!r.ok)return;
    const d=await r.json();
    scenarios=(Array.isArray(d.scenarios)?d.scenarios:[]).slice(0,100);
    if(!runner)activeScenario=d.active&&typeof d.active.id==='string'?d.active:null;
    scenariosLoaded=true;
    renderScenarioPill();
    if(!$('scenarios').hidden)renderScenarioList();
    if(pendingScenario){const id=pendingScenario;pendingScenario='';void enterScenario(id);}
  }catch{}
}
function renderScenarioPill(){
  if(!metadata)return;
  const on=scenarios.length>0||Boolean(activeScenario);
  scnBtn.hidden=!on;$('name').hidden=on;scnReset.hidden=!activeScenario||Boolean(runner);
  if(!on)return;
  const sim=activeScenario?.simulated;
  $('scn-title').textContent=activeScenario?activeScenario.name:metadata.name;
  $('scn-sub').textContent=runner?'Opening…':activeScenario?(sim?'Simulated: '+sim:metadata.name):$('stamp').textContent||(scenarios.length===1?'1 scenario':scenarios.length+' scenarios');
  scnBtn.toggleAttribute('data-active',Boolean(activeScenario));
  scnBtn.setAttribute('aria-label',(activeScenario?'Scenario: '+activeScenario.name+(sim?', simulated':'')+'. ':'')+'Choose a scenario');
  scnReset.setAttribute('aria-label','Reset '+(activeScenario?.name||'scenario'));
}
function scenarioRow(s){
  const b=document.createElement('button');b.type='button';b.className='scn-row';
  const current=(activeScenario?.id||'')===s.id;
  if(current)b.setAttribute('aria-current','true');
  const text=document.createElement('span');text.className='scn-row-text';
  const name=document.createElement('span');name.className='scn-row-name';name.textContent=s.name;
  text.append(name);
  const lines=s.error?[s.error]:[s.description,s.details??[s.open,s.simulated?'simulates '+s.simulated:'',s.steps?s.steps+' step'+(s.steps===1?'':'s'):'',s.fresh?'as a new visitor':''].filter(Boolean).join(' · ')];
  for(const line of lines.filter(Boolean)){const sub=document.createElement('span');sub.className='scn-row-sub';sub.textContent=String(line).slice(0,300);text.append(sub);}
  b.append(text);
  if(s.error||s.isNew){const tag=document.createElement('span');tag.className='badge';tag.dataset.tone=s.error?'warn':'accent';tag.textContent=s.error?'Needs a fix':'New';b.append(tag);}
  if(s.error&&(!metadata.returnTo||metadata.reviewer))b.disabled=true;
  b.onclick=()=>{if(s.error)return toChat(fixRequest(s.name,s.id,s.error));void enterScenario(s.id);};
  return b;
}
function renderScenarioList(){
  const body=$('scenarios-body'),fresh=scenarios.filter(s=>s.isNew&&!s.error);
  const group=(label,rows)=>{
    const h=document.createElement('h3');h.className='scn-group';h.textContent=label;
    const ul=document.createElement('ul');ul.className='scn-list';
    for(const row of rows){const li=document.createElement('li');li.append(scenarioRow(row));ul.append(li);}
    return [h,ul];
  };
  const mine={id:'',name:'Your data',details:'The app as it is, no scenario'};
  body.replaceChildren(...(fresh.length?group('New in this session',fresh):[]),...group(fresh.length?'All':'Start from',[mine,...scenarios.filter(s=>!fresh.includes(s))]));
}
scnBtn.onclick=()=>{
  if(!$('scenarios').hidden)return panels(null);
  panels('scenarios');renderScenarioList();void loadScenarios();
  ($('scenarios-body').querySelector('[aria-current="true"]')||$('scenarios-body').querySelector('.scn-row:not(:disabled)'))?.focus();
};
$('scenarios-close').onclick=()=>{panels(null);scnBtn.focus();};
scnReset.onclick=()=>{if(activeScenario)void enterScenario(activeScenario.id);};
const fixRequest=(name,id,problem)=>'The scenario “'+name+'” (.bivy/scenarios/'+id+'.json) for the app preview "'+metadata.name+'" doesn’t work: '+problem+'\\n\\nPlease fix the scenario, or the app if that’s what broke, and tell me when it opens cleanly.';
async function enterScenario(id){
  panels(null);
  const run=++runSeq;
  if(runner)clearTimeout(runner.timer);
  runner=null;
  if(metadata.inspect===false)return enterDesktopScenario(id,run);
  let d={};
  try{
    const r=await fetch(metadata.origin+'/__bivy/scenario',{method:'POST',credentials:'include',cache:'no-store',headers:{'content-type':'text/plain'},body:id});
    d=await r.json().catch(()=>({}));
    if(!r.ok)throw Error(typeof d.error==='string'?d.error.slice(0,300):'The preview didn’t answer.');
  }catch(error){if(run===runSeq)failScenario({id,name:scenarios.find(s=>s.id===id)?.name||id},error.message||'The preview didn’t answer.');return;}
  if(run!==runSeq)return;
  const plan=d.plan;
  if(!plan){activeScenario=null;renderScenarioPill();open(currentPath,'Reloading app…');return;}
  activeScenario={id:plan.id,name:plan.name,...(plan.simulated?{simulated:plan.simulated}:{})};
  runner={run,plan,stage:0,step:0,timer:0};
  if(plan.fresh)frame.contentWindow?.postMessage({type:'bivy:forget'},metadata.origin);
  renderScenarioPill();
  setTimeout(()=>{if(runner?.run===run)goStage();},plan.fresh?200:0);
}
async function enterDesktopScenario(id,run){
  const name=id?scenarios.find(s=>s.id===id)?.name||id:'';
  runner={run,desktop:true,timer:0,plan:{id,name}};renderScenarioPill();
  let d={};
  try{
    const r=await fetch(metadata.origin+'/__bivy/scenario',{method:'POST',credentials:'include',cache:'no-store',headers:{'content-type':'text/plain'},body:id});
    d=await r.json().catch(()=>({}));
    if(!r.ok)throw Error(typeof d.error==='string'?d.error.slice(0,300):'The app didn’t answer.');
  }catch(error){if(run===runSeq){runner=null;failScenario({id,name},error.message||'The app didn’t answer.');}return;}
  if(run!==runSeq)return;
  activeScenario=d.plan?{id:d.plan.id,name:d.plan.name,...(d.plan.simulated?{simulated:d.plan.simulated}:{})}:null;
  if(typeof d.error==='string')failScenario(d.plan,d.error.slice(0,400));else finishScenario();
}
function goStage(){
  const st=runner.plan.stages[runner.stage];
  if(!st)return finishScenario();
  runner.step=0;
  if(st.open){shown=latest;waiting(false);open(st.open,'Opening '+runner.plan.name+'…');watchdog();}
  else sendSteps();
}
function sendSteps(){
  const st=runner.plan.stages[runner.stage];
  if(!st)return finishScenario();
  if(runner.step>=st.steps.length){runner.stage++;return goStage();}
  frame.contentWindow?.postMessage({type:'bivy:steps',run:runner.run,load:loads,steps:st.steps,from:runner.step},metadata.origin);
  watchdog();
}
function watchdog(){
  const at=runner;clearTimeout(at.timer);
  at.timer=setTimeout(()=>{if(runner===at)failScenario(at.plan,'The page stopped answering at step '+(at.step+1)+' of “'+at.plan.name+'”.');},12000);
}
const stepWords=s=>s?('click' in s?'click '+s.click:'fill' in s?'fill '+s.fill:'press' in s?'press '+s.press:'wait' in s?'wait for '+s.wait:'step'):'step';
function stepReport(d){
  if(d.type==='steps-done'){runner.stage++;return goStage();}
  const i=Number(d.i)||0;
  if(d.ok){runner.step=i+1;return watchdog();}
  const st=runner.plan.stages[runner.stage],before=runner.plan.stages.slice(0,runner.stage).reduce((n,x)=>n+x.steps.length,0);
  failScenario(runner.plan,'Step '+(before+i+1)+' ('+stepWords(st.steps[i])+'): '+String(d.error||'it failed').slice(0,300)+'.');
}
function finishScenario(){if(runner)clearTimeout(runner.timer);runner=null;status.hidden=true;renderScenarioPill();}
function failScenario(s,message){
  if(runner)clearTimeout(runner.timer);
  runner=null;status.hidden=true;renderScenarioPill();
  panels(null);
  $('scn-fail-title').textContent='Couldn’t finish “'+s.name+'”';
  $('scn-fail-text').textContent=message+(metadata.inspect===false?' The app is running with what ran so far.':' You’re on '+currentPath+' with what ran so far.');
  $('scn-fix').hidden=!metadata.returnTo||Boolean(metadata.reviewer);
  $('scn-fix').onclick=()=>{$('scn-fail').hidden=true;toChat(fixRequest(s.name,s.id,message));};
  $('scn-fail').hidden=false;
  ($('scn-fix').hidden?$('scn-stay'):$('scn-fix')).focus();
}
$('scn-stay').onclick=()=>{$('scn-fail').hidden=true;scnBtn.hidden?more.focus():scnBtn.focus();};

// Console
let entries=[];
function resetConsole(){entries=[];serverSince='page';renderConsole();}
let serverSince='page',serverPolling=false,serverRetry=0;
async function pollServer(){
  serverPolling=true;
  if(metadata&&!metadata.reviewer&&metadata.inspect!==false){
    try{
      const r=await fetch(metadata.origin+'/__bivy/server-errors?since='+serverSince,{credentials:'include',cache:'no-store'});
      serverRetry=r.ok?0:Math.min(30000,(serverRetry||1500)*2);
      if(r.ok){
        const d=await r.json();
        for(const line of (Array.isArray(d.lines)?d.lines:[]).slice(-20))entries.push({level:'error',source:'server',text:String(line.text).slice(0,500)});
        if(entries.length>50)entries.splice(0,entries.length-50);
        if(d.lines?.length)renderConsole();
        if(Number.isFinite(d.now))serverSince=String(d.now);
      }
    }catch{serverRetry=Math.min(30000,(serverRetry||1500)*2);}
  }
  setTimeout(()=>void pollServer(),serverRetry||(document.hidden?10000:3000));
}
function renderConsole(){
  const errors=entries.filter(e=>e.level==='error').length;
  const pill=$('error-pill'),count=$('error-count');
  pill.hidden=!errors;
  count.textContent=errors+' error'+(errors===1?'':'s');
  pill.setAttribute('aria-label',errors+' console error'+(errors===1?'':'s')+', open console');
  $('more').setAttribute('aria-label',errors?'Preview options, '+errors+' error'+(errors===1?'':'s'):'Preview options');
  $('console-empty').hidden=entries.length>0;$('send-errors').disabled=!entries.length;
  $('entries').replaceChildren(...entries.map(e=>{const li=document.createElement('li');const tag=document.createElement('span');tag.className='badge';tag.dataset.tone=e.level==='error'?'danger':'warn';tag.textContent=e.source==='server'?'server':e.level;const text=document.createElement('span');text.textContent=e.text;li.append(tag,text);return li;}));
}
$('error-pill').onclick=()=>panels($('console').hidden?'console':null);
$('errors').onclick=()=>panels($('console').hidden?'console':null);
$('clear').onclick=resetConsole;
$('send-errors').onclick=()=>openDraft('Console output in the app preview "'+metadata.name+'" (page '+currentPath+'):\\n'+entries.slice(-20).map(e=>'- '+(e.source==='server'?'server error':e.level)+': '+e.text).join('\\n'));

// Annotations: draw boxes, lines, or freehand marks directly over the app and
// attach comments to each one. No press-and-hold, no hidden mode transitions.
const markBtn=$('mark'),annotateBtn=$('annotate');
const ink=$('ink'),inkMarks=$('ink-marks'),SVG='http://www.w3.org/2000/svg';
const TOOL_HINTS={box:'Drag a box or tap an element',line:'Drag to draw a line',pen:'Draw freely on the page'};
let draw=null,drawOk=false,activeTool='box',nextAnn=1;
const pos=v=>({x:Number(v?.x)||0,y:Number(v?.y)||0});

function setTool(tool){
  if(!TOOL_HINTS[tool])return;
  activeTool=tool;
  for(const b of document.querySelectorAll('.tool-btn'))b.setAttribute('aria-checked',String(b.dataset.tool===tool));
  updateDrawUI();
}
for(const b of document.querySelectorAll('.tool-btn'))b.onclick=()=>setTool(b.dataset.tool);

const toggleAnnotate=()=>{if(draw)endDraw();else startDraw('frame');};
markBtn.onclick=toggleAnnotate;
annotateBtn.onclick=toggleAnnotate;

function applyState(current,d){
  current.scroll=pos(d.scroll);
  current.state={viewport:{width:Math.round(Number(d.viewport?.width))||current.state.viewport.width,height:Math.round(Number(d.viewport?.height))||current.state.viewport.height},dpr:Number(d.dpr)||devicePixelRatio,theme:d.theme==='dark'?'dark':'light',path:safePath(d.path),elementScrolls:d.elementScrolls,signals:Object.fromEntries(Object.entries(d.signals||{}).map(([k,v])=>[k,v===true]))};
}

function startDraw(target){
  endDraw();
  if(target==='frame')panels(null);
  if(target==='compare'){$('compare-slider').value='0';split();$('compare').dataset.drawing='';}
  $('draw-bar').hidden=false;
  document.querySelector('nav').hidden=true;
  const r=placeInk(target);
  draw={target,rect:r,scroll:{x:0,y:0},items:[],selectedId:null,collapsed:false,current:null,pointers:new Map(),pan:null,
    state:{viewport:{width:Math.round(r.width),height:Math.round(r.height)},dpr:devicePixelRatio,path:currentPath,signals:{}}};
  ink.style.zIndex=target==='compare'?'calc(var(--z-sticky) + 2)':'';
  ink.classList.remove('frozen');ink.toggleAttribute('hidden',false);
  if(target==='frame'&&metadata.inspect!==false){
    const current=draw;
    current.state.signals={unknown:true};
    current.waiting=d=>{current.waiting=null;applyState(current,d);renderInk();};
    frame.contentWindow?.postMessage({type:'bivy:draw'},metadata.origin);
  }
  setTool(activeTool);
  $('draw-bar').focus();
  updateDrawUI();renderInk();
}

function placeInk(target){
  const r=(target==='compare'?$('compare-after'):frame).getBoundingClientRect();
  const limit=target==='compare'?$('compare').getBoundingClientRect().bottom:Infinity;
  const height=Math.max(0,Math.min(r.height,limit-r.top));
  Object.assign(ink.style,{left:r.left+'px',top:r.top+'px',width:r.width+'px',height:height+'px'});
  inkMarks.setAttribute('viewBox','0 0 '+r.width+' '+r.height);
  return {left:r.left,top:r.top,width:r.width,height:r.height};
}
addEventListener('resize',()=>{if(draw){draw.rect=placeInk(draw.target);updateDrawUI(false);renderInk();}});

function endDraw(){
  if(!draw)return;
  cancelListening();
  delete $('compare').dataset.drawing;
  draw=null;
  ink.toggleAttribute('hidden',true);inkMarks.replaceChildren();
  $('comment-card').hidden=true;$('draw-hint').hidden=true;$('draw-bar').hidden=true;
  $('comment-status').textContent='';$('comment-status').removeAttribute('data-tone');
  document.querySelector('nav').hidden=false;
}

const onScreen=([x,y])=>draw&&draw.target==='frame'?[x-draw.scroll.x,y-draw.scroll.y]:[x,y];
function itemAnchor(item){
  if(item.tool==='line')return item.points[0];
  const xs=item.points.map(p=>p[0]),ys=item.points.map(p=>p[1]);
  return [Math.min(...xs),Math.min(...ys)];
}
function strokeEl(stroke,cls){
  const pts=stroke.points.map(onScreen);
  let el;
  if(stroke.tool==='box'){
    const [a,b]=[pts[0],pts[pts.length-1]];
    el=document.createElementNS(SVG,'rect');
    el.setAttribute('x',Math.min(a[0],b[0]));el.setAttribute('y',Math.min(a[1],b[1]));
    el.setAttribute('width',Math.abs(b[0]-a[0]));el.setAttribute('height',Math.abs(b[1]-a[1]));
    el.setAttribute('rx','4');
  }else if(stroke.tool==='line'){
    const [a,b]=[pts[0],pts[pts.length-1]];
    el=document.createElementNS(SVG,'line');
    el.setAttribute('x1',a[0]);el.setAttribute('y1',a[1]);el.setAttribute('x2',b[0]);el.setAttribute('y2',b[1]);
  }else{
    el=document.createElementNS(SVG,'polyline');
    el.setAttribute('points',pts.map(p=>p.join(',')).join(' '));
  }
  el.setAttribute('class',cls);
  return el;
}
function pipEl(item,index,selected){
  const [x,y]=onScreen(itemAnchor(item));
  const g=document.createElementNS(SVG,'g');
  const disc=document.createElementNS(SVG,'circle');
  disc.setAttribute('cx',x);disc.setAttribute('cy',y);disc.setAttribute('r',selected?'12':'11');
  disc.setAttribute('class',selected?'pip selected':'pip');
  const text=document.createElementNS(SVG,'text');
  text.setAttribute('x',x);text.setAttribute('y',y);text.setAttribute('class','pip-text');
  text.textContent=String(index+1);
  g.append(disc,text);
  return g;
}
function renderInk(){
  if(!draw)return;
  const nodes=[];
  const hasSelection=draw.selectedId!==null&&!draw.collapsed;
  draw.items.forEach((item,index)=>{
    const selected=item.id===draw.selectedId;
    const dim=hasSelection&&!selected?' dimmed':'';
    if(item.tool==='box')nodes.push(strokeEl(item,'box-fill'+(selected?' selected':'')+dim));
    nodes.push(strokeEl(item,'halo'+dim),strokeEl(item,'mark'+dim),pipEl(item,index,selected));
  });
  if(draw.current){
    if(draw.current.tool==='box')nodes.push(strokeEl(draw.current,'box-fill selected'));
    nodes.push(strokeEl(draw.current,'halo'),strokeEl(draw.current,'mark'));
  }
  inkMarks.replaceChildren(...nodes);
}

function sendLabel(){
  const n=draw?.items.length||0;
  const narrow=matchMedia('(max-width: 699px)').matches;
  if(metadata?.reviewer)return n>1?'Send ('+n+')':'Send';
  if(!metadata?.returnTo&&!embedded)return n>1?'Copy ('+n+')':'Copy';
  if(narrow)return n>1?'Add ('+n+')':'Add';
  return n>1?'Add '+n+' to chat':'Add to chat';
}
function sendAriaLabel(){
  const n=draw?.items.length||0;
  if(metadata?.reviewer)return n>1?'Send '+n+' annotations':'Send feedback';
  if(!metadata?.returnTo&&!embedded)return n>1?'Copy '+n+' annotations':'Copy annotation';
  return n>1?'Add '+n+' annotations to chat':'Add to chat';
}
function selectedItem(){return draw?.items.find(item=>item.id===draw.selectedId)||null;}

function itemContext(d,item){
  const xs=item.points.map(p=>p[0]),ys=item.points.map(p=>p[1]);
  const coord=item.tool==='line'
    ?item.points[0][0]+','+item.points[0][1]+'→'+item.points[item.points.length-1][0]+','+item.points[item.points.length-1][1]
    :Math.min(...xs)+','+Math.min(...ys)+'–'+Math.max(...xs)+','+Math.max(...ys);
  const els=item.els||[];
  return (els.length?els.map(el=>'- '+String(el.selector).slice(0,300)+(el.text?' ("'+String(el.text).slice(0,120)+'")':'')).join('\\n')+'\\n':'')
    +'Marks ('+(d.target==='compare'?'screenshot':'page')+' px): '+item.tool+' '+coord;
}
function placeContext(d){
  const st=d.state;
  const where=d.target==='compare'?'On the Compare screenshot after the agent’s last change in "'+metadata.name+'"':metadata.inspect===false?'On the desktop app "'+metadata.name+'"':'In the app preview "'+metadata.name+'"';
  const scrolled=d.target==='frame'&&(d.scroll.x||d.scroll.y)?', scrolled to '+d.scroll.x+','+d.scroll.y:'';
  return where+' (page '+st.path+', viewport '+st.viewport.width+'×'+st.viewport.height+scrolled+')';
}
function composeAnnotations(d){
  return placeContext(d)+':\\n\\n'+d.items.map((item,i)=>
    (i+1)+'. '+(item.words.trim()?'“'+item.words.trim()+'”\\n   ':'')+itemContext(d,item).replace(/\\n/g,'\\n   ')
  ).join('\\n\\n');
}
function buildMarkPayload(d){
  const st=d.state;
  const first=d.items.find(item=>item.els?.length)?.els[0];
  const notes=d.items.map((item,i)=>({
    n:i+1,
    words:item.words.trim().slice(0,2000),
    selectors:(item.els||[]).map(el=>String(el.selector).slice(0,300)).slice(0,8),
    strokes:[{tool:item.tool,points:item.points}],
  }));
  return Object.assign({
    path:st.path,viewport:st.viewport,dpr:st.dpr,signals:st.signals,
    strokes:notes.flatMap(note=>note.strokes),
    notes,
    selector:first?.selector||'',
    text:first?.text||'',
  },d.target==='frame'?{scroll:d.scroll,elementScrolls:st.elementScrolls,theme:st.theme}:{compare:compareAfter});
}

function updateDrawUI(focusInput=false){
  if(!draw)return;
  const n=draw.items.length;
  $('draw-undo').disabled=!n;
  $('draw-send').disabled=!n||Boolean(pendingNote);
  $('draw-send-label').textContent=pendingNote?'Sending…':sendLabel();
  $('draw-send').setAttribute('aria-label',sendAriaLabel());
  $('draw-hint').hidden=n>0||Boolean(draw.current);
  $('draw-hint').textContent=TOOL_HINTS[activeTool];

  const sel=selectedItem();
  const showCard=Boolean(sel)&&!draw.collapsed&&!draw.current;
  $('comment-card').hidden=!showCard;
  if(draw.target==='compare'){draw.rect=placeInk('compare');renderInk();}
  if(showCard&&sel){
    const idx=draw.items.indexOf(sel);
    $('comment-tabs').replaceChildren(...draw.items.map((item,i)=>{
      const b=document.createElement('button');
      b.type='button';b.className='ann-chip';b.setAttribute('role','tab');
      b.setAttribute('aria-selected',String(item.id===sel.id));
      b.setAttribute('aria-label','Annotation '+(i+1)+(item.words.trim()?', has comment':''));
      b.textContent=String(i+1);
      if(item.words.trim()){const dot=document.createElement('span');dot.className='ann-chip-dot';dot.setAttribute('aria-hidden','true');b.append(dot);}
      b.onclick=()=>selectAnnotation(item.id,true);
      return b;
    }));
    const el0=sel.els?.[0];
    $('comment-target').textContent=el0?(el0.text?'“'+el0.text.slice(0,50)+'”':el0.selector):sel.tool==='box'?'Box':sel.tool==='line'?'Line':'Drawing';
    const box=$('comment-text');
    if(box.value!==sel.words)box.value=sel.words;
    box.placeholder=metadata?.reviewer?'Add a comment for #'+(idx+1)+'…':'Add a comment for #'+(idx+1)+'… (optional)';
    $('comment-context').textContent=itemContext(draw,sel);
    if(focusInput){box.focus();box.setSelectionRange(box.value.length,box.value.length);}
  }
}

function selectAnnotation(id,focusInput=false){
  if(!draw)return;
  draw.selectedId=id;
  draw.collapsed=false;
  $('comment-status').textContent='';$('comment-status').removeAttribute('data-tone');
  updateDrawUI(focusInput);
  renderInk();
}

$('comment-text').addEventListener('input',()=>{
  const sel=selectedItem();
  if(!sel)return;
  sel.words=$('comment-text').value.slice(0,2000);
  if(!pendingNote){$('comment-status').textContent='';$('comment-status').removeAttribute('data-tone');}
  // Keep tab dot indicator in sync without stealing focus.
  const idx=draw.items.indexOf(sel);
  const chip=$('comment-tabs').children[idx];
  if(chip){
    const hasDot=Boolean(chip.querySelector('.ann-chip-dot'));
    const want=Boolean(sel.words.trim());
    if(want&&!hasDot){const dot=document.createElement('span');dot.className='ann-chip-dot';dot.setAttribute('aria-hidden','true');chip.append(dot);}
    else if(!want&&hasDot)chip.querySelector('.ann-chip-dot')?.remove();
  }
});
$('comment-text').addEventListener('keydown',e=>{
  if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();$('draw-send').click();}
});
$('comment-delete').onclick=()=>{
  if(!draw||draw.selectedId===null)return;
  const idx=draw.items.findIndex(item=>item.id===draw.selectedId);
  if(idx<0)return;
  draw.items.splice(idx,1);
  draw.selectedId=draw.items.length?draw.items[Math.min(idx,draw.items.length-1)].id:null;
  updateDrawUI(false);renderInk();
};
$('comment-hide').onclick=()=>{
  if(!draw)return;
  draw.collapsed=true;
  updateDrawUI(false);renderInk();
};

function askElements(item){
  if(!draw||draw.target!=='frame'||metadata.inspect===false)return;
  if(item.tool==='line'){
    const [a,b]=[onScreen(item.points[0]),onScreen(item.points[item.points.length-1])];
    frame.contentWindow?.postMessage({type:'bivy:marks',id:item.id,line:{x1:a[0],y1:a[1],x2:b[0],y2:b[1]}},metadata.origin);
    return;
  }
  const xs=item.points.map(p=>p[0]),ys=item.points.map(p=>p[1]);
  const [x,y]=onScreen([Math.min(...xs),Math.min(...ys)]);
  frame.contentWindow?.postMessage({type:'bivy:marks',id:item.id,rect:{x,y,width:Math.max(...xs)-Math.min(...xs),height:Math.max(...ys)-Math.min(...ys)}},metadata.origin);
}

function local(e){
  const x=e.clientX-draw.rect.left,y=e.clientY-draw.rect.top;
  return draw.target==='frame'?[Math.round(x+draw.scroll.x),Math.round(y+draw.scroll.y)]:[Math.round(x),Math.round(y)];
}
function hitPip(e){
  if(!draw)return null;
  const x=e.clientX-draw.rect.left,y=e.clientY-draw.rect.top;
  for(let i=draw.items.length-1;i>=0;i--){
    const [px,py]=onScreen(itemAnchor(draw.items[i]));
    if(Math.hypot(x-px,y-py)<=20)return draw.items[i].id;
  }
  return null;
}

let scrollAsk=null;
function scrollPage(dx,dy){
  if(draw?.target!=='frame'||metadata.inspect===false)return;
  scrollAsk=scrollAsk?{dx:scrollAsk.dx+dx,dy:scrollAsk.dy+dy}:{dx,dy};
  requestAnimationFrame(()=>{if(!scrollAsk)return;frame.contentWindow?.postMessage(Object.assign({type:'bivy:scroll'},scrollAsk),metadata.origin);scrollAsk=null;});
}
const middle=()=>{const p=[...draw.pointers.values()];return {x:(p[0].x+p[1].x)/2,y:(p[0].y+p[1].y)/2};};

ink.onpointerdown=e=>{
  if(!draw)return;
  e.preventDefault();
  try{ink.setPointerCapture(e.pointerId);}catch{}
  draw.pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(draw.pointers.size>=2){draw.current=null;draw.pan=middle();updateDrawUI(false);renderInk();return;}
  // Tapping an existing numbered badge selects it instead of starting a new stroke.
  const hit=hitPip(e);
  if(hit!==null){draw.hitPip=hit;return;}
  draw.hitPip=null;
  const p=local(e);
  draw.current={id:nextAnn++,tool:activeTool,points:activeTool==='pen'?[p]:[p,p]};
  $('comment-card').hidden=true;
  $('draw-hint').hidden=true;
  renderInk();
};
ink.onpointermove=e=>{
  if(!draw||!draw.pointers.has(e.pointerId))return;
  draw.pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
  if(draw.pan&&draw.pointers.size>=2){const m=middle();scrollPage(draw.pan.x-m.x,draw.pan.y-m.y);draw.pan=m;return;}
  const s=draw.current;if(!s)return;
  const p=local(e);
  if(s.tool==='pen'){
    const last=s.points[s.points.length-1];
    if(Math.hypot(p[0]-last[0],p[1]-last[1])<2||s.points.length>=2000)return;
    s.points.push(p);
  }else{
    s.points=[s.points[0],p];
  }
  renderInk();
};
ink.onpointerup=ink.onpointercancel=e=>{
  if(!draw)return;
  draw.pointers.delete(e.pointerId);
  if(draw.pointers.size<2)draw.pan=null;
  if(draw.hitPip!==null){
    const id=draw.hitPip;draw.hitPip=null;
    if(e.type==='pointerup')selectAnnotation(id,true);
    return;
  }
  const s=draw.current;draw.current=null;
  if(s&&e.type==='pointerup'){
    const xs=s.points.map(p=>p[0]),ys=s.points.map(p=>p[1]);
    const w=Math.max(...xs)-Math.min(...xs),h=Math.max(...ys)-Math.min(...ys);
    const dragged=Math.hypot(w,h)>=8;
    if(dragged){
      const item={id:s.id,tool:s.tool,points:s.points,els:[],words:''};
      draw.items.push(item);
      askElements(item);
      selectAnnotation(item.id,true);
      return;
    }
    // Single tap in Box mode snaps cleanly to the element under the pointer.
    if(s.tool==='box'&&draw.target==='frame'&&metadata.inspect!==false){
      const pt=onScreen(s.points[0]);
      const item={id:s.id,tool:'box',points:[[s.points[0][0]-14,s.points[0][1]-14],[s.points[0][0]+14,s.points[0][1]+14]],els:[],words:'',fit:true};
      draw.items.push(item);
      frame.contentWindow?.postMessage({type:'bivy:marks',id:item.id,point:{x:pt[0],y:pt[1]}},metadata.origin);
      selectAnnotation(item.id,true);
      return;
    }
  }
  updateDrawUI(false);renderInk();
};
ink.onwheel=e=>{if(!draw)return;e.preventDefault();scrollPage(e.deltaX,e.deltaY);};

$('draw-undo').onclick=()=>{
  if(!draw||!draw.items.length)return;
  const removed=draw.items.pop();
  if(draw.selectedId===removed.id)draw.selectedId=draw.items.length?draw.items[draw.items.length-1].id:null;
  updateDrawUI(false);renderInk();
};
$('draw-cancel').onclick=()=>{endDraw();annotateBtn.focus();};
$('compare-draw').onclick=()=>startDraw('compare');

$('draw-send').onclick=async()=>{
  if(!draw||!draw.items.length)return;
  cancelListening();
  const d=draw;
  if(metadata.reviewer){
    const comments=d.items.map((item,i)=>item.words.trim()?(d.items.length>1?(i+1)+'. '+item.words.trim():item.words.trim()):'').filter(Boolean);
    if(!comments.length){
      const target=selectedItem()||d.items[d.items.length-1];
      selectAnnotation(target.id,true);
      $('comment-status').textContent='Add a comment before sending.';
      $('comment-status').dataset.tone='danger';
      return;
    }
    const mark=buildMarkPayload(d);
    const context=composeAnnotations(d);
    sendReviewerNote({
      note:comments.join('\\n').slice(0,1000),
      context,
      selector:mark.selector||'',
      text:mark.text||'',
      path:mark.path||currentPath,
      viewport:mark.viewport||{width:frame.clientWidth,height:frame.clientHeight},
      mark,
    },'annotate');
    return;
  }
  const text=composeAnnotations(d);
  if(embedded){
    $('draw-send').disabled=true;
    const mark=buildMarkPayload(d);
    const html=d.target==='frame'?await pageSnapshot():null;
    $('draw-send').disabled=false;
    endDraw();
    return toBivy({type:'annotation',text,mark:html?{...mark,html}:mark});
  }
  if(metadata.returnTo){endDraw();return toChat(text);}
  try{await navigator.clipboard.writeText(text);$('draw-send-label').textContent='Copied';}catch{}
};

// Compare
const compareBtn=$('compare-btn');let shots=[],urls=[],compareAfter=-1;
async function loadCompare(){
  if(metadata.reviewer)return;
  try{const r=await fetch(metadata.origin+'/__bivy/compare',{credentials:'include',cache:'no-store'});if(!r.ok)return;shots=(await r.json()).shots||[];compareBtn.hidden=shots.length<2;}catch{}
}
function panels(open){
  if(listening)cancelListening();
  if(draw&&!(open==='compare'&&draw.target==='compare'))endDraw();
  for(const [id,btn] of [['console','errors'],['compare','compare-btn'],['scenarios','scn']]){
    $(id).hidden=id!==open;
    $(btn).setAttribute(btn==='scn'?'aria-expanded':'aria-checked',String(id===open));
  }
  $('draft').hidden=true;$('scn-fail').hidden=true;
}
compareBtn.onclick=async()=>{
  if(!$('compare').hidden)return panels(null);
  panels('compare');
  for(const u of urls)URL.revokeObjectURL(u);
  const pick=[shots[shots.length-2],shots[shots.length-1]];
  compareAfter=pick[1].index;
  urls=await Promise.all(pick.map(async s=>URL.createObjectURL(await (await fetch(metadata.origin+'/__bivy/compare/'+s.index,{credentials:'include'})).blob())));
  const before=$('compare-before'),after=$('compare-after');
  before.src=urls[0];after.src=urls[1];
  $('compare-draw').disabled=true;
  void Promise.all([before.decode(),after.decode()]).catch(()=>{}).then(()=>{$('compare-draw').disabled=false;});
  split();
};
const split=()=>{$('compare-before').style.clipPath='inset(0 '+(100-Number($('compare-slider').value))+'% 0 0)';};
$('compare-slider').oninput=split;

// Dock positioning, swipe-to-move, menu & visibility
const dock=$('dock'),menu=$('menu'),more=$('more'),edgeKey='bivy-preview-edge';
function edge(to,keep){
  dock.dataset.edge=to;$('show').dataset.edge=to;
  const label=to==='top'?'Move to bottom':'Move to top';
  $('edge').querySelector('.menu-item-label').textContent=label;
  $('comment-edge').setAttribute('aria-label',to==='top'?'Move toolbar to bottom':'Move toolbar to top');
  $('comment-edge').title=to==='top'?'Move toolbar to bottom':'Move toolbar to top';
  if(keep)try{localStorage.setItem(edgeKey,to);}catch{}
  if(draw){draw.rect=placeInk(draw.target);renderInk();}
}
try{edge(localStorage.getItem(edgeKey)==='top'?'top':'bottom');}catch{edge('bottom');}
$('comment-edge').onclick=()=>edge(dock.dataset.edge==='top'?'bottom':'top',true);
// Swipe vertically on the dock bar to flip it between top and bottom edges.
let dockDrag=null,justSwiped=0;
dock.addEventListener('pointerdown',e=>{
  if(e.target.closest('#dock-pop')||!e.isPrimary)return;
  dockDrag={id:e.pointerId,y:e.clientY};
});
dock.addEventListener('pointermove',e=>{
  if(!dockDrag||e.pointerId!==dockDrag.id)return;
  const dy=e.clientY-dockDrag.y;
  if(Math.abs(dy)<36)return;
  justSwiped=Date.now();
  edge(dy<0?'top':'bottom',true);
  dockDrag=null;
});
dock.addEventListener('click',e=>{if(Date.now()-justSwiped<300){e.preventDefault();e.stopPropagation();}},true);
for(const type of ['pointerup','pointercancel'])dock.addEventListener(type,e=>{if(dockDrag&&e.pointerId===dockDrag.id)dockDrag=null;});
$('draw-bar').onkeydown=e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();edge(e.key==='ArrowUp'?'top':'bottom',true);}};
function openMenu(on){
  menu.hidden=!on;more.setAttribute('aria-expanded',String(on));
  if(on)menu.querySelector('.menu-item:not([hidden]):not(:disabled)')?.focus();
}
more.onclick=()=>openMenu(menu.hidden);
menu.addEventListener('click',e=>{if(e.target.closest('.menu-item')){openMenu(false);more.focus();}});
addEventListener('pointerdown',e=>{if(!menu.hidden&&!menu.contains(e.target)&&!more.contains(e.target))openMenu(false);},true);
addEventListener('blur',()=>openMenu(false));
$('edge').onclick=()=>edge(dock.dataset.edge==='top'?'bottom':'top',true);
more.onkeydown=e=>{if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();edge(e.key==='ArrowUp'?'top':'bottom',true);}};
$('hide').onclick=()=>{dock.hidden=true;$('show').hidden=false;$('show').focus();};
$('show').onclick=()=>{dock.hidden=false;$('show').hidden=true;more.focus();};

// Desktop width lenses
for(const b of menu.querySelectorAll('[data-lens]'))b.onclick=()=>{
  stage.dataset.lens=b.dataset.lens;
  for(const o of menu.querySelectorAll('[data-lens]'))o.setAttribute('aria-checked',String(o===b));
};

// Messages from the app origin and framing Bivy client
const down=$('down'),downText=$('down-text'),ask=$('ask');
let downPort=0;
addEventListener('message',e=>{
  if(embedded&&metadata?.returnTo&&e.source===parent&&e.origin===new URL(metadata.returnTo).origin){if(e.data?.source==='bivy')fromBivy(e.data);return;}
  if(!metadata||e.origin!==metadata.origin||e.source!==frame.contentWindow)return;
  const d=e.data||{};
  if(d.type==='bivy:access'&&d.state==='blocked'&&embedded&&metadata.returnTo)toBivy({type:'blocked'});
  else if(d.type==='bivy:upstream'){
    downPort=Number(d.port)||0;
    down.hidden=d.state!=='down';
    downText.textContent='Nothing is answering on port '+downPort+'.';
    ask.hidden=!metadata.returnTo;
  }else if(d.source==='bivy-inspector'){
    if(d.type==='note-sent'&&metadata.reviewer)finishNote(d);
    else if(d.type==='route'){
      currentPath=safePath(d.path);reviewerTools(true);
      if(!scenariosLoaded)void loadScenarios();
    }
    else if((d.type==='step'||d.type==='steps-done')&&runner&&d.run===runner.run&&d.load===loads)stepReport(d);
    else if(d.type==='console'&&(d.level==='error'||d.level==='warn')){entries.push({level:d.level,text:String(d.text).slice(0,500)});if(entries.length>50)entries.shift();renderConsole();}
    else if(d.type==='release'&&heldAt){heldAt=0;stopListening();}
    else if(d.type==='snapshot'&&snapshotWaiter)snapshotWaiter(d.html);
    else if(d.type==='draw-state'){if(draw&&draw.waiting)draw.waiting(d);else if(stateWaiter)stateWaiter(d);}
    else if(d.type==='scrolled'&&draw&&draw.target==='frame'){draw.scroll=pos(d.scroll);renderInk();}
    else if(d.type==='marked'&&draw){
      const els=Array.isArray(d.elements)?d.elements.slice(0,8):[];
      const item=draw.items.find(x=>x.id===Number(d.id));
      if(item){
        item.els=els;
        if(item.fit){
          delete item.fit;
          const r=els[0]?.rect;
          if(r&&r.width&&r.height)item.points=[[r.x,r.y],[r.x+r.width,r.y+r.height]];
        }
        renderInk();
        if(draw.selectedId===item.id)updateDrawUI(false);
      }
    }
  }
});

ask.onclick=()=>toChat('The app preview "'+metadata.name+'" isn’t loading: nothing is answering on port '+downPort+'. Please find out why the server stopped, restart it, and tell me when it’s back.');
addEventListener('keydown',e=>{
  const typing=/^(input|textarea|select)$/i.test(e.target?.localName||'');
  if(!typing&&!e.metaKey&&!e.ctrlKey&&!e.altKey){
    if((e.key==='a'||e.key==='A'||e.key==='c'||e.key==='C')&&!annotateBtn.disabled&&!draw){e.preventDefault();startDraw('frame');return;}
    if(draw&&e.key==='1'){e.preventDefault();setTool('box');return;}
    if(draw&&e.key==='2'){e.preventDefault();setTool('line');return;}
    if(draw&&e.key==='3'){e.preventDefault();setTool('pen');return;}
  }
  if(draw&&!typing&&(e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='z'){e.preventDefault();$('draw-undo').click();return;}
  if(e.key==='Escape'){
    if(!menu.hidden){openMenu(false);more.focus();}
    else if(listening)cancelListening();
    else if(!$('draft').hidden)$('draft-cancel').click();
    else if(draw&&!$('comment-card').hidden){draw.collapsed=true;updateDrawUI(false);renderInk();}
    else if(draw){endDraw();annotateBtn.focus();}
    else panels(null);
  }
});
back.onclick=()=>{if(metadata?.returnTo){window.close();setTimeout(()=>location.replace(metadata.returnTo),100);}else{window.close();status.hidden=false;status.textContent='You can close this tab to return to Bivy.';}};
reload.onclick=()=>{if(!metadata)return;shown=latest;waiting(false);open(currentPath,'Reloading app…');};
$('update').onclick=()=>{void takeUpdate();};

(async()=>{
  if(ticket){
    const response=await fetch('/__bivy/launch',{method:'POST',headers:{'Content-Type':'text/plain'},body:ticket});
    if(!response.ok)throw Error();
    show(await response.json(),ticket);
  }else{
    const stored=JSON.parse(sessionStorage.getItem(storageKey)||'null');
    if(!stored)throw Error();
    show(stored);
  }
})().catch(()=>{status.hidden=false;status.textContent='This preview link expired or the app was removed. Open a fresh preview from your Bivy chat.';});
</script></body></html>`;
}
