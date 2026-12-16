// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// Tool-activity formatting: friendly verbs, per-tool targets, and a real
// line-by-line diff for Edit/Write, plus the plain-language batch summary.
//
// Ported from the legacy client (public/app/remote-app.js: friendlyVerb,
// toolStats, editHunks, diffOps, compactDiffOps, diffViewerHtml, toolGroupSummary).
// Kept framework-agnostic and pure so the React view (and later Expo) render
// from the same computed shape, and so the diff engine is unit-testable.

/* eslint-disable @typescript-eslint/no-explicit-any */

export type ToolGlyph = "terminal" | "pencil" | "create" | "search" | "list" | "globe" | "eye" | "agent";

/**
 * Normalized, agent-independent description of what a tool call does. Computed at
 * the source by the node (src/runtime/tool-call-map.ts) and carried on the tool
 * block/event, so the client can render a shell command, a diff, or a file read
 * identically for every agent instead of re-deriving it from each agent's opaque
 * input shape. When present, `formatTool` prefers it; when absent, formatTool
 * falls back to its heuristic parse of `input` exactly as before.
 *
 * Mirror of the node-side `ToolCallDetail` in src/runtime/types.ts — kept as its
 * own shape here so @bivy/core (shipped to the browser client) never imports
 * daemon code, matching how the codebase already mirrors minimal wire shapes.
 */
type ToolCallKindDetail =
  | { kind: "shell"; command: string; cwd?: string }
  | { kind: "read"; path: string }
  | { kind: "write"; path: string }
  | { kind: "edit"; path: string; oldText?: string; newText?: string }
  | { kind: "search"; query: string; path?: string }
  | { kind: "fetch"; url: string }
  | { kind: "plan"; text?: string }
  | { kind: "delegation"; label?: string; description?: string }
  /** Outcome-only metadata from a result whose matching call was not retained. */
  | { kind: "unknown" };

export type ToolCallDetail = ToolCallKindDetail & {
  meta?: {
    version: 1;
    provider: string;
    protocol: "protocol" | "structured-pipe" | "sdk" | "unknown";
    rawToolName: string;
  };
  raw?: unknown;
  result?: { text?: string; exitCode?: number; isError?: boolean; truncated?: boolean };
};

const DETAIL_VERB: Record<ToolCallDetail["kind"], string> = {
  shell: "Ran",
  read: "Read",
  write: "Created",
  edit: "Edited",
  search: "Searched",
  fetch: "Fetched",
  plan: "Planned",
  delegation: "Delegated",
  unknown: "Tool",
};

export interface DiffHunk {
  oldText: string;
  newText: string;
  added: number;
  removed: number;
  label?: string;
}

export interface ToolFormat {
  /** Human verb: Read, Edited, Created, Searched, Ran, Fetched, Listed… */
  verb: string;
  /** Icon key the view maps to an SVG. */
  glyph: ToolGlyph;
  /** Detail-header title (bash/shell → "Bash"). */
  title: string;
  path?: string;
  /** Basename of `path`, for the compact row label. */
  target?: string;
  /** Short human summary when the tool supplied one (e.g. `toolSummary`). */
  summary?: string;
  command?: string;
  query?: string;
  output?: string;
  stream?: string;
  added: number;
  removed: number;
  diffs: DiffHunk[];
  /** Number of edits when there are several but no rendered diff. */
  edits?: number;
  /** The tool call finished in error (non-zero exit / agent-reported failure). */
  isError?: boolean;
  /** Shell exit code, when the agent reported one. */
  exitCode?: number;
  /** The captured output was clipped to a bound. */
  truncated?: boolean;
}

export type DiffOp =
  | { type: "ctx" | "add" | "del"; text: string }
  | { type: "skip"; count: number };

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function clip(v: unknown, max = 120): string {
  const s = str(v);
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function oneLine(v: unknown, max = 120): string {
  return clip(str(v).replace(/\s+/g, " ").trim(), max);
}

function basename(path: string): string {
  let end = path.length;
  while (end > 0 && (path[end - 1] === "/" || path[end - 1] === "\\")) end--;
  const trimmed = path.slice(0, end);
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function compactPath(path: string): string {
  let end = path.length;
  while (end > 0 && (path[end - 1] === "/" || path[end - 1] === "\\")) end--;
  const trimmed = path.slice(0, end);
  if (trimmed.length <= 40) return path;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return path;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

export function friendlyVerb(name: string): string {
  const n = String(name || "").toLowerCase();
  if (n === "stderr" || n === "stdout" || n === "agent_output" || n === "agent-output" || n === "agentoutput") return "Agent output";
  if (n.includes("read")) return "Read";
  if (n.includes("write")) return "Created";
  if (n.includes("edit")) return "Edited";
  if (n.includes("grep") || n.includes("search") || n.includes("find")) return "Searched";
  if (n.includes("ls") || n.includes("list")) return "Listed";
  if (n.includes("web") || n.includes("fetch")) return "Fetched";
  if (n.includes("bash") || n.includes("shell") || n.includes("command") || n === "exec" || n.endsWith("_exec") || n.includes("terminal")) return "Ran";
  if (n.includes("subagent") || n === "delegate") return "Delegated";
  if (n === "update_steps" || n === "update_plan") return "Planned";
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : "Tool";
}

function glyphFor(verb: string, hasCommand: boolean): ToolGlyph {
  if (hasCommand || verb === "Ran") return "terminal";
  if (verb === "Agent output") return "terminal";
  if (verb === "Edited") return "pencil";
  if (verb === "Created") return "create";
  if (verb === "Searched") return "search";
  if (verb === "Listed") return "list";
  if (verb === "Fetched") return "globe";
  if (verb === "Delegated") return "agent";
  return "eye";
}

// --- diff engine ---------------------------------------------------------

function splitLines(text: string): string[] {
  const s = String(text ?? "").replace(/\r\n/g, "\n");
  return s === "" ? [] : s.split("\n");
}

/** Upper bound on Myers edit distance so pathological multi-thousand-line diffs
 *  cannot stall the browser main thread. Ordinary edits in huge files have tiny
 *  D and finish in <1 ms. */
const MYERS_MAX_D = 1200;

/** O((N+M)D) Myers diff over line slices (after trimming shared prefix/suffix). */
function myersDiff(a: string[], b: string[]): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MYERS_MAX_D);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        const reversed: DiffOp[] = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step--) {
          const prev = trace[step]!;
          const ck = cx - cy;
          const prevK = (ck === -step || (ck !== step && prev[offset + ck - 1]! < prev[offset + ck + 1]!))
            ? ck + 1
            : ck - 1;
          const prevX = prev[offset + prevK]!;
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            reversed.push({ type: "ctx", text: a[cx - 1]! });
            cx--;
            cy--;
          }
          if (cx === prevX) {
            reversed.push({ type: "add", text: b[cy - 1]! });
            cy--;
          } else {
            reversed.push({ type: "del", text: a[cx - 1]! });
            cx--;
          }
        }
        while (cx > 0 && cy > 0) {
          reversed.push({ type: "ctx", text: a[cx - 1]! });
          cx--;
          cy--;
        }
        reversed.reverse();
        return reversed;
      }
    }
  }
  return null;
}

/** Produce ordered ctx/add/del ops from old→new text via Myers diff. */
export function diffOps(oldText: string, newText: string): DiffOp[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length === 0) return b.map((text) => ({ type: "add", text }));
  if (b.length === 0) return a.map((text) => ({ type: "del", text }));

  // Trim identical prefix and suffix in O(min(N, M)) before running Myers.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const midOps = aMid.length === 0 && bMid.length === 0
    ? []
    : myersDiff(aMid, bMid) ?? [
        ...aMid.map((text): DiffOp => ({ type: "del", text })),
        ...bMid.map((text): DiffOp => ({ type: "add", text })),
      ];

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ type: "ctx", text: a[i]! });
  for (const op of midOps) ops.push(op);
  for (let i = a.length - suffix; i < a.length; i++) ops.push({ type: "ctx", text: a[i]! });
  return ops;
}

export interface InlineDiffSegment {
  text: string;
  changed: boolean;
}

/** Compute intra-line character-span emphasis for a paired deletion/addition line.
 *  Uses shared prefix/suffix trimming so changed words/tokens pop subtly inside
 *  the line wash without allocating a heavy matrix. */
export function inlineDiffSegments(oldLine: string, newLine: string): {
  oldSegs: InlineDiffSegment[];
  newSegs: InlineDiffSegment[];
} | null {
  if (!oldLine || !newLine || oldLine === newLine) return null;
  // Skip wildly long minified lines so diff rendering stays instant.
  if (oldLine.length > 600 || newLine.length > 600) return null;
  let start = 0;
  const minLen = Math.min(oldLine.length, newLine.length);
  while (start < minLen && oldLine[start] === newLine[start]) start++;
  let end = 0;
  while (
    end < oldLine.length - start &&
    end < newLine.length - start &&
    oldLine[oldLine.length - 1 - end] === newLine[newLine.length - 1 - end]
  ) {
    end++;
  }
  // Only highlight when the two lines actually share meaningful context (>=20%).
  const shared = start + end;
  if (shared === 0 || shared * 5 < Math.max(oldLine.length, newLine.length)) return null;
  const build = (line: string): InlineDiffSegment[] => {
    const out: InlineDiffSegment[] = [];
    if (start > 0) out.push({ text: line.slice(0, start), changed: false });
    const mid = line.slice(start, line.length - end);
    if (mid) out.push({ text: mid, changed: true });
    if (end > 0) out.push({ text: line.slice(line.length - end), changed: false });
    return out;
  };
  return { oldSegs: build(oldLine), newSegs: build(newLine) };
}

/** Collapse long unchanged runs (>8 lines) to first 3 + skip + last 3. */
export function compactDiffOps(ops: DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  let run: DiffOp[] = [];
  const flush = () => {
    if (run.length > 8) {
      out.push(run[0]!, run[1]!, run[2]!);
      out.push({ type: "skip", count: run.length - 6 });
      out.push(run[run.length - 3]!, run[run.length - 2]!, run[run.length - 1]!);
    } else {
      out.push(...run);
    }
    run = [];
  };
  for (const op of ops) {
    if (op.type === "ctx") run.push(op);
    else {
      flush();
      out.push(op);
    }
  }
  flush();
  return out;
}

function countOps(ops: DiffOp[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === "add") added++;
    else if (op.type === "del") removed++;
  }
  return { added, removed };
}

function fieldInsensitive(input: any, keys: string[]): unknown {
  if (!input || typeof input !== "object") return undefined;
  for (const k of keys) {
    if (input[k] !== undefined) return input[k];
  }
  const lowered = new Map<string, unknown>();
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (!lowered.has(lk)) lowered.set(lk, v);
  }
  for (const k of keys) {
    const v = lowered.get(k.toLowerCase());
    if (v !== undefined) return v;
  }
  return undefined;
}

function pick(input: any, keys: string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  for (const k of keys) {
    if (input[k] != null && input[k] !== "") return str(input[k]);
  }
  const lowered = new Map<string, unknown>();
  for (const [k, v] of Object.entries(input)) {
    if (v == null || v === "") continue;
    const lk = k.toLowerCase();
    if (!lowered.has(lk)) lowered.set(lk, v);
  }
  for (const k of keys) {
    const v = lowered.get(k.toLowerCase());
    if (v != null && v !== "") return str(v);
  }
  return undefined;
}

const OLD_KEYS = ["oldText", "oldString", "old_string", "old", "before", "target"];
const NEW_KEYS = ["newText", "newString", "new_string", "new", "after", "replacement"];

const DIFF_KEYS = ["unified_diff", "unifiedDiff", "diff", "patch"];

/** A change collection as a list: an array as is, or a map keyed by path
 *  (`{ "src/x.ts": { unified_diff } }`) as entries carrying that path. */
function changeList(changes: unknown): any[] | undefined {
  if (Array.isArray(changes)) return changes;
  if (!changes || typeof changes !== "object") return undefined;
  return Object.entries(changes as Record<string, unknown>).map(([path, v]) => (v && typeof v === "object" ? { path, ...(v as object) } : { path }));
}

/** Old/new text from a change that carries diff text instead of a pair: a
 *  unified diff (`@@`, `-`, `+`, ` ` lines; also the apply_patch body), or a
 *  whole file for an add/delete. Any agent that sends such a field gets a
 *  rendered diff; nothing here is specific to one agent. */
function diffTextSides(e: any): { oldText: string; newText: string } | undefined {
  const text = pick(e, DIFF_KEYS);
  if (!text) return undefined;
  const kind = String(e?.kind?.type ?? e?.kind ?? e?.type ?? "").toLowerCase();
  const lines = text.replace(/\r?\n$/, "").split(/\r?\n/);
  // A whole file added or deleted: raw content, or every line marked +/-.
  const marked = (sign: string) => lines.every((l) => l === "" || l.startsWith(sign));
  const strip = (sign: string) => (marked(sign) ? lines.map((l) => l.slice(1)) : lines).join("\n");
  if (kind === "add") return { oldText: "", newText: strip("+") };
  if (kind === "delete") return { oldText: strip("-"), newText: "" };
  const header = /^(diff --git |index |--- |\+\+\+ )/;
  if (!lines.every((l) => l === "" || /^[-+ @\\]/.test(l) || header.test(l))) return undefined;
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let inHunk = false;
  for (const l of lines) {
    if (l.startsWith("@@")) { inHunk = true; continue; }
    if (!inHunk && header.test(l)) continue;
    if (l.startsWith("\\")) continue; // "\ No newline at end of file"
    if (l.startsWith("+")) newLines.push(l.slice(1));
    else if (l.startsWith("-")) oldLines.push(l.slice(1));
    else { oldLines.push(l.slice(1)); newLines.push(l.slice(1)); }
  }
  return { oldText: oldLines.join("\n"), newText: newLines.join("\n") };
}

/** Normalize an Edit tool input (single pair, array, or a change collection
 *  carrying diff text) into diff hunks.
 *  Summary callers can skip line counting; added/removed then remain zero. */
export function editHunks(input: any, diffStats = true): DiffHunk[] {
  const editsArr = fieldInsensitive(input, ["edits"]);
  const replacementsArr = fieldInsensitive(input, ["replacements"]);
  const changesVal = fieldInsensitive(input, ["changes"]);
  const list: any[] = Array.isArray(editsArr)
    ? editsArr
    : Array.isArray(replacementsArr)
      ? replacementsArr
      : changeList(changesVal) ?? [input];
  const hunks: DiffHunk[] = [];
  for (const e of list) {
    let oldText = pick(e, OLD_KEYS) ?? "";
    let newText = pick(e, NEW_KEYS) ?? "";
    if (!oldText && !newText) ({ oldText, newText } = diffTextSides(e) ?? { oldText, newText });
    if (!oldText && !newText) continue;
    const { added, removed } = diffStats ? countOps(diffOps(oldText, newText)) : { added: 0, removed: 0 };
    hunks.push({ oldText, newText, added, removed, ...(list.length > 1 && pick(e, ["path", "file_path", "filePath"]) ? { label: pick(e, ["path", "file_path", "filePath"]) } : {}) });
  }
  return hunks;
}

/** Full formatted view of a tool call: verb, target, and any diff. `detail`, when
 *  present, is the node's normalized classification and overrides the fields it
 *  covers — so an agent whose input shape formatTool wouldn't recognize (e.g.
 *  Codex `apply_patch`) still renders as a proper edit/command/read. Labels can
 *  opt out of diff statistics; added/removed then remain zero. */
export function formatTool(name: string, input: unknown, detail?: ToolCallDetail, options: { diffStats?: boolean } = {}): ToolFormat {
  const diffStats = options.diffStats !== false;
  const n = String(name || "").toLowerCase();
  const inp: any = input && typeof input === "object" ? input : {};
  const verb = friendlyVerb(n);
  const path = pick(inp, ["path", "file", "filePath", "file_path", "pathname", "targetFile", "target_file"]);
  const command = pick(inp, ["command", "commandLine", "command_line", "cmd", "shell"]);
  const summary = pick(inp, ["toolSummary", "tool_summary"]);
  const query = clip(pick(inp, ["query", "q", "pattern", "search"]), 120);
  const output = pick(inp, ["output", "stdout", "stderr", "message", "delta"]);
  const stream = pick(inp, ["stream"]);
  const isAgentOutput = verb === "Agent output";
  const title = isAgentOutput ? "Agent output" : command || n.includes("bash") || n.includes("shell") || verb === "Ran" ? "Bash" : verb === "Tool" ? String(name || "Tool") : friendlyVerb(n);

  let diffs: DiffHunk[] = [];
  let edits: number | undefined;
  // The node's classification decides first: an `edit` tool writing a whole
  // file is a write, and a tool merely named "…write…" may be an edit.
  const writes = detail ? detail.kind === "write" : n.includes("write");
  if (writes) {
    const content = pick(inp, ["content", "text", "contents", "data", "file_text"]) ?? "";
    if (content) diffs = [{ oldText: "", newText: content, added: diffStats ? splitLines(content.replace(/\r?\n$/, "")).length : 0, removed: 0, label: "New file" }];
  } else if (n.includes("edit") || n.includes("patch") || detail?.kind === "edit") {
    const hunks = editHunks(inp, diffStats);
    diffs = hunks;
    if (hunks.length > 1) edits = hunks.length;
  }
  let added = 0;
  let removed = 0;
  for (const d of diffs) {
    added += d.added;
    removed += d.removed;
  }
  const result: ToolFormat = {
    verb,
    glyph: glyphFor(verb, Boolean(command)),
    title,
    path,
    target: path ? basename(path) : undefined,
    ...(summary ? { summary: oneLine(summary, 120) } : {}),
    command,
    query: query || undefined,
    output,
    stream,
    added,
    removed,
    diffs,
    edits,
  };

  // Prefer the node's normalized detail for the fields it covers. Purely
  // additive: it only overrides what it can classify, leaving output/stream and
  // any input-derived write diff intact.
  if (detail && !isAgentOutput) {
    result.verb = DETAIL_VERB[detail.kind] ?? result.verb;
    result.glyph = glyphFor(result.verb, detail.kind === "shell");
    if (detail.kind === "shell") {
      result.command = detail.command;
      result.title = "Bash";
    } else if (detail.kind === "read" || detail.kind === "write" || detail.kind === "edit") {
      result.path = detail.path;
      result.target = basename(detail.path);
      result.title = result.verb;
      if (detail.kind === "edit" && result.diffs.length === 0 && (detail.oldText || detail.newText)) {
        const oldText = detail.oldText ?? "";
        const newText = detail.newText ?? "";
        const { added: a, removed: r } = diffStats ? countOps(diffOps(oldText, newText)) : { added: 0, removed: 0 };
        result.diffs = [{ oldText, newText, added: a, removed: r }];
        result.added = a;
        result.removed = r;
      }
    } else if (detail.kind === "search") {
      result.query = detail.query;
      result.title = "Search";
      if (detail.path) result.path = detail.path;
    } else if (detail.kind === "fetch") {
      result.query = detail.url;
      result.title = "Fetch";
    } else if (detail.kind === "plan") {
      result.title = "Plan";
      if (detail.text) result.query = clip(detail.text, 120);
    } else if (detail.kind === "delegation") {
      result.title = detail.label ? `Delegated → ${detail.label}` : "Delegated";
      if (detail.label) result.target = detail.label;
      if (detail.description) result.query = clip(detail.description, 120);
    }
  }

  // Surface the tool's OUTCOME (present once the result-time detail lands): a
  // failed command should read as failed, not sit identical to a success. This
  // is independent of the call classification above, so it applies to every kind.
  if (detail?.result) {
    if (toolHasError(detail)) result.isError = true;
    if (typeof detail.result.exitCode === "number") result.exitCode = detail.result.exitCode;
    if (detail.result.truncated) result.truncated = true;
  }

  return result;
}

/** Outcome checks must not calculate file diffs just to color a summary. */
export function toolHasError(detail?: ToolCallDetail): boolean {
  return Boolean(detail?.result?.isError || (typeof detail?.result?.exitCode === "number" && detail.result.exitCode !== 0));
}

/** One-line label for a tool row: summary/command, else compact path/target, else query. */
export function toolRowLabel(f: ToolFormat): string {
  const pathLabel = f.path ? compactPath(f.path) : undefined;
  return oneLine(f.summary || f.command || pathLabel || f.target || f.query || f.output, 120);
}

/** Plain-language summary of a batch of tools, e.g. "Read 2 files, ran a command". */
export function toolGroupSummary(tools: Array<{ name: string; input: unknown; detail?: ToolCallDetail }>): string {
  // Files count once however often they were touched: a create followed by an
  // edit of the same file is "edited a file", not two.
  const editedFiles = new Set<string>();
  const readFiles = new Set<string>();
  let ran = 0;
  let output = 0;
  let delegated = 0;
  let failed = 0;
  for (const t of tools) {
    // The collapsed label needs classification, not line counts. Computing LCS
    // here repeats every edit's quadratic diff work on each streaming update.
    const f = formatTool(t.name, t.input, t.detail, { diffStats: false });
    if (f.isError) failed++;
    if (f.verb === "Agent output") output++;
    else if (f.verb === "Delegated") delegated++;
    else if (f.command) ran++;
    else if (f.verb === "Edited" || f.verb === "Created" || f.diffs.length) editedFiles.add(f.path || `#${editedFiles.size}`);
    else readFiles.add(f.path || f.query || `#${readFiles.size}`);
  }
  const edited = editedFiles.size;
  const read = readFiles.size;
  const parts: string[] = [];
  const plural = (n: number, one: string, many: string) => `${n === 1 ? "a" : n} ${n === 1 ? one : many}`;
  if (read) parts.push(`Read ${plural(read, "file", "files")}`);
  if (ran) parts.push(`ran ${plural(ran, "command", "commands")}`);
  if (edited) parts.push(`edited ${plural(edited, "file", "files")}`);
  if (delegated) parts.push(`delegated ${plural(delegated, "task", "tasks")}`);
  if (output) parts.push(output === 1 ? "agent output" : `${output} agent output streams`);
  const failedSuffix = failed ? ` · ${failed} failed` : "";
  if (!parts.length) return `${tools.length === 1 ? "1 tool call" : `${tools.length} tool calls`}${failedSuffix}`;
  // Capitalize the first fragment; join with commas.
  const joined = parts.join(", ");
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}${failedSuffix}`;
}
