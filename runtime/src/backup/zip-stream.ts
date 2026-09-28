// Streaming zip writer that produces multiple parts, each bounded by a byte
// threshold (default 10 MB). Entries are appended one at a time; when the
// current part exceeds the threshold it is finalized and a new part begins.
//
// Parts can slightly exceed the threshold (by up to one entry). The caller
// is responsible for pathological single-entry-larger-than-threshold cases
// — a large file just lives in its own oversized part.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, statSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { join } from "node:path";
import archiver from "archiver";
import type { Archiver } from "archiver";

export interface ZipPartWriterOptions {
  /** Directory where part files will be written. Must already exist. */
  outDir: string;
  /** exportId used to name parts (`export-<id>-part-NNN.zip`). */
  exportId: string;
  /** Soft byte threshold per part (default 10 MB). */
  partBytesThreshold?: number;
  /** Deflate compression level 0-9. Default 6. */
  compressionLevel?: number;
}

export interface WrittenPart {
  partNumber: number;
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
}

// Parts exist only to stay under the chunked-upload size cap on re-import
// (http-handler MAX_UPLOAD_FILE_SIZE ~1 GB); the writer streams to disk, so part
// size is NOT a memory bound. A 10 MB cap fragmented real exports into dozens of
// files (one operator hit 113), each needing its own browser download. Keep
// parts well under the upload cap so a typical export is a single file and only
// genuinely multi-hundred-MB exports split.
const DEFAULT_THRESHOLD = 512 * 1024 * 1024;

export class ZipPartWriter {
  private readonly outDir: string;
  private readonly exportId: string;
  private readonly threshold: number;
  private readonly compressionLevel: number;

  private currentPart = 0;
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
    this.threshold = options.partBytesThreshold ?? DEFAULT_THRESHOLD;
    this.compressionLevel = options.compressionLevel ?? 6;
  }

  /** Currently open part number (1-indexed), or 0 if no part is open. */
  get openPartNumber(): number {
    return this.currentPart;
  }

  /** Uncompressed bytes appended to the currently open part so far. */
  get currentBytes(): number {
    return this.currentAppendedBytes;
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
    await this.ensurePartOpen();
    const size = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data);
    await this.appendEntry(data, name);
    this.currentHasEntries = true;
    this.currentAppendedBytes += size;
    await this.rolloverIfNeeded();
  }

  /** Append a file from disk as `name` in the zip (streaming). */
  async appendFile(sourcePath: string, name: string): Promise<void> {
    await this.ensurePartOpen();
    const size = statSync(sourcePath).size;
    await this.appendEntry(createReadStream(sourcePath), name);
    this.currentHasEntries = true;
    this.currentAppendedBytes += size;
    await this.rolloverIfNeeded();
  }

  /**
   * Append one source and resolve only once archiver has fully consumed it
   * (the per-entry `entry` event). The packers append strictly sequentially
   * (each call is awaited), so exactly one append is ever in flight and the
   * next `entry` event always corresponds to this source — giving real
   * backpressure (one open file descriptor at a time) and bounding memory.
   */
  private appendEntry(source: Buffer | string | NodeJS.ReadableStream, name: string): Promise<void> {
    const archive = this.archive!;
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
        archive.append(source as Buffer, { name });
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
    if (this.archive && this.currentHasEntries) {
      await this.finalizeCurrent();
    }
  }

  /** Finalize any open part and return the full list of written parts. */
  async close(): Promise<WrittenPart[]> {
    this.throwIfFailed();
    if (this.archive && this.currentHasEntries) {
      await this.finalizeCurrent();
    } else if (this.archive) {
      // Empty part — discard it.
      await new Promise<void>((resolve, reject) => {
        this.archive!.on("end", () => resolve());
        this.archive!.on("error", reject);
        this.archive!.abort();
      }).catch(() => {
        // best-effort cleanup
      });
      this.archive = null;
      this.out = null;
      this.partFailed = null;
    }
    return this.parts;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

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
    if (this.archive) {
      return;
    }
    this.currentPart += 1;
    this.currentFilename = partFilename(this.exportId, this.currentPart);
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
          archive.unpipe(out);
          archive.abort();
        }
        reject(this.failure);
      };
      out.on("error", fail);
      archive.on("error", fail);
    });
    // Observed through `untilPartFails` and `throwIfFailed`, never left unhandled.
    this.partFailed.catch(() => undefined);
    archive.pipe(out);
    this.out = out;
    this.archive = archive;
    this.currentHasEntries = false;
    this.currentAppendedBytes = 0;
  }

  private async rolloverIfNeeded(): Promise<void> {
    if (!this.archive) {
      return;
    }
    if (this.currentAppendedBytes >= this.threshold) {
      await this.finalizeCurrent();
    }
  }

  private async finalizeCurrent(): Promise<void> {
    this.throwIfFailed();
    if (!this.archive || !this.out) {
      return;
    }
    const archive = this.archive;
    const out = this.out;
    const partNumber = this.currentPart;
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

    this.parts.push({
      partNumber,
      filename,
      path,
      bytes: stat.size,
      sha256,
    });

    this.archive = null;
    this.out = null;
    this.partFailed = null;
    this.currentHasEntries = false;
    this.currentAppendedBytes = 0;
  }
}

export function partFilename(exportId: string, partNumber: number): string {
  const padded = String(partNumber).padStart(3, "0");
  return `export-${exportId}-part-${padded}.zip`;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(path);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export function sha256Buffer(data: Buffer | string): string {
  const hash = createHash("sha256");
  hash.update(data);
  return hash.digest("hex");
}
