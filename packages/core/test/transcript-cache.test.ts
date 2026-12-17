// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { describe, expect, it } from "vitest";
import { createTranscriptCache } from "../src/transcript-cache.js";

/** Minimal in-memory IndexedDB fake covering the subset transcript-cache uses
 *  (v2 upgrade with updatedAt index, count, openKeyCursor, get, put, delete)
 *  while explicitly throwing if getAll() is ever called. */
function fakeIndexedDB() {
  const rows = new Map<string, any>();
  const indexes = new Set<string>();
  let puts = 0;
  let keyCursorWalks = 0;

  const makeReq = <T>(exec: () => T) => {
    const req: any = { result: undefined, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      req.result = exec();
      req.onsuccess?.();
    });
    return req;
  };

  const makeStore = (tx: any) => ({
    indexNames: { contains: (name: string) => indexes.has(name) },
    createIndex: (name: string) => { indexes.add(name); },
    get: (key: string) => makeReq(() => rows.get(key)),
    put: (val: any) => makeReq(() => { puts++; rows.set(val.sessionId, val); return val.sessionId; }),
    delete: (key: string) => makeReq(() => { rows.delete(key); }),
    count: () => makeReq(() => rows.size),
    getAll: () => { throw new Error("getAll() must not be called on transcript cache"); },
    index: (name: string) => {
      if (name !== "updatedAt") throw new Error(`unexpected index ${name}`);
      return {
        openKeyCursor: () => {
          keyCursorWalks++;
          const sorted = [...rows.values()].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
          let i = 0;
          const req: any = { result: null, onsuccess: null, onerror: null };
          const step = () => {
            queueMicrotask(() => {
              if (i >= sorted.length) {
                req.result = null;
                req.onsuccess?.();
                tx._done();
                return;
              }
              const row = sorted[i++]!;
              req.result = {
                primaryKey: row.sessionId,
                continue: () => step(),
              };
              req.onsuccess?.();
            });
          };
          step();
          return req;
        },
      };
    },
  });

  const factory: any = {
    open: (_name: string, _version?: number) => {
      const req: any = { result: null, transaction: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      const db: any = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => makeStore({ _done: () => {} }),
        onversionchange: null,
        close: () => {},
        transaction: () => {
          let completed = false;
          const tx: any = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            _done: () => {
              if (completed) return;
              completed = true;
              queueMicrotask(() => tx.oncomplete?.());
            },
            objectStore: () => store,
          };
          const store = makeStore(tx);
          // Regular single-request transactions complete after their microtask.
          setTimeout(() => tx._done(), 0);
          return tx;
        },
      };
      queueMicrotask(() => {
        req.result = db;
        req.transaction = { objectStore: () => makeStore({ _done: () => {} }) };
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return { factory: factory as IDBFactory, rows, stats: () => ({ puts, keyCursorWalks }) };
}

// The node test env has no IndexedDB. The cache must degrade to a no-op so
// callers never need to feature-detect — get() resolves null, writes are silent.
describe("transcript cache (no IndexedDB available)", () => {
  it("degrades to a no-op instead of throwing", async () => {
    const cache = createTranscriptCache({ indexedDB: undefined });
    await expect(cache.get("s1")).resolves.toBeNull();
    await expect(cache.put("s1", [{ role: "user", content: "hi" }], 1, "h1")).resolves.toBeUndefined();
    await expect(cache.delete("s1")).resolves.toBeUndefined();
    // Still null after a write, since there's no backing store.
    await expect(cache.get("s1")).resolves.toBeNull();
  });
});

describe("transcript cache (IndexedDB deduplication and eviction)", () => {
  it("skips duplicate writes and evicts oldest sessions via updatedAt key cursor without getAll", async () => {
    const mock = fakeIndexedDB();
    const cache = createTranscriptCache({ indexedDB: mock.factory, maxSessions: 2 });

    await cache.put("s1", [{ role: "user", content: "one" }], 1, "h1");
    await cache.put("s1", [{ role: "user", content: "one" }], 1, "h1");
    expect(mock.stats().puts).toBe(1);

    // Ensure distinct updatedAt timestamps for deterministic eviction order.
    await new Promise((r) => setTimeout(r, 5));
    await cache.put("s2", [{ role: "user", content: "two" }], 1, "h2");
    await new Promise((r) => setTimeout(r, 5));
    await cache.put("s3", [{ role: "user", content: "three" }], 1, "h3");

    expect(mock.stats().keyCursorWalks).toBe(1);
    expect(mock.rows.has("s1")).toBe(false);
    expect(mock.rows.has("s2")).toBe(true);
    expect(mock.rows.has("s3")).toBe(true);

    // Reading seeds deduplication for subsequent identical writes on fresh instances.
    const cache2 = createTranscriptCache({ indexedDB: mock.factory, maxSessions: 2 });
    const loaded = await cache2.get("s2");
    expect(loaded?.historyHash).toBe("h2");
    const putsBefore = mock.stats().puts;
    await cache2.put("s2", [{ role: "user", content: "two" }], 1, "h2");
    expect(mock.stats().puts).toBe(putsBefore);
  });
});
