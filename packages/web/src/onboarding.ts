// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
//
// The two first-run choices: where agents run, and which AI accounts they use.

import { modelAuthApiKeyProvider, type RuntimeInfo } from "@bivy/core";

export type RunPlace = "cloud" | "own";

const PLACE_KEY = "bivy:run-place";
const AI_DONE_KEY = "bivy:connect-ai-done";

export function readRunPlace(): RunPlace | null {
  const value = localStorage.getItem(PLACE_KEY);
  return value === "cloud" || value === "own" ? value : null;
}

export function rememberRunPlace(place: RunPlace | null): void {
  if (place) localStorage.setItem(PLACE_KEY, place);
  else localStorage.removeItem(PLACE_KEY);
}

export function connectAiDone(): boolean {
  return localStorage.getItem(AI_DONE_KEY) === "1";
}

export function rememberConnectAiDone(): void {
  localStorage.setItem(AI_DONE_KEY, "1");
}

/** Whether sign-ins can start: the machine the agents use is connected. A node
 *  reached directly (served by the node itself, or `?local=1`) has no selected
 *  machine id, so its open socket is the machine. */
export function signInMachineOnline(connection: { status: string; currentNodeId?: string | null }, direct: boolean): boolean {
  return connection.status === "online" && (direct || Boolean(connection.currentNodeId));
}

/** Where a sign-in made from this device is kept. On your own computer it stays
 *  on that machine and never joins the account vault. On Bivy Cloud, including
 *  any `eph-` machine, it joins the account vault so a new disk can receive it
 *  from another machine that is online. The vault is encrypted; the control
 *  plane cannot read it. */
export function signInSync(nodeId: string | null | undefined, place: RunPlace | null = readRunPlace()): "node" | undefined {
  return place !== "cloud" && !nodeId?.startsWith("eph-") ? "node" : undefined;
}

/** The AI subscriptions offered first. Each row is a provider sign-in; which
 *  agent uses it comes from the runtime catalog, not from this table. */
export interface AiAccount {
  provider: string;
  name: string;
  plan: string;
}

export const AI_ACCOUNTS: readonly AiAccount[] = [
  { provider: "anthropic", name: "Claude", plan: "Pro or Max plan" },
  { provider: "openai-codex", name: "ChatGPT", plan: "Plus or Pro plan" },
  { provider: "google-ai-ultra", name: "Google", plan: "AI Pro or Ultra plan" },
];

const usesProvider = (runtime: RuntimeInfo, provider: string) => {
  const declared = runtime.credentialRequirements?.providers ?? [];
  return declared.includes(provider) || declared.includes(modelAuthApiKeyProvider(provider));
};

/** The agent to use once these providers are connected: the selected one when
 *  it names one of them, otherwise the first available agent that does. A
 *  plan's own agent wins over one that names no provider (it would need a model
 *  picked first). Undefined when no change is needed or possible. */
export function agentForProviders(runtimes: readonly RuntimeInfo[], selectedId: string, connected: readonly string[]): RuntimeInfo | undefined {
  if (connected.length === 0) return undefined;
  const available = runtimes.filter((runtime) => String(runtime.status ?? "available") === "available");
  const selected = available.find((runtime) => runtime.id === selectedId);
  if (selected && connected.some((provider) => usesProvider(selected, provider))) return undefined;
  for (const provider of connected) {
    const match = available.find((runtime) => usesProvider(runtime, provider));
    if (match) return match;
  }
  return undefined;
}
