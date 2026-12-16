// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { useCallback, useMemo, useRef, useState } from "react";
import { primaryPr, type GithubContext, type SessionChangeEntry } from "@bivy/core";
import { Panel } from "./Panel.js";
import { countLines, TreeNode, relTime } from "./ChangesCard.js";
import { buildFileTree } from "../fileTree.js";
import { controller } from "../store/useStore.js";
import {
  aggregateSessionChanges,
  buildChangeSetReviewPrompt,
  buildCreatePrPrompt,
  buildDiffNotesReviewPrompt,
  type DiffLineNote,
} from "../changeReviewPrompt.js";
import type { DiffMode } from "./DiffView.js";

// Full-session file changes. Reached from the run pill / session summary sheet
// ("N files edited"), not from a bulky card above the composer — so chat stays
// clean and review lives with the rest of the session outcome.

function TurnEntry({
  entry,
  mode,
  notes,
  onAddNote,
  onRemoveNote,
}: {
  entry: SessionChangeEntry;
  mode: DiffMode;
  notes: readonly DiffLineNote[];
  onAddNote: (note: Omit<DiffLineNote, "id">) => void;
  onRemoveNote: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const f of entry.files) { const c = countLines(f); added += c.added; removed += c.removed; }
    return { added, removed };
  }, [entry.files]);
  const tree = useMemo(() => buildFileTree(entry.files.map((f) => ({ path: f.path, status: f.status, added: f.added, removed: f.removed }))), [entry.files]);
  const byPath = useMemo(() => new Map(entry.files.map((f) => [f.path, f])), [entry.files]);
  const n = entry.files.length;

  const undo = () => {
    if (!entry.before) return;
    setPending(true);
    controller.rewind(entry.before);
  };

  return (
    <div className="session-changes-turn">
      <button
        type="button"
        className="session-changes-turn-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="changes-chevron" aria-hidden>{open ? "▾" : "▸"}</span>
        <span className="session-changes-turn-title">
          {n} file{n === 1 ? "" : "s"} changed
          {(totals.added > 0 || totals.removed > 0) && (
            <span className="changes-total">
              {totals.added > 0 && <span className="add">+{totals.added}</span>}
              {totals.removed > 0 && <span className="del">−{totals.removed}</span>}
            </span>
          )}
        </span>
        <span className="session-changes-turn-time">{relTime(entry.at)}</span>
      </button>
      {open && (
        <div className="session-changes-turn-body">
          {entry.before && (
            <button type="button" className="btn danger-ghost changes-undo" onClick={undo} disabled={pending}>
              {pending ? "Undoing…" : "Rewind to before this turn"}
            </button>
          )}
          <div className="changes-files">
            {tree.map((node) => (
              <TreeNode key={node.path} node={node} byPath={byPath} mode={mode} depth={0} notes={notes} onAddNote={onAddNote} onRemoveNote={onRemoveNote} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** Unique paths touched across every turn in the session. */
export function countUniqueEditedFiles(history: SessionChangeEntry[]): number {
  const paths = new Set<string>();
  for (const entry of history) {
    for (const f of entry.files) paths.add(f.path);
  }
  return paths.size;
}

export function SessionChangesSheet({
  history,
  github,
  onClose,
  checks,
  docked,
  onComposerFilled,
}: {
  history: SessionChangeEntry[];
  github?: GithubContext;
  onClose: () => void;
  checks?: { name: string; status: "passed" | "failed" | "skipped" }[];
  /** Docked (side pane, or the phone's Changes view) rather than a sheet. */
  docked?: boolean;
  /** "Review with agent" put a prompt in the composer: show it. */
  onComposerFilled?: () => void;
}) {
  const [mode, setMode] = useState<DiffMode>("unified");
  const [scope, setScope] = useState<"turns" | "all">("turns");
  const [undoing, setUndoing] = useState(false);
  const [notes, setNotes] = useState<DiffLineNote[]>([]);
  const nextNoteId = useRef(1);
  // Newest first — a user opening the sheet mid-session almost always wants
  // "what did it just do", not to scroll past everything to find it.
  const ordered = useMemo(() => [...history].reverse(), [history]);
  const cumulative = useMemo(() => aggregateSessionChanges(history), [history]);
  const cumulativeTree = useMemo(
    () => buildFileTree(cumulative.map((f) => ({ path: f.path, status: f.status, added: f.added, removed: f.removed }))),
    [cumulative],
  );
  const cumulativeByPath = useMemo(() => new Map(cumulative.map((f) => [f.path, f])), [cumulative]);
  const cumulativeTotals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const f of cumulative) {
      const c = countLines(f);
      added += c.added;
      removed += c.removed;
    }
    return { added, removed };
  }, [cumulative]);
  const uniqueFiles = useMemo(() => countUniqueEditedFiles(history), [history]);
  const latest = ordered[0];
  const latestTotals = useMemo(() => {
    if (!latest) return { added: 0, removed: 0 };
    let added = 0;
    let removed = 0;
    for (const f of latest.files) {
      const c = countLines(f);
      added += c.added;
      removed += c.removed;
    }
    return { added, removed };
  }, [latest]);

  const addNote = useCallback((note: Omit<DiffLineNote, "id">) => {
    setNotes((prev) => [...prev, { ...note, id: `dn-${nextNoteId.current++}` }]);
  }, []);
  const removeNote = useCallback((id: string) => {
    setNotes((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const showCumulative = scope === "all" && cumulative.length > 0;
  const activeFiles = showCumulative ? cumulative : (latest?.files ?? []);
  const activeTotals = showCumulative ? cumulativeTotals : latestTotals;
  const pr = github ? primaryPr(github.prs) : undefined;
  const canDraftPr = activeFiles.length > 0 && (!pr || pr.state === "closed");

  const handoffToComposer = (prompt: string) => {
    controller.prefillComposer(prompt);
    if (!docked) onClose();
    onComposerFilled?.();
  };

  const reviewChanges = () => {
    if (!activeFiles.length) return;
    handoffToComposer(buildChangeSetReviewPrompt(
      activeFiles.map((file) => ({ ...file, ...countLines(file) })),
      checks,
      showCumulative && history.length > 1 ? "session" : "turn",
    ));
  };
  const draftPr = () => {
    if (!activeFiles.length) return;
    handoffToComposer(buildCreatePrPrompt(
      activeFiles.map((file) => ({ ...file, ...countLines(file) })),
      github?.branch,
    ));
  };
  const sendNotes = () => {
    if (!notes.length) return;
    handoffToComposer(buildDiffNotesReviewPrompt(notes));
    setNotes([]);
  };
  const undoLatest = () => {
    if (!latest?.before) return;
    setUndoing(true);
    controller.rewind(latest.before);
  };

  const title = uniqueFiles > 0
    ? `${uniqueFiles} file${uniqueFiles === 1 ? "" : "s"} edited`
    : "Session changes";

  return (
    <Panel
      docked={docked}
      title={title}
      onClose={onClose}
      autoFocusSearch={false}
      headExtra={
        <div className="segmented" role="group" aria-label="Diff view mode">
          <button type="button" className="seg-btn" aria-pressed={mode === "unified"} onClick={() => setMode("unified")}>Unified</button>
          <button type="button" className="seg-btn" aria-pressed={mode === "split"} onClick={() => setMode("split")}>Split</button>
        </div>
      }
    >
      {latest && (
        <div className="session-changes-toolbar">
          <span className="session-changes-toolbar-meta">
            {history.length > 1 ? (
              <div className="segmented" role="group" aria-label="Change scope">
                <button type="button" className="seg-btn" aria-pressed={scope === "turns"} onClick={() => setScope("turns")}>By turn ({history.length})</button>
                <button type="button" className="seg-btn" aria-pressed={scope === "all"} onClick={() => setScope("all")}>All changes</button>
              </div>
            ) : (
              <span>Latest turn</span>
            )}
            {(activeTotals.added > 0 || activeTotals.removed > 0) && (
              <span className="changes-total">
                {activeTotals.added > 0 && <span className="add">+{activeTotals.added}</span>}
                {activeTotals.removed > 0 && <span className="del">−{activeTotals.removed}</span>}
              </span>
            )}
          </span>
          <div className="session-changes-toolbar-actions">
            <button type="button" className="btn sm" onClick={reviewChanges}>Review with agent</button>
            {canDraftPr && (
              <button type="button" className="btn sm primary" onClick={draftPr}>Draft PR</button>
            )}
            {latest.before && (
              <button type="button" className="btn sm danger-ghost" onClick={undoLatest} disabled={undoing}>
                {undoing ? "Undoing…" : "Undo turn"}
              </button>
            )}
          </div>
        </div>
      )}
      <div className="session-changes-list">
        {ordered.length === 0 && <div className="changes-binary">No file changes yet this session.</div>}
        {ordered.length > 0 && showCumulative && (
          <div className="changes-files">
            {cumulativeTree.map((node) => (
              <TreeNode key={node.path} node={node} byPath={cumulativeByPath} mode={mode} depth={0} notes={notes} onAddNote={addNote} onRemoveNote={removeNote} />
            ))}
          </div>
        )}
        {ordered.length > 0 && !showCumulative && ordered.map((entry) => (
          <TurnEntry key={entry.id} entry={entry} mode={mode} notes={notes} onAddNote={addNote} onRemoveNote={removeNote} />
        ))}
      </div>
      {notes.length > 0 && (
        <div className="session-changes-notes-bar" role="region" aria-label="Pending inline review notes">
          <span className="session-changes-notes-count">
            {notes.length} review note{notes.length === 1 ? "" : "s"}
          </span>
          <div className="session-changes-toolbar-actions">
            <button type="button" className="btn sm ghost" onClick={() => setNotes([])}>Clear</button>
            <button type="button" className="btn sm primary" onClick={sendNotes}>Send to agent</button>
          </div>
        </div>
      )}
    </Panel>
  );
}
