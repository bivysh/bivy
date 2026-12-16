// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { Fragment, memo, useState, type ReactNode } from "react";
import { compactDiffOps, diffOps, inlineDiffSegments, type DiffHunk, type DiffOp, type InlineDiffSegment } from "@bivy/core";
import type { DiffLineNote } from "../changeReviewPrompt.js";

function DiffStat({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="tool-stat">
      {added > 0 && <span className="add">+{added}</span>}
      {removed > 0 && <span className="del">−{removed}</span>}
    </span>
  );
}

function renderSegments(segs: InlineDiffSegment[] | null, fallback: string): ReactNode {
  if (!segs) return fallback || " ";
  return segs.map((s, idx) => (s.changed ? <mark key={idx} className="diff-word">{s.text}</mark> : s.text));
}

/** Pair adjacent del/add runs of matching size so single-line and small-block
 *  edits highlight the exact changed characters inside each line. */
function pairInlineDiffs(ops: DiffOp[]): Map<number, InlineDiffSegment[]> {
  const map = new Map<number, InlineDiffSegment[]>();
  let i = 0;
  while (i < ops.length) {
    if (ops[i]!.type !== "del") { i++; continue; }
    const delStart = i;
    while (i < ops.length && ops[i]!.type === "del") i++;
    const delEnd = i;
    const addStart = i;
    while (i < ops.length && ops[i]!.type === "add") i++;
    const addEnd = i;
    const pairs = Math.min(delEnd - delStart, addEnd - addStart);
    if (pairs > 0 && delEnd - delStart === addEnd - addStart && pairs <= 12) {
      for (let k = 0; k < pairs; k++) {
        const dOp = ops[delStart + k]!;
        const aOp = ops[addStart + k]!;
        if (dOp.type !== "del" || aOp.type !== "add") continue;
        const segs = inlineDiffSegments(dOp.text, aOp.text);
        if (segs) {
          map.set(delStart + k, segs.oldSegs);
          map.set(addStart + k, segs.newSegs);
        }
      }
    }
  }
  return map;
}

const MAX_LINES = 420;

export type DiffMode = "unified" | "split";

interface DraftingLine {
  key: string;
  side: "old" | "new";
  line: number;
  code: string;
}

/** Line-by-line diff viewer for Edit/Write hunks with line numbers, soft
 *  semantic washes, intra-line emphasis, and optional inline review notes.
 *  `mode: "split"` renders old/new side-by-side; "unified" is the default. */
export const DiffView = memo(function DiffView({
  hunks,
  single,
  mode = "unified",
  filePath,
  notes,
  onAddNote,
  onRemoveNote,
}: {
  hunks: DiffHunk[];
  single?: string;
  mode?: DiffMode;
  filePath?: string;
  notes?: readonly DiffLineNote[];
  onAddNote?: (note: Omit<DiffLineNote, "id">) => void;
  onRemoveNote?: (id: string) => void;
}) {
  const [drafting, setDrafting] = useState<DraftingLine | null>(null);
  const [draftText, setDraftText] = useState("");
  const canComment = Boolean(filePath && onAddNote);
  let budget = MAX_LINES;

  const submitDraft = () => {
    if (!drafting || !filePath || !onAddNote) return;
    const clean = draftText.trim();
    if (!clean) return;
    onAddNote({ path: filePath, side: drafting.side, line: drafting.line, code: drafting.code, note: clean });
    setDrafting(null);
    setDraftText("");
  };

  const notesByLine = new Map<string, DiffLineNote[]>();
  if (filePath && notes?.length) {
    for (const n of notes) {
      if (n.path !== filePath) continue;
      const k = `${n.side}:${n.line}`;
      const list = notesByLine.get(k) ?? [];
      list.push(n);
      notesByLine.set(k, list);
    }
  }

  return (
    <div className={`diff-viewer diff-${mode}${canComment ? " diff-commentable" : ""}`}>
      {hunks.map((h, hi) => {
        const ops = compactDiffOps(diffOps(h.oldText, h.newText));
        const inlineMap = pairInlineDiffs(ops);
        const rows: ReactNode[] = [];
        let oldLine = 1;
        let newLine = 1;
        for (let i = 0; i < ops.length; i++) {
          if (budget <= 0) {
            rows.push(
              <div className="diff-line skip" key={`t${hi}`}>
                <span className="diff-ln" />
                <span className="diff-ln" />
                <span className="diff-gutter">⋯</span>
                <span className="diff-code">Diff truncated</span>
              </div>,
            );
            break;
          }
          const op = ops[i]!;
          if (op.type === "skip") {
            oldLine += op.count;
            newLine += op.count;
            rows.push(
              mode === "split" ? (
                <div className="diff-row skip" key={i}>
                  <div className="diff-side"><span className="diff-gutter">⋯</span><span>{op.count} unchanged</span></div>
                  <div className="diff-side"><span className="diff-gutter">⋯</span><span>{op.count} unchanged</span></div>
                </div>
              ) : (
                <div className="diff-line skip" key={i}>
                  <span className="diff-ln" />
                  <span className="diff-ln" />
                  <span className="diff-gutter">⋯</span>
                  <span className="diff-code">{op.count} unchanged lines</span>
                </div>
              ),
            );
            continue;
          }
          budget--;
          const oNum = op.type === "add" ? null : oldLine++;
          const nNum = op.type === "del" ? null : newLine++;
          const segs = inlineMap.get(i) ?? null;
          const side: "old" | "new" = op.type === "del" ? "old" : "new";
          const lineNo = side === "old" ? (oNum ?? 1) : (nNum ?? 1);
          const lineKey = `${hi}:${side}:${lineNo}`;
          const lineNotes = notesByLine.get(`${side}:${lineNo}`) ?? [];
          const isDraftingHere = drafting?.key === lineKey;

          const noteBlock = (lineNotes.length > 0 || isDraftingHere) ? (
            <div className="diff-notes-slot">
              {lineNotes.map((n) => (
                <div className="diff-note-chip" key={n.id}>
                  <span className="diff-note-loc">L{n.line}</span>
                  <span className="diff-note-text">{n.note}</span>
                  {onRemoveNote && (
                    <button type="button" className="diff-note-remove" onClick={() => onRemoveNote(n.id)} aria-label="Remove review note">×</button>
                  )}
                </div>
              ))}
              {isDraftingHere && (
                <form
                  className="diff-note-editor"
                  onSubmit={(e) => { e.preventDefault(); submitDraft(); }}
                >
                  <input
                    className="diff-note-input"
                    value={draftText}
                    onChange={(e) => setDraftText(e.target.value)}
                    placeholder={`Comment on line ${lineNo}…`}
                    aria-label={`Review note on ${filePath} line ${lineNo}`}
                    autoFocus
                    onKeyDown={(e) => { if (e.key === "Escape") { setDrafting(null); setDraftText(""); } }}
                  />
                  <button type="submit" className="btn sm primary" disabled={!draftText.trim()}>Add</button>
                  <button type="button" className="btn sm ghost" onClick={() => { setDrafting(null); setDraftText(""); }}>Cancel</button>
                </form>
              )}
            </div>
          ) : null;

          if (mode === "split") {
            const oldCell = op.type === "add" ? null : renderSegments(op.type === "del" ? segs : null, op.text);
            const newCell = op.type === "del" ? null : renderSegments(op.type === "add" ? segs : null, op.text);
            rows.push(
              <Fragment key={i}>
                <div className="diff-row">
                  <div className={`diff-side ${op.type === "del" ? "del" : op.type === "ctx" ? "" : "empty"}`}>
                    {oldCell !== null && <><span className="diff-ln">{oNum}</span><span className="diff-gutter">{op.type === "del" ? "−" : " "}</span><span className="diff-code">{oldCell}</span></>}
                  </div>
                  <div className={`diff-side ${op.type === "add" ? "add" : op.type === "ctx" ? "" : "empty"}`}>
                    {newCell !== null && <><span className="diff-ln">{nNum}</span><span className="diff-gutter">{op.type === "add" ? "+" : " "}</span><span className="diff-code">{newCell}</span></>}
                  </div>
                </div>
                {noteBlock}
              </Fragment>,
            );
            continue;
          }
          const gutter = op.type === "add" ? "+" : op.type === "del" ? "−" : " ";
          rows.push(
            <Fragment key={i}>
              <div className={`diff-line ${op.type}`}>
                <span className="diff-ln">{oNum ?? ""}</span>
                <span className="diff-ln">{nNum ?? ""}</span>
                <span className="diff-gutter">
                  {canComment ? (
                    <button
                      type="button"
                      className="diff-comment-btn"
                      title={`Add review note on line ${lineNo}`}
                      aria-label={`Add review note on line ${lineNo}`}
                      onClick={() => {
                        setDrafting(isDraftingHere ? null : { key: lineKey, side, line: lineNo, code: op.text });
                        setDraftText("");
                      }}
                    >
                      <span className="diff-gutter-sign">{gutter}</span>
                      <span className="diff-gutter-plus" aria-hidden>+</span>
                    </button>
                  ) : gutter}
                </span>
                <span className="diff-code">{renderSegments(segs, op.text)}</span>
              </div>
              {noteBlock}
            </Fragment>,
          );
        }
        const title = h.label || (hunks.length > 1 ? `Hunk ${hi + 1}` : single || "Diff");
        return (
          <div className="diff-hunk" key={hi}>
            <div className="diff-hunk-title">
              <span>{title}</span>
              <DiffStat added={h.added} removed={h.removed} />
            </div>
            {rows}
          </div>
        );
      })}
    </div>
  );
});
