// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { formatTool, toHtml, toolGroupSummary, toolHasError, toolRowLabel, type ToolActivity, type ToolFormat, type ToolGlyph } from "@bivy/core";
import { DiffView } from "./DiffView.js";
import { Sheet } from "./Sheet.js";
import { ChevronRightIcon } from "./UiIcons.js";
import { Badge } from "./Badge.js";
import { orderToolsWithDepth, countDescendants } from "./tool-nesting.js";
import { writeClipboard } from "../clipboard.js";
import { controller } from "../store/useStore.js";

function GlyphIcon({ glyph }: { glyph: ToolGlyph }) {
  const common = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (glyph) {
    case "terminal":
      return (
        <svg {...common}><polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" /></svg>
      );
    case "pencil":
    case "create":
      return (
        <svg {...common}><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
      );
    case "search":
      return (
        <svg {...common}><circle cx="11" cy="11" r="7" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></svg>
      );
    case "list":
      return (
        <svg {...common}><line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" /><line x1="3" y1="6" x2="3.01" y2="6" /><line x1="3" y1="12" x2="3.01" y2="12" /><line x1="3" y1="18" x2="3.01" y2="18" /></svg>
      );
    case "globe":
      return (
        <svg {...common}><circle cx="12" cy="12" r="9" /><line x1="3" y1="12" x2="21" y2="12" /><path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18Z" /></svg>
      );
    case "agent":
      // Delegated sub-agent work: two overlapping figures (a hand-off).
      return (
        <svg {...common}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
      );
    default:
      return (
        <svg {...common}><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></svg>
      );
  }
}

function DiffStat({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="tool-stat">
      {added > 0 && <span className="add">+{added}</span>}
      {removed > 0 && <span className="del">−{removed}</span>}
    </span>
  );
}

/** One selectable row in the activity sheet's list view — same icon/verb/desc/
 *  diff-stat look the row always had, just a drill-in chevron (›) instead of
 *  an inline expand/collapse caret, since selecting it now navigates the
 *  sheet to a detail view instead of revealing one in place. Takes the
 *  already-computed ToolFormat (the sheet computes one per tool for the list
 *  regardless, via toolGroupSummary) rather than recomputing formatTool here
 *  — for an Edit/Write call that's a real LCS diff pass, not free. */
function elapsedLabel(tool: ToolActivity): string {
  if (tool.detail?.kind !== "delegation") return "";
  const seconds = Number((tool.input as { elapsedSeconds?: unknown } | undefined)?.elapsedSeconds);
  if (!Number.isFinite(seconds) || seconds < 1) return "";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.floor(seconds % 60)}s`;
}

function ToolListRow({ tool, f, depth = 0, onSelect }: { tool: ToolActivity; f: ToolFormat; depth?: number; onSelect: (callId: string) => void }) {
  const elapsed = elapsedLabel(tool);
  const baseLabel = toolRowLabel(f);
  const label = elapsed ? `${baseLabel || "Sub-agent"} · ${elapsed}` : baseLabel;
  const running = tool.status === "running";
  // Each nesting level indents a little further so a sub-agent that itself
  // delegates reads as deeper work, not a sibling of its parent. The rail +
  // base indent come from `.is-subagent-step`; deeper levels add to it.
  const indent = depth > 1 ? { paddingLeft: `${28 + (depth - 1) * 16}px` } : undefined;
  return (
    <div className={`activity${running ? " is-running" : ""}${f.isError ? " is-error" : ""}${depth > 0 ? " is-subagent-step" : ""}`} data-depth={depth || undefined}>
      <button className="activity-row" style={indent} onClick={() => onSelect(tool.callId)}>
        <span className="activity-ic">
          <GlyphIcon glyph={f.glyph} />
        </span>
        <span className="activity-verb">{f.verb}</span>
        <span className="activity-desc">{label}</span>
        {f.isError && <Badge tone="danger" variant="soft" upper title={typeof f.exitCode === "number" ? `exit ${f.exitCode}` : "failed"}>Failed</Badge>}
        <DiffStat added={f.added} removed={f.removed} />
        <span className="tool-chevron"><ChevronRightIcon size={14} /></span>
      </button>
    </div>
  );
}

/** The nested per-tool detail view — file/command/query/diff/output blocks.
 *  Unchanged content from the old inline-expand version, just no longer
 *  wrapped in its own toggle button since the sheet's back chevron is what
 *  navigates away from it now. Takes the ToolFormat computed once by the
 *  sheet rather than recomputing it (see ToolListRow's comment). */
function ToolDetail({ tool, f, subSteps = 0, onAskFix }: { tool: ToolActivity; f: ToolFormat; subSteps?: number; onAskFix?: () => void }) {
  const output = tool.result || f.output || "";
  const showOutput = output && (f.diffs.length === 0 || f.command || f.verb === "Agent output");
  const elapsed = elapsedLabel(tool);
  const [copied, setCopied] = useState(false);
  const copyOutput = () => {
    const text = output || f.command || f.path || "";
    if (!text) return;
    void writeClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  const askFix = () => {
    const subject = f.command ? `\`${f.command}\`` : f.path ? `\`${f.path}\`` : f.title;
    const excerpt = output.trim().slice(-600);
    const prompt = excerpt
      ? `The step ${subject} failed${typeof f.exitCode === "number" ? ` (exit ${f.exitCode})` : ""}. Please investigate and fix this error:\n\n\`\`\`\n${excerpt}\n\`\`\``
      : `The step ${subject} failed${typeof f.exitCode === "number" ? ` (exit ${f.exitCode})` : ""}. Please investigate and fix it.`;
    controller.prefillComposer(prompt);
    onAskFix?.();
  };
  return (
    <div className="activity-detail">
      {(f.isError || output) && (
        <div className="row-actions">
          {output && (
            <button type="button" className="btn sm ghost" onClick={copyOutput}>
              {copied ? "Copied" : "Copy output"}
            </button>
          )}
          {f.isError && (
            <button type="button" className="btn sm primary" onClick={askFix}>
              Ask agent to fix
            </button>
          )}
        </div>
      )}
      {tool.detail?.kind === "delegation" && tool.status === "running" && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">Status</div>
          <div className="tool-detail-value">Sub-agent active{elapsed ? ` · ${elapsed} elapsed` : ""}</div>
        </div>
      )}
      {tool.detail?.kind === "delegation" && subSteps > 0 && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">Sub-agent work</div>
          <div className="tool-detail-value">{subSteps} step{subSteps === 1 ? "" : "s"} nested below this delegation</div>
        </div>
      )}
      {(f.isError || f.truncated) && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">Outcome</div>
          <div className={`tool-detail-value${f.isError ? " is-error" : ""}`}>
            {f.isError ? "Failed" : "Completed"}
            {typeof f.exitCode === "number" ? ` · exit ${f.exitCode}` : ""}
            {f.truncated ? " · output truncated" : ""}
          </div>
        </div>
      )}
      {f.summary && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">Summary</div>
          <div className="tool-detail-value">{f.summary}</div>
        </div>
      )}
      {f.path && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">File</div>
          <div className="tool-detail-value">{f.path}</div>
        </div>
      )}
      {f.command && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">Command</div>
          <div className="tool-detail-value">{f.command}</div>
        </div>
      )}
      {f.query && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">Query</div>
          <div className="tool-detail-value">{f.query}</div>
        </div>
      )}
      {f.diffs.length > 0 && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">Diff</div>
          <DiffView hunks={f.diffs} single={f.path} />
        </div>
      )}
      {f.diffs.length === 0 && f.edits ? (
        <div className="tool-detail-block">
          <div className="tool-detail-value output">{f.edits} targeted edits</div>
        </div>
      ) : null}
      {showOutput && (
        <div className="tool-detail-block">
          <div className="tool-detail-label">{tool.status === "running" ? "Live output" : "Output"}</div>
          <div className="tool-detail-value output" dangerouslySetInnerHTML={{ __html: toHtml(output) }} />
        </div>
      )}
      {!f.path && !f.command && !f.query && !f.diffs.length && !showOutput && (
        <div className="tool-detail-value output">{tool.status === "running" ? "Still working. Details will appear here when the agent streams them." : "No further details."}</div>
      )}
    </div>
  );
}

function runningSummary(tool: ToolActivity): string {
  const f = formatTool(tool.name, tool.input, tool.detail, { diffStats: false });
  if (f.verb === "Agent output") return "Reading agent output…";
  if (tool.detail?.kind === "delegation") {
    const agent = tool.detail.label ? `${tool.detail.label} sub-agent` : "Sub-agent";
    const elapsed = elapsedLabel(tool);
    return `${agent} working${elapsed ? ` · ${elapsed}` : ""}…`;
  }
  const label = toolRowLabel(f);
  if (f.command) return `Running ${label || "command"}…`;
  if (label) return `${f.verb} ${label}…`;
  return "Agent is working…";
}

/**
 * Bottom sheet for inspecting a tool-call batch — ported from the legacy
 * client's activity modal (list of calls, drill into one for its detail, a
 * back chevron to return) rather than the inline double-accordion this used
 * to be, which pushed the whole transcript around every time you looked at
 * one. Selecting by callId (not holding the ToolActivity object itself) so
 * the detail view keeps reflecting live updates — `tools` is a fresh array
 * every time the parent re-renders while a call is still streaming, and a
 * stale object reference would freeze the open card mid-run.
 */
export function ToolActivitySheet({ tools, summary, onClose }: { tools: ToolActivity[]; summary: string; onClose: () => void }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? tools.find((t) => t.callId === selectedId) : undefined;
  // One formatTool per tool per render, not per tool per *place it's used* —
  // for an Edit/Write call formatTool runs a real LCS diff, so recomputing it
  // separately for the list row, the sheet title, and the detail view would
  // triple that work for no reason.
  const formatted = selected ? formatTool(selected.name, selected.input, selected.detail) : undefined;
  // Count the delegation's whole sub-tree (children, grandchildren, …), not just
  // its direct calls, so the "N steps nested below" line reflects deeper
  // sub-agent work the same way the indented list does.
  const subSteps = selected ? countDescendants(selected.callId, tools) : 0;

  // The sheet's scrollable body is a single persistent DOM node (Sheet.tsx's
  // .sheet-content) that this component swaps between the list and a detail
  // view — without resetting it, drilling into a row (or going back) from a
  // scrolled-down position leaves the new content scrolled to the same
  // offset instead of starting at the top.
  const anchorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    anchorRef.current?.closest(".sheet-content")?.scrollTo(0, 0);
  }, [selectedId]);

  return (
    <Sheet
      title={selected && formatted ? formatted.title : summary}
      onClose={onClose}
      headExtra={
        selected ? (
          <button className="sheet-back" onClick={() => setSelectedId(null)} aria-label="Back">
            ‹
          </button>
        ) : undefined
      }
    >
      <div ref={anchorRef}>
        {selected && formatted ? (
          <ToolDetail tool={selected} f={formatted} subSteps={subSteps} onAskFix={onClose} />
        ) : tools.length ? (
          orderToolsWithDepth(tools).map(({ tool: t, depth }) => <ToolListRow key={t.callId} tool={t} depth={depth} f={formatTool(t.name, t.input, t.detail)} onSelect={setSelectedId} />)
        ) : (
          <div className="tool-detail-value output">No tool activity.</div>
        )}
      </div>
    </Sheet>
  );
}

/**
 * A run of consecutive tool calls, rendered as one muted summary line in the
 * transcript that opens a bottom sheet to inspect — matching the legacy
 * client's activity-sheet model (see ToolActivitySheet above), rather than
 * expanding inline and shoving the rest of the chat around every time.
 */
export const ToolGroup = memo(function ToolGroup({ tools, active }: { tools: ToolActivity[]; active?: boolean }) {
  const [open, setOpen] = useState(false);
  // Stable identity across live updates: a fresh inline arrow here would make
  // Sheet's focus-trap effect (deps=[onClose]) tear down and re-run each time,
  // yanking focus back to the top of the sheet while a tool call streams.
  const close = useCallback(() => setOpen(false), []);
  const running = Boolean(active) || tools.some((t) => t.status === "running");
  const hasError = tools.some((t) => toolHasError(t.detail));
  const runningDelegations = tools.filter((t) => t.status === "running" && t.detail?.kind === "delegation");
  const summary = runningDelegations.length > 1
    ? `${runningDelegations.length} sub-agents working…`
    : runningDelegations.length === 1
      ? runningSummary(runningDelegations[0]!)
      : running && tools.every((t) => t.status === "running") && tools.length === 1
        ? runningSummary(tools[0]!)
        : toolGroupSummary(tools);
  const stateLabel = running ? "Working" : "Worked";
  const displaySummary = summary;
  const sheetSummary = `${running ? "Work in progress" : "Work log"} · ${tools.length} action${tools.length === 1 ? "" : "s"}`;
  return (
    <div className="tool-group">
      <button className={`tool-group-line${running ? " is-running" : ""}${hasError ? " is-error" : ""}`} onClick={() => setOpen(true)} aria-label={`${stateLabel}: ${displaySummary}. Open work details`}>
        <span className="tool-group-state" aria-hidden />
        <span className="tool-group-label">{stateLabel}</span>
        <span className="tool-group-summary">{displaySummary}</span>
        <span className="tool-chevron"><ChevronRightIcon size={14} /></span>
      </button>
      {open && <ToolActivitySheet tools={tools} summary={sheetSummary} onClose={close} />}
    </div>
  );
// ChatView rebuilds the group array on each token, but the store preserves
// unchanged tool objects. Skip those groups without comparing large payloads.
}, (previous, next) => Boolean(previous.active) === Boolean(next.active)
  && previous.tools.length === next.tools.length
  && previous.tools.every((tool, index) => tool === next.tools[index]));
