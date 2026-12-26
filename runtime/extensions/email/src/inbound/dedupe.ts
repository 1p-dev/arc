// Inbound dedupe.
//
// Problem we're avoiding (regression from upstream PR #39625): when a mailbox
// holds N unread messages and we page through with a bounded buffer, naive
// pruning discards the NEWEST entries, so on the next cycle the oldest get
// reprocessed and newest get dropped forever.
//
// Strategy: keep-newest ring buffer keyed by Message-ID. When we overflow,
// evict the OLDEST entry, never the newest. Separately maintain a short-lived
// body-hash set so the same raw content delivered under different Message-IDs
// (redelivery after MTA quirk) still dedupes.

import { createHash } from "node:crypto";

type DedupeEntry = {
  messageId: string;
  /** Null for a mail restored from an earlier run, which is known by its id alone. */
  bodyHash: string | null;
  /** Its dispatch succeeded, so a restart must not bring it back. */
  handled: boolean;
};

export class DedupeCache {
  private readonly order: string[] = [];
  private readonly byId = new Map<string, DedupeEntry>();
  private readonly byBodyHash = new Map<string, string>(); // bodyHash -> messageId

  constructor(private readonly capacity: number = 10_000) {
    if (capacity <= 0) throw new Error("DedupeCache capacity must be > 0");
  }

  /** Returns true if this message has already been seen. */
  has(messageId: string, bodyHash?: string): boolean {
    if (this.byId.has(messageId)) return true;
    if (bodyHash && this.byBodyHash.has(bodyHash)) return true;
    return false;
  }

  /**
   * Record a message as seen. Returns false if it was already a duplicate
   * (the cache is unchanged in that case).
   */
  record(messageId: string, bodyHash: string): boolean {
    if (this.has(messageId, bodyHash)) return false;
    this.byBodyHash.set(bodyHash, messageId);
    this.add({ messageId, bodyHash, handled: false });
    return true;
  }

  private add(entry: DedupeEntry): void {
    this.byId.set(entry.messageId, entry);
    this.order.push(entry.messageId);
    if (this.order.length > this.capacity) {
      // Evict OLDEST — keep-newest ring. This is the regression fix.
      const evictedId = this.order.shift();
      if (evictedId) {
        const evicted = this.byId.get(evictedId);
        this.byId.delete(evictedId);
        if (evicted?.bodyHash) this.byBodyHash.delete(evicted.bodyHash);
      }
    }
  }

  /** Forget a recorded message so a failed downstream dispatch can retry. */
  forget(messageId: string): boolean {
    const entry = this.byId.get(messageId);
    if (!entry) return false;
    this.byId.delete(messageId);
    if (entry.bodyHash && this.byBodyHash.get(entry.bodyHash) === messageId) {
      this.byBodyHash.delete(entry.bodyHash);
    }
    const index = this.order.indexOf(messageId);
    if (index >= 0) this.order.splice(index, 1);
    return true;
  }

  size(): number {
    return this.order.length;
  }

  /** This mail's dispatch succeeded. Returns false when that was already known. */
  markHandled(messageId: string): boolean {
    const entry = this.byId.get(messageId);
    if (entry?.handled) return false;
    if (entry) {
      entry.handled = true;
    } else {
      this.add({ messageId, bodyHash: null, handled: true });
    }
    return true;
  }

  /** The ids of handled mail, oldest first (`handled-mail-store.ts` keeps them). */
  handledIds(): string[] {
    return this.order.filter((id) => this.byId.get(id)?.handled);
  }

  /** Take back the handled mail of an earlier run, oldest first. */
  restoreHandled(messageIds: readonly string[]): void {
    for (const messageId of messageIds) this.markHandled(messageId);
  }
}

export function hashBody(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}
