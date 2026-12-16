// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { strict as assert } from "node:assert";
import test from "node:test";

import { SessionEventCoalescer, StreamingTextDeltaEncoder } from "../src/session-event-coalescer.js";
import { foldTranscriptEvent, freshTranscriptDraft } from "../packages/core/src/transcript-event-fold.js";

// Manual timer harness: schedule() records callbacks; tick() fires all pending,
// so coalescing is exercised deterministically without real time.
function manualTimers() {
  let seq = 0;
  const scheduled = new Map<number, () => void>();
  return {
    timers: {
      schedule: (fn: () => void) => {
        const id = ++seq;
        scheduled.set(id, fn);
        return id;
      },
      cancel: (id: number) => {
        scheduled.delete(id);
      },
    },
    tick() {
      const fns = [...scheduled.values()];
      scheduled.clear();
      for (const fn of fns) fn();
    },
    pendingCount() {
      return scheduled.size;
    },
  };
}

test("coalesces a burst of updates into a single, latest emit", () => {
  const emitted: unknown[] = [];
  const clock = manualTimers();
  const c = new SessionEventCoalescer<number>({ coalesceMs: 16, emit: (p) => emitted.push(p), timers: clock.timers });

  c.push("s1", { n: 1 });
  c.push("s1", { n: 2 });
  c.push("s1", { n: 3 });

  assert.equal(emitted.length, 0, "nothing emitted before the timer fires");
  assert.equal(clock.pendingCount(), 1, "a burst schedules exactly one timer");

  clock.tick();
  assert.deepEqual(emitted, [{ n: 3 }], "only the latest (superseding) update is emitted");
});

test("flush emits the pending update immediately and cancels the timer", () => {
  const emitted: unknown[] = [];
  const clock = manualTimers();
  const c = new SessionEventCoalescer<number>({ coalesceMs: 16, emit: (p) => emitted.push(p), timers: clock.timers });

  c.push("s1", { n: 1 });
  c.flush("s1");

  assert.deepEqual(emitted, [{ n: 1 }]);
  assert.equal(clock.pendingCount(), 0, "timer cancelled after a manual flush");

  clock.tick(); // must not double-emit
  assert.equal(emitted.length, 1);
});

test("flush is a no-op when nothing is pending", () => {
  const emitted: unknown[] = [];
  const clock = manualTimers();
  const c = new SessionEventCoalescer<number>({ coalesceMs: 16, emit: (p) => emitted.push(p), timers: clock.timers });

  c.flush("s1");
  assert.equal(emitted.length, 0);
});

test("clear drops the pending update without emitting", () => {
  const emitted: unknown[] = [];
  const clock = manualTimers();
  const c = new SessionEventCoalescer<number>({ coalesceMs: 16, emit: (p) => emitted.push(p), timers: clock.timers });

  c.push("s1", { n: 1 });
  c.clear("s1");

  assert.equal(clock.pendingCount(), 0, "timer cancelled on clear");
  clock.tick();
  assert.equal(emitted.length, 0, "nothing emitted after clear");
  assert.equal(c.size, 0);
});

test("sessions coalesce independently", () => {
  const emitted: unknown[] = [];
  const clock = manualTimers();
  const c = new SessionEventCoalescer<number>({ coalesceMs: 16, emit: (p) => emitted.push(p), timers: clock.timers });

  c.push("a", { s: "a", n: 1 });
  c.push("b", { s: "b", n: 1 });
  c.push("a", { s: "a", n: 2 });

  assert.equal(clock.pendingCount(), 2, "one timer per session");
  clock.tick();
  assert.deepEqual(emitted, [{ s: "a", n: 2 }, { s: "b", n: 1 }]);
});

test("a fresh burst after flush schedules a new timer", () => {
  const emitted: unknown[] = [];
  const clock = manualTimers();
  const c = new SessionEventCoalescer<number>({ coalesceMs: 16, emit: (p) => emitted.push(p), timers: clock.timers });

  c.push("s1", { n: 1 });
  clock.tick();
  c.push("s1", { n: 2 });

  assert.equal(clock.pendingCount(), 1, "second burst re-arms the timer");
  clock.tick();
  assert.deepEqual(emitted, [{ n: 1 }, { n: 2 }]);
});

test("leading mode emits the first update immediately and throttles subsequent bursts", () => {
  const emitted: unknown[] = [];
  const clock = manualTimers();
  const c = new SessionEventCoalescer<number>({ coalesceMs: 50, leading: true, emit: (p) => emitted.push(p), timers: clock.timers });

  c.push("s1", { n: 1 });
  assert.deepEqual(emitted, [{ n: 1 }], "first update in a quiet window emits immediately");
  assert.equal(clock.pendingCount(), 1, "arms cooldown timer");

  c.push("s1", { n: 2 });
  c.push("s1", { n: 3 });
  assert.deepEqual(emitted, [{ n: 1 }], "burst during cooldown is coalesced");

  clock.tick();
  assert.deepEqual(emitted, [{ n: 1 }, { n: 3 }], "latest update flushes when cooldown expires");
  assert.equal(clock.pendingCount(), 1, "re-arms cooldown after trailing emit");

  clock.tick();
  assert.equal(clock.pendingCount(), 0, "quiet cooldown returns to idle");

  c.push("s1", { n: 4 });
  assert.deepEqual(emitted, [{ n: 1 }, { n: 3 }, { n: 4 }], "next update after quiet window emits immediately again");
});

test("StreamingTextDeltaEncoder emits incremental textDelta frames and folds cleanly with reset/keyframes", () => {
  const encoder = new StreamingTextDeltaEncoder(2);
  const frame = (content: string) => ({
    type: "session.event",
    sessionId: "s1",
    event: { type: "message_update", message: { role: "assistant", content } },
  });

  const f1 = encoder.encode("s1", frame("Hello")) as any;
  assert.equal(f1.event.textDelta, undefined, "first frame is a full keyframe");
  assert.equal(f1.event.message.content, "Hello");

  const f2 = encoder.encode("s1", frame("Hello world")) as any;
  assert.equal(f2.event.textDelta, " world");
  assert.equal(f2.event.textDeltaBase, 5);
  assert.equal(f2.event.message.content, "");

  const f3 = encoder.encode("s1", frame("Hello world!")) as any;
  assert.equal(f3.event.textDelta, "!");
  assert.equal(f3.event.textDeltaBase, 11);

  // Keyframe interval reached (2 deltas) -> emits full keyframe again
  const f4 = encoder.encode("s1", frame("Hello world! More")) as any;
  assert.equal(f4.event.textDelta, undefined);
  assert.equal(f4.event.message.content, "Hello world! More");

  // Fold f1 -> f2 -> f3 -> f4 through transcript-event-fold
  let state = { transcript: [], working: false, workingLabel: "", draft: freshTranscriptDraft() };
  for (const env of [f1, f2, f3, f4]) {
    state = foldTranscriptEvent(state, env.event, 1000).value;
  }
  assert.equal(state.draft.pendingText, "Hello world! More");
  assert.equal(state.transcript.at(-1)?.text, "Hello world! More");

  // Base mismatch safety: stale delta does not corrupt empty/mismatched draft
  const fresh = { transcript: [], working: false, workingLabel: "", draft: freshTranscriptDraft() };
  const ignored = foldTranscriptEvent(fresh, f2.event, 1000).value;
  assert.equal(ignored.draft.pendingText, "");

  // Reset forces a full keyframe on the very next update
  encoder.reset("s1");
  const f5 = encoder.encode("s1", frame("Hello world! More.")) as any;
  assert.equal(f5.event.textDelta, undefined);
  assert.equal(f5.event.message.content, "Hello world! More.");
});
