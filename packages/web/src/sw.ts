// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
/// <reference lib="webworker" />
//
// Bivy's custom service worker (vite-plugin-pwa `injectManifest` source).
//
// Why this file exists: the previous `generateSW` strategy produced a
// precache-only Workbox worker with no `push`/`notificationclick` handlers, so
// even though the client subscribed and the control plane sent Web Push
// messages, the browser had nothing to display. The push-delivery half used to
// live in the deleted legacy `public/service-worker.js`; this restores it while
// keeping the app-shell precaching Workbox already gave us.

import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from "workbox-precaching";
import { NavigationRoute, registerRoute } from "workbox-routing";
import { receiveShare } from "./shareInbox.js";

declare const self: ServiceWorkerGlobalScope & typeof globalThis;

// --- App shell precache (same behavior as the old generateSW build) ---------
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// Content-hashed lazy JS/CSS chunks excluded from precache (diagrams, charts,
// terminal, syntax highlighter, lazy routes) are immutable and cached on first
// use so mobile installs/updates stay lean without losing offline availability.
const LAZY_ASSETS_CACHE = "bivy-lazy-assets-v1";
registerRoute(
  ({ request, url }) =>
    request.method === "GET" &&
    url.origin === self.location.origin &&
    url.pathname.startsWith("/assets/") &&
    (url.pathname.endsWith(".js") || url.pathname.endsWith(".css")),
  async ({ request }) => {
    const cache = await caches.open(LAZY_ASSETS_CACHE);
    const hit = await cache.match(request);
    if (hit) return hit;
    const res = await fetch(request);
    if (res.ok) void cache.put(request, res.clone());
    return res;
  },
);

// SPA navigation fallback to the precached index.html, except for routes the
// control plane owns and must reach the network:
//  - /api, /ws: API + WebSocket.
//  - /auth: full-page sign-in navigations (OAuth start/callback, magic-link
//    consume) that must reach the server so it can 302 to GitHub / redirect
//    back with the session. Mirrors the old `navigateFallbackDenylist`.
//  - /widget-frame.html: the chat widget frame, whose sandboxing policy is a
//    response header only the network copy carries.
registerRoute(
  new NavigationRoute(createHandlerBoundToURL("index.html"), {
    denylist: [/^\/api/, /^\/ws/, /^\/auth/, /^\/widget-frame\.html$/],
  }),
);

// Share target (see vite.config.ts): a multipart POST from the OS share sheet.
// Keep what was shared on this device and open the landing; nothing is uploaded.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "POST" || url.origin !== self.location.origin || url.pathname !== "/share") return;
  event.respondWith(receiveShare(event.request, caches).then((to) => Response.redirect(to, 303), () => Response.redirect("/share", 303)));
});

// `registerType: 'prompt'` — never activate a waiting worker mid-session. The
// page posts SKIP_WAITING when the user opts into the "Update ready" prompt.
self.addEventListener("message", (event) => {
  if ((event.data as { type?: string } | undefined)?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

// --- Web Push: display incoming notifications -------------------------------
// Payload shape sent by the control plane (`sendPushToAccount`):
//   { title, body, kind, nodeId, sessionId, url }
interface PushPayload {
  title?: string;
  body?: string;
  kind?: string;
  sessionId?: string;
  url?: string;
  /** A finished session with an app preview: offer to show it. */
  showMe?: boolean;
}

function readPushPayload(data: PushMessageData | null): PushPayload {
  if (!data) return {};
  try {
    return data.json() as PushPayload;
  } catch {
    return { body: data.text() || "" };
  }
}

self.addEventListener("push", (event) => {
  const payload = readPushPayload(event.data);
  const title = payload.title || "Bivy";
  const options: NotificationOptions = {
    body: payload.body || "Open Bivy to continue.",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    // Collapse repeat notifications for the same session/kind instead of stacking.
    // Reviewer notes keep their own slot, so they don't replace a "finished".
    tag: payload.kind === "app_notes" && payload.sessionId ? `${payload.sessionId}:notes` : payload.sessionId || payload.kind || "bivy",
    data: { url: payload.url || "/" },
    // Where supported (not iOS): capture the app now, from the notification.
    ...(payload.showMe ? { actions: [{ action: "show", title: "Show me the app" }] } : {}),
  } as NotificationOptions;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data as { url?: string } | undefined;
  const url = new URL(data?.url || "/", self.location.origin);
  if (event.action === "show") url.searchParams.set("show", "1");
  const target = url.href;
  event.waitUntil(
    (async () => {
      const clientsList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of clientsList) {
        if ("focus" in client) {
          await client.focus();
          if ("navigate" in client) {
            await client.navigate(target);
          }
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
