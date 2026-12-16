// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad

/** What the Apps sheet opens at: a session's apps, one app, or straight into a
 *  view (a web view on `path` or in a `scenario`; a backend view at `item`, a request or query). */
export type AppsSheetRequest = {
  sessionId: string;
  appId?: string;
  openView?: { viewId: string; path?: string; scenario?: string; item?: string };
  /** Auto-adopt and open this detected workspace server port on load (1-tap Preview). */
  openOfferPort?: number;
};

type Listener = (request: AppsSheetRequest) => void;
const listeners = new Set<Listener>();

/** Transcript cards ask the app shell to open the Apps sheet instead of owning
 *  it. Their rows remount whenever history is re-rendered (after a turn,
 *  reconnect, resync), which would close a preview someone is looking at. */
export function requestAppsSheet(request: AppsSheetRequest): void {
  for (const listener of listeners) listener(request);
}

export function onAppsSheetRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
