// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { useEffect, useMemo, useRef, useState } from "react";
import type { AppState, CredentialRecordSummary, EphemeralModelKeyInfo, LocalModelEndpointResult } from "@bivy/core";
import { BIVY_PROVIDER_CATALOG, mergeCredentialItems, migrateBrowserModelKeys, migrateNodeCredentialSummaries, signInLabel, signInStatus } from "@bivy/core";
import { controller } from "../store/useStore.js";
import { OauthStep } from "./ProviderConnect.js";
import { ConfirmDialog } from "./AppDialog.js";
import { Badge } from "./Badge.js";
import { NativeCredentialImport } from "./NativeCredentialImport.js";
import { AI_ACCOUNTS } from "../onboarding.js";

type CatalogProvider = { id: string; name: string; oauth?: boolean; apiKey?: boolean; reference?: boolean; help?: string };
type Availability = "account" | "node" | "device";
type VaultItem = {
  provider: string;
  providerName: string;
  label: string;
  kind: "api_key" | "oauth" | "reference" | "environment";
  availability: Availability;
  record?: CredentialRecordSummary;
  device?: EphemeralModelKeyInfo;
  ambient?: boolean;
};

const BASE_PROVIDERS: CatalogProvider[] = BIVY_PROVIDER_CATALOG.map((provider) => ({
  id: provider.id,
  name: provider.name,
  oauth: provider.authMethods.some((method) => method.kind === "oauth"),
  apiKey: provider.authMethods.some((method) => method.kind === "api_key"),
  reference: provider.authMethods.some((method) => method.kind === "reference"),
  help: provider.authMethods.find((method) => method.kind === "api_key")?.helpUrl,
}));

const CUSTOM_PRESETS = [
  { id: "ollama", name: "Ollama", baseUrl: "http://localhost:11434/v1", api: "openai-completions" },
  { id: "lmstudio", name: "LM Studio", baseUrl: "http://localhost:1234/v1", api: "openai-completions" },
  { id: "vllm", name: "vLLM", baseUrl: "http://localhost:8000/v1", api: "openai-completions" },
] as const;

const keyOf = (provider: string, label: string) => `${provider}\u0000${label || "default"}`;

function SignInBadge({ endsAt }: { endsAt?: number }) {
  const status = signInStatus(endsAt);
  if (!status || status.state === "active") return null;
  return <Badge tone={status.state === "ended" ? "danger" : "warn"}>{signInLabel(status)}</Badge>;
}

const friendlyName = (providerId: string, fallback: string) =>
  AI_ACCOUNTS.find((account) => account.provider === providerId)?.name ?? fallback;

const titleFor = (item: VaultItem) => {
  const base = friendlyName(item.provider, item.providerName);
  return item.label === "default" ? base : `${base} — ${item.label}`;
};
const methodLabel = (kind: VaultItem["kind"]) =>
  kind === "oauth" ? "Subscription" : kind === "reference" ? "Password manager" : kind === "environment" ? "Environment" : "API key";
const availabilityLabel = (value: Availability) =>
  value === "account" ? "All my machines" : value === "node" ? "Only this machine" : "Only this device";

export function CredentialVault({ state, initialProvider = null }: { state: AppState; initialProvider?: string | null }) {
  const status = state.connection.status;
  const currentNodeId = state.connection.currentNodeId;
  const nodes = state.connection.nodes;
  const providers = state.catalogs.providers;
  const repos = state.catalogs.repos;
  const credentialRecords = state.settings.credentialRecords;
  const credentialPresets = state.settings.credentialPresets;
  const localModels = state.settings.localModels;
  const oauth = state.presentation.oauth;
  const [deviceKeys, setDeviceKeys] = useState<EphemeralModelKeyInfo[]>([]);
  const [view, setView] = useState<"list" | "add" | "detail" | "import">(() => initialProvider ? "add" : "list");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState(() => initialProvider ?? "");
  const [method, setMethod] = useState<"api_key" | "oauth" | "reference">(() => {
    if (!initialProvider) return "api_key";
    return BASE_PROVIDERS.find((p) => p.id === initialProvider)?.oauth ? "oauth" : "api_key";
  });
  const [label, setLabel] = useState("");
  const [secret, setSecret] = useState("");
  const [customName, setCustomName] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customApi, setCustomApi] = useState("openai-completions");
  const [customModels, setCustomModels] = useState("");
  const [customMode, setCustomMode] = useState(false);
  const [verification, setVerification] = useState<LocalModelEndpointResult | null>(null);
  const [availability, setAvailability] = useState<Availability>("account");
  const [assignmentProject, setAssignmentProject] = useState(state.draft.repo ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<VaultItem | null>(null);
  const [oauthRecovery, setOauthRecovery] = useState(() => controller.getOAuthBrowserRecovery());
  const importButton = useRef<HTMLButtonElement>(null);
  const previousView = useRef(view);
  useEffect(() => {
    if (previousView.current === "import" && view === "list") importButton.current?.focus();
    previousView.current = view;
  }, [view]);

  const refreshDevice = () => controller.listEphemeralModelKeys().then(setDeviceKeys).catch(() => setDeviceKeys([]));
  const refresh = () => {
    controller.listProviders();
    controller.listCredentialRecords();
    controller.getCredentialPresets();
    void refreshDevice();
  };
  useEffect(() => {
    controller.listProviders();
    controller.listCredentialRecords();
    controller.getCredentialPresets();
    controller.listLocalModels();
    controller.listRepos();
    void controller.listEphemeralModelKeys().then(setDeviceKeys).catch(() => setDeviceKeys([]));
  }, [currentNodeId]);

  // OAuth completion clears the shared OAuth state. Return to the saved
  // provider detail with clear confirmation instead of leaving a dead form.
  const oauthAttempt = useRef<{ provider: string; label: string; renewing?: boolean } | null>(null);
  const pendingOauthDetail = useRef<string | null>(null);
  useEffect(() => {
    if (oauth) {
      if (!oauthAttempt.current || oauthAttempt.current.provider !== (oauth.provider || provider)) {
        oauthAttempt.current = { provider: oauth.provider || provider, label: label.trim().toLowerCase() || "default" };
      }
      return;
    }
    if (!oauthAttempt.current) return;
    const completed = oauthAttempt.current;
    oauthAttempt.current = null;
    pendingOauthDetail.current = keyOf(completed.provider, completed.label);
    setMessage(completed.renewing ? "Subscription sign-in renewed." : "Sign-in complete.");
    refresh();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [oauth]);

  const catalog = useMemo(() => {
    const by = new Map(BASE_PROVIDERS.map((p) => [p.id, p]));
    for (const p of providers) by.set(p.id, { ...by.get(p.id), id: p.id, name: p.name || p.id, oauth: p.oauth ?? by.get(p.id)?.oauth });
    for (const r of credentialRecords) if (!by.has(r.provider)) by.set(r.provider, { id: r.provider, name: r.provider });
    for (const k of deviceKeys) if (!by.has(k.provider)) by.set(k.provider, { id: k.provider, name: k.provider });
    for (const endpoint of localModels) by.set(endpoint.id, { id: endpoint.id, name: endpoint.name || endpoint.id });
    return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [providers, credentialRecords, deviceKeys, localModels]);
  const providerName = (id: string) => catalog.find((p) => p.id === id)?.name || id;

  const items = useMemo(() => {
    const out = new Map<string, VaultItem>();
    const logicalItems = mergeCredentialItems(
      migrateBrowserModelKeys(deviceKeys),
      migrateNodeCredentialSummaries(credentialRecords, currentNodeId || "current-node"),
    );
    for (const item of logicalItems) {
      const record = credentialRecords.find((candidate) => candidate.provider === item.provider && candidate.label === item.label);
      const device = deviceKeys.find((candidate) => candidate.provider === item.provider && candidate.label === item.label);
      out.set(keyOf(item.provider, item.label), {
        provider: item.provider,
        providerName: providerName(item.provider),
        label: item.label,
        kind: item.kind,
        availability: item.availability.account ? "account" : device?.scope === "device" ? "device" : "node",
        ...(record ? { record } : {}),
        ...(device ? { device } : {}),
      });
    }
    for (const p of providers) if (p.configured && ![...out.values()].some((item) => item.provider === p.id)) {
      out.set(keyOf(p.id, "default"), {
        provider: p.id, providerName: p.name || p.id, label: "default",
        kind: p.kind === "oauth" ? "oauth" : "environment", availability: "node", ambient: true,
      });
    }
    for (const endpoint of localModels) if (!out.has(keyOf(endpoint.id, "default"))) {
      out.set(keyOf(endpoint.id, "default"), {
        provider: endpoint.id, providerName: endpoint.name || endpoint.id, label: "default",
        kind: "api_key", availability: endpoint.scope === "machine" ? "node" : "account",
      });
    }
    return [...out.values()].sort((a, b) => titleFor(a).localeCompare(titleFor(b)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credentialRecords, providers, currentNodeId, deviceKeys, catalog, localModels]);

  const selected = selectedKey ? items.find((item) => keyOf(item.provider, item.label) === selectedKey) : undefined;
  useEffect(() => {
    if (!pendingOauthDetail.current || !items.some((item) => keyOf(item.provider, item.label) === pendingOauthDetail.current)) return;
    setSelectedKey(pendingOauthDetail.current);
    pendingOauthDetail.current = null;
    setView("detail");
  }, [items]);
  const providerCounts = useMemo(() => new Map(items.map((item) => [item.provider, items.filter((x) => x.provider === item.provider).length])), [items]);

  const resetAdd = (id = "") => {
    setProvider(id); setMethod("api_key"); setLabel(""); setSecret(""); setCustomName(""); setCustomBaseUrl(""); setCustomApi("openai-completions"); setCustomModels(""); setCustomMode(false); setVerification(null); setAvailability("account"); setError(null); setMessage(null);
  };

  /** Start or renew an OAuth subscription directly in 1 click without an extra confirmation page. */
  const startSubscriptionFlow = async (providerId: string, accountLabel = "default", scope: Availability = "account", renewing = false) => {
    setError(null);
    setMessage(null);
    if (status !== "online") {
      setError("Connect an online machine to complete subscription sign-in.");
      return;
    }
    const cleanAccount = accountLabel.trim().toLowerCase() || "default";
    if (deviceKeys.some((record) => record.provider === providerId && record.label === cleanAccount)) {
      await controller.removeEphemeralModelKey(providerId, cleanAccount).catch(() => {});
    }
    oauthAttempt.current = { provider: providerId, label: cleanAccount, renewing };
    setProvider(providerId);
    setLabel(cleanAccount === "default" ? "" : cleanAccount);
    setMethod("oauth");
    setAvailability(scope === "node" ? "node" : "account");
    controller.startOauth(providerId, cleanAccount, scope === "node" ? "node" : "account");
    if (view === "list") {
      setSelectedKey(renewing ? keyOf(providerId, cleanAccount) : null);
      setView(renewing ? "detail" : "add");
    }
  };

  const save = async () => {
    const id = provider.trim().toLowerCase();
    const account = label.trim().toLowerCase() || "default";
    if (!id) return;
    const catalogKnown = !customMode && (BASE_PROVIDERS.some((entry) => entry.id === id)
      || (providers.some((entry) => entry.id === id) && !localModels.some((entry) => entry.id === id))
      || items.some((entry) => entry.provider === id && !localModels.some((model) => model.id === id)));
    if (catalogKnown && method !== "oauth" && !secret.trim()) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      if (!catalogKnown) {
        if (status !== "online") throw new Error("Connect a machine to configure a custom model endpoint.");
        if (!customBaseUrl.trim()) throw new Error("A custom provider needs a base URL.");
        const savedId = await controller.saveLocalModel({
          providerId: id,
          name: customName.trim() || id,
          baseUrl: customBaseUrl.trim(),
          api: customApi,
          ...(secret.trim() ? { apiKey: secret.trim() } : {}),
          models: customModels.split(/[,\n]/).map((model) => model.trim()).filter(Boolean).map((modelId) => ({ id: modelId, name: modelId })),
        });
        controller.listLocalModels();
        refresh();
        setMessage("Custom endpoint saved.");
        setSelectedKey(keyOf(savedId, "default"));
        setView("detail");
        return;
      }
      if (method === "oauth") {
        await startSubscriptionFlow(id, account, availability, false);
        return;
      }
      if (method === "api_key") {
        const nodeRecord = credentialRecords.find((record) => record.provider === id && record.label === account);
        const deviceRecord = deviceKeys.find((record) => record.provider === id && record.label === account);
        if (availability === "device" && nodeRecord && status !== "online") {
          throw new Error("Connect a machine to remove its existing copy before making this credential device-only.");
        }
        if (availability === "account" || availability === "device") {
          await controller.setEphemeralModelKey(id, secret.trim(), availability === "device" ? "device" : "account", account);
        } else if (deviceRecord) {
          await controller.removeEphemeralModelKey(id, account);
        }
        if (availability === "device") {
          if (nodeRecord) await controller.removeCredential(id, account);
        } else if (status !== "online") {
          if (availability === "node") throw new Error("Connect to the machine where this key should be stored.");
        } else {
          await controller.setCredential(id, account, { key: secret.trim(), sync: availability === "node" ? "node" : "account" });
        }
      } else {
        if (status !== "online") throw new Error("Connect a machine to add a password-manager reference.");
        if (deviceKeys.some((record) => record.provider === id && record.label === account)) await controller.removeEphemeralModelKey(id, account);
        await controller.setCredential(id, account, { ref: secret.trim(), sync: availability === "account" ? "account" : "node" });
      }
      setMessage("Credential saved.");
      setSecret("");
      refresh();
      setSelectedKey(keyOf(id, account));
      setView("detail");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const assign = async (preset: string, providerId: string, account: string, success: string) => {
    setBusy(true); setError(null);
    try {
      await controller.setPresetMapping(preset, providerId, account);
      setMessage(success);
      controller.getCredentialPresets();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (item: VaultItem) => {
    setBusy(true); setError(null);
    try {
      if (localModels.some((model) => model.id === item.provider)) controller.removeLocalModel(item.provider);
      if (item.device) await controller.removeEphemeralModelKey(item.provider, item.label);
      if (item.record) await controller.removeCredential(item.provider, item.label);
      setConfirmDelete(null);
      setView("list"); setSelectedKey(null); refresh();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const openAdd = (id = "", oauthFirst = false) => {
    setSelectedKey(null);
    resetAdd(id);
    setQuery("");
    if (oauthFirst) setMethod("oauth");
    setView("add");
  };

  if (view === "import") return <NativeCredentialImport state={state} onBack={() => { setView("list"); refresh(); }} />;

  if (view === "add") {
    const chosen = catalog.find((p) => p.id === provider) ?? (provider ? { id: provider, name: provider } : undefined);
    if (!chosen) {
      const matches = catalog.filter((p) => `${p.name} ${p.id} ${friendlyName(p.id, "")}`.toLowerCase().includes(query.toLowerCase()));
      const plans = AI_ACCOUNTS.filter((account) => matches.some((p) => p.id === account.provider));
      const hosted = matches.filter((p) => !plans.some((account) => account.provider === p.id));
      const choose = (p: CatalogProvider) => { resetAdd(p.id); setProvider(p.id); if (p.oauth) setMethod("oauth"); };
      return <div className="settings-form credential-vault">
        <button type="button" className="btn link" onClick={() => setView("list")}>‹ Credentials</button>
        <div>
          <h3>Add model access</h3>
          <p className="muted small">Connect an AI subscription you already pay for, paste an API key, or link a local model server.</p>
        </div>
        <input autoFocus className="picker-search" placeholder="Search providers…" aria-label="Search providers" value={query} onChange={(e) => setQuery(e.target.value)} />
        {plans.length > 0 && <>
          <div className="vault-picker-label">Subscriptions</div>
          <div className="picker-list">
            {plans.map((account) => {
              const connectedCount = providerCounts.get(account.provider) ?? 0;
              return (
                <button type="button" key={account.provider} className="picker-item" onClick={() => choose(catalog.find((p) => p.id === account.provider)!)}>
                  <span>
                    <strong>{account.name}</strong>
                    <small>{account.plan}{connectedCount > 0 ? ` · ${connectedCount} connected (add another account)` : ""}</small>
                  </span>
                  <span className="vault-row-status">
                    {connectedCount > 0 && <Badge tone="ok">Connected</Badge>}
                    <span aria-hidden>›</span>
                  </span>
                </button>
              );
            })}
          </div>
        </>}
        <div className="vault-picker-label">API providers</div>
        <div className="picker-list">
          {hosted.map((p) => <button type="button" key={p.id} className="picker-item" onClick={() => choose(p)}>
            <span><strong>{p.name}</strong>{p.oauth && <small>Supports sign-in or API key</small>}</span><span aria-hidden>›</span>
          </button>)}
          {hosted.length === 0 && <div className="picker-empty">No hosted providers match. Add it as a custom endpoint below.</div>}
        </div>
        <button type="button" className="custom-provider-card" onClick={() => { const id = query.trim().toLowerCase() || "local"; resetAdd(id); setProvider(id); setCustomMode(true); }}>
          <span className="custom-provider-card-icon" aria-hidden>＋</span>
          <span><strong>Local server or custom endpoint</strong><small>Ollama, LM Studio, vLLM, Azure, or another compatible API</small></span>
          <span aria-hidden>›</span>
        </button>
      </div>;
    }

    const customProvider = customMode || localModels.some((entry) => entry.id === chosen.id)
      || (!BASE_PROVIDERS.some((entry) => entry.id === chosen.id) && !providers.some((entry) => entry.id === chosen.id) && !items.some((entry) => entry.provider === chosen.id));
    const editingItem = selected?.provider === chosen.id;
    const existingForProvider = items.some((item) => item.provider === chosen.id);
    const chosenAccount = AI_ACCOUNTS.find((account) => account.provider === chosen.id);
    const chosenName = chosenAccount?.name ?? chosen.name;

    const methodOptions: Array<{ id: "oauth" | "api_key" | "reference"; label: string }> = [
      ...(chosen.oauth ? [{ id: "oauth" as const, label: "Subscription" }] : []),
      ...(chosen.apiKey !== false ? [{ id: "api_key" as const, label: "API key" }] : []),
      ...(chosen.reference !== false ? [{ id: "reference" as const, label: "Password manager" }] : []),
    ];

    const identityOptions = <>
      {(editingItem || existingForProvider) && <>
        <label className="field-label" htmlFor="credential-name">Account label <span className="muted">(optional)</span></label>
        <input id="credential-name" className="picker-search" placeholder="e.g. Work — leave blank to update default" value={label} onChange={(e) => setLabel(e.target.value)} />
      </>}
      <label className="field-label" htmlFor="credential-availability">Available on</label>
      <select
        id="credential-availability"
        className="picker-search"
        value={method === "oauth" && availability === "device" ? "account" : availability}
        onChange={(e) => setAvailability(e.target.value as Availability)}
      >
        <option value="account">All my machines — end-to-end encrypted</option>
        <option value="node">Only this machine</option>
        {method === "api_key" && <option value="device">Only this device</option>}
      </select>
      <p className="muted small">
        {availability === "account"
          ? "Synced end-to-end encrypted across your machines (including Bivy Cloud)."
          : availability === "node"
            ? "Stored only in this machine's encrypted vault."
            : "Kept only in this browser and sent when needed."}
      </p>
    </>;

    return <div className="settings-form credential-vault">
      <button type="button" className="btn link" onClick={() => { oauthAttempt.current = null; controller.store.clearOauth(); setProvider(""); }}>‹ Providers</button>
      <div className="vault-title-row">
        <div>
          <h3>{customProvider ? (editingItem ? `Edit ${customName || chosen.name}` : "Custom endpoint") : editingItem ? `Update ${chosenName}` : chosenName}</h3>
          {chosenAccount && !customProvider && <p className="muted small">{chosenAccount.plan}</p>}
        </div>
      </div>

      {oauth?.provider === chosen.id ? <OauthStep onCancel={() => { oauthAttempt.current = null; }} /> : <>
        {customProvider && <>
          <p className="muted small">Connect a local model server or any OpenAI-, Anthropic-, or Azure-compatible API.</p>
          {!editingItem && (
            <div className="segmented vault-method-tabs" role="group" aria-label="Quick endpoint presets">
              {CUSTOM_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset.id}
                  className="seg-btn"
                  aria-pressed={customBaseUrl === preset.baseUrl}
                  onClick={() => {
                    setProvider(preset.id);
                    setCustomName(preset.name);
                    setCustomBaseUrl(preset.baseUrl);
                    setCustomApi(preset.api);
                    setVerification(null);
                  }}
                >
                  {preset.name}
                </button>
              ))}
            </div>
          )}
          <label className="field-label" htmlFor="custom-provider-name">Display name</label>
          <input id="custom-provider-name" className="picker-search" placeholder="My local models" value={customName} onChange={(e) => setCustomName(e.target.value)} />
          <label className="field-label" htmlFor="custom-provider-id">Provider ID</label>
          <input id="custom-provider-id" className="picker-search" value={provider} disabled={editingItem} onChange={(e) => setProvider(e.target.value.toLowerCase())} />
          <label className="field-label" htmlFor="custom-provider-endpoint">Endpoint URL</label>
          <input id="custom-provider-endpoint" className="picker-search" placeholder="http://localhost:11434/v1" value={customBaseUrl} onChange={(e) => setCustomBaseUrl(e.target.value)} />
          <label className="field-label" htmlFor="custom-provider-api">API compatibility</label>
          <select id="custom-provider-api" className="picker-search" value={customApi} onChange={(e) => setCustomApi(e.target.value)}>
            <option value="openai-completions">OpenAI-compatible</option>
            <option value="openai-responses">OpenAI Responses</option>
            <option value="azure-openai-responses">Azure OpenAI</option>
            <option value="anthropic-messages">Anthropic Messages</option>
          </select>
          <label className="field-label" htmlFor="custom-provider-key">API key <span className="muted">(optional)</span></label>
          <input id="custom-provider-key" className="picker-search" type="password" placeholder="Leave blank for local servers without authentication" value={secret} onChange={(e) => setSecret(e.target.value)} />
          <div className="row-actions">
            <button type="button" className="btn" disabled={busy || !customBaseUrl.trim()} onClick={async () => {
              setBusy(true); setError(null); setVerification(null);
              try {
                const result = await controller.verifyLocalModel(customBaseUrl.trim(), secret.trim() || undefined);
                setVerification(result);
                if (result.status === "ready") setCustomModels(result.models.map((model) => model.id).join("\n"));
              } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
              finally { setBusy(false); }
            }}>{busy ? "Checking…" : "Test endpoint & find models"}</button>
          </div>
          {verification && <div className="banner inline" data-tone={verification.status === "ready" ? "ok" : "danger"} role="status">
            {verification.status === "ready" ? `Connected on ${verification.machineName}. Found ${verification.models.length} model${verification.models.length === 1 ? "" : "s"}.` : verification.detail || "This endpoint could not be reached."}
          </div>}
          <label className="field-label" htmlFor="custom-provider-models">Models <span className="muted">(one per line)</span></label>
          <textarea id="custom-provider-models" className="picker-search" rows={3} placeholder="model-id" value={customModels} onChange={(e) => setCustomModels(e.target.value)} />
        </>}

        {!customProvider && methodOptions.length > 1 && (
          <div className="segmented vault-method-tabs" role="radiogroup" aria-label="Sign-in method">
            {methodOptions.map((opt) => (
              <button
                type="button"
                key={opt.id}
                role="radio"
                className="seg-btn"
                aria-checked={method === opt.id}
                onClick={() => {
                  setMethod(opt.id);
                  if (opt.id !== "api_key" && availability === "device") setAvailability("account");
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}

        {method === "oauth" && !customProvider && (
          <p className="muted small">
            Sign in with your {chosenName} account. Bivy refreshes tokens automatically and notifies you before a sign-in needs renewal.
          </p>
        )}

        {method !== "oauth" && !customProvider && <>
          <label className="field-label" htmlFor="credential-secret">{method === "reference" ? "Secret reference" : "API key"}</label>
          <input id="credential-secret" className="picker-search" type={method === "reference" ? "text" : "password"} autoComplete="off" placeholder={method === "reference" ? "op://Vault/Item/field, env://NAME, or cmd://…" : "Paste API key"} value={secret} onChange={(e) => setSecret(e.target.value)} />
          {chosen.help && method === "api_key" && <a className="btn link" href={chosen.help} target="_blank" rel="noreferrer">Create or view {chosenName} API keys ↗</a>}
        </>}

        {!customProvider && (editingItem || existingForProvider
          ? identityOptions
          : <details className="vault-advanced"><summary>Sync &amp; account options</summary>{identityOptions}</details>)}

        <button
          type="button"
          className="btn primary block"
          disabled={busy || (!customProvider && method !== "oauth" && !secret.trim()) || (customProvider && !customBaseUrl.trim())}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : method === "oauth" ? `Sign in with ${chosenName}` : customProvider ? "Save endpoint" : "Save credential"}
        </button>
      </>}
      {error && <div className="banner inline" data-tone="danger" role="alert">{error}</div>}
    </div>;
  }

  if (view === "detail" && selected) {
    const count = providerCounts.get(selected.provider) ?? 1;
    const signIn = signInStatus(selected.record?.signInEndsAt);
    const isCustom = localModels.some((model) => model.id === selected.provider);
    const customEndpoint = localModels.find((model) => model.id === selected.provider);
    const isDefault = (credentialPresets?.presets?.default?.[selected.provider] ?? "default") === selected.label;
    const projectId = assignmentProject.trim();
    const projectPreset = projectId ? `project:${projectId}` : undefined;
    const projectLabel = projectPreset ? credentialPresets?.presets?.[projectPreset]?.[selected.provider] : undefined;
    const usedByProject = projectLabel === selected.label;
    const assignedProjects = Object.entries(credentialPresets?.presets ?? {})
      .filter(([name, mapping]) => name.startsWith("project:") && mapping?.[selected.provider] === selected.label)
      .map(([name]) => name.slice("project:".length));
    const projectOptions = [...new Set([
      ...repos.map((repo) => repo.slug),
      ...Object.keys(credentialPresets?.presets ?? {}).filter((name) => name.startsWith("project:")).map((name) => name.slice("project:".length)),
    ])].sort();
    const canRenewOauth = selected.kind === "oauth" && selected.record?.origin !== "agent-native" && !selected.ambient;
    const renewingNow = oauth?.provider === selected.provider;

    const statusBadge = signIn && signIn.state !== "active"
      ? <Badge tone={signIn.state === "ended" ? "danger" : "warn"}>{signInLabel(signIn)}</Badge>
      : selected.record?.lastVerifiedOk
        ? <Badge tone="ok">Verified</Badge>
        : selected.kind === "oauth"
          ? <Badge tone="ok">{selected.ambient ? "Signed in on machine" : "Active"}</Badge>
          : <Badge>{selected.ambient ? "Environment" : "Saved"}</Badge>;

    return <div className="settings-form credential-vault">
      {confirmDelete && <ConfirmDialog
        title={isCustom ? "Remove endpoint?" : "Delete credential?"}
        message={isCustom ? `Remove ${titleFor(confirmDelete)} and its models?` : `Delete ${titleFor(confirmDelete)}? Agents and projects using it will lose access.`}
        confirmLabel="Delete"
        danger
        onCancel={() => setConfirmDelete(null)}
        onConfirm={() => void remove(confirmDelete)}
      />}
      <button type="button" className="btn link" onClick={() => { oauthAttempt.current = null; controller.store.clearOauth(); setView("list"); }}>‹ Credentials</button>
      <div className="vault-title-row">
        <div>
          <h3>{titleFor(selected)}</h3>
          <p className="muted small">{isCustom ? "Local or custom endpoint" : methodLabel(selected.kind)} · {availabilityLabel(selected.availability)}</p>
        </div>
        {statusBadge}
      </div>

      {signIn && signIn.state !== "active" && !renewingNow && (
        <div className="banner inline" data-tone={signIn.state === "ended" ? "danger" : "warn"} role="status">
          {selected.record?.origin === "agent-native"
            ? `${signInLabel(signIn)}. Sign in again in the agent's own terminal; Bivy picks up the new sign-in when that terminal closes.`
            : `${signInLabel(signIn)}. Renew below so active sessions and automations keep running without interruption.`}
        </div>
      )}

      {renewingNow ? (
        <OauthStep onCancel={() => { oauthAttempt.current = null; }} />
      ) : (
        <>
          <div className="vault-detail-grid">
            <span className="muted">Available on</span><strong>{availabilityLabel(selected.availability)}</strong>
            <span className="muted">Used by default</span><strong>{isDefault ? "Yes" : "No"}</strong>
            {customEndpoint && <><span className="muted">Endpoint</span><code>{customEndpoint.baseUrl}</code></>}
            {customEndpoint && <><span className="muted">Models</span><strong>{customEndpoint.models.length} configured</strong></>}
            {!customEndpoint && <><span className="muted">Projects</span><strong>{assignedProjects.length ? assignedProjects.join(", ") : "All (uses default)"}</strong></>}
            {assignmentProject && <><span className="muted">Selected project</span><strong>{usedByProject ? "Uses this account" : projectLabel ? `Uses ${projectLabel}` : "Uses default"}</strong></>}
            {selected.record?.origin === "agent-native" && <><span className="muted">Source</span><strong>Agent sign-in</strong></>}
            {signIn && (
              <>
                <span className="muted">{signIn.state === "ended" ? "Sign-in ended" : "Renews before"}</span>
                <strong>
                  {new Date(signIn.endsAt).toLocaleDateString(undefined, { dateStyle: "medium" })}
                  {signIn.state === "ending" && ` · in ${signIn.daysLeft} ${signIn.daysLeft === 1 ? "day" : "days"}`}
                </strong>
              </>
            )}
            {selected.record?.ref && <><span className="muted">Reference</span><code>{selected.record.ref}</code></>}
          </div>

          <div className="row-actions">
            {canRenewOauth && (
              <button
                type="button"
                className={`btn${signIn && signIn.state !== "active" ? " primary" : ""}`}
                disabled={busy}
                onClick={() => void startSubscriptionFlow(selected.provider, selected.label, selected.availability, true)}
              >
                Renew sign-in
              </button>
            )}
            {selected.record?.testable && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={async () => {
                  setBusy(true); setError(null); setMessage(null);
                  const result = await controller.testCredential(selected.provider, selected.label).catch(() => ({ ok: false, at: Date.now(), reason: "network_error" }));
                  if (result.ok) setMessage("Connection verified.");
                  else setError(`Verification failed: ${result.reason || "unknown error"}.`);
                  refresh();
                  setBusy(false);
                }}
              >
                Test connection
              </button>
            )}
            {!selected.ambient && selected.kind !== "oauth" && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  resetAdd(selected.provider);
                  setLabel(selected.label === "default" ? "" : selected.label);
                  setMethod(selected.kind === "reference" ? "reference" : "api_key");
                  setAvailability(selected.availability);
                  if (customEndpoint) {
                    setCustomMode(true);
                    setCustomName(customEndpoint.name || customEndpoint.id);
                    setCustomBaseUrl(customEndpoint.baseUrl);
                    setCustomApi(customEndpoint.api);
                    setCustomModels(customEndpoint.models.map((model) => model.id).join("\n"));
                  }
                  setView("add");
                }}
              >
                {isCustom ? "Edit endpoint" : selected.kind === "reference" ? "Edit reference" : "Update key"}
              </button>
            )}
            {!isCustom && (
              <button
                type="button"
                className="btn ghost"
                disabled={busy}
                onClick={() => {
                  setSelectedKey(null);
                  resetAdd(selected.provider);
                  setMethod(selected.kind === "oauth" ? "oauth" : selected.kind === "reference" ? "reference" : "api_key");
                  setView("add");
                }}
              >
                + Add another account
              </button>
            )}
          </div>

          {selected.record && count > 1 && (
            <div className="vault-routing-card">
              <div className="vault-picker-label">Account routing</div>
              <div className="row-actions">
                {!isDefault && <button type="button" className="btn sm" disabled={busy} onClick={() => void assign("default", selected.provider, selected.label, "Now used by default.")}>Set as default</button>}
                {projectPreset && !usedByProject && <button type="button" className="btn sm" disabled={busy} onClick={() => void assign(projectPreset, selected.provider, selected.label, `Assigned to ${projectId}.`)}>Use for {projectId}</button>}
                {projectPreset && usedByProject && <button type="button" className="btn sm" disabled={busy} onClick={() => void assign(projectPreset, selected.provider, "", `${projectId} now uses the provider default.`)}>Clear {projectId}</button>}
              </div>
              <label className="field-label" htmlFor="credential-project">Assign to project or repository</label>
              <input id="credential-project" className="picker-search" list="credential-project-options" placeholder="owner/repository or project ID" value={assignmentProject} onChange={(e) => setAssignmentProject(e.target.value)} />
              <datalist id="credential-project-options">{projectOptions.map((project) => <option key={project} value={project} />)}</datalist>
            </div>
          )}

          {message && <p className="banner inline" data-tone="ok" role="status">{message}</p>}
          {error && <div className="banner inline" data-tone="danger" role="alert">{error}</div>}

          {nodes.length > 0 && (
            <details className="vault-advanced">
              <summary>Machine availability ({nodes.length})</summary>
              <div className="picker-list">
                {nodes.map((n) => {
                  const available = selected.availability === "account" || (selected.availability === "node" && n.id === currentNodeId);
                  const nodeStatus = !available ? "Not synced" : n.online ? "Ready" : selected.availability === "account" ? "Syncs when online" : "Offline";
                  return (
                    <div className="picker-item" key={n.id}>
                      <span><strong>{n.name || n.id}</strong><small>{nodeStatus}</small></span>
                      <Badge tone={available && n.online ? "ok" : undefined}>{nodeStatus}</Badge>
                    </div>
                  );
                })}
              </div>
            </details>
          )}

          <div className="vault-danger-row">
            {selected.ambient && selected.kind === "oauth" ? (
              <button type="button" className="btn danger-ghost" disabled={busy} onClick={() => { controller.resetOauth(selected.provider); setView("list"); setSelectedKey(null); }}>Sign out</button>
            ) : !selected.ambient ? (
              <button type="button" className="btn danger-ghost" disabled={busy} onClick={() => setConfirmDelete(selected)}>{isCustom ? "Remove endpoint" : "Delete credential"}</button>
            ) : null}
          </div>
        </>
      )}
    </div>;
  }

  const filtered = items.filter((item) => `${titleFor(item)} ${item.providerName} ${item.provider} ${item.label}`.toLowerCase().includes(query.toLowerCase()));
  const subscriptions = filtered.filter((item) => item.kind === "oauth");
  const customEndpoints = filtered.filter((item) => localModels.some((model) => model.id === item.provider));
  const apiKeys = filtered.filter((item) => item.kind !== "oauth" && !localModels.some((model) => model.id === item.provider));
  const unconnectedPlans = AI_ACCOUNTS.filter((account) => !items.some((item) => item.provider === account.provider));
  const expiringItems = items.filter((item) => {
    const s = signInStatus(item.record?.signInEndsAt);
    return Boolean(s && s.state !== "active");
  });
  const hasExpired = expiringItems.some((item) => signInStatus(item.record?.signInEndsAt)?.state === "ended");

  const renderRow = (item: VaultItem) => {
    const signIn = signInStatus(item.record?.signInEndsAt);
    const customEndpoint = localModels.find((model) => model.id === item.provider);
    const needsRenew = Boolean(signIn && signIn.state !== "active" && item.record?.origin !== "agent-native" && !item.ambient);
    return (
      <div className="vault-row" key={keyOf(item.provider, item.label)}>
        <button
          type="button"
          className="picker-item"
          onClick={() => { setSelectedKey(keyOf(item.provider, item.label)); setMessage(null); setError(null); setView("detail"); }}
        >
          <span>
            <strong>{titleFor(item)}</strong>
            <small>
              {customEndpoint
                ? `${customEndpoint.baseUrl} · ${customEndpoint.models.length} model${customEndpoint.models.length === 1 ? "" : "s"}`
                : `${methodLabel(item.kind)} · ${availabilityLabel(item.availability)}`}
            </small>
          </span>
          <span className="vault-row-status">
            <SignInBadge endsAt={item.record?.signInEndsAt} />
            {!signIn && item.record?.lastVerifiedOk && <Badge tone="ok">Verified</Badge>}
            {signIn?.state === "active" && <Badge tone="ok">Active</Badge>}
            <span aria-hidden>›</span>
          </span>
        </button>
        {needsRenew && (
          <button
            type="button"
            className="btn sm primary vault-row-renew"
            onClick={() => void startSubscriptionFlow(item.provider, item.label, item.availability, true)}
          >
            Renew
          </button>
        )}
      </div>
    );
  };

  return <div className="settings-form credential-vault">
    <div className="vault-title-row">
      <div>
        <h3>Your model access</h3>
        <p className="muted small">Subscriptions, API keys, and local model endpoints.</p>
      </div>
      {items.length > 0 && <button type="button" className="btn primary" onClick={() => openAdd()}>+ Add</button>}
    </div>

    {expiringItems.length > 0 && (
      <div className="banner inline vault-alert-banner" data-tone={hasExpired ? "danger" : "warn"} role="status">
        <span>
          {expiringItems.length === 1
            ? `${titleFor(expiringItems[0]!)} — ${signInLabel(signInStatus(expiringItems[0]!.record?.signInEndsAt)!)}.`
            : `${expiringItems.length} subscriptions need renewal.`}
        </span>
        {expiringItems[0] && expiringItems[0].record?.origin !== "agent-native" && !expiringItems[0].ambient && (
          <button
            type="button"
            className="btn primary sm"
            onClick={() => void startSubscriptionFlow(expiringItems[0]!.provider, expiringItems[0]!.label, expiringItems[0]!.availability, true)}
          >
            Renew {friendlyName(expiringItems[0]!.provider, expiringItems[0]!.providerName)}
          </button>
        )}
      </div>
    )}

    {error && <div className="banner inline" data-tone="danger" role="alert">{error}</div>}

    {items.length === 0 ? (
      <div className="vault-empty">
        <h4>Connect your AI</h4>
        <p className="muted">Sign in with a subscription you already pay for, or add an API key.</p>
        <div className="vault-quick-plans">
          {AI_ACCOUNTS.map((account) => (
            <button type="button" key={account.provider} className="vault-plan-card" onClick={() => void startSubscriptionFlow(account.provider, "default", "account", false)}>
              <strong>{account.name}</strong>
              <small>{account.plan}</small>
              <span className="vault-plan-cta">Sign in ›</span>
            </button>
          ))}
        </div>
        <div className="row-actions">
          <button type="button" className="btn" onClick={() => openAdd()}>Add API key or custom endpoint</button>
        </div>
      </div>
    ) : (
      <>
        {items.length >= 4 && (
          <input className="picker-search" placeholder="Search credentials…" aria-label="Search credentials" value={query} onChange={(e) => setQuery(e.target.value)} />
        )}

        {subscriptions.length > 0 && (
          <div className="vault-group">
            <div className="vault-picker-label">Subscriptions</div>
            <div className="picker-list vault-items">{subscriptions.map(renderRow)}</div>
          </div>
        )}

        {apiKeys.length > 0 && (
          <div className="vault-group">
            <div className="vault-picker-label">API keys &amp; references</div>
            <div className="picker-list vault-items">{apiKeys.map(renderRow)}</div>
          </div>
        )}

        {customEndpoints.length > 0 && (
          <div className="vault-group">
            <div className="vault-picker-label">Local &amp; custom endpoints</div>
            <div className="picker-list vault-items">{customEndpoints.map(renderRow)}</div>
          </div>
        )}

        {filtered.length === 0 && (
          <div className="picker-empty">No saved credentials match “{query}”.</div>
        )}

        {unconnectedPlans.length > 0 && !query && (
          <div className="vault-group">
            <div className="vault-picker-label">Add a subscription</div>
            <div className="vault-quick-plans compact">
              {unconnectedPlans.map((account) => (
                <button type="button" key={account.provider} className="vault-plan-card" onClick={() => void startSubscriptionFlow(account.provider, "default", "account", false)}>
                  <strong>{account.name}</strong>
                  <small>{account.plan}</small>
                  <span className="vault-plan-cta">Connect ›</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </>
    )}

    <div className="vault-picker-label">Advanced</div>
    <button ref={importButton} type="button" className="btn" onClick={() => setView("import")}>Import from machine</button>
    {/* Recovery keeps tokens in the account vault, so it needs a signed-in
        account; a node opened directly has none and refuses the switch. */}
    {!controller.direct && state.connection.signedIn && <div className="settings-toggle-row">
      <div className="settings-toggle-text"><div className="settings-toggle-title">OAuth browser recovery</div><p className="muted small">Keep account OAuth refresh tokens end-to-end encrypted on your signed-in devices so a new machine can recover without another machine online.</p></div>
      <button type="button" role="switch" aria-checked={oauthRecovery} aria-label="Allow OAuth browser recovery" className={`settings-toggle${oauthRecovery ? " on" : ""}`} onClick={() => { const enabled = !oauthRecovery; setOauthRecovery(enabled); void controller.setOAuthBrowserRecovery(enabled).catch(() => setOauthRecovery(!enabled)); }}><span className="settings-toggle-knob" aria-hidden /></button>
    </div>}
  </div>;
}
