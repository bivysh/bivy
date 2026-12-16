// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
//
// Normalized tool-call taxonomy (Universal Agent Harness — fidelity layer).
//
// Different agents name and shape their tool calls differently, but they mostly
// converge on a handful of *kinds* (run a shell command, read a file, edit a
// file, search, fetch a URL, write a plan). `mapToolCall` collapses a raw
// (toolName, input) pair into one normalized `ToolCallDetail` so the PWA can
// render every agent's tool activity the same way — a shell command + exit code,
// a unified diff, a file read — instead of an agent-specific opaque blob.
//
// Design mirrors extractTokenUsage in cli-parsers.ts: a SINGLE keyed mapper that
// scans many key spellings, rather than one bespoke mapper per agent. That is
// what makes the long tail cheap — a new CLI agent whose tools use ordinary
// names (bash/read/edit/…) gets normalized rendering for free, and one whose
// tools we don't recognize simply returns `undefined` and falls back to today's
// opaque passthrough. The daemon never acts on the result; it is display-only.
//
// Pure and dependency-free (no daemon knowledge), unit-tested in
// test/runtime-tool-call-map.test.ts.

import type { ToolCallDetail, ToolCallProvenance, ToolResultDetail } from "./types.js";

export interface ToolCallMapContext {
  provider?: string;
  protocol?: ToolCallProvenance["protocol"];
}

const RAW_LIMIT = 4096;

export function boundedToolPayload(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    const json = JSON.stringify(value);
    if (json.length <= RAW_LIMIT) return value;
    return { truncated: true, preview: json.slice(0, RAW_LIMIT) };
  } catch {
    return { unreadable: true };
  }
}

function decorate<T extends Omit<ToolCallDetail, "meta">>(detail: T, toolName: string, input: unknown, context: ToolCallMapContext): ToolCallDetail {
  return {
    ...detail,
    meta: { version: 1, provider: context.provider ?? "unknown", protocol: context.protocol ?? "unknown", rawToolName: toolName },
    ...(input === undefined ? {} : { raw: boundedToolPayload(input) }),
  } as ToolCallDetail;
}

/** Lowercase and strip non-alphanumerics so "read_file", "Read", "readFile" and
 *  "read-file" all collapse to the same bucket key. */
function canon(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Match both native names and namespaced MCP/ACP names. Providers commonly
 * expose a tool as `mcp__server__read_file` or `functions.exec`; the final
 * component still has the same portable meaning. Keep this exact (rather than
 * substring) matching so `multitasker` cannot become a delegation by accident. */
function inToolSet(set: Set<string>, rawName: string, key: string): boolean {
  if (set.has(key)) return true;
  const separator = rawName.lastIndexOf("__");
  const dot = rawName.lastIndexOf(".");
  const slash = rawName.lastIndexOf("/");
  const index = Math.max(separator, dot, slash);
  return index >= 0 && set.has(canon(rawName.slice(index + (separator === index ? 2 : 1))));
}

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

/** First value among `keys` that is a non-empty string, else undefined. An array
 *  value (some agents pass argv) is joined with spaces so a `["ls","-la"]` command
 *  still renders. Falls back to canonical (case/separator-insensitive) key
 *  matching so PascalCase schemas (`Path`, `CommandLine`, `Target`, `Content`)
 *  normalize without agent-specific branches. */
function field(o: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) {
    if (o[k] !== undefined) return o[k];
  }
  const byCanon = new Map<string, unknown>();
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    const c = canon(k);
    if (!byCanon.has(c)) byCanon.set(c, v);
  }
  for (const k of keys) {
    const v = byCanon.get(canon(k));
    if (v !== undefined) return v;
  }
  return undefined;
}

function str(o: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.length) return v;
    if (Array.isArray(v) && v.every((x) => typeof x === "string") && v.length) return (v as string[]).join(" ");
  }
  const byCanon = new Map<string, unknown>();
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    const c = canon(k);
    if (!byCanon.has(c)) byCanon.set(c, v);
  }
  for (const k of keys) {
    const v = byCanon.get(canon(k));
    if (typeof v === "string" && v.length) return v;
    if (Array.isArray(v) && v.every((x) => typeof x === "string") && v.length) return (v as string[]).join(" ");
  }
  return undefined;
}

const SHELL = new Set([
  "bash", "sh", "shell", "run", "runcommand", "command", "commandexecution",
  "exec", "execute", "executecommand", "terminal", "runterminalcmd",
  "runterminalcommand", "localshell",
]);
const READ = new Set(["read", "readfile", "view", "viewfile", "cat", "openfile", "fileread"]);
const WRITE = new Set(["write", "writefile", "create", "createfile", "newfile", "filewrite", "savefile"]);
const EDIT = new Set([
  "edit", "editfile", "multiedit", "strreplace", "strreplaceeditor", "replace",
  "searchreplace", "applypatch", "patch", "filechange", "filechanges", "update", "modify",
]);
const SEARCH = new Set(["search", "searchweb", "websearch", "grep", "glob", "ripgrep", "rg", "find", "findfiles", "codebasesearch", "filesearch"]);
const FETCH = new Set(["fetch", "webfetch", "httpfetch", "geturl", "browse", "curl", "openurl"]);
const PLAN = new Set(["plan", "updateplan", "setplan", "updatesteps", "todo", "todowrite", "exitplanmode", "planmode"]);
// Sub-agent / delegation dispatch. Names lean specific (Claude's `Task`,
// `dispatch_agent`, `spawn_agent`, an explicit `delegate`) so an ordinary tool
// isn't misread as a delegation; a bare `agent`/`subagent` is included because
// those are only ever a hand-off. Kept conservative — an unrecognized name
// still falls through to the opaque default, never a false "Delegated".
const DELEGATE = new Set([
  "task", "agent", "subagent", "runagent", "runsubagent", "spawnagent",
  "spawnsubagent", "invokesubagent", "dispatchagent", "delegate", "delegatetask", "agenttask",
  "startagent", "startrun",
  // Codex app-server 0.147+ first-class child lifecycle item.
  "subagentactivity",
]);

const PATH_KEYS = ["path", "file_path", "filePath", "filename", "fileName", "file", "target_file", "targetFile"];

/**
 * `bivy delegate "<task>" --agent codex --machine mac` run from any agent's
 * shell hands work to another agent/machine (docs/agent-delegation.md). Show it
 * as the delegation it is — "Delegated · codex @ mac" — not as a shell command.
 * `status` / `wait` follow-ups stay ordinary commands.
 */
function bivyDelegation(command: string): { label?: string; description?: string } | undefined {
  const match = /^\s*bivy\s+delegate\b(.*)$/s.exec(command);
  if (!match || /^\s+(status|wait|machines|--help|-h)\b/.test(match[1]!)) return undefined;
  const rest = match[1]!;
  const flag = (name: string) => new RegExp(`--${name}(?:=|\\s+)("([^"]*)"|'([^']*)'|(\\S+))`).exec(rest);
  const value = (m: RegExpExecArray | null) => m ? (m[2] ?? m[3] ?? m[4]) : undefined;
  const agent = value(flag("agent"));
  const machine = value(flag("machine"));
  const quoted = /(?:^|\s)("([^"]+)"|'([^']+)')/.exec(rest.replace(/--[a-z-]+(?:=|\s+)("[^"]*"|'[^']*'|\S+)/g, ""));
  const description = quoted ? (quoted[2] ?? quoted[3]) : undefined;
  const to = value(flag("to"))?.split(",").map((t) => t.trim().replace("@", " @ ")).filter(Boolean).join(", ");
  const label = to || [agent, machine && `@ ${machine}`].filter(Boolean).join(" ") || undefined;
  return { ...(label ? { label } : {}), ...(description ? { description } : {}) };
}

/**
 * Classify one tool call into a normalized ToolCallDetail, or undefined when it
 * doesn't map to a known kind (the caller then leaves the tool block opaque).
 * Never throws — a weird/partial input degrades to undefined rather than failing
 * a live turn.
 */
export function mapToolCall(toolName: string, input: unknown, context: ToolCallMapContext = {}): ToolCallDetail | undefined {
  const key = canon(toolName);
  const o = asRecord(input);

  if (inToolSet(SHELL, toolName, key)) {
    const command = str(o, "command", "commandLine", "command_line", "cmd", "script", "input", "args");
    const delegated = command ? bivyDelegation(command) : undefined;
    if (delegated) return decorate({ kind: "delegation", ...delegated }, toolName, input, context);
    return command ? decorate({ kind: "shell", command, ...(str(o, "cwd", "workdir", "workingDir", "directory") ? { cwd: str(o, "cwd", "workdir", "workingDir", "directory") } : {}) }, toolName, input, context) : undefined;
  }

  if (inToolSet(EDIT, toolName, key)) {
    let path = str(o, ...PATH_KEYS);
    // Codex `apply_patch`/`file_change` carries a `changes` collection. The
    // app-server keys it by path (a map); `codex exec --json` sends an array of
    // `{path, kind}` entries. Derive the first touched path from either shape so
    // the patch renders as an edit card instead of an opaque blob.
    const changes = field(o, "changes");
    if (!path) {
      if (Array.isArray(changes)) {
        const first = changes.find((c): c is Record<string, unknown> => !!c && typeof c === "object" && !Array.isArray(c));
        if (first) path = str(first, ...PATH_KEYS);
      } else if (changes && typeof changes === "object") {
        const firstKey = Object.keys(changes as Record<string, unknown>)[0];
        if (firstKey) path = firstKey;
      }
    }
    if (!path) return undefined;
    let oldText = str(o, "old_string", "oldString", "old", "before", "search", "target");
    let newText = str(o, "new_string", "newString", "new", "after", "replace", "replacement");
    const editList = field(o, "edits", "replacements");
    if (!oldText && !newText && Array.isArray(editList) && editList.length === 1) {
      const singleEdit = asRecord(editList[0]);
      oldText = str(singleEdit, "old_string", "oldString", "old", "before", "search", "target");
      newText = str(singleEdit, "new_string", "newString", "new", "after", "replace", "replacement");
    }
    // An edit tool handed the whole file (OpenCode's and Grok's `edit` when
    // creating one) is a write, not an edit with nothing to diff.
    if (!oldText && !newText && !changes && !Array.isArray(editList) && str(o, "content", "contents", "file_text")) {
      return decorate({ kind: "write", path }, toolName, input, context);
    }
    return decorate({ kind: "edit", path, ...(oldText ? { oldText } : {}), ...(newText ? { newText } : {}) }, toolName, input, context);
  }

  if (inToolSet(WRITE, toolName, key)) {
    const path = str(o, ...PATH_KEYS);
    return path ? decorate({ kind: "write", path }, toolName, input, context) : undefined;
  }

  if (inToolSet(READ, toolName, key)) {
    const path = str(o, ...PATH_KEYS);
    return path ? decorate({ kind: "read", path }, toolName, input, context) : undefined;
  }

  if (inToolSet(SEARCH, toolName, key)) {
    const query = str(o, "pattern", "query", "q", "search", "regex", "searchTerm");
    return query ? decorate({ kind: "search", query, ...(str(o, "path", "dir", "directory", "include") ? { path: str(o, "path", "dir", "directory", "include") } : {}) }, toolName, input, context) : undefined;
  }

  if (inToolSet(FETCH, toolName, key)) {
    const url = str(o, "url", "uri", "href", "link");
    return url ? decorate({ kind: "fetch", url }, toolName, input, context) : undefined;
  }

  if (inToolSet(PLAN, toolName, key)) {
    let text = str(o, "plan", "text", "content", "message");
    if (!text) {
      const steps = field(o, "steps", "todos");
      if (Array.isArray(steps) && steps.length) {
        const active = steps.find((s) => {
          const r = asRecord(s);
          const status = str(r, "status");
          return status === "in_progress" || status === "inProgress";
        });
        const done = steps.filter((s) => {
          const status = str(asRecord(s), "status");
          return status === "done" || status === "completed";
        }).length;
        const activeTitle = active ? str(asRecord(active), "title", "content", "step", "text") : undefined;
        text = activeTitle ? `${done}/${steps.length} done · ${activeTitle}` : `${done}/${steps.length} steps done`;
      }
    }
    return decorate({ kind: "plan", ...(text ? { text } : {}) }, toolName, input, context);
  }

  if (inToolSet(DELEGATE, toolName, key)) {
    const label = str(o, "subagent_type", "subagentType", "typeName", "agent", "agentType", "role", "name", "task_name", "taskName");
    const description = str(o, "description", "task", "prompt", "instructions", "goal", "message");
    return decorate({ kind: "delegation", ...(label ? { label } : {}), ...(description ? { description } : {}) }, toolName, input, context);
  }

  return undefined;
}

/** The text of MCP-style content blocks (`[{type:"text",text}]`), the shape
 * Claude, Pi and most MCP tools return. Undefined when there is no text block,
 * so image-only or unknown payloads keep their JSON form. */
function blockText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const texts = content
    .map((block) => asRecord(block))
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string);
  return texts.length ? texts.join("\n") : undefined;
}

/** Harness frames an agent wraps around a sub-agent's report before handing it
 * to the model. The user should read the report, not the frame. Each row
 * matches the frame's opening (and closing, if any) and how the report inside
 * is indented. */
const SUBAGENT_REPORT_FRAMES: Array<{ header: RegExp; footer?: RegExp; indent: string }> = [
  // Claude Code 2.1.28x: "[Subagent hand-back] … The report follows:\n  <report>"
  { header: /^\[Subagent hand-back\][^\n]*The report follows:\n/, indent: "  " },
  // OpenCode's task tool: <task id=… state=…>\n<task_result>\n<report>\n</task_result>\n</task>
  { header: /^<task\b[^>\n]*>\s*<task_result>\n?/, footer: /\n?<\/task_result>\s*<\/task>\s*$/, indent: "" },
];

function unwrapSubagentReport(text: string): string {
  for (const frame of SUBAGENT_REPORT_FRAMES) {
    const match = frame.header.exec(text);
    if (!match) continue;
    const inner = text.slice(match[0].length);
    const body = frame.footer ? inner.replace(frame.footer, "") : inner;
    if (!frame.indent) return body;
    return body
      .split("\n")
      .map((line) => (line.startsWith(frame.indent) ? line.slice(frame.indent.length) : line))
      .join("\n");
  }
  return text;
}

export function mapToolResult(result: unknown, isError = false): ToolResultDetail {
  const o = asRecord(result);
  const structured = asRecord(o.structuredContent ?? o.details);
  const content = o.content ?? o.output ?? o.text ?? o.aggregated_output ?? result;
  const rawText = unwrapSubagentReport(
    typeof content === "string" ? content : content == null ? "" : blockText(content) ?? JSON.stringify(boundedToolPayload(content)),
  );
  const text = rawText.length > RAW_LIMIT ? rawText.slice(0, RAW_LIMIT) : rawText;
  const exit = o.exitCode ?? o.exit_code ?? o.code ?? structured.exitCode ?? structured.exit_code;
  return {
    ...(text ? { text } : {}),
    ...(typeof exit === "number" ? { exitCode: exit } : {}),
    ...(isError || o.isError === true || o.is_error === true ? { isError: true } : {}),
    ...(rawText.length > RAW_LIMIT ? { truncated: true } : {}),
  };
}

/**
 * Fill in `detail` on tool_use blocks that lack it. Live tool events carry a
 * detail, but a transcript reloaded from an agent's own store (a native session
 * taken over, a reopened rollout) has bare blocks, which the client can only
 * label generically. Messages without such blocks are returned as they were.
 */
export function withToolDetails<T>(messages: readonly T[], provider = "unknown"): T[] {
  return messages.map((message) => {
    const content = (message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(content)) return message;
    let changed = false;
    const next = content.map((block) => {
      const b = block as { type?: unknown; name?: unknown; input?: unknown; detail?: unknown } | undefined;
      if (b?.type !== "tool_use" || b.detail || typeof b.name !== "string") return block;
      const detail = mapToolCall(b.name, b.input, { provider, protocol: "unknown" });
      if (!detail) return block;
      changed = true;
      return { ...b, detail };
    });
    return changed ? ({ ...(message as object), content: next } as T) : message;
  });
}
