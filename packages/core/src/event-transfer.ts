// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
import { unb64 } from "./base64.js";
import type { Command, ServerEvent } from "./protocol.js";

import { TRANSFER_PAGE_BYTES, MAX_TRANSFER_BYTES } from "./wire-format.js";
export { TRANSFER_PAGE_BYTES, MAX_TRANSFER_BYTES };
const MAX_QUEUED_BYTES = 8 * 1024 * 1024;
/** Pipelined pages in flight simultaneously — cuts large transcript/attachment
 *  delivery latency by ~4× over mobile/high-RTT links while keeping relay frame
 *  bursts tightly bounded. */
const TRANSFER_WINDOW = 2;

interface Offer { id: string; bytes: number; key: string; iv: string; pageBytes: number; encoding?: "gzip" }

async function gunzipBounded(input: ArrayBuffer, maxBytes: number): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(new Uint8Array(input)).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("Decompressed response exceeds size limit.");
      chunks.push(value);
    }
    await writePromise;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}
interface InFlightPage {
  offset: number;
  requestId: string;
  retries: number;
  timer: ReturnType<typeof setTimeout>;
}
interface Pending {
  offer: Offer;
  envelope: ServerEvent;
  bytes: Uint8Array<ArrayBuffer>;
  nextOffset: number;
  receivedBytes: number;
  inFlight: Map<number, InFlightPage>;
  completing: boolean;
}

/** Deliver complete events in wire order. A history snapshot and its baseline
 * are never exposed partially; later live events wait behind that snapshot.
 * Up to TRANSFER_WINDOW pages are pipelined in flight, with bounded retries and memory. */
export class EventTransferReceiver {
  private queue: ServerEvent[] = [];
  private queuedBytes = 0;
  private pending?: Pending;
  private generation = 0;

  constructor(private deps: {
    send(command: Command): Promise<void>;
    emit(event: ServerEvent): void;
    fault(message: string): void;
    /** Whether this client sent the request. Every client in the room sees every
     *  response; pulling another client's large answer page by page only spends
     *  this socket's relay frame budget. */
    ours?(requestId: string): boolean;
    timeoutMs?: number;
  }) {}

  accept(event: ServerEvent): void {
    if (event.type === "transfer.part") { void this.part(event); return; }
    if (this.pending || this.queue.length) {
      this.queuedBytes += new TextEncoder().encode(JSON.stringify(event)).length;
      if (this.queuedBytes > MAX_QUEUED_BYTES || this.queue.length >= 4096) {
        this.reset();
        this.deps.fault("Transcript delivery fell behind. Reconnecting to synchronize again.");
        return;
      }
      this.queue.push(event);
      return;
    }
    this.deliver(event);
  }

  private deliver(event: ServerEvent): void {
    if (event.code !== "transfer_required") { this.deps.emit(event); return; }
    if (typeof event.requestId === "string" && this.deps.ours && !this.deps.ours(event.requestId)) return;
    const offer = event.transfer as Offer | undefined;
    if (!offer || !/^[a-f0-9]{48}$/.test(offer.id) || !/^[a-f0-9]{64}$/.test(offer.key) || !/^[a-f0-9]{24}$/.test(offer.iv) ||
        !Number.isSafeInteger(offer.bytes) || offer.bytes <= 0 || offer.bytes > MAX_TRANSFER_BYTES || offer.pageBytes !== TRANSFER_PAGE_BYTES ||
        (offer.encoding !== undefined && offer.encoding !== "gzip")) {
      this.deps.emit({ type: "session.error", code: "delivery_invalid", sessionId: event.sessionId, requestId: event.requestId, error: "Invalid large-response transfer. Update the app and retry." });
      return;
    }
    this.pending = {
      offer,
      envelope: event,
      bytes: new Uint8Array(offer.bytes),
      nextOffset: 0,
      receivedBytes: 0,
      inFlight: new Map(),
      completing: false,
    };
    this.fillWindow();
  }

  private fillWindow(): void {
    const pending = this.pending;
    if (!pending || pending.completing) return;
    while (pending.inFlight.size < TRANSFER_WINDOW && pending.nextOffset < pending.offer.bytes) {
      const offset = pending.nextOffset;
      pending.nextOffset += TRANSFER_PAGE_BYTES;
      this.requestPage(pending, offset, 0);
    }
  }

  private requestPage(pending: Pending, offset: number, retries: number): void {
    if (this.pending !== pending || pending.completing) return;
    const reqId = `transfer-${crypto.randomUUID()}`;
    const existing = pending.inFlight.get(offset);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      if (this.pending !== pending) return;
      const cur = pending.inFlight.get(offset);
      if (!cur || cur.requestId !== reqId) return;
      if (retries + 1 <= 2) this.requestPage(pending, offset, retries + 1);
      else this.fail("Large-response delivery timed out. Retry to synchronize.");
    }, this.deps.timeoutMs ?? 10_000);
    pending.inFlight.set(offset, { offset, requestId: reqId, retries, timer });
    void this.deps.send({ kind: "transfer.read", transferId: pending.offer.id, offset, requestId: reqId })
      .catch(() => { if (this.pending === pending) this.fail("Could not request the next response page. Retry to synchronize."); });
  }

  private clearInFlight(pending?: Pending): void {
    if (!pending) return;
    for (const slot of pending.inFlight.values()) clearTimeout(slot.timer);
    pending.inFlight.clear();
  }

  private async part(event: ServerEvent): Promise<void> {
    const pending = this.pending;
    if (!pending || pending.completing || event.transferId !== pending.offer.id || typeof event.offset !== "number") return;
    const slot = pending.inFlight.get(event.offset);
    // Other paired clients use the same encrypted room; their replies are not ours.
    if (!slot || event.requestId !== slot.requestId) return;
    clearTimeout(slot.timer);
    pending.inFlight.delete(event.offset);
    if (typeof event.error === "string") { this.fail(event.error); return; }
    try {
      if (typeof event.data !== "string" || event.data.length > Math.ceil(TRANSFER_PAGE_BYTES / 3) * 4) throw new Error("Invalid response page.");
      const bytes = unb64(event.data);
      const expected = Math.min(TRANSFER_PAGE_BYTES, pending.offer.bytes - event.offset);
      if (bytes.length !== expected) throw new Error("Incomplete response page.");
      pending.bytes.set(bytes, event.offset);
      pending.receivedBytes += bytes.length;
      if (pending.receivedBytes < pending.offer.bytes) {
        this.fillWindow();
        return;
      }
      // Reject duplicate final pages while the authenticated decryption is asynchronous.
      pending.completing = true;
      this.clearInFlight(pending);
      const generation = this.generation;
      const fromHex = (value: string) => Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16));
      const key = await crypto.subtle.importKey("raw", fromHex(pending.offer.key), "AES-GCM", false, ["decrypt"]);
      let plaintext: ArrayBuffer;
      try {
        plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromHex(pending.offer.iv) }, key, pending.bytes);
      } catch { throw new Error("Response integrity check failed."); }
      if (generation !== this.generation || this.pending !== pending) return;
      const decodedBytes = pending.offer.encoding === "gzip" ? await gunzipBounded(plaintext, MAX_TRANSFER_BYTES) : new Uint8Array(plaintext);
      if (generation !== this.generation || this.pending !== pending) return;
      const complete = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decodedBytes)) as ServerEvent;
      if (!complete || typeof complete.type !== "string" || complete.code === "transfer_required" || complete.type === "transfer.part") throw new Error("Invalid response envelope.");
      this.pending = undefined;
      this.deps.emit(complete);
      this.drain();
    } catch (error) {
      if (this.pending === pending) this.fail(`${(error as Error).message} Retry to synchronize.`);
    }
  }

  private drain(): void {
    while (!this.pending && this.queue.length) {
      const next = this.queue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - new TextEncoder().encode(JSON.stringify(next)).length);
      this.deliver(next);
    }
  }

  private fail(message: string): void {
    const envelope = this.pending?.envelope;
    this.reset();
    if (envelope) this.deps.emit({ type: "session.error", code: "delivery_failed", sessionId: envelope.sessionId, requestId: envelope.requestId, error: message });
    this.deps.fault(message);
  }

  reset(): void {
    this.generation++;
    this.clearInFlight(this.pending);
    this.pending = undefined;
    this.queue = [];
    this.queuedBytes = 0;
  }
}
