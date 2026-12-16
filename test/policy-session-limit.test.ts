import assert from "node:assert/strict";
import { detectSessionLimit, limitResumePlan, sessionLimitNotice } from "../src/policy/session-limit.js";

let failures = 0;
function check(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL  ${name}\n      ${(error as Error).message}`);
  }
}

const NOW = Date.parse("2026-09-26T08:25:00Z");

check("a usage limit with a stated reset offers fork + retry-at-reset", () => {
  const limit = detectSessionLimit("You've hit your usage limit · resets 12pm (UTC)", { now: NOW });
  assert.deepEqual(limit, { condition: "credits_exhausted", resetsAt: "2026-09-26T12:00:00.000Z" });
  assert.deepEqual(sessionLimitNotice("Claude Code", limit!).actions, ["fork", "retry-at-reset:2026-09-26T12:00:00.000Z"]);
});

check("a calendar reset date (Codex's ChatGPT limit) resolves to that instant", () => {
  const limit = detectSessionLimit("You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Oct 4th, 2026 5:18 AM.", { now: NOW });
  assert.equal(limit?.condition, "credits_exhausted");
  assert.equal(limit?.resetsAt, new Date(2026, 9, 4, 5, 18).toISOString());
});

check("the structured reset hint wins over the text (weekly window)", () => {
  const limit = detectSessionLimit("you've hit your weekly limit · resets 12am (UTC)", { now: NOW, resetsAtHint: "2026-09-29T00:00:00Z" });
  assert.equal(limit?.resetsAt, "2026-09-29T00:00:00Z");
});

check("a limit with no known reset offers only fork, and no resume plan", () => {
  const limit = detectSessionLimit("Your credit balance is too low", { now: NOW })!;
  assert.deepEqual(sessionLimitNotice("Pi", limit).actions, ["fork"]);
  assert.equal(limitResumePlan(limit, NOW), undefined);
});

check("a full context window offers a fresh session, never a wait", () => {
  const limit = detectSessionLimit("Session too large to compact", { now: NOW, conditionHint: "context_overflow", resetsAtHint: "2026-09-26T12:00:00Z" })!;
  assert.deepEqual(limit, { condition: "context_overflow" });
  assert.deepEqual(sessionLimitNotice("OpenCode", limit).actions, ["continue-fresh"]);
  assert.equal(limitResumePlan(limit, NOW), undefined);
});

check("a non-limit failure is not a limit", () => {
  assert.equal(detectSessionLimit("tests failed: 3 assertions", { now: NOW }), undefined);
});

check("the agent's own condition wins over the text", () => {
  // A policy refusal whose prose happens to mention a limit is not one…
  assert.equal(detectSessionLimit("Blocked by your workspace's usage limit policy", { now: NOW, conditionHint: "unknown" }), undefined);
  // …and a coded limit counts even when the prose names none.
  assert.equal(detectSessionLimit("Request failed", { now: NOW, conditionHint: "credits_exhausted" })?.condition, "credits_exhausted");
});

check("a Claude plan refused outside Claude Code points to Claude Code, not a reset", () => {
  const limit = detectSessionLimit("Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.", { now: NOW })!;
  assert.equal(limit.planNotCovered, true);
  const notice = sessionLimitNotice("Pi", limit);
  assert.deepEqual(notice.actions, ["fork"]);
  assert.match(notice.message, /Claude Code/);
  assert.doesNotMatch(notice.message, /usage limit/);
});

check("resume plan lands just after the reset, and shortly from now if it already passed", () => {
  const future = limitResumePlan({ condition: "credits_exhausted", resetsAt: "2026-09-26T12:00:00Z" }, NOW)!;
  assert.equal(future.resumeAt, "2026-09-26T12:01:00.000Z");
  const past = limitResumePlan({ condition: "rate_limited", resetsAt: "2026-09-26T08:00:00Z" }, NOW)!;
  assert.equal(past.delayMs, 60_000);
});

check("Antigravity / Google quota exhaustion with compound reset duration offers retry-at-reset", () => {
  const limit = detectSessionLimit(
    "RESOURCE_EXHAUSTED: You have exhausted your capacity on this model. Your quota will reset after 4h23m12s.",
    { now: NOW },
  )!;
  assert.equal(limit.condition, "credits_exhausted");
  const expectedIso = new Date(NOW + (4 * 3600 + 23 * 60 + 12) * 1000).toISOString();
  assert.equal(limit.resetsAt, expectedIso);
  assert.deepEqual(sessionLimitNotice("Antigravity", limit).actions, ["fork", `retry-at-reset:${expectedIso}`]);
  const plan = limitResumePlan(limit, NOW)!;
  assert.equal(plan.resumeAt, new Date(Date.parse(expectedIso) + 60_000).toISOString());
});

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\npolicy-session-limit: all tests passed");
