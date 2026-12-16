// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// Pure PWA view-model rules: the functions components render from. They need
// neither a browser nor a Vite server.
import assert from "node:assert/strict";
import test from "node:test";
import type { AccountAutomationRun, TranscriptEntry } from "@bivy/core";
import { isListedAutomation } from "../packages/web/src/automationList.js";
import { compactCronSummary, formatAutomationMoment, formatNextAutomationRun } from "../packages/web/src/automationPresentation.js";
import {
  aggregateSessionChanges,
  buildChangeSetReviewPrompt,
  buildCreatePrPrompt,
  buildDiffNotesReviewPrompt,
  buildFileReviewPrompt,
  type ReviewPromptFile,
} from "../packages/web/src/changeReviewPrompt.js";
import { captureChatScroll, restoredChatScrollTop } from "../packages/web/src/chatScroll.js";
import { nativeSessionLink } from "../packages/web/src/native-session-link.js";
import { runGroup } from "../packages/web/src/components/RunHistory.js";
import { sessionDateGroup } from "../packages/web/src/sessionPresentation.js";
import { attentionRank, isUnseen, statusClass, statusLabel } from "../packages/web/src/sessionStatus.js";
import { modelAccountChoice } from "../packages/web/src/modelAccounts.js";
import { githubInstallationSettings, githubMentionHandles, githubSourceStatus } from "../packages/web/src/components/githubSource.js";
import { standbyCopyOf } from "../packages/web/src/standby.js";
import { cloudComputerToWake, cloudDestinations, nodePresence, runnerDeletionNotice } from "../packages/web/src/cloudDestinations.js";
import { orderConnectedModels } from "../packages/web/src/modelPickerCatalog.js";
import { quoteForReply } from "../packages/web/src/quote.js";
import { agentForProviders, signInMachineOnline, signInSync } from "../packages/web/src/onboarding.js";
import { markdownToConciseSpeech, parseVoiceApprovalCommand } from "../packages/web/src/speech.js";

test("account routing follows project, active, default and ambiguity rules", () => {
  const records = [{ label: "default" }, { label: "work" }];
  const config = { active: "personal", presets: { personal: { anthropic: "default" }, default: { anthropic: "work" }, "project:acme/app": { anthropic: "work" } } };
  assert.deepEqual(modelAccountChoice("anthropic", records, config, "acme/app"), { preset: "project:acme/app", label: "work" });
  assert.deepEqual(modelAccountChoice("anthropic", records, config), { preset: "personal", label: "default" });
  assert.deepEqual(modelAccountChoice("anthropic", records, config, "/repos/acme__app/.bivy/worktrees/session"), { preset: "project:/repos/acme__app/.bivy/worktrees/session", label: "work" });
  assert.equal(modelAccountChoice("anthropic", records, { presets: { default: { anthropic: "work" } } }).label, "work");
  assert.equal(modelAccountChoice("anthropic", records, {}).label, "default");
  assert.equal(modelAccountChoice("anthropic", [{ label: "work" }], {}).label, "work");
  assert.equal(modelAccountChoice("anthropic", [{ label: "home" }, { label: "work" }], {}).label, undefined);
  assert.equal(modelAccountChoice("anthropic", records, { active: "bad", presets: { bad: { anthropic: "missing" } } }).label, undefined);
  assert.equal(modelAccountChoice("anthropic", records, null).label, undefined);
});

test("GitHub status does not conflate hosted installation with executor readiness", () => {
  const installation = { installationId: "42", githubAccount: "acme", githubAccountType: "Organization", createdAt: "2026-09-01" };
  const hosted = { connected: true, appId: "123", central: true, hosted: true, installed: true, mention: "bivy-hosted", name: "Hosted Bivy App", servedBy: null, installations: [installation] };
  const custom = { connected: true, appId: "456", installed: true, mention: "acme-bot", name: "Acme custom app", servedBy: null };
  const hostedStatus = githubSourceStatus({ connected: true, apps: [hosted] });
  assert.equal(hostedStatus.tone, "on");
  assert.equal(hostedStatus.label, "Hosted Bivy App connected");
  assert.equal(githubSourceStatus({ connected: true, apps: [custom] }).label, "Custom GitHub App connected");
  assert.equal(githubSourceStatus({ connected: true, apps: [hosted, custom] }).label, "Hosted + custom apps connected");
  assert.equal(githubSourceStatus(null).label, "Status unavailable");
  assert.equal(githubSourceStatus({ connected: false, apps: [] }).tone, "off");
  assert.deepEqual(githubMentionHandles({ connected: true, apps: [hosted, custom] }), ["bivy-hosted", "acme-bot"]);
  assert.deepEqual(githubMentionHandles({ connected: true, apps: [hosted, custom] }, "456"), ["acme-bot"]);
  assert.deepEqual(githubMentionHandles(null), []);
  assert.equal(githubInstallationSettings(installation), "https://github.com/organizations/acme/settings/installations/42");
  assert.equal(githubInstallationSettings({ ...installation, githubAccountType: "User" }), "https://github.com/settings/installations/42");
});

test("automation list and dates: one-off schedules are hidden; nearby runs read relatively", () => {
  assert.equal(isListedAutomation({ schedule: { kind: "once", at: "2026-08-27T09:00:00.000Z" } }), false);
  assert.equal(isListedAutomation({ schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" } }), true);
  const now = new Date(2026, 7, 13, 9, 0);
  const opts = { now, locale: "en-GB" };
  assert.equal(formatAutomationMoment(new Date(2026, 7, 13, 20, 19), opts), "Today at 20:19");
  assert.equal(formatAutomationMoment(new Date(2026, 7, 14, 12, 0), opts), "Tomorrow at 12:00");
  assert.equal(formatAutomationMoment(new Date(2026, 7, 15, 8, 30), opts), "Saturday at 08:30");
  assert.match(formatAutomationMoment(new Date(2027, 0, 3, 9, 5), opts), /^3 Jan 2027 at 09:05$/);
  assert.equal(formatNextAutomationRun(new Date(2026, 7, 14, 12, 0), opts), "Next tomorrow");
  assert.equal(formatNextAutomationRun(new Date(2026, 7, 13, 20, 19), opts), "Next today at 20:19");
  assert.equal(compactCronSummary("0 12 * * *", "en-GB"), "Daily at 12:00");
  assert.equal(compactCronSummary("0 9 * * 1", "en-GB"), "Every Monday at 9:00");
  assert.equal(compactCronSummary("30 8 1 * *", "en-GB"), "Monthly on day 1 at 8:30");
  assert.equal(compactCronSummary("*/15 * * * *", "en-GB"), null);
});

test("runs feed: attention first, in-flight next, then by day; a newer scheduled run clears an older failure", () => {
  const now = new Date(2026, 7, 13, 15, 0);
  const run = (id: string, status: AccountAutomationRun["status"], day: number, extra: Partial<AccountAutomationRun> = {}): AccountAutomationRun => ({
    id, definitionId: "daily", triggerKind: "schedule", status, title: id, createdAt: new Date(2026, 7, day, 9, 0).toISOString(), ...extra,
  });
  const oldFail = run("old-fail", "failed", 11);
  const newFail = run("new-fail", "failed", 12);
  const issueFail = run("issue-fail", "failed", 10, { triggerKind: "github", definitionId: "queue" });
  const issueLater = run("issue-later", "succeeded", 13, { triggerKind: "github", definitionId: "queue" });
  const running = run("running", "running", 13, { definitionId: "other" });
  const runs = [oldFail, newFail, issueFail, issueLater, running];
  assert.equal(runGroup(newFail, runs, now), "Needs attention");
  assert.equal(runGroup(oldFail, runs, now), "Previous 7 days");
  assert.equal(runGroup(issueFail, runs, now), "Needs attention");
  assert.equal(runGroup(running, runs, now), "In progress");
  assert.equal(runGroup(issueLater, runs, now), "Today");
});

test("session list: status, attention order and date groups", () => {
  assert.equal(statusClass({ status: "working" }), "working");
  assert.equal(statusLabel({ status: "failed" }), "Last turn failed");
  assert.equal(isUnseen({ status: "idle", finishedAt: 20, lastSeenAt: 10 }), true);
  assert.equal(attentionRank({ status: "idle", finishedAt: 20, lastSeenAt: 10 }), 1);
  assert.equal(attentionRank({ status: "failed" }), 2);
  assert.equal(attentionRank({ status: "needs_action" }), 3);
  const now = new Date(2026, 7, 13, 15, 0);
  assert.equal(sessionDateGroup(new Date(2026, 7, 13, 1, 0), now), "Today");
  assert.equal(sessionDateGroup(new Date(2026, 7, 12, 23, 0), now), "Yesterday");
  assert.equal(sessionDateGroup(new Date(2026, 7, 8, 12, 0), now), "Previous 7 days");
  assert.equal(sessionDateGroup(new Date(2026, 7, 1, 12, 0), now), "Older");
  assert.equal(sessionDateGroup(undefined, now), "Older");
  assert.equal(sessionDateGroup("not-a-date", now), "Older");
});

test("chat scroll restores distance from the bottom, or the latest content when pinned", () => {
  const memory = captureChatScroll({ scrollHeight: 1_000, scrollTop: 600, clientHeight: 300 }, false, 60);
  assert.deepEqual(memory, { distanceFromBottom: 100, pinned: false, limit: 60 });
  assert.equal(restoredChatScrollTop({ scrollHeight: 1_500, scrollTop: 0, clientHeight: 300 }, memory), 1_100);
  assert.equal(restoredChatScrollTop({ scrollHeight: 1_500, scrollTop: 0, clientHeight: 300 }, { ...memory, pinned: true }), 1_500);
  assert.equal(restoredChatScrollTop({ scrollHeight: 200, scrollTop: 0, clientHeight: 300 }, memory), 0);
});

test("review prompts name the file, cap long change sets and list only failed checks", () => {
  const file: ReviewPromptFile = { path: "src/auth.ts", status: "modified", added: 8, removed: 3 };
  assert.match(buildFileReviewPrompt(file), /`src\/auth\.ts` \(modified, \+8\/−3\)/);
  const files = Array.from({ length: 32 }, (_, index): ReviewPromptFile => ({ path: `src/file-${index}.ts`, status: "modified", added: index, removed: 0 }));
  const set = buildChangeSetReviewPrompt(files, [{ name: "typecheck", status: "passed" }, { name: "unit tests", status: "failed" }]);
  assert.match(set, /`src\/file-0\.ts`/);
  assert.match(set, /and 2 more changed files/);
  assert.doesNotMatch(set, /file-30/);
  assert.match(set, /Failed checks to investigate: unit tests/);
  assert.doesNotMatch(set, /Failed checks to investigate: typecheck/);
  assert.match(buildCreatePrPrompt([file], "feat/login"), /branch `feat\/login`/);
  const notesPrompt = buildDiffNotesReviewPrompt([
    { id: "n1", path: "src/auth.ts", side: "new", line: 42, code: "return token;", note: "Check expiry first" },
  ]);
  assert.match(notesPrompt, /`src\/auth\.ts:42`/);
  assert.match(notesPrompt, /Check expiry first/);
});

test("aggregateSessionChanges folds multi-turn edits into net session diff and drops cancelled files", () => {
  const net = aggregateSessionChanges([
    {
      id: "t1",
      at: 1,
      files: [
        { path: "a.ts", status: "modified", oldText: "v0", newText: "v1", binary: false },
        { path: "temp.ts", status: "added", oldText: "", newText: "scratch", binary: false },
        { path: "reverted.ts", status: "modified", oldText: "same", newText: "changed", binary: false },
      ],
    },
    {
      id: "t2",
      at: 2,
      files: [
        { path: "a.ts", status: "modified", oldText: "v1", newText: "v2", binary: false },
        { path: "temp.ts", status: "deleted", oldText: "scratch", newText: "", binary: false },
        { path: "reverted.ts", status: "modified", oldText: "changed", newText: "same", binary: false },
        { path: "new.ts", status: "added", oldText: "", newText: "hello", binary: false },
      ],
    },
  ]);
  assert.deepEqual(net, [
    { path: "a.ts", status: "modified", oldText: "v0", newText: "v2", binary: false },
    { path: "new.ts", status: "added", oldText: "", newText: "hello", binary: false },
  ]);
});

test("native session links accept only same-origin session/run paths", () => {
  const origin = "https://app.example";
  assert.deepEqual(nativeSessionLink(`${origin}/sessions/abc-123?node=node_1`, origin), { path: "/sessions/abc-123", node: "node_1" });
  assert.deepEqual(nativeSessionLink(`${origin}/runs/run_1`, origin), { path: "/runs/run_1", node: null });
  for (const path of ["/auth/device/start", "/sessions/new", "/sessions/a/b", "/sessions/a?token=secret", "/sessions/a?node=a&node=b", "/sessions/a#secret", "/sessions/a?node=", "/sessions/a%2fb", "/runs/a?node=b"]) {
    assert.equal(nativeSessionLink(origin + path, origin), null, path);
  }
  for (const url of ["http://app.example/sessions/a", "https://evil.example/sessions/a", "https://app.example.evil/sessions/a", "https://user:pass@app.example/sessions/a", "javascript:alert(1)", "/sessions/a"]) {
    assert.equal(nativeSessionLink(url, origin), null, url);
  }
});

test("a standby copy offers Continue here only while its owner is offline", () => {
  const nodes = [{ id: "mac", name: "Mac", online: false }, { id: "box", name: "Box", online: true }];
  assert.deepEqual(standbyCopyOf("replica:mac", nodes), { ownerId: "mac", ownerName: "Mac", ownerOnline: false });
  assert.equal(standbyCopyOf("replica:box", nodes)?.ownerOnline, true, "a live owner is where the session should be opened");
  assert.equal(standbyCopyOf("promoted:mac", nodes), undefined, "once promoted it is this machine's own session");
  assert.equal(standbyCopyOf("repo:acme/app", nodes), undefined);
});

test("a managed cloud profile is one destination that reuses the account's cloud computer", () => {
  const at = (minute: number) => `2026-10-06T10:${String(minute).padStart(2, "0")}:00Z`;
  const config = { id: "managed", name: "Bivy Cloud", provider: "fly", computeSource: "managed" as const, createdAt: at(0), updatedAt: at(0) };
  const nodeId = "eph-managed-auto-0123456789abcdef";
  const machines = [
    { id: "other", nodeId: "eph-other", provider: "fly", purpose: "interactive" as const, createdAt: at(2) },
    { id: "cc", nodeId, provider: "fly", purpose: "interactive" as const, createdAt: at(1) },
  ];

  const up = cloudDestinations([config], machines, [{ id: "eph-other", online: true }, { id: nodeId, online: true }]);
  assert.deepEqual(up.map((row) => [row.label, row.nodeId]), [["Bivy Cloud", nodeId]], "only the cloud computer is reused, by its node id");

  const sleeping = cloudDestinations([config], machines, [{ id: nodeId, online: false }]);
  assert.deepEqual(sleeping.map((row) => [row.nodeId, row.asleep]), [[nodeId, true]], "a sleeping cloud computer is connected to (which wakes it), not launched again");
  const none = cloudDestinations([config], [], []);
  assert.deepEqual(none.map((row) => [row.nodeId, row.asleep]), [[undefined, false]], "no cloud computer yet: one starts on send");
  const withRunners = cloudDestinations([{ ...config, runners: true }], machines, [{ id: nodeId, online: true }]);
  assert.deepEqual(
    withRunners.map((row) => [row.label, row.config.id, row.nodeId, Boolean(row.runner)]),
    [["Bivy Cloud", config.id, nodeId, false], ["Cloud Runner", "managed-runner", undefined, true]],
    "a deployment with runners also offers a new machine per session, never an existing one",
  );
  const runnersOnly = cloudDestinations([{ ...config, runners: true, accountMachine: false }], [], []);
  assert.deepEqual(
    runnersOnly.map((row) => [row.label, row.config.id, Boolean(row.runner)]),
    [["Bivy Cloud", "managed-runner", true]],
    "without a cloud computer the profile is one destination: a new machine per session, under the profile's name",
  );
  assert.deepEqual(
    [{ id: nodeId, online: false }, { id: "laptop", online: false }, { id: "laptop", online: true }].map(nodePresence),
    ["asleep", "offline", "online"],
    "only the cloud computer sleeps; any other machine that isn't connected is offline",
  );
  assert.equal(nodePresence({ id: "eph-runner-0123456789abcdef", online: false }), "asleep", "a session's runner sleeps too, and sending wakes it");
  const now = Date.parse("2026-10-27T12:00:00Z");
  assert.equal(runnerDeletionNotice(undefined, now), undefined, "no date, no notice");
  assert.equal(runnerDeletionNotice("2026-11-03T12:00:00Z", now)?.soon, false);
  assert.equal(runnerDeletionNotice("2026-10-29T11:00:00Z", now)?.soon, true, "a warning in the last two days");
});

test("first run: own-computer sign-ins stay on that machine, and the agent follows the connected account", () => {
  assert.equal(signInSync("laptop", "own"), "node");
  assert.equal(signInSync("eph-managed-auto-1", "own"), undefined, "a cloud machine keeps the account vault, so a new disk can recover it");
  assert.equal(signInSync("laptop", null), "node", "no cloud chosen (or offered) means own computer");
  assert.equal(signInSync("laptop", "cloud"), undefined);
  assert.equal(signInMachineOnline({ status: "online", currentNodeId: null }, true), true, "a node reached directly has no machine id but is connected");
  assert.equal(signInMachineOnline({ status: "online", currentNodeId: null }, false), false, "signed in with no machine selected yet");
  assert.equal(signInMachineOnline({ status: "connecting", currentNodeId: null }, true), false);

  const claude = { id: "claude-code", credentialRequirements: { owner: "agent" as const, strategy: "one-of" as const, providers: ["anthropic"] } };
  const codex = { id: "codex", credentialRequirements: { owner: "agent" as const, strategy: "one-of" as const, providers: ["openai-codex", "openai"] } };
  assert.equal(agentForProviders([claude, codex], "claude-code", ["openai-codex"])?.id, "codex");
  assert.equal(agentForProviders([claude, codex], "claude-code", ["anthropic", "openai-codex"]), undefined, "the selected agent can already run");
  const pi = { id: "pi", credentialRequirements: { owner: "mixed" as const, strategy: "one-of" as const, providers: [] } };
  assert.equal(agentForProviders([pi, claude, codex], "pi", ["openai-codex"])?.id, "codex", "the plan's own agent, not one that needs a model picked");
});

test("presence wakes the sleeping cloud computer only for someone who works on it", () => {
  const computer = { id: "eph-managed-auto-abc", online: false };
  const laptop = { id: "node-laptop", online: true };
  assert.equal(cloudComputerToWake([computer], "", null), computer.id, "a new device with no machine of its own");
  assert.equal(cloudComputerToWake([computer, laptop], "", "cloud"), computer.id, "picked Bivy Cloud");
  assert.equal(cloudComputerToWake([computer, laptop], computer.id, "own"), computer.id, "it's the current machine");
  assert.equal(cloudComputerToWake([computer, laptop], laptop.id, null), undefined, "works on their own machine");
  assert.equal(cloudComputerToWake([computer], "", "own"), undefined, "chose their own computer");
  assert.equal(cloudComputerToWake([{ ...computer, online: true }], "", "cloud"), undefined, "already up");
  assert.equal(cloudComputerToWake([laptop], laptop.id, "cloud"), undefined, "no cloud computer");
});

test("the model picker lists each provider's newest models first, without dated duplicates", () => {
  const m = (provider: string, label: string) => ({ id: label, label, provider });
  const ordered = orderConnectedModels([
    m("anthropic", "Claude Haiku 4.5 (latest)"), m("anthropic", "Claude Haiku 4.5"), m("anthropic", "Claude Opus 4.8"),
    m("anthropic", "Claude Opus 5.5"), m("anthropic", "Claude Sonnet 5"),
    m("openai-codex", "GPT-5.6 Luna"), m("openai-codex", "GPT-6 Luna"),
  ]);
  assert.deepEqual(ordered.map((model) => model.label), [
    "Claude Opus 5.5", "Claude Sonnet 5", "Claude Opus 4.8", "Claude Haiku 4.5 (latest)",
    "GPT-6 Luna", "GPT-5.6 Luna",
  ]);
});

test("a quoted reply is one Markdown quote block with the cursor line below it", () => {
  assert.equal(quoteForReply("  First line  \r\n\n```ts\nconst x = 1;\n```\n"), "> First line\n>\n> ```ts\n> const x = 1;\n> ```\n\n");
  assert.equal(quoteForReply(" \n "), "");
});

test("hands-free concise speech strips code blocks, tables, URLs, and deep path prefixes", () => {
  const reply = [
    "Updated /home/staging/repos/bivy/packages/web/src/speech.ts to fix voice routing.",
    "",
    "| Check | Result |",
    "| --- | --- |",
    "| Lint | Pass |",
    "",
    "```ts",
    "const noisy = true;",
    "```",
    "",
    "See https://example.com/pr/1675 for details.",
  ].join("\n");
  const spoken = markdownToConciseSpeech(reply);
  assert.equal(spoken, "Updated speech.ts to fix voice routing. See for details.");
  assert.equal(markdownToConciseSpeech("```js\nconsole.log(1)\n```"), "Done. I updated the code.");
});

test("voice approval parser accepts brief approve/deny commands and ignores normal prompts", () => {
  assert.equal(parseVoiceApprovalCommand("Approve!"), "approve");
  assert.equal(parseVoiceApprovalCommand("yes, go ahead"), null); // 3 words not in exact set
  assert.equal(parseVoiceApprovalCommand("Go ahead."), "approve");
  assert.equal(parseVoiceApprovalCommand("deny"), "deny");
  assert.equal(parseVoiceApprovalCommand("Don't allow"), "deny");
  assert.equal(parseVoiceApprovalCommand("yes please refactor the login controller and add tests"), null);
});
