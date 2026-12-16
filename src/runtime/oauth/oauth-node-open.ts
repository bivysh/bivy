// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { getModelOAuthProvider } from "./model-oauth-providers.js";

export interface OpenableOAuthLogin {
  provider: string;
  status: string;
  authUrl?: string;
}

export type OAuthNodeOpenResult = { opened: true } | { opened: false; error: string };

/**
 * Open only the provider authorization URL generated for an active ceremony.
 * The URL is checked against Bivy's owned provider registry before reaching the
 * injected desktop opener, so this can never become an arbitrary remote-URL API.
 */
export function openOAuthLoginOnNode(
  login: OpenableOAuthLogin | undefined,
  opener: (url: string) => boolean,
): OAuthNodeOpenResult {
  if (!login?.authUrl || login.status !== "waiting") return { opened: false, error: "Login is no longer waiting for authorization." };
  const provider = getModelOAuthProvider(login.provider);
  const allowed = [provider?.authorizeUrl, ...(provider?.alternateAuthorizeUrls ?? [])].filter((u): u is string => Boolean(u));
  if (allowed.length === 0) return { opened: false, error: "Provider does not use a browser authorization page." };
  let actual: URL;
  try {
    actual = new URL(login.authUrl);
  } catch {
    return { opened: false, error: "Authorization URL is invalid." };
  }
  const matches = allowed.some((candidate) => {
    try {
      const expected = new URL(candidate);
      return actual.protocol === "https:" && actual.origin === expected.origin && actual.pathname === expected.pathname;
    } catch {
      return false;
    }
  });
  if (!matches) {
    return { opened: false, error: "Authorization URL did not match the provider." };
  }
  return opener(actual.toString())
    ? { opened: true }
    : { opened: false, error: "This machine cannot open a graphical browser." };
}
