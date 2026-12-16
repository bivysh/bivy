// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// Bivy's provider catalog joined with live Pi status and Bivy credentials.
// Static product metadata comes from @bivy/core; Pi is an optional freshness
// overlay rather than the authority or a prerequisite for listing providers.

import { BIVY_PROVIDER_CATALOG, bivyProvider } from "./bivy-provider-catalog.js";
import { checkAntigravityAuthStatus } from "./antigravity-auth.js";
import { listPiProviders } from "./pi-oauth.js";
import { joinProviderCatalog, type ProviderAuthInfo, type ProviderCatalogEntry } from "../credentials/api.js";

export type { ProviderAuthInfo };

/** Pure baseline/live merge, exported for alternate runtime bridges and tests. */
export function overlayProviderCatalog(live: readonly ProviderCatalogEntry[]): ProviderCatalogEntry[] {
  const byId = new Map<string, ProviderCatalogEntry>();
  for (const provider of BIVY_PROVIDER_CATALOG) {
    byId.set(provider.id, {
      id: provider.id,
      name: provider.name,
      oauth: provider.authMethods.some((method) => method.kind === "oauth"),
      configured: false,
    });
  }

  for (const row of live) {
    const rawId = row.id.trim().toLowerCase();
    if (!rawId) continue;
    const definition = bivyProvider(rawId);
    const id = definition?.id ?? rawId;
    const previous = byId.get(id);
    byId.set(id, {
      id,
      // Bivy owns names for registered identities; live catalogs name unknowns.
      name: definition?.name ?? (row.name || previous?.name || id),
      oauth: previous?.oauth === true || row.oauth,
      configured: previous?.configured === true || row.configured,
      // Preserve the live source/freshness signal (stored, environment, etc.).
      ...(row.source ? { source: row.source } : previous?.source ? { source: previous.source } : {}),
    });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Enumerate Bivy's baseline providers, overlaid with Pi's live auth status and
 *  native Antigravity CLI (`agy login --status`) authentication. */
export async function listProviders(credsDir: string, piDir: string): Promise<ProviderAuthInfo[]> {
  const [live, agySignedIn] = await Promise.all([
    listPiProviders(credsDir, piDir).catch(() => []),
    checkAntigravityAuthStatus().catch(() => false),
  ]);
  const providers = await joinProviderCatalog(credsDir, overlayProviderCatalog(live));
  if (!agySignedIn) return providers;
  return providers.map((provider) =>
    provider.id === "google-ai-ultra" && !provider.configured
      ? { ...provider, configured: true, kind: "oauth", source: "antigravity-cli" }
      : provider,
  );
}
