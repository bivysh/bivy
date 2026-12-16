// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { memo, type ReactNode } from "react";
import { compactDiffOps, diffOps, inlineDiffSegments, type DiffHunk, type DiffOp, type InlineDiffSegment } from "@bivy/core";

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

/** Line-by-line diff viewer for Edit/Write hunks with line numbers, soft
 *  semantic washes, and intra-line emphasis. `mode: "split"` renders old/new
 *  side-by-side; "unified" is the default. */
export const DiffView = memo(function DiffView({ hunks, single, mode = "unified" }: { hunks: DiffHunk[]; single?: string; mode?: DiffMode }) {
  let budget = MAX_LINES;
  return (
    <div className={`diff-viewer diff-${mode}`}>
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
          if (mode === "split") {
            const oldCell = op.type === "add" ? null : renderSegments(op.type === "del" ? segs : null, op.text);
            const newCell = op.type === "del" ? null : renderSegments(op.type === "add" ? segs : null, op.text);
            rows.push(
              <div className="diff-row" key={i}>
                <div className={`diff-side ${op.type === "del" ? "del" : op.type === "ctx" ? "" : "empty"}`}>
                  {oldCell !== null && <><span className="diff-ln">{oNum}</span><span className="diff-gutter">{op.type === "del" ? "−" : " "}</span><span className="diff-code">{oldCell}</span></>}
                </div>
                <div className={`diff-side ${op.type === "add" ? "add" : op.type === "ctx" ? "" : "empty"}`}>
                  {newCell !== null && <><span className="diff-ln">{nNum}</span><span className="diff-gutter">{op.type === "add" ? "+" : " "}</span><span className="diff-code">{newCell}</span></>}
                </div>
              </div>,
            );
            continue;
          }
          const gutter = op.type === "add" ? "+" : op.type === "del" ? "−" : " ";
          rows.push(
            <div className={`diff-line ${op.type}`} key={i}>
              <span className="diff-ln">{oNum ?? ""}</span>
              <span className="diff-ln">{nNum ?? ""}</span>
              <span className="diff-gutter">{gutter}</span>
              <span className="diff-code">{renderSegments(segs, op.text)}</span>
            </div>,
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
