// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
// Persistent transcript cache (IndexedDB). Mirrors the legacy
// public/app/transcript-cache.js: decrypted transcripts are stored per session
// so past chats paint instantly — even before the node connects — and reconnects
// backfill only the new tail (history cursor: count + a node-issued hash) instead
// of re-streaming the whole conversation. Plaintext at rest, consistent with the
// room key already living in localStorage.
//
// Degrades to a no-op when IndexedDB is unavailable (private mode, SSR, tests
// without a fake), so callers never need to feature-detect.

/* eslint-disable @typescript-eslint/no-explicit-any */

import type { PromptAttachment } from "./protocol.js";

/** [message text, attachments sent with that message] — see
 *  SessionStore.attachmentsForHistory/restoreAttachments in store.ts. Stored
 *  as tuples (not a Map) so it round-trips through IndexedDB structured
 *  clone and JSON the same way on every engine. */
export type CachedAttachmentEntry = [string, PromptAttachment[]];

export interface CachedTranscript {
  sessionId: string;
  messages: any[];
  count: number;
  historyHash: string;
  updatedAt?: number;
  /** Real attachment bytes for this session's user messages, persisted
   *  alongside history so they survive a reload/backgrounding instead of
   *  degrading to the node's plain-text placeholder (e.g. "[Image
   *  attachment: foo.png (12 KB)]") the next time this session is opened. */
  attachments?: CachedAttachmentEntry[];
}

export interface TranscriptCache {
  get(sessionId: string): Promise<CachedTranscript | null>;
  put(
    sessionId: string,
    messages: any[],
    count: number,
    historyHash: string,
    attachments?: CachedAttachmentEntry[],
  ): Promise<void>;
  delete(sessionId: string): Promise<void>;
}

export interface TranscriptCacheOptions {
  indexedDB?: IDBFactory;
  dbName?: string;
  maxSessions?: number;
}

const STORE = "t";

export function createTranscriptCache(opts: TranscriptCacheOptions = {}): TranscriptCache {
  const idbFactory =
    opts.indexedDB ?? (typeof indexedDB !== "undefined" ? indexedDB : undefined) ?? (globalThis as any).indexedDB;
  const dbName = opts.dbName || "bivy-transcripts";
  const maxSessions = opts.maxSessions || 50;
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  // Deduplicate identical writes (e.g. unchanged append/re-open) in memory so
  // switching back to a cached session never re-serializes MBs into IndexedDB.
  const lastWritten = new Map<string, string>();

  function db(): Promise<IDBDatabase | null> {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      let req: IDBOpenDBRequest;
      try {
        if (!idbFactory) return resolve(null);
        req = idbFactory.open(dbName, 2);
      } catch {
        return resolve(null);
      }
      req.onupgradeneeded = () => {
        try {
          const database = req.result;
          const store = database.objectStoreNames.contains(STORE)
            ? req.transaction!.objectStore(STORE)
            : database.createObjectStore(STORE, { keyPath: "sessionId" });
          if (typeof store.createIndex === "function" && !store.indexNames?.contains("updatedAt")) {
            store.createIndex("updatedAt", "updatedAt", { unique: false });
          }
        } catch {
          /* already exists or minimal fake */
        }
      };
      req.onsuccess = () => {
        const database = req.result;
        database.onversionchange = () => {
          try { database.close(); } catch { /* ignore */ }
          dbPromise = null;
        };
        resolve(database);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
    return dbPromise;
  }

  function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | null> {
    return db().then(
      (database) =>
        new Promise<T | null>((resolve) => {
          if (!database) return resolve(null);
          let out: T | null = null;
          let tx: IDBTransaction;
          try {
            tx = database.transaction(STORE, mode);
          } catch {
            return resolve(null);
          }
          const r = fn(tx.objectStore(STORE));
          if (r) r.onsuccess = () => (out = (r as IDBRequest<T>).result);
          tx.oncomplete = () => resolve(out);
          tx.onerror = () => resolve(null);
          tx.onabort = () => resolve(null);
        }),
    );
  }

  async function get(sessionId: string): Promise<CachedTranscript | null> {
    if (!sessionId) return null;
    const cached = (await run<CachedTranscript>("readonly", (s) => s.get(sessionId))) || null;
    if (cached && cached.historyHash) {
      lastWritten.set(sessionId, `${cached.count}:${cached.historyHash}:${cached.attachments?.length ?? 0}`);
    }
    return cached;
  }

  async function evictOldest(excess: number): Promise<void> {
    if (excess <= 0) return;
    const staleIds = await db().then(
      (database) =>
        new Promise<string[]>((resolve) => {
          if (!database) return resolve([]);
          let tx: IDBTransaction;
          try {
            tx = database.transaction(STORE, "readonly");
          } catch {
            return resolve([]);
          }
          const store = tx.objectStore(STORE);
          // Fast path: walk the updatedAt index with a key cursor so zero
          // transcript bodies or base64 attachments are deserialized.
          if (store.indexNames?.contains("updatedAt")) {
            const ids: string[] = [];
            const idx = store.index("updatedAt");
            const req = typeof idx.openKeyCursor === "function" ? idx.openKeyCursor() : idx.openCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor || ids.length >= excess) return;
              if (typeof cursor.primaryKey === "string") ids.push(cursor.primaryKey);
              if (ids.length < excess) cursor.continue();
            };
            tx.oncomplete = () => resolve(ids);
            tx.onerror = () => resolve([]);
            tx.onabort = () => resolve([]);
            return;
          }
          // Fallback when a minimal fake IDB doesn't support secondary indexes.
          const rows: Array<{ sessionId: string; updatedAt: number }> = [];
          const req = store.openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) return;
            const val = cursor.value as CachedTranscript | undefined;
            if (val?.sessionId) rows.push({ sessionId: val.sessionId, updatedAt: val.updatedAt || 0 });
            cursor.continue();
          };
          tx.oncomplete = () => resolve(rows.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, excess).map((r) => r.sessionId));
          tx.onerror = () => resolve([]);
          tx.onabort = () => resolve([]);
        }),
    );
    if (staleIds.length > 0) {
      await run("readwrite", (s) => {
        for (const id of staleIds) {
          lastWritten.delete(id);
          s.delete(id);
        }
      });
    }
  }

  async function put(
    sessionId: string,
    messages: any[],
    count: number,
    historyHash: string,
    attachments?: CachedAttachmentEntry[],
  ): Promise<void> {
    // The cursor is sourced from this cache, so an entry is always a complete
    // prefix [0, count) for its hash — never store a partial without the hash.
    if (!sessionId || !historyHash) return;
    const stamp = `${count}:${historyHash}:${attachments?.length ?? 0}`;
    if (lastWritten.get(sessionId) === stamp) return;
    lastWritten.set(sessionId, stamp);
    await run("readwrite", (s) =>
      s.put({
        sessionId,
        messages,
        count,
        historyHash,
        updatedAt: Date.now(),
        ...(attachments && attachments.length ? { attachments } : {}),
      }),
    );
    // O(1) count check avoids scanning or deserializing cached sessions unless
    // the store actually exceeds maxSessions.
    const total = await run<number>("readonly", (s) => s.count());
    if (typeof total === "number" && total > maxSessions) {
      await evictOldest(total - maxSessions);
    }
  }

  async function remove(sessionId: string): Promise<void> {
    if (!sessionId) return;
    lastWritten.delete(sessionId);
    await run("readwrite", (s) => s.delete(sessionId));
  }

  return { get, put, delete: remove };
}
