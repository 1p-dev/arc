/** Adapted from a2a/files/manifest: every emitted byte comes from its verified chunk buffer. */
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { LIMITS, TransferError } from "./contract.js";
import { digest } from "./validation.js";

/** The consumer opens under local authority; ownership of the descriptor passes to us. */
export type TransferSource = { handle: FileHandle };
export type PinnedSource = {
  length: number;
  sha256: string;
  chunkHashes: string[];
  device: number;
  inode: number;
  mtimeMs: number;
  ctimeMs: number;
};
function identityMatches(stat: Stats, pinned: PinnedSource): boolean {
  return stat.isFile() && stat.size === pinned.length && stat.dev === pinned.device && stat.ino === pinned.inode;
}
async function readChunk(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(bytes, filled, length - filled, offset + filled);
    if (!bytesRead) {
      throw new TransferError("content_changed");
    }
    filled += bytesRead;
  }
  return bytes;
}
export async function pinSource(source: TransferSource): Promise<PinnedSource> {
  const { handle } = source;
  try {
    const before = await handle.stat();
    if (!before.isFile()) {
      throw new TransferError("content_missing");
    }
    if (!Number.isSafeInteger(before.size) || before.size > LIMITS.fileBytes) {
      throw new TransferError("file_too_large");
    }
    const hash = createHash("sha256");
    const chunkHashes: string[] = [];
    for (let offset = 0; offset < before.size; offset += LIMITS.chunkBytes) {
      const chunk = await readChunk(handle, offset, Math.min(LIMITS.chunkBytes, before.size - offset));
      hash.update(chunk);
      chunkHashes.push(digest(chunk));
    }
    const after = await handle.stat();
    const pinned = {
      length: before.size,
      sha256: hash.digest("hex"),
      chunkHashes,
      device: before.dev,
      inode: before.ino,
      mtimeMs: before.mtimeMs,
      ctimeMs: before.ctimeMs,
    };
    if (!identityMatches(after, pinned) || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new TransferError("content_changed");
    }
    return pinned;
  } finally {
    await handle.close();
  }
}
export async function verifiedRange(
  source: TransferSource,
  pinned: PinnedSource,
  start: number,
  end: number,
): Promise<{ stream: Readable; close: () => Promise<void> }> {
  const { handle } = source;
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await handle.close();
    }
  };
  const read = async (index: number) => {
    const chunk = await readChunk(
      handle,
      index * LIMITS.chunkBytes,
      Math.min(LIMITS.chunkBytes, pinned.length - index * LIMITS.chunkBytes),
    );
    if (digest(chunk) !== pinned.chunkHashes[index]) {
      throw new TransferError("content_changed");
    }
    return chunk;
  };
  try {
    if (!identityMatches(await handle.stat(), pinned)) {
      throw new TransferError("content_changed");
    }
    const firstIndex = Math.floor(start / LIMITS.chunkBytes);
    // Empty files still prove descriptor identity before their successful response.
    const first = pinned.length ? await read(firstIndex) : Buffer.alloc(0);
    async function* chunks() {
      try {
        for (let index = firstIndex; index <= Math.floor(end / LIMITS.chunkBytes); index++) {
          const chunk = index === firstIndex ? first : await read(index);
          const offset = index * LIMITS.chunkBytes;
          yield chunk.subarray(Math.max(0, start - offset), Math.min(chunk.length, end - offset + 1));
        }
      } finally {
        await close();
      }
    }
    return { stream: Readable.from(chunks()), close };
  } catch (error) {
    await close();
    throw error;
  }
}
