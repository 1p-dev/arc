// Persistent thread-root store.
//
// When an agent replies to an email, we need to know:
//   1. What is the canonical root Message-ID for this thread? -> session key
//   2. What is the most recent Message-ID in the chain? -> In-Reply-To header
//   3. What is the full References chain? -> References header
//
// The session key (agent:<id>:email:thread:<root>) is canonical. This store
// maps session key -> {root, lastMessageId, references[]}. JSON-file backed
// so it survives gateway restarts without a database dependency.
//
// Append-only with overwrite-in-place: each update rewrites the whole file
// after mutex-serialised edits. Fine for tens of thousands of threads; if
// the store ever becomes a hotspot we migrate to SQLite without changing the
// public API.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type ThreadRecord = {
  root: string;
  lastMessageId: string;
  references: string[];
  /** Gmail thread ID returned by Gmail API sends, kept so replies stay in the Gmail thread. */
  gmailThreadId?: string;
  updatedAt: number;
};

export type ThreadAppendOptions = {
  gmailThreadId?: string | null;
};

export interface ThreadStore {
  get(sessionKey: string): Promise<ThreadRecord | null>;
  set(sessionKey: string, record: ThreadRecord): Promise<void>;
  /** Update the chain with a newly sent outbound message; merges references. */
  append(sessionKey: string, messageId: string, opts?: ThreadAppendOptions): Promise<ThreadRecord>;
  /** In-memory size, for diagnostics/tests. */
  size(): number;
}

export class InMemoryThreadStore implements ThreadStore {
  private map = new Map<string, ThreadRecord>();

  async get(sessionKey: string): Promise<ThreadRecord | null> {
    return this.map.get(sessionKey) ?? null;
  }

  async set(sessionKey: string, record: ThreadRecord): Promise<void> {
    this.map.set(sessionKey, { ...record });
  }

  async append(sessionKey: string, messageId: string, opts?: ThreadAppendOptions): Promise<ThreadRecord> {
    const existing = this.map.get(sessionKey);
    const gmailThreadId = opts?.gmailThreadId === null ? undefined : opts?.gmailThreadId || existing?.gmailThreadId;
    if (!existing) {
      const fresh: ThreadRecord = {
        root: messageId,
        lastMessageId: messageId,
        references: [messageId],
        ...(gmailThreadId ? { gmailThreadId } : {}),
        updatedAt: Date.now(),
      };
      this.map.set(sessionKey, fresh);
      return fresh;
    }
    const nextRefs = existing.references.includes(messageId)
      ? existing.references
      : [...existing.references, messageId];
    const updated: ThreadRecord = {
      root: existing.root,
      lastMessageId: messageId,
      references: nextRefs,
      ...(gmailThreadId ? { gmailThreadId } : {}),
      updatedAt: Date.now(),
    };
    this.map.set(sessionKey, updated);
    return updated;
  }

  size(): number {
    return this.map.size;
  }
}

/** JSON-file backed thread store. Single-process; writes are serialised. */
export class JsonFileThreadStore implements ThreadStore {
  private cache: Map<string, ThreadRecord> | null = null;
  private loadPromise: Promise<Map<string, ThreadRecord>> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private load(): Promise<Map<string, ThreadRecord>> {
    if (this.cache) return Promise.resolve(this.cache);
    if (!this.loadPromise) {
      this.loadPromise = this.doLoad();
    }
    return this.loadPromise;
  }

  private async doLoad(): Promise<Map<string, ThreadRecord>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, ThreadRecord>;
      this.cache = new Map(Object.entries(parsed));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw err;
      this.cache = new Map();
    }
    return this.cache;
  }

  private async persist(): Promise<void> {
    const cache = this.cache;
    if (!cache) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    const obj: Record<string, ThreadRecord> = {};
    for (const [k, v] of cache) obj[k] = v;
    await writeFile(tmp, JSON.stringify(obj, null, 2), "utf8");
    await rename(tmp, this.filePath);
  }

  private enqueueWrite(mutation: () => void): Promise<void> {
    const next = this.writeChain.then(async () => {
      mutation();
      await this.persist();
    });
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  async get(sessionKey: string): Promise<ThreadRecord | null> {
    const cache = await this.load();
    return cache.get(sessionKey) ?? null;
  }

  async set(sessionKey: string, record: ThreadRecord): Promise<void> {
    const cache = await this.load();
    await this.enqueueWrite(() => {
      cache.set(sessionKey, { ...record });
    });
  }

  async append(sessionKey: string, messageId: string, opts?: ThreadAppendOptions): Promise<ThreadRecord> {
    const cache = await this.load();
    let result!: ThreadRecord;
    await this.enqueueWrite(() => {
      const existing = cache.get(sessionKey);
      const gmailThreadId = opts?.gmailThreadId === null ? undefined : opts?.gmailThreadId || existing?.gmailThreadId;
      if (!existing) {
        result = {
          root: messageId,
          lastMessageId: messageId,
          references: [messageId],
          ...(gmailThreadId ? { gmailThreadId } : {}),
          updatedAt: Date.now(),
        };
        cache.set(sessionKey, result);
        return;
      }
      const nextRefs = existing.references.includes(messageId)
        ? existing.references
        : [...existing.references, messageId];
      result = {
        root: existing.root,
        lastMessageId: messageId,
        references: nextRefs,
        ...(gmailThreadId ? { gmailThreadId } : {}),
        updatedAt: Date.now(),
      };
      cache.set(sessionKey, result);
    });
    return result;
  }

  size(): number {
    return this.cache?.size ?? 0;
  }
}
