// Streaming zip writer that produces multiple parts, each bounded by a byte
// threshold (default 512 MB). Entries are appended one at a time; when the
// current part reaches the threshold it is finalized and a new part begins.
//
// Every part starts with `part.json` (the contract's `PART_HEADER_ENTRY`),
// stored uncompressed, so a part names its export and number whatever it was
// renamed to. A file that would carry the open part past the threshold starts a
// new part, so a file larger than a part gets a part of its own and every other
// part stays near the threshold. In-memory entries (small JSON) never rotate
// early, so the master manifest always lands in the part the export counted.
//
// The writer is the one place a part's bytes are written: `encryption` wraps
// the output stream (lane 4's `age`), `beforeOpenPart` lets the prepared set
// hold the writer while a rolling window is full, and `onPartFinalized` hands
// each part over as soon as it is on disk.
//
// Where parts are cut is decided here and only here. The byte sink is a seam
// (`openPartSink`, `writeEntry`, `finishPartSink`, `discardPartSink`): this
// class zips to disk, and `SizingPartWriter` (`sizing-writer.ts`) only counts,
// so the estimate cuts parts exactly as a real backup does.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, rmSync, statSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import archiver from "archiver";
import type { Archiver } from "archiver";
import { FolderFileCounts, archiveEntryLimit, tooManyFilesMessage } from "./entry-limit.js";
import { BACKUP_SCHEMA_VERSION_V7, PART_HEADER_ENTRY, formatPartFileName, type PartHeader } from "./full-contracts.js";
import { DEFAULT_PART_BYTES, sha256File } from "./prepared-set.js";

export { sha256File };

/** Wraps each part's byte stream; lane 4's `PartEncryption` fits it structurally. */
export interface PartStreamEncryption {
  /** A fresh stream per part: zip bytes in, the file's bytes out. */
  createEncryptStream(): Promise<Duplex> | Duplex;
}

export interface ZipPartWriterOptions {
  /** Directory where part files will be written. Must already exist. */
  outDir: string;
  /** exportId used to name parts (`export-<id>-part-NNN.zip`, `.zip.age` when encrypted). */
  exportId: string;
  /** Soft byte threshold per part (default 512 MB). */
  partBytesThreshold?: number;
  /** Deflate compression level 0-9. Default 6. */
  compressionLevel?: number;
  /** ISO time the export started, written into every `part.json`. Defaults to construction time. */
  createdAt?: string;
  /** Encrypts every part; parts are then named `.zip.age`. */
  encryption?: PartStreamEncryption;
  /** Awaited before a new part is opened: the rolling window holds the writer here while it is full. */
  beforeOpenPart?: (partNumber: number) => Promise<void>;
  /** Awaited once a part is finalised and hashed, before the next entry is written. */
  onPartFinalized?: (part: WrittenPart) => Promise<void>;
  /** The most entries the parts may hold together, every part's header included (default `archiveEntryLimit()`, what a restore reads). */
  maxEntries?: number;
}

/** What one entry is made of: bytes in memory, a file on disk, or (sizing only) a size. */
export type PartEntrySource =
  | { kind: "data"; data: Buffer | string; size: number }
  | { kind: "file"; path: string; size: number }
  | { kind: "size"; size: number; path?: string };

export interface WrittenPart {
  partNumber: number;
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
}

// The part size is the prepared set's (`DEFAULT_PART_BYTES`); the writer
// streams to disk, so part size is NOT a memory bound. A 10 MB cap fragmented
// real exports into dozens of files (one operator hit 113), each needing its own
// browser download.

export class ZipPartWriter {
  private readonly outDir: string;
  private readonly exportId: string;
  private readonly threshold: number;
  private readonly compressionLevel: number;
  private readonly createdAt: string;
  private readonly encryption: PartStreamEncryption | undefined;
  private readonly beforeOpenPart: ((partNumber: number) => Promise<void>) | undefined;
  private readonly onPartFinalized: ((part: WrittenPart) => Promise<void>) | undefined;
  private readonly maxEntries: number;

  private currentPart = 0;
  // True while a part is open: its sink exists and entries go into it.
  private partOpen = false;
  // Entries written across every part: a backup a restore could not read is refused while it is written.
  // The start refuses one before any part from its own count; this catches what that count could not see.
  private entriesWritten = 0;
  // Uncompressed bytes appended across every part, part headers excluded: what a restore writes back.
  private totalAppendedBytes = 0;
  private readonly folders = new FolderFileCounts();
  private archive: Archiver | null = null;
  private out: WriteStream | null = null;
  private currentPath: string = "";
  private currentFilename: string = "";
  private currentHasEntries = false;
  // Uncompressed bytes appended to the currently open part. We track this
  // ourselves because archiver.pointer() reports bytes already flushed to the
  // output stream, which lags far behind appended-but-not-yet-deflated entries
  // on archiver's concurrency-1 queue — so a pointer()-based threshold check
  // never fires mid-stream and the multi-part rollover silently never happens.
  private currentAppendedBytes = 0;

  private readonly parts: WrittenPart[] = [];

  // The first error the open part's output file or archiver raised. Both get a listener
  // the moment they exist: a `WriteStream` whose directory is gone emits `error`
  // asynchronously when its open fails, and an emitter with no `error` listener throws,
  // which in the gateway is an uncaught exception that ends the process. Recorded here, it
  // fails the export's next step instead, and `startExport` marks the export failed. Once
  // set, every later step fails with it: a part that could not be written cannot be
  // finalized, and nothing after it may pretend otherwise.
  private failure: Error | null = null;
  // Rejects with `failure` when it is recorded, so a step already waiting on the part
  // (an entry being consumed, a finalize waiting for `close`) stops waiting.
  private partFailed: Promise<never> | null = null;

  constructor(options: ZipPartWriterOptions) {
    this.outDir = options.outDir;
    this.exportId = options.exportId;
    this.threshold = options.partBytesThreshold ?? DEFAULT_PART_BYTES;
    this.compressionLevel = options.compressionLevel ?? 6;
    this.createdAt = options.createdAt ?? new Date().toISOString();
    this.encryption = options.encryption;
    this.beforeOpenPart = options.beforeOpenPart;
    this.onPartFinalized = options.onPartFinalized;
    this.maxEntries = options.maxEntries ?? archiveEntryLimit();
  }

  /** True when parts are wrapped by `encryption` (and named `.zip.age`). */
  get encrypted(): boolean {
    return this.encryption !== undefined;
  }

  /** Currently open part number (1-indexed), or 0 if no part is open. */
  get openPartNumber(): number {
    return this.currentPart;
  }

  /** Uncompressed bytes appended to the currently open part so far. */
  get currentBytes(): number {
    return this.currentAppendedBytes;
  }

  /** Uncompressed bytes appended through this writer so far, part headers excluded (the manifest summary's `restoredBytes`). */
  get appendedBytes(): number {
    return this.totalAppendedBytes;
  }

  /** Entries written so far across every part, each part's header included: what the entry bound counts. */
  get entryCount(): number {
    return this.entriesWritten;
  }

  /** Files counted per folder so far, for naming the busiest folders. */
  get folderCounts(): FolderFileCounts {
    return this.folders;
  }

  /**
   * Ensure a part is open so the next read of `openPartNumber` counts it. Used
   * by the export orchestrator to guarantee the master manifest's own part is
   * counted before it snapshots `partCount` (otherwise a final-entity rollover
   * leaves the manifest in an uncounted part).
   */
  async ensureOpen(): Promise<void> {
    await this.ensurePartOpen();
  }

  /** Append an in-memory buffer as an entry named `name` in the zip. */
  async append(name: string, data: Buffer | string): Promise<void> {
    const size = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data);
    await this.appendInMemory({ kind: "data", data, size }, name);
  }

  /**
   * Append a file from disk as `name` in the zip (streaming). A file that would
   * carry a part holding other entries past the threshold starts a new part.
   */
  async appendFile(sourcePath: string, name: string): Promise<void> {
    await this.appendFromDisk({ kind: "file", path: sourcePath, size: statSync(sourcePath).size }, name);
  }

  /** An in-memory entry: never rotates early, so it lands in the part open now. */
  protected async appendInMemory(source: PartEntrySource, name: string): Promise<void> {
    await this.ensurePartOpen();
    await this.appendEntry(source, name);
    this.countAppended(source, name);
    await this.rolloverIfNeeded();
  }

  /** An entry read from disk: one that would carry a part holding other entries past the threshold opens a new part. */
  protected async appendFromDisk(source: PartEntrySource, name: string): Promise<void> {
    if (this.partOpen && this.currentHasEntries && this.currentAppendedBytes + source.size > this.threshold) {
      await this.finalizeCurrent();
    }
    await this.ensurePartOpen();
    // Before the file is opened: a refused entry leaves no stream behind.
    if (this.entriesWritten >= this.maxEntries) {
      throw this.tooManyEntries();
    }
    await this.appendEntry(source, name);
    this.countAppended(source, name);
    await this.rolloverIfNeeded();
  }

  /** Counts one appended entry towards its part, the total and its folder. */
  protected countAppended(source: PartEntrySource, name: string): void {
    this.folders.add(this.folderPathOf(source, name));
    this.currentHasEntries = true;
    this.currentAppendedBytes += source.size;
    this.totalAppendedBytes += source.size;
  }

  /** The path an entry is counted under per folder: its name in the archive. */
  protected folderPathOf(_source: PartEntrySource, name: string): string {
    return name;
  }

  /** Counts the entry against the bound, then writes it into the open part. */
  private appendEntry(source: PartEntrySource, name: string, options: { store?: boolean } = {}): Promise<void> {
    if (this.entriesWritten >= this.maxEntries) {
      return Promise.reject(this.tooManyEntries());
    }
    this.entriesWritten++;
    return this.writeEntry(source, name, options);
  }

  /**
   * The sink's half of an append: write one source into the open part and
   * resolve only once archiver has fully consumed it (the per-entry `entry`
   * event). The packers append strictly sequentially (each call is awaited),
   * so exactly one append is ever in flight and the next `entry` event always
   * corresponds to this source, which gives real backpressure (one open file
   * descriptor at a time) and bounds memory.
   */
  protected writeEntry(source: PartEntrySource, name: string, options: { store?: boolean }): Promise<void> {
    if (source.kind === "size") {
      return Promise.reject(new Error("backup: a sized entry has no bytes to write"));
    }
    const archive = this.archive!;
    const content = source.kind === "file" ? createReadStream(source.path) : source.data;
    return this.untilPartFails(
      new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error): void => {
          if (settled) {
            return;
          }
          settled = true;
          archive.removeListener("entry", onEntry);
          archive.removeListener("error", onError);
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        };
        const onEntry = (): void => finish();
        const onError = (err: Error): void => finish(err);
        archive.on("entry", onEntry);
        archive.on("error", onError);
        // archiver's append() accepts Buffer | string | Readable.
        archive.append(content as Buffer, { name, ...(options.store ? { store: true } : {}) });
      }),
    );
  }

  /**
   * Peek the size of a file without reading it, so callers can decide
   * whether to rotate preemptively for very large entries.
   */
  fileSize(sourcePath: string): number {
    return statSync(sourcePath).size;
  }

  /** Manually rotate to a new part. Closes the current part if open. */
  async rotate(): Promise<void> {
    if (this.partOpen && this.currentHasEntries) {
      await this.finalizeCurrent();
    }
  }

  /** Finalize any open part and return the full list of written parts. */
  async close(): Promise<WrittenPart[]> {
    this.throwIfFailed();
    if (this.partOpen && this.currentHasEntries) {
      await this.finalizeCurrent();
    } else if (this.partOpen) {
      // Empty part (only its header) — discard it, file and number both.
      await this.discardPartSink();
      this.currentPart -= 1;
      this.partOpen = false;
    }
    return this.parts;
  }

  /** The sink's half of discarding an empty part: abort it and remove its file. */
  protected async discardPartSink(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.archive!.on("end", () => resolve());
      this.archive!.on("error", reject);
      this.archive!.abort();
    }).catch(() => {
      // best-effort cleanup
    });
    this.out?.destroy();
    rmSync(this.currentPath, { force: true });
    this.archive = null;
    this.out = null;
    this.partFailed = null;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private tooManyEntries(): Error {
    return new Error(tooManyFilesMessage(null, this.maxEntries, this.folders));
  }

  private throwIfFailed(): void {
    if (this.failure) {
      throw this.failure;
    }
  }

  /** `work`, unless the open part fails first: then its error. */
  private untilPartFails<T>(work: Promise<T>): Promise<T> {
    return this.partFailed ? Promise.race([work, this.partFailed]) : work;
  }

  private async ensurePartOpen(): Promise<void> {
    this.throwIfFailed();
    if (this.partOpen) {
      return;
    }
    const partNumber = this.currentPart + 1;
    if (this.beforeOpenPart) {
      await this.beforeOpenPart(partNumber);
      this.throwIfFailed();
    }
    await this.openPartSink(partNumber);
    this.currentPart = partNumber;
    this.partOpen = true;
    this.currentHasEntries = false;
    this.currentAppendedBytes = 0;
    // The part header comes first and stored, so it sits in the file's first
    // bytes; it is not content, so it neither counts towards the threshold nor
    // keeps an otherwise empty part.
    const header: PartHeader = {
      v: 1,
      schemaVersion: BACKUP_SCHEMA_VERSION_V7,
      exportId: this.exportId,
      partNumber,
      createdAt: this.createdAt,
    };
    const headerText = JSON.stringify(header);
    await this.appendEntry({ kind: "data", data: headerText, size: Buffer.byteLength(headerText) }, PART_HEADER_ENTRY, {
      store: true,
    });
  }

  /** The sink's half of opening part `partNumber`: its file, its archive and, when encrypting, its `age` stream. */
  protected async openPartSink(partNumber: number): Promise<void> {
    const encoder = this.encryption ? await this.encryption.createEncryptStream() : null;
    this.currentFilename = formatPartFileName(this.exportId, partNumber, this.encryption !== undefined);
    this.currentPath = join(this.outDir, this.currentFilename);
    const out = createWriteStream(this.currentPath);
    const archive = archiver("zip", {
      zlib: { level: this.compressionLevel },
    });
    this.partFailed = new Promise<never>((_resolve, reject) => {
      const fail = (err: Error): void => {
        if (!this.failure) {
          this.failure = err;
          // Stop compressing into an output that can no longer take it.
          if (encoder) {
            archive.unpipe(encoder);
            encoder.unpipe(out);
          } else {
            archive.unpipe(out);
          }
          archive.abort();
        }
        reject(this.failure);
      };
      out.on("error", fail);
      archive.on("error", fail);
      encoder?.on("error", fail);
    });
    // Observed through `untilPartFails` and `throwIfFailed`, never left unhandled.
    this.partFailed.catch(() => undefined);
    if (encoder) {
      archive.pipe(encoder).pipe(out);
    } else {
      archive.pipe(out);
    }
    this.out = out;
    this.archive = archive;
  }

  private async rolloverIfNeeded(): Promise<void> {
    if (!this.partOpen) {
      return;
    }
    if (this.currentAppendedBytes >= this.threshold) {
      await this.finalizeCurrent();
    }
  }

  private async finalizeCurrent(): Promise<void> {
    this.throwIfFailed();
    if (!this.partOpen) {
      return;
    }
    const written = await this.finishPartSink(this.currentPart);
    this.parts.push(written);
    this.partOpen = false;
    this.currentHasEntries = false;
    this.currentAppendedBytes = 0;

    if (this.onPartFinalized) {
      await this.onPartFinalized(written);
    }
  }

  /** The sink's half of finalising the open part: close its archive, then hash the file on disk. */
  protected async finishPartSink(partNumber: number): Promise<WrittenPart> {
    const archive = this.archive!;
    const out = this.out!;
    const filename = this.currentFilename;
    const path = this.currentPath;

    await this.untilPartFails(
      new Promise<void>((resolve, reject) => {
        out.on("close", () => resolve());
        out.on("error", reject);
        archive.on("error", reject);
        archive.finalize().catch(reject);
      }),
    );

    const stat = statSync(path);
    const sha256 = await sha256File(path);
    this.archive = null;
    this.out = null;
    this.partFailed = null;
    return { partNumber, filename, path, bytes: stat.size, sha256 };
  }
}

export function sha256Buffer(data: Buffer | string): string {
  const hash = createHash("sha256");
  hash.update(data);
  return hash.digest("hex");
}
