// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import http, { type IncomingMessage, type ServerResponse, type OutgoingHttpHeaders } from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { WebSocketServer } from "ws";
import { previewShell } from "./preview-shell.js";
import { displayViewer, DISPLAY_MENU_PATH, DISPLAY_SOCKET_PATH, DISPLAY_STATS_PATH, NOVNC_PATH } from "./display-viewer.js";
import { pressMenu, readMenuPath, readMenus } from "./menu.js";
import { inspectorScript } from "./inspector.js";
import type { AppRegistry, RegisteredView } from "./registry.js";
import type { AppService } from "./service.js";
import type { ReviewShot } from "./types.js";
import { readNotes, readStrokes, readElementScrolls } from "./annotate.js";
import { contentType } from "./mime.js";
import { loadScenarios, matchRule, planScenario, scenariosFor, summarize, type ScenarioKind, type ScenarioPlan } from "./scenarios.js";
import { simulate } from "./scenario-proxy.js";

export type NoteCapture = (entry: RegisteredView, mark: Parameters<AppService["annotate"]>[1]) => Promise<ReviewShot | undefined>;


const COOKIE = "__Host-bivy-preview";
const OPEN_PATH = "/__bivy/open";
const REDEEM_PATH = "/__bivy/redeem";
const REVISION_PATH = "/__bivy/revision";
const INSPECTOR_PATH = "/__bivy/inspector.js";
const COMPARE_PATH = "/__bivy/compare";
const NOTES_PATH = "/__bivy/notes";
const SERVER_ERRORS_PATH = "/__bivy/server-errors";
const SCENARIOS_PATH = "/__bivy/scenarios";
const SCENARIO_PATH = "/__bivy/scenario";
const scenarioKind = (entry: RegisteredView): ScenarioKind => entry.target.kind === "display" ? "desktop" : "web";
/** Larger HTML documents pass through without the inspector. */
const MAX_INJECT_BYTES = 5 * 1024 * 1024;

/** Put the inspector first in <head>, so it sees errors from the app's own scripts. */
function withInspector(html: Buffer): Buffer {
  const text = html.toString("utf8");
  const tag = `<script src="${INSPECTOR_PATH}"></script>`;
  const at = /<head\b[^>]*>/i.exec(text) ?? /<html\b[^>]*>/i.exec(text);
  return Buffer.from(at ? text.slice(0, at.index + at[0].length) + tag + text.slice(at.index + at[0].length) : tag + text);
}

/** Let the inspector through an app's CSP by exact URL; other sources are unchanged. */
function allowInspector(policy: string, url: string): string {
  const directives = policy.split(";").map((d) => d.trim()).filter(Boolean);
  const find = (name: string) => directives.findIndex((d) => d.toLowerCase().split(/\s+/)[0] === name);
  const index = [find("script-src-elem"), find("script-src")].find((i) => i >= 0) ?? -1;
  const add = (directive: string) => directive.replace(/\s'none'/i, "") + " " + url;
  if (index >= 0) directives[index] = add(directives[index]);
  else {
    const fallback = find("default-src");
    if (fallback < 0) return policy;
    directives.push(add(directives[fallback].replace(/^default-src/i, "script-src")));
  }
  return directives.join("; ");
}
/** Text-like types that shrink well; images and fonts are compressed already. */
const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|xml|wasm)|image\/svg\+xml)/i;
/** Snapshot and noVNC buffers never change, so validators and gzip copies are made once. */
const encodings = new WeakMap<Buffer, { etag: string; gzip?: Buffer }>();
function encoded(data: Buffer, type: string): { etag: string; gzip?: Buffer } {
  let entry = encodings.get(data);
  if (!entry) {
    // Weak: the identity and gzip bodies share it.
    entry = { etag: `W/"${createHash("sha256").update(data).digest("base64url").slice(0, 27)}"` };
    if (data.length >= 1024 && COMPRESSIBLE.test(type)) { const gzip = gzipSync(data); if (gzip.length < data.length) entry.gzip = gzip; }
    encodings.set(data, entry);
  }
  return entry;
}
/** Serves fixed bytes with a validator (304 on a match) and gzip when the browser takes it. */
function sendBytes(req: IncomingMessage, res: ServerResponse, status: number, headers: OutgoingHttpHeaders, data: Buffer): void {
  const file = encoded(data, String(headers["content-type"] ?? ""));
  headers.etag = file.etag;
  headers.vary = "Accept-Encoding";
  if (status === 200 && (req.headers["if-none-match"] ?? "").split(",").some((tag) => tag.trim() === file.etag)) { res.writeHead(304, headers); res.end(); return; }
  const gzip = file.gzip && /\bgzip\b/i.test(req.headers["accept-encoding"] ?? "") ? file.gzip : undefined;
  if (gzip) headers["content-encoding"] = "gzip";
  const body = gzip ?? data;
  res.writeHead(status, { ...headers, "content-length": body.length });
  res.end(req.method === "HEAD" ? undefined : body);
}
/** App content may sit in the browser's own cache, never a shared one, and is
 * revalidated on every use whatever the app says: a preview must show what the
 * agent just built. The app's validators still turn unchanged files into 304s. */
function privateCache(policy: string | undefined): string {
  return /\bno-store\b/i.test(policy ?? "") ? "no-store" : "private, no-cache";
}
const HOUR = 60 * 60_000;
/** A viewer that stops reading doesn't make the node buffer the display. */
const DISPLAY_BUFFER_BYTES = 4 * 1024 * 1024;

/** noVNC's browser modules (core/ and its vendored zlib), served as-is. */
const novncRoot = (() => { try { return path.dirname(path.dirname(createRequire(import.meta.url).resolve("@novnc/novnc"))); } catch { return undefined; } })();
const novncFiles = new Map<string, Buffer>();
function novncFile(relative: string): Buffer | undefined {
  if (!novncRoot || !/^(?:core|vendor)(?:\/[A-Za-z0-9_-]+)+\.js$/.test(relative)) return undefined;
  let data = novncFiles.get(relative);
  if (!data) { try { data = readFileSync(path.join(novncRoot, relative)); novncFiles.set(relative, data); } catch { return undefined; } }
  return data;
}
/** Marks gateway-generated "server not answering" responses, so recovery
 * polling can tell them apart from an app's own 502s. */
const UPSTREAM_DOWN = "x-bivy-upstream-down";

/** A top-level or framed page load. Browsers without Fetch Metadata still ask for HTML. */
function isPageLoad(req: IncomingMessage): boolean {
  const dest = req.headers["sec-fetch-dest"];
  return req.method === "GET" && (dest ? ["document", "iframe"].includes(dest) : /text\/html/.test(req.headers.accept ?? ""));
}

/** Served on the app's origin in place of a blank frame. It reloads itself once
 * the server answers, and tells a framing shell so it can offer next steps. */
function upstreamDownPage(nonce: string, port: number, shellOrigin: string): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Waiting for the app server</title>
<style nonce="${nonce}">:root{color-scheme:light dark;font-family:system-ui,sans-serif}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;text-align:center}main{max-width:32rem}h1{font-size:1.25rem;margin:0 0 8px}p{margin:0;opacity:.75;line-height:1.5}</style>
<main><h1>Nothing is answering on port ${port}</h1><p role="status">The app server stopped or hasn’t started yet. This page reloads by itself when it’s back.</p></main>
<script nonce="${nonce}">const tell=state=>{if(parent!==window)parent.postMessage({type:'bivy:upstream',state,port:${port}},${JSON.stringify(shellOrigin)});};tell('down');
const poll=async()=>{try{const r=await fetch(location.href,{method:'HEAD',cache:'no-store'});if(!r.headers.has('${UPSTREAM_DOWN}')){tell('up');location.reload();return;}}catch{}setTimeout(poll,2000);};setTimeout(poll,2000);</script></html>`;
}
/** Copied links are reusable until revoked, capped so a forgotten one lapses. */
export const SHARE_TTL = 24 * HOUR;
/** The longest a copied link may be asked to last. */
export const SHARE_TTL_MAX = 7 * 24 * HOUR;
/** A browser session lapses after this long without a request or an open
 * connection; any use pushes it out again, up to its hard end. */
const SESSION_IDLE = HOUR;
/** The hard end of the owner's own browser session (their link is one-use). */
const OWNER_SESSION_MAX = 24 * HOUR;
function touch(session: { expires: number; until: number }): void {
  if (session.expires > Date.now()) session.expires = Math.min(Date.now() + SESSION_IDLE, session.until);
}
/** One browser's access to one view. `expires` slides with use up to
 *  `until`, which never outlives the link that created it. `reviewer`: it came from a copied
 *  (shared) link; `viewOnly`: that link came without the reviewer tools;
 *  `embedded`: it runs framed inside a Bivy client (a third-party frame);
 *  `scenario`: the scenario this browser is in, whose network rules apply to
 *  its requests only. */
type PreviewSession = { appId: string; expires: number; until: number; reviewer?: boolean; viewOnly?: boolean; embedded?: boolean; scenario?: ScenarioPlan };
/** `viewOnly`: a copied link without the reviewer tools. */
type Grant = { appId: string; expires: number; returnTo?: string; reusable?: boolean; viewOnly?: boolean };
/** Bivy's packaged apps load the client from their own scheme, so a preview
 * framed there has this ancestor instead of a web origin. (Node's URL gives
 * these "null" origins, so they cannot be configured as return origins.) */
const PACKAGED_CLIENT_ORIGINS = ["capacitor://localhost"];
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

/** Separate per-app origins are mandatory. TLS terminates at the deployment's
 * preview ingress. Delivery reaches only this gateway, never the node API. */
export function previewOriginTemplate(raw: string): string {
  const parsed = new URL(raw.replace("{app}", "a"));
  if (!/^https:\/\/\{app\}(?:-[a-f0-9]{24})?\.[a-z0-9.-]+\/?$/.test(raw) || raw.split("{app}").length !== 2 || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.port) {
    throw new Error("BIVY_APPS_ORIGIN must be https://{app}.<dedicated-preview-domain> (no path or port).");
  }
  return raw.replace(/\/$/, "").toLowerCase();
}

function cleanHeaders(headers: IncomingMessage["headers"]): OutgoingHttpHeaders {
  const blocked = new Set([...HOP, ...(headers.connection ?? "").toLowerCase().split(",").map((s) => s.trim())]);
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !blocked.has(key) && !key.startsWith("x-forwarded-") && key !== "forwarded"));
}
function upstreamHeaders(req: IncomingMessage, origin: string): OutgoingHttpHeaders {
  const headers = cleanHeaders(req.headers);
  // The preview credential is never disclosed to generated code/backends.
  headers.cookie = (req.headers.cookie ?? "").split(";").filter((part) => part.trim().split("=", 1)[0] !== COOKIE).join(";");
  headers.host = new URL(origin).host;
  headers["x-forwarded-host"] = headers.host;
  headers["x-forwarded-proto"] = "https";
  return headers;
}
/** Framed inside Bivy, an app's own cookies are third-party too, and browsers
 * that block those (Safari) keep only Partitioned ones: key them to Bivy's
 * top-level site like the preview cookie, so sign-ins and carts work there. */
function partitionCookie(cookie: string): string {
  const [pair, ...attributes] = cookie.split(";");
  const kept = attributes.filter((attribute) => !["samesite", "secure", "partitioned"].includes(attribute.split("=", 1)[0].trim().toLowerCase()));
  return [pair, ...kept, " Secure", " SameSite=None", " Partitioned"].join(";");
}
function responseHeaders(headers: IncomingMessage["headers"], ancestors: string, inspector?: string, partition = false): OutgoingHttpHeaders {
  const result = cleanHeaders(headers);
  if (headers["set-cookie"]) {
    result["set-cookie"] = headers["set-cookie"].filter((cookie) => cookie.split("=", 1)[0].trim() !== COOKIE)
      .map((cookie) => cookie.replace(/;\s*domain=[^;]*/ig, ""))
      .map((cookie) => partition ? partitionCookie(cookie) : cookie);
  }
  // Preview data must not become a shared proxy cache entry. Apps cannot frame
  // Bivy or retain an opener; service workers are refused (see handle).
  result["cache-control"] = privateCache(headers["cache-control"]);
  result["referrer-policy"] = "no-referrer";
  result["cross-origin-opener-policy"] = "same-origin";
  result["x-content-type-options"] = "nosniff";
  // The preview shell is the only allowed ancestor. Preserve the app's other
  // CSP directives, but replace framing restrictions with this narrower host.
  delete result["x-frame-options"];
  const csp = result["content-security-policy"];
  const policies = (Array.isArray(csp) ? csp : csp ? [String(csp)] : []).flatMap((policy) => policy.split(","))
    .map((policy) => policy.replace(/(^|;)\s*frame-ancestors[^;]*/gi, "$1"))
    .map((policy) => inspector ? allowInspector(policy, inspector) : policy);
  result["content-security-policy"] = [...policies, `frame-ancestors ${ancestors}; worker-src 'none'`].join(", ");
  return result;
}

export class AppGateway {
  readonly server: http.Server;
  private readonly template: string;
  private readonly tickets = new Map<string, Grant>();
  private readonly styles = new Map([
    ["/__bivy/tokens.css", readFileSync(new URL("./tokens.css", import.meta.url))],
    ["/__bivy/styles.css", readFileSync(new URL("./styles.css", import.meta.url))],
  ]);
  private readonly sessions = new Map<string, PreviewSession>();
  private readonly sockets = new Map<string, Set<Duplex>>();
  /** Connections opened by people with a copied link, so Stop sharing can end
   * theirs and leave the owner's. */
  private readonly shared = new WeakSet<Duplex>();
  private captureAfter = 0;
  private capturing = false;
  private readonly displays = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024, perMessageDeflate: false });

  /** `signIn` sends a signed-out visit to a view's stable address back
   * through Bivy, which re-opens it for a signed-in device. */
  constructor(private readonly registry: AppRegistry, originTemplate: string, private readonly returnOrigins: () => readonly string[] = () => [], private readonly signIn?: (view: RegisteredView, path: string) => string | undefined, private readonly captureNote?: NoteCapture, private readonly badge?: () => Promise<boolean>) {
    this.template = previewOriginTemplate(originTemplate);
    this.server = http.createServer((req, res) => { void this.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(502); res.end("Preview request failed."); }); });
    this.server.maxConnections = 256;
    this.server.headersTimeout = 15_000;
    this.server.requestTimeout = 60_000;
    this.server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
  }

  origin(id: string): string { return this.template.replace("{app}", id); }
  shellOrigin(id: string): string { return this.template.replace("{app}", `view-${id}`); }
  /** Bivy clients may frame the shell (Peek), so app content allows both. */
  private ancestors(id: string): string { return [this.shellOrigin(id), ...this.clientOrigins()].join(" "); }
  /** Where a Bivy client runs: configured web origins, and the packaged apps. */
  private clientOrigins(): string[] { const web = this.returnOrigins(); return web.length ? [...web, ...PACKAGED_CLIENT_ORIGINS] : []; }
  open(id: string, returnTo?: string): string {
    const entry = this.requireWeb(id);
    if (returnTo) {
      const url = new URL(returnTo);
      const safeScheme = url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
      if (!this.returnOrigins().includes(url.origin)) throw new Error("Return-to-chat origin is not configured on this machine. Set BIVY_APPS_RETURN_ORIGINS for an additional Bivy client origin.");
      if (!safeScheme || url.username || url.password || url.search || url.hash || url.pathname !== `/sessions/${encodeURIComponent(entry.app.sessionId)}`) throw new Error("Invalid return-to-chat URL.");
      returnTo = url.href;
    }
    // Fragment never reaches reverse-proxy access logs or the application.
    return `${this.shellOrigin(id)}${OPEN_PATH}#${this.grant({ appId: id, expires: Date.now() + 60_000, returnTo })}`;
  }
  /** The view's stable address: grants nothing by itself. */
  address(id: string): string { this.requireWeb(id); return `${this.origin(id)}/`; }
  /** A one-use link straight to the app origin (no shell), for a signed-in
   * device returning to a stable address. `~path` resumes the page. */
  openDirect(id: string): string {
    this.requireWeb(id);
    return `${this.origin(id)}${OPEN_PATH}#${this.grant({ appId: id, expires: Date.now() + 60_000 })}`;
  }
  /** Public reviewers use the same isolated controls as the owner, but can
   * only submit notes; without `controls` they only see the app. Valid until
   * revoked, sharing stops, or `ttl` (SHARE_TTL by default). */
  share(id: string, { ttl = SHARE_TTL, controls = true }: { ttl?: number; controls?: boolean } = {}): { url: string; expiresAt: number; controls: boolean } {
    this.requireWeb(id);
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > SHARE_TTL_MAX) throw new Error("A share link can last at most 7 days.");
    const expiresAt = Date.now() + ttl;
    return { url: `${this.shellOrigin(id)}${OPEN_PATH}#${this.grant({ appId: id, expires: expiresAt, reusable: true, ...(controls ? {} : { viewOnly: true }) })}`, expiresAt, controls };
  }
  /** Copied links that still work: how many, and when the last one lapses. */
  sharing(id: string): { links: number; expiresAt: number } | undefined {
    this.sweep();
    const links = [...this.tickets.values()].filter((grant) => grant.appId === id && grant.reusable);
    return links.length ? { links: links.length, expiresAt: Math.max(...links.map((grant) => grant.expires)) } : undefined;
  }
  /** Ends every copied link and the browser sessions and connections opened
   * from them. The owner's own previews keep working. */
  unshare(id: string): void {
    for (const [key, grant] of this.tickets) if (grant.appId === id && grant.reusable) this.tickets.delete(key);
    for (const [key, session] of this.sessions) if (session.appId === id && session.reviewer) this.sessions.delete(key);
    for (const socket of this.sockets.get(id) ?? []) if (this.shared.has(socket)) socket.destroy();
  }
  revoke(id: string): void {
    for (const map of [this.tickets, this.sessions]) for (const [key, grant] of map) if (grant.appId === id) map.delete(key);
    for (const socket of this.sockets.get(id) ?? []) socket.destroy();
    this.sockets.delete(id);
  }
  close(): void {
    for (const id of this.sockets.keys()) this.revoke(id);
    this.tickets.clear(); this.sessions.clear();
    this.displays.close();
    this.server.close();
    this.server.closeAllConnections();
  }
  private requireWeb(id: string): RegisteredView {
    const entry = this.registry.getView(id);
    if (entry?.view.kind !== "web") throw new Error("Web view not found.");
    return entry;
  }
  private grant(grant: Grant): string {
    this.sweep();
    if (this.tickets.size >= 500 || this.sessions.size >= 500) throw new Error("Too many preview grants. Try again later.");
    const ticket = randomBytes(32).toString("hex");
    this.tickets.set(ticket, grant);
    return ticket;
  }
  private sweep(): void {
    for (const map of [this.tickets, this.sessions]) for (const [key, grant] of map) if (grant.expires <= Date.now()) map.delete(key);
  }
  private entry(req: IncomingMessage): RegisteredView | undefined {
    const host = req.headers.host ?? "";
    const id = /^([a-f0-9]{32})(?:[.-])/.exec(host)?.[1];
    if (!id || host !== new URL(this.origin(id)).host) return undefined;
    const entry = this.registry.getView(id);
    return entry?.view.kind === "web" ? entry : undefined;
  }
  private session(req: IncomingMessage, id: string): PreviewSession | undefined {
    this.sweep();
    const token = (req.headers.cookie ?? "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const session = token ? this.sessions.get(token) : undefined;
    if (session?.appId !== id) return undefined;
    touch(session);
    return session;
  }
  private track(id: string, socket: Duplex, session: PreviewSession): void {
    let sockets = this.sockets.get(id);
    if (!sockets) { sockets = new Set(); this.sockets.set(id, sockets); }
    if (session.reviewer) this.shared.add(socket);
    if (sockets.has(socket)) return;
    sockets.add(socket);
    // An open connection is use too: it keeps the session alive until its
    // hard end, and is closed there (or by revoke).
    let timer: NodeJS.Timeout;
    const arm = () => { timer = setTimeout(() => { touch(session); if (session.expires > Date.now() && session.until > Date.now()) arm(); else socket.destroy(); }, Math.max(1, Math.min(session.expires, session.until) - Date.now())); timer.unref(); };
    arm();
    socket.once("close", () => { clearTimeout(timer); sockets.delete(socket); if (!sockets.size) this.sockets.delete(id); });
  }
  private async handleShell(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const origin = this.shellOrigin(id);
    const nonce = randomBytes(16).toString("hex");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'; font-src 'self'; connect-src 'self' ${this.origin(id)}; img-src blob:; frame-src ${this.origin(id)}; frame-ancestors ${this.clientOrigins().join(" ") || "'none'"}; base-uri 'none'; form-action 'none'`);
    if (req.method === "GET" && this.styles.has(req.url ?? "")) {
      res.setHeader("Content-Type", "text/css; charset=utf-8");
      res.end(this.styles.get(req.url!)); return;
    }
    if (req.url === OPEN_PATH && req.method === "GET") {
      res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(previewShell(nonce)); return;
    }
    if (req.url === "/__bivy/launch" && req.method === "POST") {
      if (req.headers.origin !== origin) { res.writeHead(403); res.end(); return; }
      let ticket = "";
      for await (const chunk of req) { ticket += chunk.toString(); if (ticket.length > 128) { res.writeHead(413); res.end(); return; } }
      this.sweep();
      const grant = this.tickets.get(ticket);
      const entry = this.registry.getView(id);
      if (!grant || grant.appId !== id || !entry) { res.writeHead(401); res.end(); return; }
      res.setHeader("Content-Type", "application/json");
      // Someone opening a shared link sees "Made with Bivy" under the app; the owner doesn't.
      const badge = grant.reusable && this.badge ? await this.badge().catch(() => true) : false;
      res.end(JSON.stringify({ name: entry.app.name, origin: this.origin(id), returnTo: grant.returnTo, ...(grant.reusable ? { reviewer: true } : {}), ...(grant.viewOnly ? { controls: false } : {}), ...(badge ? { badge: true } : {}), ...(entry.target.kind === "display" ? { inspect: false } : {}) })); return;
    }
    res.writeHead(404); res.end("Preview shell route not found.");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const entry = this.entry(req);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const shellId = /^view-([a-f0-9]{32})(?:[.-])/.exec(req.headers.host ?? "")?.[1];
    if (shellId && req.headers.host === new URL(this.shellOrigin(shellId)).host) { await this.handleShell(req, res, shellId); return; }
    if (!entry) { res.writeHead(404); res.end("App unavailable. Republish from your Bivy session."); return; }
    const id = entry.view.id;
    if (req.url === OPEN_PATH && req.method === "GET") {
      const nonce = randomBytes(16).toString("hex");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors ${this.ancestors(id)}; base-uri 'none'`);
      // An embedded launch ("e:" prefix) comes from a shell framed inside Bivy.
      // After redeeming, check the cookie stuck: browsers that refuse framed
      // cookies are reported to the shell, which falls back to a tab.
      res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Open Bivy preview</title><p id="status" role="status">Opening preview…</p><script nonce="${nonce}">const [ticket,after='/']=location.hash.slice(1).split('~');history.replaceState(null,'',location.pathname);let next='/';try{next=decodeURIComponent(after);}catch{}if(!next.startsWith('/')||next.startsWith('//'))next='/';
const fail=blocked=>{if(blocked&&parent!==window)parent.postMessage({type:'bivy:access',state:'blocked'},${JSON.stringify(this.shellOrigin(id))});document.getElementById('status').textContent=blocked?'This browser blocks preview cookies here. Open the preview in a new tab from Bivy.':'Preview link expired or cookies are blocked. Open a new link from Bivy.';};
fetch('${REDEEM_PATH}',{method:'POST',headers:{'Content-Type':'text/plain'},body:ticket}).then(async r=>{if(!r.ok)return fail(false);const check=await fetch('${REVISION_PATH}?after=-2',{cache:'no-store'});if(!check.ok)return fail(true);location.replace(next);}).catch(()=>fail(false));</script></html>`);
      return;
    }
    if (req.url === REDEEM_PATH && req.method === "POST") {
      if (req.headers.origin !== this.origin(id)) { res.writeHead(403); res.end(); return; }
      let body = "";
      for await (const chunk of req) { body += chunk.toString(); if (body.length > 128) { res.writeHead(413); res.end(); return; } }
      this.sweep();
      const embedded = body.startsWith("e:");
      const ticket = embedded ? body.slice(2) : body;
      const grant = this.tickets.get(ticket);
      if (!grant || grant.appId !== id || this.sessions.size >= 500) { res.writeHead(401); res.end(); return; }
      if (!grant.reusable) this.tickets.delete(ticket);
      // A browser session never outlives the link that created it.
      const until = grant.reusable ? grant.expires : Date.now() + OWNER_SESSION_MAX;
      const expires = Math.min(Date.now() + SESSION_IDLE, until);
      const token = randomBytes(32).toString("hex");
      this.sessions.set(token, { appId: id, expires, until, reviewer: grant.reusable === true, ...(grant.viewOnly ? { viewOnly: true } : {}), ...(embedded ? { embedded } : {}) });
      // Framed inside Bivy, the cookie is third-party: it must be SameSite=None,
      // and Partitioned keys it to Bivy's top-level site so no other site can use it.
      const scope = embedded ? "SameSite=None; Partitioned" : "SameSite=Lax";
      res.setHeader("Set-Cookie", `${COOKIE}=${token}; Secure; HttpOnly; ${scope}; Path=/; Max-Age=${Math.max(1, Math.floor((until - Date.now()) / 1000))}`);
      res.writeHead(204); res.end(); return;
    }
    const session = this.session(req, id);
    // A home-screen visit without access goes through Bivy to sign in, then
    // comes back to the same page. Framed loads keep the plain message.
    const signIn = !session && req.method === "GET" && req.headers["sec-fetch-dest"] === "document" && req.url?.startsWith("/") ? this.signIn?.(entry, req.url) : undefined;
    if (signIn) { res.writeHead(303, { location: signIn }); res.end(); return; }
    if (!session) {
      // The shell polls from its own origin; let it read the 401 so it can stop
      // and say the preview expired, instead of seeing a bare network error.
      const shell = this.shellOrigin(id);
      res.writeHead(401, req.headers.origin === shell ? { "access-control-allow-origin": shell, "access-control-allow-credentials": "true", vary: "Origin" } : {});
      res.end("Preview access expired. Open a new preview link from Bivy."); return;
    }
    // The shell (its own origin) chooses this browser's scenario; nothing else may.
    if (req.url === SCENARIO_PATH && req.method === "POST") { await this.enterScenario(req, res, entry, session); return; }
    // Block cross-site mutations even if a client sends the preview cookie.
    if (!["GET", "HEAD"].includes(req.method ?? "") && req.headers.origin !== this.origin(id)) { res.writeHead(403); res.end("Forbidden origin."); return; }
    if (req.headers["sec-fetch-dest"] === "serviceworker") { res.writeHead(403); res.end(); return; }
    if (!req.url?.startsWith("/") || req.url.startsWith("//")) { res.writeHead(400); res.end(); return; }
    this.track(id, req.socket, session);
    if (req.url.startsWith(`${REVISION_PATH}?`) && req.method === "GET") { this.revision(req, res, entry); return; }
    if ((req.url === COMPARE_PATH || req.url.startsWith(`${COMPARE_PATH}/`)) && req.method === "GET") { this.compare(req, res, entry); return; }
    if (req.url.startsWith(SERVER_ERRORS_PATH) && req.method === "GET") { this.serverErrors(req, res, entry, session); return; }
    if (req.url === SCENARIOS_PATH && req.method === "GET") { this.scenarios(res, entry, session); return; }
    if (req.url === INSPECTOR_PATH && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(inspectorScript(this.shellOrigin(id), session.reviewer === true && !session.viewOnly, session.embedded === true)); return;
    }
    if (req.url === NOTES_PATH && req.method === "POST") {
      // A view-only link shows the app and nothing else.
      if (session.viewOnly) { res.writeHead(403); res.end(); return; }
      await this.note(req, res, entry); return;
    }
    if (entry.target.kind === "display") { await this.display(req, res, entry, session); return; }
    const rule = session.scenario && matchRule(session.scenario.network, req.method, req.url);
    if (rule && await simulate(req, res, rule, responseHeaders({}, this.ancestors(id)))) return;
    const inspect = isPageLoad(req);
    // What the person does in the preview marks the app's logs ("your last
    // action"): opening a page, or sending something. Assets don't count.
    const pathOnly = req.url.split("?")[0]!.slice(0, 200);
    if (inspect) { entry.loadedAt = Date.now(); this.registry.emit("action", id, `Opened ${pathOnly}`); }
    else if (!["GET", "HEAD", "OPTIONS"].includes(req.method ?? "")) this.registry.emit("action", id, `${req.method} ${pathOnly} from the preview`);
    // Remember the framed page so a turn reload lands where the user was.
    if (req.method === "GET" && req.headers["sec-fetch-dest"] === "iframe" && req.url.length <= 2048) entry.lastPath = req.url;
    if (entry.target.kind === "static") {
      if (!["GET", "HEAD"].includes(req.method ?? "")) { res.writeHead(405, { Allow: "GET, HEAD" }); res.end(); return; }
      let file: string;
      try { file = decodeURIComponent(req.url.split("?")[0]); } catch { res.writeHead(400); res.end(); return; }
      if (file.endsWith("/")) file += "index.html";
      let data = entry.target.files.get(file);
      let status = 200;
      // Client-side routes: an extensionless page load falls back like common
      // static hosts do — to 404.html (status 404) when present, else index.html.
      if (!data && !path.extname(file) && isPageLoad(req)) {
        const notFound = entry.target.files.get("/404.html");
        file = notFound ? "/404.html" : "/index.html";
        data = notFound ?? entry.target.files.get(file);
        if (notFound) status = 404;
      }
      if (!data) { res.writeHead(404); res.end("File not found."); return; }
      const headers = responseHeaders({}, this.ancestors(id));
      headers["content-type"] = contentType(file);
      if (inspect && path.extname(file).toLowerCase() === ".html" && data.length <= MAX_INJECT_BYTES) data = withInspector(data);
      sendBytes(req, res, status, headers, data); return;
    }
    if (entry.target.kind !== "service") { res.writeHead(404); res.end(); return; }
    const port = entry.target.port;
    const forward = upstreamHeaders(req, this.origin(id));
    // Uncompressed HTML so the inspector can be added to page loads.
    if (inspect) forward["accept-encoding"] = "identity";
    const upstream = http.request({ hostname: "127.0.0.1", port, path: req.url, method: req.method, headers: forward }, (response) => {
      response.on("error", () => res.destroy());
      const html = inspect && /^text\/html/i.test(response.headers["content-type"] ?? "") && !response.headers["content-encoding"] && Number(response.headers["content-length"] ?? 0) <= MAX_INJECT_BYTES;
      if (!html) {
        res.writeHead(response.statusCode ?? 502, responseHeaders(response.headers, this.ancestors(id), undefined, session?.embedded));
        response.pipe(res); return;
      }
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_INJECT_BYTES) { response.destroy(); res.destroy(); return; } chunks.push(chunk); });
      response.on("end", () => {
        const body = withInspector(Buffer.concat(chunks));
        const headers = responseHeaders(response.headers, this.ancestors(id), `${this.origin(id)}${INSPECTOR_PATH}`, session?.embedded);
        delete headers["content-length"];
        res.writeHead(response.statusCode ?? 200, { ...headers, "content-length": body.length });
        res.end(body);
      });
    });
    upstream.setTimeout(60_000, () => upstream.destroy(new Error("Preview timed out")));
    upstream.on("error", () => {
      if (res.headersSent) { res.destroy(); return; }
      if (!isPageLoad(req)) { res.writeHead(502, { "content-type": "text/plain", [UPSTREAM_DOWN]: "1" }); res.end("App server unavailable. Start it on the registered port, then reload."); return; }
      const nonce = randomBytes(16).toString("hex");
      res.writeHead(502, { "content-type": "text/html; charset=utf-8", [UPSTREAM_DOWN]: "1", "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors ${this.ancestors(id)}; base-uri 'none'` });
      res.end(upstreamDownPage(nonce, port, this.shellOrigin(id)));
    });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  }
  /** A display view's origin serves only its viewer and noVNC's modules; the
   * pixels come over the WebSocket (see upgrade). */
  private async display(req: IncomingMessage, res: ServerResponse, entry: RegisteredView, session: PreviewSession): Promise<void> {
    const id = entry.view.id;
    // The viewer's measurements (same-origin POST, checked above). Numbers only.
    if (req.url === DISPLAY_STATS_PATH && req.method === "POST") {
      let body = "";
      for await (const chunk of req) { body += chunk.toString(); if (body.length > 1024) { res.writeHead(413); res.end(); return; } }
      let input: Record<string, any>;
      try { input = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      const num = (value: unknown, max: number) => { const n = Number(value); return Number.isFinite(n) ? Math.min(Math.max(0, Math.round(n * 10) / 10), max) : 0; };
      entry.stats = { at: Date.now(), latencyMs: { p50: num(input.latencyMs?.p50, 60_000), p95: num(input.latencyMs?.p95, 60_000) }, kBps: num(input.kBps, 1e6),
        viewport: { width: num(input.viewport?.width, 10_000), height: num(input.viewport?.height, 10_000), scale: num(input.viewport?.scale, 8) } };
      res.writeHead(204); res.end(); return;
    }
    // A view-only link shows the app and nothing else: its menus would let the
    // viewer drive the one program everyone watching shares.
    if (req.url === DISPLAY_MENU_PATH) { await this.displayMenu(req, res, entry, session.viewOnly === true); return; }
    if (!["GET", "HEAD"].includes(req.method ?? "")) { res.writeHead(405, { Allow: "GET, HEAD" }); res.end(); return; }
    const url = req.url!.split("?")[0]!;
    if (url.startsWith(NOVNC_PATH)) {
      const data = novncFile(url.slice(NOVNC_PATH.length));
      if (!data) { res.writeHead(404); res.end(); return; }
      sendBytes(req, res, 200, { ...responseHeaders({}, this.ancestors(id)), "content-type": "text/javascript; charset=utf-8" }, data); return;
    }
    if (!isPageLoad(req)) { res.writeHead(404); res.end(); return; }
    const nonce = randomBytes(16).toString("hex");
    const body = Buffer.from(displayViewer(nonce, entry.app.name, entry.displayScale ?? 1));
    const headers = responseHeaders({}, this.ancestors(id));
    headers["content-security-policy"] = `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data: blob:; connect-src 'self' ${this.origin(id).replace(/^https:/, "wss:")}; frame-ancestors ${this.ancestors(id)}; worker-src 'none'; base-uri 'none'; form-action 'none'`;
    res.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8", "content-length": body.length });
    res.end(req.method === "HEAD" ? undefined : body);
  }
  /** The app's menu bar for the viewer: HEAD says whether it has one, GET
   * reads it, POST {path} chooses an item (same-origin, checked above). */
  private async displayMenu(req: IncomingMessage, res: ServerResponse, entry: RegisteredView, viewOnly: boolean): Promise<void> {
    const control = viewOnly ? undefined : entry.displayControl;
    const json = (status: number, body: object) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
    if (req.method === "HEAD") { res.writeHead(control ? 204 : 404); res.end(); return; }
    if (!control) { json(404, { error: "This app's menus aren't available." }); return; }
    try {
      if (req.method === "GET") { json(200, { menus: await readMenus(control) }); return; }
      if (req.method !== "POST") { res.writeHead(405, { Allow: "GET, HEAD, POST" }); res.end(); return; }
      let body = "";
      for await (const chunk of req) { body += chunk.toString(); if (body.length > 4096) { res.writeHead(413); res.end(); return; } }
      let path: string[];
      try { path = readMenuPath(JSON.parse(body).path); } catch (error) { json(400, { error: (error as Error).message }); return; }
      await pressMenu(control, path);
      res.writeHead(204); res.end();
    } catch (error) { json(409, { error: (error as Error).message }); }
  }
  /** Relays a viewer's WebSocket to the display's private VNC socket. */
  private displaySocket(req: IncomingMessage, socket: Duplex, head: Buffer, entry: RegisteredView): void {
    this.displays.handleUpgrade(req, socket, head, (ws) => {
      // Not running yet (or any more): the viewer retries while the app starts.
      if (!entry.display) { ws.close(1013, "The display isn't running."); return; }
      const peer = net.connect(entry.display);
      const close = () => { peer.destroy(); ws.terminate(); };
      peer.on("data", (data) => {
        ws.send(data);
        if (ws.bufferedAmount > DISPLAY_BUFFER_BYTES) { peer.pause(); const resume = setInterval(() => { if (ws.bufferedAmount < DISPLAY_BUFFER_BYTES / 2 || ws.readyState !== ws.OPEN) { clearInterval(resume); peer.resume(); } }, 20); }
      });
      ws.on("message", (data) => peer.write(data as Buffer));
      peer.on("error", close); peer.on("close", close);
      ws.on("error", close); ws.on("close", close);
    });
  }
  /** A reviewer's note. Untrusted text: stored bounded, shown as text, and only
   * ever turned into a draft by the owner. Same-origin POSTs only (checked above). */
  private async note(req: IncomingMessage, res: ServerResponse, entry: RegisteredView): Promise<void> {
    let body = "";
    for await (const chunk of req) { body += chunk.toString(); if (body.length > 256_000) { res.writeHead(413); res.end(); return; } }
    let input: Record<string, unknown>;
    try { input = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
    const text = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
    if (!input || typeof input !== "object" || Array.isArray(input)) { res.writeHead(400); res.end(); return; }
    if (input.mark === undefined && input.context === undefined && body.length > 4096) { res.writeHead(413); res.end(); return; }
    const note = text(input.note, 1000);
    if (!note) { res.writeHead(400); res.end("A note needs some text."); return; }
    const viewport = input.viewport as { width?: unknown; height?: unknown } | undefined;
    const path = text(input.path, 2048);
    let shot: ReviewShot | undefined;
    if (input.mark !== undefined) {
      // Public input cannot choose a session, app, Compare image, or capture
      // dimensions beyond a modest viewport. No agent commands are exposed.
      if (!this.session(req, entry.view.id)?.reviewer) { res.writeHead(403); res.end(); return; }
      let mark: Parameters<AppService["annotate"]>[1];
      try {
        const raw = input.mark as Parameters<AppService["annotate"]>[1];
        const notes = raw?.notes !== undefined ? readNotes(raw.notes) : [];
        const strokes = notes.length ? notes.flatMap((item) => item.strokes) : readStrokes(raw?.strokes);
        const elementScrolls = readElementScrolls(raw?.elementScrolls);
        const v = raw.viewport;
        if (!Number.isFinite(v?.width) || !Number.isFinite(v?.height) || v.width < 40 || v.width > 4000 || v.height < 40 || v.height > 4000 || v.width * v.height > 4_000_000) throw Error();
        const scroll = raw.scroll;
        if (scroll && (![scroll.x, scroll.y].every(n => Number.isFinite(n) && n >= 0 && n <= 100_000))) throw Error();
        if (strokes.some(s => s.points.some(([x, y]) => x < 0 || y < 0 || x > 104_000 || y > 104_000))) throw Error();
        // Bound raster work as well as JSON size (long off-screen paths can
        // otherwise consume CPU even though they paint no visible pixels).
        const distance = strokes.reduce((total, s) => total + s.points.reduce((length, p, i) => i ? length + Math.hypot(p[0] - s.points[i - 1][0], p[1] - s.points[i - 1][1]) : length, 0), 0);
        if (distance > 50_000) throw Error();
        mark = { appId: entry.app.id, viewId: entry.view.id, strokes, ...(notes.length ? { notes } : {}), viewport: v, path: text(raw.path, 2048), scroll, elementScrolls, dpr: 1, theme: raw.theme === "dark" ? "dark" : "light", signals: { unknown: true } };
      } catch { res.writeHead(400); res.end("Invalid or oversized annotation. Try fewer marks or a narrower preview."); return; }
      if (this.capturing || Date.now() < this.captureAfter) { res.writeHead(429); res.end("Please wait a moment before sending another picture."); return; }
      this.capturing = true;
      this.captureAfter = Date.now() + 10_000;
      try { shot = await this.captureNote?.(entry, mark); }
      catch { res.writeHead(502); res.end("Could not take the picture. Your note has not been sent; please retry."); return; }
      finally { this.capturing = false; }
      if (!this.session(req, entry.view.id) || this.registry.getView(entry.view.id) !== entry) { res.writeHead(401); res.end(); return; }
    }
    this.registry.addNote(entry.view.id, {
      ...(shot ? { shot } : {}),
      ...(input.context ? { context: text(input.context, 8000) } : {}),
      id: randomBytes(8).toString("hex"), at: Date.now(), note, selector: text(input.selector, 300), text: text(input.text, 200),
      path: path.startsWith("/") ? path : "/", viewport: { width: Number(viewport?.width) || 0, height: Number(viewport?.height) || 0 },
    });
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ screenshot: Boolean(shot) }));
  }
  /** Server errors for the shell's Console: since the page loaded ("page"),
   *  or since the last answer's `now`. The owner's only: a server's log is not
   *  for people with a shared link. */
  private serverErrors(req: IncomingMessage, res: ServerResponse, entry: RegisteredView, session: { reviewer?: boolean }): void {
    const cors = { "access-control-allow-origin": this.shellOrigin(entry.view.id), "access-control-allow-credentials": "true", vary: "Origin" };
    if (session.reviewer) { res.writeHead(403, cors); res.end(); return; }
    const raw = new URL(req.url!, "http://gateway").searchParams.get("since");
    const since = raw === "page" || raw === null ? (entry.loadedAt ?? Date.now()) - 1 : Number(raw);
    const found = Number.isFinite(since) ? this.registry.serverErrors?.(entry.view.id, since) : undefined;
    res.writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(found ?? { now: Date.now(), lines: [] }));
  }
  /** The view's scenarios for the shell's switcher, and the one it's in: this
   *  browser's for a web page, the app's for a desktop app. */
  private scenarios(res: ServerResponse, entry: RegisteredView, session: PreviewSession): void {
    const { scenarios, problems } = loadScenarios(entry.workspace);
    const kind = scenarioKind(entry);
    const own = scenariosFor(scenarios, entry.app.name, entry.view.name, kind);
    const active = kind === "desktop" ? entry.scenario : session.scenario;
    res.writeHead(200, { "access-control-allow-origin": this.shellOrigin(entry.view.id), "access-control-allow-credentials": "true", vary: "Origin", "content-type": "application/json" });
    res.end(JSON.stringify({ kind, scenarios: summarize(own, problems, entry.app.createdAt, kind), active: active ? { id: active.id, name: active.name, ...(active.simulated ? { simulated: active.simulated } : {}) } : null }));
  }
  /** Puts this browser in a scenario (or back in none, for an empty body) and
   *  returns the plan the shell walks through: pages to open and steps to take.
   *  A "fresh" scenario also expires the app's cookies this browser sent, so it
   *  starts as a new visitor. Only the shell's origin may ask. */
  private async enterScenario(req: IncomingMessage, res: ServerResponse, entry: RegisteredView, session: PreviewSession): Promise<void> {
    const shell = this.shellOrigin(entry.view.id);
    const cors = { "access-control-allow-origin": shell, "access-control-allow-credentials": "true", vary: "Origin" };
    if (req.headers.origin !== shell) { res.writeHead(403); res.end(); return; }
    // A view-only link shows the app and nothing else: no switching scenarios,
    // which for a desktop app would restart it for everyone watching.
    if (session.viewOnly) { res.writeHead(403, cors); res.end(); return; }
    let body = "";
    for await (const chunk of req) { body += chunk.toString(); if (body.length > 64) { res.writeHead(413, cors); res.end(); return; } }
    const id = body.trim();
    const json = (status: number, value: object) => { res.writeHead(status, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    // A desktop app is one program for everyone watching it: its scenario
    // restarts it, and the steps run in its window before this answers.
    if (scenarioKind(entry) === "desktop") {
      if (!this.registry.desktopScenario) { json(400, { error: "Desktop scenarios aren't available on this machine." }); return; }
      try { json(200, await this.registry.desktopScenario(entry.view.id, id)); }
      catch (error) { json(400, { error: (error as Error).message }); }
      return;
    }
    if (!id) {
      session.scenario = undefined;
      res.writeHead(200, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify({ plan: null })); return;
    }
    let plan: ScenarioPlan;
    try {
      const own = scenariosFor(loadScenarios(entry.workspace).scenarios, entry.app.name, entry.view.name, "web");
      plan = planScenario(own, id, "web");
    } catch (error) {
      res.writeHead(400, { ...cors, "content-type": "application/json" }); res.end(JSON.stringify({ error: (error as Error).message })); return;
    }
    session.scenario = plan;
    const headers: OutgoingHttpHeaders = { ...cors, "content-type": "application/json" };
    if (plan.fresh) {
      const names = (req.headers.cookie ?? "").split(";").map((part) => part.split("=", 1)[0]!.trim()).filter((name) => name && name !== COOKIE && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name));
      const expire = (name: string) => `${name}=; Path=/; Max-Age=0`;
      headers["set-cookie"] = names.map((name) => session.embedded ? partitionCookie(expire(name)) : expire(name));
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify({ plan }));
  }
  /** Compare shots for the shell: the list, or one PNG by index. */
  private compare(req: IncomingMessage, res: ServerResponse, entry: RegisteredView): void {
    const shots = entry.shots ?? [];
    const cors = { "access-control-allow-origin": this.shellOrigin(entry.view.id), "access-control-allow-credentials": "true", vary: "Origin" };
    const index = req.url === COMPARE_PATH ? -1 : Number(req.url!.slice(COMPARE_PATH.length + 1));
    if (index < 0) {
      res.writeHead(200, { ...cors, "content-type": "application/json" });
      res.end(JSON.stringify({ shots: shots.map((shot, i) => ({ index: i, revision: shot.revision, at: shot.at })) })); return;
    }
    const shot = Number.isInteger(index) ? shots[index] : undefined;
    if (!shot) { res.writeHead(404, cors); res.end(); return; }
    res.writeHead(200, { ...cors, "content-type": "image/png", "content-length": shot.png.length });
    res.end(shot.png);
  }
  /** Long poll from the trusted shell (same-site, credentialed CORS): answers
   * when the view's revision differs from `after`, or after 25 seconds. */
  private revision(req: IncomingMessage, res: ServerResponse, entry: RegisteredView): void {
    const id = entry.view.id;
    const after = Number(new URL(req.url!, "http://gateway").searchParams.get("after"));
    let timer: NodeJS.Timeout | undefined;
    const onRevision = (viewId: string) => { if (viewId === id) send(); };
    const cleanup = () => { clearTimeout(timer); this.registry.off("revision", onRevision); };
    const send = () => {
      cleanup();
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": this.shellOrigin(id), "access-control-allow-credentials": "true", vary: "Origin" });
      res.end(JSON.stringify({ revision: entry.revision, path: entry.lastPath ?? "/" }));
    };
    if (entry.revision !== after) { send(); return; }
    this.registry.on("revision", onRevision);
    timer = setTimeout(send, 25_000);
    res.on("close", cleanup);
  }
  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const entry = this.entry(req);
    const session = entry && this.session(req, entry.view.id);
    const display = entry?.target.kind === "display";
    if (!entry || !session || (entry.target.kind !== "service" && !(display && req.url === DISPLAY_SOCKET_PATH)) || req.headers.origin !== this.origin(entry.view.id) || req.headers.upgrade?.toLowerCase() !== "websocket" || !req.url?.startsWith("/") || req.url.startsWith("//")) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return;
    }
    this.track(entry.view.id, socket, session);
    if (display) { this.displaySocket(req, socket, head, entry); return; }
    if (entry.target.kind !== "service") return;
    const port = entry.target.port;
    const upstream = http.request({ hostname: "127.0.0.1", port, path: req.url, headers: { ...upstreamHeaders(req, this.origin(entry.view.id)), connection: "Upgrade", upgrade: "websocket" } });
    upstream.setTimeout(10_000, () => upstream.destroy());
    upstream.on("upgrade", (response, peer, upstreamHead) => {
      peer.setTimeout(0);
      this.track(entry.view.id, peer, session);
      const headers = cleanHeaders(response.headers);
      delete headers["set-cookie"];
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${Object.entries(headers).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${value}\r\n`).join("")}\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) peer.write(head);
      socket.on("error", () => peer.destroy()); peer.on("error", () => socket.destroy());
      socket.on("close", () => peer.destroy()); peer.on("close", () => socket.destroy());
      socket.pipe(peer).pipe(socket);
    });
    upstream.on("response", (response) => { response.resume(); socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    upstream.end();
  }
}
