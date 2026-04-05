// Streaming zip writer that produces multiple parts, each bounded by a byte
// threshold (default 10 MB). Entries are appended one at a time; when the
// current part exceeds the threshold it is finalized and a new part begins.
//
// Parts can slightly exceed the threshold (by up to one entry). The caller
// is responsible for pathological single-entry-larger-than-threshold cases
// — a large file just lives in its own oversized part.

import archiver from "archiver";
import type { Archiver } from "archiver";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, statSync } from "node:fs";
import type { WriteStream } from "node:fs";
import { join } from "node:path";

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

const DEFAULT_THRESHOLD = 10 * 1024 * 1024;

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

  private readonly parts: WrittenPart[] = [];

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

  /** Bytes written to the currently open part so far. */
  get currentBytes(): number {
    return this.archive?.pointer() ?? 0;
  }

  /** Append an in-memory buffer as an entry named `name` in the zip. */
  async append(name: string, data: Buffer | string): Promise<void> {
    await this.ensurePartOpen();
    const archive = this.archive!;
    archive.append(data, { name });
    this.currentHasEntries = true;
    await this.rolloverIfNeeded();
  }

  /** Append a file from disk as `name` in the zip (streaming). */
  async appendFile(sourcePath: string, name: string): Promise<void> {
    await this.ensurePartOpen();
    const archive = this.archive!;
    archive.append(createReadStream(sourcePath), { name });
    this.currentHasEntries = true;
    await this.rolloverIfNeeded();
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
    }
    return this.parts;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async ensurePartOpen(): Promise<void> {
    if (this.archive) return;
    this.currentPart += 1;
    this.currentFilename = partFilename(this.exportId, this.currentPart);
    this.currentPath = join(this.outDir, this.currentFilename);
    this.out = createWriteStream(this.currentPath);
    this.archive = archiver("zip", {
      zlib: { level: this.compressionLevel },
    });
    this.archive.pipe(this.out);
    this.currentHasEntries = false;
  }

  private async rolloverIfNeeded(): Promise<void> {
    if (!this.archive) return;
    if (this.archive.pointer() >= this.threshold) {
      await this.finalizeCurrent();
    }
  }

  private async finalizeCurrent(): Promise<void> {
    if (!this.archive || !this.out) return;
    const archive = this.archive;
    const out = this.out;
    const partNumber = this.currentPart;
    const filename = this.currentFilename;
    const path = this.currentPath;

    await new Promise<void>((resolve, reject) => {
      out.on("close", () => resolve());
      out.on("error", reject);
      archive.on("error", reject);
      archive.finalize().catch(reject);
    });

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
    this.currentHasEntries = false;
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
