// The writer an estimate packs into: every packer appends to it exactly as it
// does to a real backup's writer, and parts are cut by the real writer's own
// rules (it IS a `ZipPartWriter`, with the byte sink swapped), but nothing is
// written. Each part is sized from what went into it.
//
// No compression is assumed (ruled 2026-10-01). Two estimates that assumed it
// both erred small on a live instance (8.94 GB said for 15.09 GB written, then
// 9.59 GB for 12.26 GB), and the estimate chooses between a whole prepared set
// and the rolling window, so it must never be below the archive. Every entry
// counts at zlib's own upper bound for deflating its uncompressed size (stored
// entries at their size), plus its zip records and its name twice; every part
// adds its end records; and every part is counted as encrypted, `age`'s header
// and per-chunk tags included, since a backup without secrets may be given a
// passphrase after it is sized.
//
// A packer handed this writer may size an entry rather than read it
// (`measureFile`, `measureData`): the `instance` packer sizes a database
// snapshot from the file and its write-ahead log instead of taking one, and
// the chat packer a redacted transcript from the transcript.

import { stat } from "node:fs/promises";
import { AGE_CHUNK_BYTES } from "./part-encryption.js";
import { type AppendOptions, type PartEntrySource, type WrittenPart, ZipPartWriter } from "./zip-stream.js";

/**
 * Zip bytes per entry besides its data and its name, which a zip holds twice:
 * the local header (30), the data descriptor with Zip64 sizes (24), the
 * central directory record (46) and their Zip64 extra fields (32).
 */
export const ZIP_ENTRY_OVERHEAD_BYTES = 132;

/** Bytes every part adds besides its entries: the Zip64 end-of-central-directory record, its locator and the classic end record. */
export const PART_OVERHEAD_BYTES = 1024;

/** An upper bound on an `age` header with its one scrypt stanza (about 200 bytes), plus the payload's 16-byte nonce. */
export const AGE_HEADER_BYTES = 1024;

/** `age` seals every chunk of the payload with a 16-byte tag. */
const AGE_TAG_BYTES = 16;

/**
 * The most bytes deflate can turn `bytes` into: zlib's own `deflateBound()`
 * for the default window and memory level archiver uses. Incompressible data
 * comes out in stored blocks, a few bytes larger than it went in.
 */
export function deflateBound(bytes: number): number {
  return bytes + Math.floor(bytes / 4096) + Math.floor(bytes / 16384) + Math.floor(bytes / 33554432) + 13;
}

/** Bytes of a part file once `age` has encrypted `bytes` of zip. */
export function encryptedPartBytes(bytes: number): number {
  return bytes + AGE_HEADER_BYTES + AGE_TAG_BYTES * Math.max(1, Math.ceil(bytes / AGE_CHUNK_BYTES));
}

/** Archive bytes one entry takes in its part: its data, deflated or stored, its zip records and its name twice. */
export function entryArchiveBytes(name: string, bytes: number, stored = false): number {
  return (stored ? bytes : deflateBound(bytes)) + ZIP_ENTRY_OVERHEAD_BYTES + 2 * Buffer.byteLength(name);
}

export interface SizingPartWriterOptions {
  /** Uncompressed bytes per part, as the real writer is given. */
  partBytesThreshold: number;
  /** The path a file on disk is counted under per folder, for naming the busiest folders; its archive name when null. */
  folderPathOf?: (absPath: string) => string | null;
  /** Stops the sizing at the next entry once aborted (the caller went away). */
  signal?: AbortSignal;
}

/** A part writer that cuts parts as a backup would and sizes them, writing nothing. */
export class SizingPartWriter extends ZipPartWriter {
  readonly #folderPathOf: ((absPath: string) => string | null) | undefined;
  readonly #signal: AbortSignal | undefined;
  #partBytes = 0;
  readonly #sizes = new Map<string, number>();

  constructor(options: SizingPartWriterOptions) {
    // Nothing is written, so there is no directory; and the entry bound is the
    // caller's to apply to the count, never a reason to stop counting.
    super({
      outDir: "",
      exportId: "estimate",
      partBytesThreshold: options.partBytesThreshold,
      maxEntries: Number.POSITIVE_INFINITY,
    });
    this.#folderPathOf = options.folderPathOf;
    this.#signal = options.signal;
  }

  /**
   * Sized from `stat`, never opened: an estimate reads no file it does not
   * have to. Never a synchronous call (a workspace may hold a network mount),
   * and a file two packers carry (an agent's workspace is also a Workspace) is
   * stat'ed once per sizing.
   */
  override async appendFile(sourcePath: string, name: string, _options: AppendOptions = {}): Promise<void> {
    let size = this.#sizes.get(sourcePath);
    if (size === undefined) {
      size = (await stat(sourcePath)).size;
      this.#sizes.set(sourcePath, size);
    }
    await this.measureFile(name, size, sourcePath);
  }

  /** Counted as encrypted whatever the backup chooses, so the size holds either way. */
  override get encrypted(): boolean {
    return true;
  }

  /** Sizes a file of `bytes` as `appendFile` would take it from disk, without reading it. */
  async measureFile(name: string, bytes: number, sourcePath?: string): Promise<void> {
    await this.appendFromDisk({ kind: "size", size: bytes, ...(sourcePath ? { path: sourcePath } : {}) }, name);
  }

  /** Sizes an entry of `bytes` as `append` would take it from memory, without holding it. */
  async measureData(name: string, bytes: number, sourcePath?: string): Promise<void> {
    await this.appendInMemory({ kind: "size", size: bytes, ...(sourcePath ? { path: sourcePath } : {}) }, name);
  }

  /** Every part's size, in order, once `close()` has run. */
  async sizeParts(): Promise<{ partCount: number; archiveBytes: number; largestPartBytes: number }> {
    const parts = await this.close();
    return {
      partCount: parts.length,
      archiveBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
      largestPartBytes: parts.reduce((largest, part) => Math.max(largest, part.bytes), 0),
    };
  }

  protected override async openPartSink(): Promise<void> {
    this.#partBytes = PART_OVERHEAD_BYTES;
  }

  protected override writeEntry(source: PartEntrySource, name: string, options: { store?: boolean }): Promise<void> {
    if (this.#signal?.aborted) {
      return Promise.reject(
        this.#signal.reason instanceof Error ? this.#signal.reason : new Error("estimate cancelled"),
      );
    }
    this.#partBytes += entryArchiveBytes(name, source.size, options.store === true);
    return Promise.resolve();
  }

  protected override async finishPartSink(partNumber: number): Promise<WrittenPart> {
    return { partNumber, filename: "", path: "", bytes: encryptedPartBytes(this.#partBytes), sha256: "" };
  }

  protected override async discardPartSink(): Promise<void> {
    this.#partBytes = 0;
  }

  protected override folderPathOf(source: PartEntrySource, name: string): string {
    const path = source.kind === "size" ? source.path : undefined;
    // A path through an open handle (`/proc/self/fd/…`) names no folder anyone could find.
    if (path?.startsWith("/proc/self/fd/")) {
      return name;
    }
    return (path && this.#folderPathOf?.(path)) || name;
  }
}
