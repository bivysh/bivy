// SPDX-License-Identifier: MIT
import type { HarnessFileChange, SessionChangeEntry } from "@bivy/core";

export interface ReviewPromptFile {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
}

export interface ReviewPromptCheck {
  name: string;
  status: "passed" | "failed" | "skipped";
}

export interface DiffLineNote {
  id: string;
  path: string;
  side: "old" | "new";
  line: number;
  code: string;
  note: string;
}

/** Fold chronological turn snapshots into the cumulative net per-file diff for
 *  the session (first pre-turn state -> latest post-turn state). Files created
 *  and later deleted in the same session, or reverted to identical text, drop out. */
export function aggregateSessionChanges(history: readonly SessionChangeEntry[]): HarnessFileChange[] {
  const byPath = new Map<string, {
    initialStatus: HarnessFileChange["status"];
    oldText: string;
    newText: string;
    latestStatus: HarnessFileChange["status"];
    binary?: boolean;
  }>();
  for (const entry of history) {
    for (const file of entry.files) {
      const existing = byPath.get(file.path);
      if (!existing) {
        byPath.set(file.path, {
          initialStatus: file.status,
          oldText: file.oldText,
          newText: file.newText,
          latestStatus: file.status,
          binary: file.binary,
        });
      } else {
        existing.newText = file.newText;
        existing.latestStatus = file.status;
        if (file.binary) existing.binary = true;
      }
    }
  }
  const out: HarnessFileChange[] = [];
  for (const [path, state] of byPath) {
    if (state.initialStatus === "added" && state.latestStatus === "deleted") continue;
    if (!state.binary && state.initialStatus !== "added" && state.latestStatus !== "deleted" && state.oldText === state.newText) continue;
    const status: HarnessFileChange["status"] =
      state.latestStatus === "deleted"
        ? "deleted"
        : state.initialStatus === "added"
          ? "added"
          : "modified";
    out.push({
      path,
      status,
      oldText: status === "added" ? "" : state.oldText,
      newText: status === "deleted" ? "" : state.newText,
      binary: Boolean(state.binary),
    });
  }
  return out;
}

function describe(file: ReviewPromptFile): string {
  const stats = [file.added ? `+${file.added}` : "", file.removed ? `−${file.removed}` : ""].filter(Boolean).join("/");
  return `\`${file.path}\` (${file.status}${stats ? `, ${stats}` : ""})`;
}

export function buildFileReviewPrompt(file: ReviewPromptFile): string {
  return `Review the change to ${describe(file)}. Explain why it changed, identify correctness or security risks, and suggest missing tests or follow-up edits.`;
}

export function buildChangeSetReviewPrompt(files: ReviewPromptFile[], checks: ReviewPromptCheck[] = [], scope: "turn" | "session" = "turn"): string {
  const shown = files.slice(0, 30);
  const remaining = files.length - shown.length;
  const lines = shown.map((file) => `- ${describe(file)}`);
  if (remaining > 0) lines.push(`- …and ${remaining} more changed file${remaining === 1 ? "" : "s"}`);
  const failed = checks.filter((check) => check.status === "failed").map((check) => check.name);
  const checkNote = failed.length ? `\n\nFailed checks to investigate: ${failed.join(", ")}.` : "";
  const heading = scope === "session" ? "Review all code changes from this session:" : "Review this turn's code changes:";
  return `${heading}\n${lines.join("\n")}${checkNote}\n\nFocus on correctness, regressions, security, and missing tests. Recommend concrete fixes where needed.`;
}

export function buildDiffNotesReviewPrompt(notes: readonly DiffLineNote[]): string {
  const items = notes.map((n, i) => {
    const snippet = n.code.trim().slice(0, 120);
    const loc = `\`${n.path}:${n.line}\`${n.side === "old" ? " (removed line)" : ""}`;
    return `${i + 1}. ${loc}${snippet ? ` — \`${snippet}\`` : ""}\n   ${n.note.trim()}`;
  });
  return `Please address these inline code review notes:\n\n${items.join("\n\n")}`;
}

export function buildCreatePrPrompt(files: readonly ReviewPromptFile[], branch?: string | null): string {
  const branchNote = branch ? ` on branch \`${branch}\`` : "";
  const shown = files.slice(0, 15).map((file) => `- ${describe(file)}`);
  const remaining = files.length - shown.length;
  if (remaining > 0) shown.push(`- …and ${remaining} more file${remaining === 1 ? "" : "s"}`);
  const fileBlock = shown.length ? `\n\nChanged files:\n${shown.join("\n")}` : "";
  return `Review the working tree${branchNote}, verify tests and checks pass, commit the changes with a clear message, push the branch, and open a pull request with a concise title and summary.${fileBlock}`;
}
