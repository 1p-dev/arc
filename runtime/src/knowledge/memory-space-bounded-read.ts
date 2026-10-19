/**
 * Reading a Memory Space file that is already open, at most `maxBytes` of it
 * (`memory-space-safe-read.ts` says why there is a limit). A file larger than
 * the limit is refused from its size before a byte is read, and a read stops
 * one byte past the limit if the file grew since, as the caller's unreadable
 * code with an EFBIG cause.
 */

import { closeSync, readSync, type Stats } from "node:fs";
import type { OpenedEntry, OpenedEntrySync } from "./memory-space-open-step.js";

/**
 * Far above any contract, settings file, recall index or zone manifest a Space
 * keeps; `memory-space-organized-manifest.ts` bounds a manifest further.
 */
export const MEMORY_SPACE_READ_MAX_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

function tooLarge(unreadableCode: string, maxBytes: number): Error {
  const cause = Object.assign(new Error(`larger than ${maxBytes} bytes`), { code: "EFBIG" });
  return new Error(unreadableCode, { cause });
}

/** Collects one read of at most `maxBytes`: refused from its size first, then one byte past the limit if it grew. */
function boundedRead(stats: Stats, unreadableCode: string, maxBytes: number) {
  if (stats.size > maxBytes) {
    throw tooLarge(unreadableCode, maxBytes);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  return {
    buffer: () => Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total)),
    /** Takes what one read put in `buffer`; false once the file has ended. */
    took(buffer: Buffer, bytesRead: number): boolean {
      if (bytesRead === 0) {
        return false;
      }
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
      if (total > maxBytes) {
        throw tooLarge(unreadableCode, maxBytes);
      }
      return true;
    },
    bytes: () => Buffer.concat(chunks, total),
  };
}

/** The bytes of a file opened for this read, closed afterwards. */
export async function readOpenedAsync(opened: OpenedEntry, unreadableCode: string, maxBytes: number): Promise<Buffer> {
  try {
    const read = boundedRead(opened.stats, unreadableCode, maxBytes);
    for (;;) {
      const buffer = read.buffer();
      let bytesRead: number;
      try {
        ({ bytesRead } = await opened.handle.read(buffer, 0, buffer.length, null));
      } catch (error) {
        throw new Error(unreadableCode, { cause: error });
      }
      if (!read.took(buffer, bytesRead)) {
        return read.bytes();
      }
    }
  } finally {
    await opened.handle.close();
  }
}

export function readOpenedSync(opened: OpenedEntrySync, unreadableCode: string, maxBytes: number): Buffer {
  try {
    const read = boundedRead(opened.stats, unreadableCode, maxBytes);
    for (;;) {
      const buffer = read.buffer();
      let bytesRead: number;
      try {
        bytesRead = readSync(opened.fd, buffer, 0, buffer.length, null);
      } catch (error) {
        throw new Error(unreadableCode, { cause: error });
      }
      if (!read.took(buffer, bytesRead)) {
        return read.bytes();
      }
    }
  } finally {
    closeSync(opened.fd);
  }
}
