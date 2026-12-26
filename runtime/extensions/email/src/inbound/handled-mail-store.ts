// The delivered mail of one account, kept across a restart.
//
// Only Message-IDs of mail that was dispatched are kept. A mail is recorded in
// the DedupeCache before its dispatch, so one whose dispatch had not succeeded
// must not be in the file: the next start fetches it again, and would drop it
// as a duplicate. Body hashes are not kept either: they catch a redelivery
// under another id within one run, and kept for good they would drop a later
// mail that only says the same words.

import { readFile } from "node:fs/promises";
import { writeJsonFileAtomically } from "player-one/plugin-sdk/json-store";
import type { DedupeCache } from "./dedupe.js";

/** The sender writes the Message-ID, so its length is bounded: one header line (RFC 5322, 2.1.1). */
const MAX_KEPT_ID_LENGTH = 998;
const DEFAULT_WRITE_DELAY_MS = 1_000;

type HandledMailFile = { version: 1; messageIds: string[] };

export type HandledMailStoreOptions = {
  filePath: string;
  cache: DedupeCache;
  /** A failed read or write never stops mail: it is reported here. */
  onError: (err: Error) => void;
  /** How long a change waits for others before the one write. */
  writeDelayMs?: number;
};

export class HandledMailStore {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly opts: HandledMailStoreOptions) {}

  /** Fill the cache from the file. A missing or unreadable file starts it empty. */
  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.opts.filePath, "utf-8")) as Partial<HandledMailFile> | null;
      if (parsed?.version !== 1 || !Array.isArray(parsed.messageIds)) {
        throw new Error("unexpected content in the handled mail file");
      }
      this.opts.cache.restoreHandled(parsed.messageIds.filter(isKeepableId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.report(err);
    }
  }

  /** This mail was dispatched: a restart drops it from now on. */
  markHandled(messageId: string): void {
    if (!this.opts.cache.markHandled(messageId) || this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.write();
    }, this.opts.writeDelayMs ?? DEFAULT_WRITE_DELAY_MS);
    this.timer.unref?.();
  }

  /** Write what still waits, then write no more: the account's next run owns the file. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      void this.write();
    }
    await this.writing;
  }

  private write(): Promise<void> {
    this.writing = this.writing.then(async () => {
      const content: HandledMailFile = {
        version: 1,
        messageIds: this.opts.cache.handledIds().filter(isKeepableId),
      };
      try {
        await writeJsonFileAtomically(this.opts.filePath, content);
      } catch (err) {
        this.report(err);
      }
    });
    return this.writing;
  }

  private report(err: unknown): void {
    this.opts.onError(err instanceof Error ? err : new Error(String(err)));
  }
}

function isKeepableId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_KEPT_ID_LENGTH;
}
