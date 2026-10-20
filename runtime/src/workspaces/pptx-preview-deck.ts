/**
 * The PowerPoint preview's rules for a deck it has opened through the safe
 * reader (`pptx-preview.ts`): what identifies it, when that identity may be
 * remembered, and how its bytes are copied out and hashed.
 *
 * A deck is identified by its opened handle's own `fstat`, never by its path,
 * so a warm deck is answered without copying or hashing it again. The memo
 * keeps an identity only once the deck has settled (git's "racy clean" rule),
 * because a coarse clock can let a same-size rewrite keep the whole identity
 * (round-2 review of the preview lane, R1). The copy goes into the request's
 * private work directory under a byte cap, and its hash is the cache key.
 */
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { OpenedEntry } from "../knowledge/memory-space-open-step.js";

/** How many deck identities the content-key memo remembers; past this the oldest go. */
const IDENTITY_MEMO_MAX = 4096;
/**
 * How much older than the end of its copy a deck's ctime must be before its
 * identity is remembered (git's "racy clean" rule). Linux before 6.13 stamps
 * mtime and ctime from the coarse clock, one 1 to 10 ms tick, and HFS+ and FAT
 * to 1 or 2 s, so a same-size rewrite in the tick of the fstat can keep the
 * whole identity; a deck too fresh to trust is copied again next time, which
 * costs one copy just after a write and nothing once it settles.
 */
const RACY_CLEAN_MARGIN_MS = 2_000;
const COPY_CHUNK_BYTES = 1024 * 1024;

/**
 * A deck's identity from the opened handle's own `fstat`, with the extension it
 * is converted under: enough that the same bytes never need hashing twice, and
 * trustworthy because it comes from the handle, not the path. `ctime` moves on
 * any write and cannot be set back from user space, so bytes that changed
 * cannot keep an identity, provided the clock ticked between the write and the
 * fstat (`RACY_CLEAN_MARGIN_MS` covers a coarse clock). The extension is in it
 * because it picks LibreOffice's import filter: one inode linked as `x.ppt` and
 * `x.pptx` is two conversions, as its content key says.
 */
export function fileIdentity(stats: OpenedEntry["stats"], extension: string): string {
  return `${extension}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

/**
 * Whether a deck copied under `identity` may be remembered: a fresh fstat of
 * the handle, taken once the copy is done, gives the same identity, and the
 * deck's ctime is older than `now()` by the racy-clean margin, so a rewrite in
 * the same clock tick cannot hide behind it.
 */
export function isSettledIdentity(
  settled: OpenedEntry["stats"],
  extension: string,
  identity: string,
  now: () => number,
): boolean {
  return fileIdentity(settled, extension) === identity && now() - settled.ctimeMs >= RACY_CLEAN_MARGIN_MS;
}

/** Each known deck identity to the content key of the PDF it converts to, bounded to the newest. */
export function createIdentityMemo(): {
  get(identity: string): string | undefined;
  remember(identity: string, key: string): void;
} {
  const memo = new Map<string, string>();
  return {
    get: (identity) => memo.get(identity),
    remember(identity, key) {
      memo.delete(identity);
      memo.set(identity, key);
      while (memo.size > IDENTITY_MEMO_MAX) {
        const oldest = memo.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        memo.delete(oldest);
      }
    },
  };
}

/** Thrown when the deck is over the byte cap, from its size or because it grew while copied. */
export class SourceTooLarge extends Error {}

/**
 * Copies the opened deck to `destination`, created afresh and owner-only, and
 * answers the SHA-256 of what it copied. The extension leads the hash: it
 * picks LibreOffice's import filter, so it is part of what is converted.
 */
export async function copyHashed(
  opened: OpenedEntry,
  destination: string,
  extension: string,
  maxBytes: number,
): Promise<string> {
  if (opened.stats.size > maxBytes) {
    throw new SourceTooLarge();
  }
  const hash = createHash("sha256").update(extension).update("\0");
  const out = await open(destination, "w", 0o600);
  try {
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const { bytesRead } = await opened.handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        return hash.digest("hex");
      }
      total += bytesRead;
      if (total > maxBytes) {
        // It grew after it was opened.
        throw new SourceTooLarge();
      }
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      for (let written = 0; written < chunk.length; ) {
        written += (await out.write(chunk, written, chunk.length - written)).bytesWritten;
      }
    }
  } finally {
    await out.close();
  }
}
