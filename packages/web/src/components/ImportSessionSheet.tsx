// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { useEffect, useMemo, useState } from "react";
import { controller, shallowEqual, useAppSelector } from "../store/useStore.js";
import { PickerItem } from "./Sheet.js";
import { Badge } from "./Badge.js";
import { NeedsDisclosureError, type DiscoveredNativeSessionDto } from "../store/controller.js";
import { nodePresence, PRESENCE } from "../cloudDestinations.js";

/** Last path segment of a cwd as a readable "repository" label — the same
 *  best-effort heuristic used for filtering/grouping, not a git lookup. */
function repoOf(cwd?: string): string {
  if (!cwd) return "";
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function relTime(ms?: number): string {
  if (!ms) return "";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.max(1, Math.round(diff / 60_000))}m ago`;
  if (diff < 86_400_000) return `${Math.round(diff / 3_600_000)}h ago`;
  return `${Math.round(diff / 86_400_000)}d ago`;
}

const ALL = "__all__";

/** A filter as one compact select, so a machine with dozens of repos doesn't
 *  push the sessions themselves far below the fold. */
function FilterSelect({ id, label, all, options, value, onChange }: {
  id: string;
  label: string;
  all: string;
  options: string[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="fork-select-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value={ALL}>{all}</option>
        {options.map((o) => (
          <option key={o} value={o}>{o}</option>
        ))}
      </select>
    </div>
  );
}

/**
 * Discover and adopt provider-native sessions (issue #156) — a bare `claude` or
 * `codex` session started outside Bivy, on this node or another one. Purely
 * capability-driven: the node only reports sessions from a runtime that
 * advertised discovery, and only offers an adopt action when the runtime also
 * advertised adoption AND the session isn't seen as still-live elsewhere
 * (see planNativeAdoption on the node) — so an unsupported provider, or a
 * session with a live external process, never shows a misleading action here.
 *
 * A session that can't be natively resumed goes through an explicit two-step
 * confirmation (this component) before falling back to a seeded continuation —
 * the node itself also refuses a seeded import without that acknowledgement,
 * so this isn't just a UI nicety.
 *
 * Rendered as a Settings panel ("Import session"), not a header sheet — the
 * discovery/adopt flow was relocated out of the cramped sidebar header into a
 * proper settings section. `onDone` fires with the new session id once an import
 * succeeds, so the caller can dismiss Settings onto the freshly-opened session.
 */
export function ImportSessionContent({ onDone }: { onDone: (sessionId: string) => void }) {
  const { nodes, currentNodeId } = useAppSelector(
    (s) => ({ nodes: s.connection.nodes, currentNodeId: s.connection.currentNodeId }),
    shallowEqual,
  );

  const [nodeId, setNodeId] = useState(currentNodeId ?? "");
  const [providerFilter, setProviderFilter] = useState(ALL);
  const [repoFilter, setRepoFilter] = useState(ALL);
  const [sessions, setSessions] = useState<DiscoveredNativeSessionDto[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");
  const [importingRef, setImportingRef] = useState<string | null>(null);
  const [importError, setImportError] = useState("");
  // Set when the node refused a seeded import pending explicit confirmation
  // (NeedsDisclosureError) — replaces the list with a confirm/cancel prompt
  // until the user decides, rather than a passive tooltip anyone could miss.
  const [pendingDisclosure, setPendingDisclosure] = useState<{ session: DiscoveredNativeSessionDto; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setStatus("loading");
      setLoadError("");
      try {
        // Node filter: switching nodes to browse another one's sessions reuses
        // the same "dial that node first" pattern NodeSwitcher/promoteSession
        // already use for a one-off cross-node action.
        if (nodeId && nodeId !== currentNodeId) await controller.connectToNode(nodeId);
        const result = await controller.discoverNativeSessions();
        if (!cancelled) {
          setSessions(result);
          setStatus("ready");
        }
      } catch (err) {
        if (!cancelled) {
          setStatus("error");
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
    // Only re-run when the browsed node changes — not on every currentNodeId
    // tick, which would refire while `connectToNode` above is still switching.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeId]);

  const providers = useMemo(() => [...new Set(sessions.map((s) => s.agentName))].sort(), [sessions]);
  const repos = useMemo(() => [...new Set(sessions.map((s) => repoOf(s.cwd)).filter(Boolean))].sort(), [sessions]);

  const filtered = useMemo(
    () =>
      sessions
        .filter((s) => providerFilter === ALL || s.agentName === providerFilter)
        .filter((s) => repoFilter === ALL || repoOf(s.cwd) === repoFilter)
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    [sessions, providerFilter, repoFilter],
  );

  async function doImport(session: DiscoveredNativeSessionDto, acceptDisclosure = false) {
    setImportingRef(session.ref);
    setImportError("");
    try {
      const sessionId = await controller.importNativeSession(session.runtimeId, session.ref, { acceptDisclosure });
      onDone(sessionId);
    } catch (err) {
      if (err instanceof NeedsDisclosureError) {
        // Never fall back to a seeded continuation silently — surface the
        // node's disclosure and wait for an explicit "Import anyway".
        setPendingDisclosure({ session, text: err.disclosure });
        return;
      }
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingRef(null);
    }
  }

  const nodeList = useMemo(() => {
    const rows = [...nodes];
    if (currentNodeId && !rows.some((n) => n.id === currentNodeId)) rows.unshift({ id: currentNodeId, name: "This machine", online: true });
    return rows;
  }, [nodes, currentNodeId]);

  if (pendingDisclosure) {
    const { session, text } = pendingDisclosure;
    return (
      <>
        <div className="picker-section">
          <div className="picker-section-label">Confirm seeded import</div>
          <div className="picker-empty">{session.title || "Untitled session"}</div>
          <div className="picker-empty">{text}</div>
        </div>
        <div className="picker-section">
          <button className="btn fork-submit" disabled={importingRef === session.ref} onClick={() => setPendingDisclosure(null)}>
            Cancel
          </button>
          <button
            className="btn primary fork-submit"
            disabled={importingRef === session.ref}
            onClick={() => {
              setPendingDisclosure(null);
              void doImport(session, true);
            }}
          >
            {importingRef === session.ref ? "Importing…" : "Import anyway"}
          </button>
        </div>
      </>
    );
  }

  return (
    <>
      {nodeList.length > 1 && (
        <div className="picker-section">
          <div className="picker-section-label">Machine</div>
          <div className="picker-list">
            {nodeList.map((n) => (
              <PickerItem
                key={n.id}
                active={n.id === nodeId}
                title={n.name || n.id}
                meta={n.id === currentNodeId ? "current" : PRESENCE[nodePresence(n)].label.toLowerCase()}
                onClick={() => setNodeId(n.id)}
              />
            ))}
          </div>
        </div>
      )}

      {(providers.length > 1 || repos.length > 1) && (
        <div className="import-session-filters">
          {providers.length > 1 && (
            <FilterSelect id="import-provider" label="Provider" all="All providers" options={providers} value={providerFilter} onChange={setProviderFilter} />
          )}
          {repos.length > 1 && (
            <FilterSelect id="import-repo" label="Repository" all="All repositories" options={repos} value={repoFilter} onChange={setRepoFilter} />
          )}
        </div>
      )}

      <div className="picker-section">
        <div className="picker-section-label">Sessions (newest first)</div>
        {status === "loading" && <div className="picker-empty">Looking for sessions this machine can see…</div>}
        {status === "error" && <div className="fork-error" role="alert">{loadError}</div>}
        {status === "ready" && filtered.length === 0 && (
          <div className="picker-empty">
            {sessions.length === 0
              ? "No importable sessions found — Bivy already manages everything this machine can see, or no supported provider (Claude Code, Codex) has a session here."
              : "No sessions match these filters."}
          </div>
        )}
        <div className="picker-list">
          {filtered.map((s) => (
            <PickerItem
              key={`${s.runtimeId}:${s.ref}`}
              title={s.title || "Untitled session"}
              meta={`${s.agentName} · ${repoOf(s.cwd) || s.cwd || "unknown directory"} · ${relTime(s.updatedAt)}`}
              right={
                s.plan.mode === "follow-only" ? (
                  <span className="import-session-follow">
                    <Badge title={s.plan.disclosure}>Live elsewhere</Badge>
                    {s.resumeCommand && (
                      // Bivy has no safe way to take over a process it doesn't
                      // own, so this is the "follow/read-only" affordance the
                      // issue calls for: the exact command to attach to it
                      // themselves, in their own terminal.
                      <code className="import-session-resume-cmd" title="Run this in a terminal to follow the live session">
                        {s.resumeCommand}
                      </code>
                    )}
                  </span>
                ) : (
                  <button
                    className="btn sm primary import-session-action"
                    disabled={importingRef === s.ref}
                    onClick={() => doImport(s)}
                  >
                    {importingRef === s.ref ? "Importing…" : s.plan.mode === "seeded" ? "Import…" : "Adopt"}
                  </button>
                )
              }
            />
          ))}
        </div>
        {importError && <div className="fork-error" role="alert">{importError}</div>}
      </div>
    </>
  );
}
