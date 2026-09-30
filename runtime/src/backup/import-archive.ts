// Reading the staged parts: the path-containment guard every staged read goes
// through, the master manifest, and the staged archive itself, read in place.
//
// A restore no longer extracts every part. `StagedArchive` opens each part once
// (yauzl, `lazyEntries`, kept open), indexes every entry by name across the
// parts, and reads an entry by its offset when someone asks for it: the preview
// extracts the manifest and each entity's primary file, the apply extracts one
// entity's files just before its applier runs, and an applier that reads the
// archive itself (`readsArchive`) streams straight from the part.
//
// `openStagedPartZip` is the ONE way a staged part is opened: plain parts
// through yauzl, `age` parts through the opener lane 4 registers at unlock
// (`setEncryptedPartOpener`), which decrypts chunk by chunk in place.
// `safeStagingPath` lives here because it is what makes a read of an untrusted
// archive safe, and so do the bounds on what a restore reads: how many parts
// and entries it indexes, how large a manifest it parses, and the space every
// extraction holds (storage admission) while it writes. What is extracted goes
// into its own folder of the staging directory (`EXTRACTED_DIRNAME`), never
// beside the parts and the staging index, and is written without following a
// link.

import { constants as fsConstants, closeSync, createWriteStream, openSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { reserveStorage } from "../infra/storage-admission.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  AGE_FILE_MAGIC,
  BACKUP_SCHEMA_VERSION_V7,
  PART_HEADER_ENTRY,
  parsePartFileName,
  type PartHeader,
} from "./full-contracts.js";
import { MAX_ARCHIVE_ENTRIES, isMasterManifest, type MasterManifest } from "./manifest.js";
import { mkdirParentUnderRoot } from "./restore-roots.js";

export { MAX_ARCHIVE_ENTRIES, MAX_BACKUP_PARTS } from "./manifest.js";

/** Resolve a manifest-supplied relative path and confirm it stays in `root`.
 *  Exported for tests (the zip-slip / path-containment guard). */
export function safeStagingPath(root: string, relPath: string): string {
  const resolvedRoot = resolve(root);
  const abs = resolve(resolvedRoot, relPath);
  if (abs !== resolvedRoot && !abs.startsWith(resolvedRoot + sep)) {
    throw new Error(`archive entry escapes staging dir: ${relPath}`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** The master manifest lists every entity; generous, and still a bound on what is parsed in memory. */
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;

/** The largest single entry read into memory (a bundle, a row dump). */
export const MAX_IN_MEMORY_ENTRY_BYTES = 256 * 1024 * 1024;

interface ArchiveLimits {
  maxEntries: number;
}

function archiveLimits(): ArchiveLimits {
  return resolveGlobalSingleton<ArchiveLimits>(Symbol.for("easy.backup.import-archive.limits"), () => ({
    maxEntries: MAX_ARCHIVE_ENTRIES,
  }));
}

/** Tests: lower the entry bound (null restores it). */
export function setArchiveEntryLimitForTests(maxEntries: number | null): void {
  archiveLimits().maxEntries = maxEntries ?? MAX_ARCHIVE_ENTRIES;
}

/** The staging directory's folder that entries are extracted into, beside the parts and never among them. */
export const EXTRACTED_DIRNAME = "extracted";

/**
 * Names the staging directory keeps for itself: its index, the uploads in
 * progress, the folder entries are extracted into, and the parts and
 * prepared-set manifest (by name, however a browser renamed them). An entry
 * whose first segment is one of these is never extracted, wherever it would go.
 */
function isStagingOwnName(segment: string): boolean {
  return (
    segment.startsWith(".staging.json") ||
    segment === ".incoming" ||
    segment === EXTRACTED_DIRNAME ||
    parsePartFileName(segment) !== null ||
    /^export-[0-9a-z]{1,64}\.master-manifest/i.test(segment)
  );
}

/** Write flags that never follow a link at the file itself (`O_NOFOLLOW` where the platform has it). */
const EXTRACT_FILE_FLAGS =
  fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);

// ---------------------------------------------------------------------------
// Opening one staged part
// ---------------------------------------------------------------------------

/** Opens an encrypted part as a lazy, not auto-closed yauzl `ZipFile`; lane 4 registers `openAgePart` behind it at unlock. */
export type EncryptedPartOpener = (path: string, importId: string) => Promise<yauzl.ZipFile>;

interface EncryptedPartOpenerSlot {
  opener: EncryptedPartOpener | null;
}

function openerSlot(): EncryptedPartOpenerSlot {
  return resolveGlobalSingleton<EncryptedPartOpenerSlot>(Symbol.for("easy.backup.encrypted-part-opener"), () => ({
    opener: null,
  }));
}

/** Register (or clear) how an encrypted part is opened. Process-wide. */
export function setEncryptedPartOpener(opener: EncryptedPartOpener | null): void {
  openerSlot().opener = opener;
}

/** An encrypted part was opened before its import was unlocked. */
export class PartLockedError extends Error {
  readonly code = "passphrase_required";
  constructor(message = "this backup is encrypted; enter its passphrase first") {
    super(message);
    this.name = "PartLockedError";
  }
}

/** True when the file starts with the `age` header line. */
export async function isAgeFile(path: string): Promise<boolean> {
  const handle = await openFile(path, "r");
  try {
    const magic = Buffer.from(AGE_FILE_MAGIC, "utf-8");
    const head = Buffer.alloc(magic.length);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return bytesRead === head.length && head.equals(magic);
  } finally {
    await handle.close();
  }
}

/**
 * Open a staged part for random access: a plain zip through yauzl, an `age`
 * part (by name or by its first bytes) through the registered opener. The
 * `ZipFile` is lazy and stays open until the caller closes it.
 */
export async function openStagedPartZip(path: string, importId: string): Promise<yauzl.ZipFile> {
  if (path.endsWith(".age") || (await isAgeFile(path))) {
    const opener = openerSlot().opener;
    if (!opener) {
      throw new PartLockedError();
    }
    return await opener(path, importId);
  }
  return await new Promise<yauzl.ZipFile>((resolveZip, reject) => {
    yauzl.open(path, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err ?? new Error("could not open zip"));
        return;
      }
      resolveZip(zipfile);
    });
  });
}

/**
 * What reading an entry needs, and nothing more: its name, flags, method,
 * sizes and offset. The full central-directory record (raw name, extra fields,
 * comment) costs several times this, once per entry of the whole backup.
 */
function slimEntry(entry: yauzl.Entry): yauzl.Entry {
  return Object.assign(new yauzl.Entry(), {
    fileName: entry.fileName,
    generalPurposeBitFlag: entry.generalPurposeBitFlag,
    compressionMethod: entry.compressionMethod,
    compressedSize: entry.compressedSize,
    uncompressedSize: entry.uncompressedSize,
    relativeOffsetOfLocalHeader: entry.relativeOffsetOfLocalHeader,
  });
}

/** Every file entry of an open zip by name, read from its central directory. Refuses a part listing more entries than a restore reads. */
export async function indexZipEntries(zipfile: yauzl.ZipFile): Promise<Map<string, yauzl.Entry>> {
  if (zipfile.entryCount > archiveLimits().maxEntries) {
    throw new Error(`a backup part lists ${zipfile.entryCount} entries, more than a restore reads`);
  }
  return await new Promise<Map<string, yauzl.Entry>>((resolveIndex, reject) => {
    const entries = new Map<string, yauzl.Entry>();
    const onEntry = (entry: yauzl.Entry): void => {
      // A name written twice reads as its last copy, as extracting the part did.
      if (!entry.fileName.endsWith("/")) {
        entries.set(entry.fileName, slimEntry(entry));
      }
      zipfile.readEntry();
    };
    const onEnd = (): void => {
      cleanup();
      resolveIndex(entries);
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    const cleanup = (): void => {
      zipfile.removeListener("entry", onEntry);
      zipfile.removeListener("end", onEnd);
      zipfile.removeListener("error", onError);
    };
    zipfile.on("entry", onEntry);
    zipfile.on("end", onEnd);
    zipfile.on("error", onError);
    zipfile.readEntry();
  });
}

/** Open one entry's decompressed bytes. */
export async function openZipEntryStream(zipfile: yauzl.ZipFile, entry: yauzl.Entry): Promise<Readable> {
  return await new Promise<Readable>((resolveStream, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error(`could not read ${entry.fileName}`));
        return;
      }
      resolveStream(stream);
    });
  });
}

/** Read one entry into memory, refusing one larger than `maxBytes`. */
export async function readZipEntry(zipfile: yauzl.ZipFile, entry: yauzl.Entry, maxBytes: number): Promise<Buffer> {
  if (entry.uncompressedSize > maxBytes) {
    throw new Error(`archive entry too large to read into memory: ${entry.fileName}`);
  }
  const stream = await openZipEntryStream(zipfile, entry);
  // Events, not `for await`: yauzl hands a stored entry out as fd-slicer's own
  // read stream, whose async iterator never ends (seen with yauzl 3.2).
  return await new Promise<Buffer>((resolveBuffer, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(new Error(`archive entry too large to read into memory: ${entry.fileName}`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => resolveBuffer(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

const EXPORT_ID_RE = /^[0-9a-z]{1,64}$/i;

/** Parse and check a `part.json`; null when it is not one. */
export function parsePartHeader(raw: Buffer): PartHeader | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf-8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const header = parsed as Partial<PartHeader>;
  if (
    header.v !== 1 ||
    typeof header.exportId !== "string" ||
    !EXPORT_ID_RE.test(header.exportId) ||
    typeof header.partNumber !== "number" ||
    !Number.isInteger(header.partNumber) ||
    header.partNumber < 1 ||
    typeof header.createdAt !== "string"
  ) {
    return null;
  }
  return header as PartHeader;
}

/** What an open part says about itself: its header, and the master manifest when it is the last part. */
export async function readPartIdentity(
  zipfile: yauzl.ZipFile,
  entries: Map<string, yauzl.Entry>,
): Promise<{ header: PartHeader | null; manifest: MasterManifest | null }> {
  const headerEntry = entries.get(PART_HEADER_ENTRY);
  const header = headerEntry ? parsePartHeader(await readZipEntry(zipfile, headerEntry, 64 * 1024)) : null;
  const manifestEntry = entries.get("manifest.json");
  let manifest: MasterManifest | null = null;
  if (manifestEntry) {
    try {
      const parsed = JSON.parse(
        (await readZipEntry(zipfile, manifestEntry, MAX_MANIFEST_BYTES)).toString("utf-8"),
      ) as MasterManifest;
      manifest = parsed && typeof parsed === "object" && isMasterManifest(parsed) ? parsed : null;
    } catch {
      manifest = null;
    }
  }
  return { header, manifest };
}

/** The schema version a part's `manifest.json` names: 0 when there is none, and past every version when it cannot be read. */
async function schemaVersionOf(
  found: { part: { zipfile: yauzl.ZipFile }; entry: yauzl.Entry } | undefined,
): Promise<number> {
  if (!found) {
    return 0;
  }
  try {
    const parsed = JSON.parse(
      (await readZipEntry(found.part.zipfile, found.entry, MAX_MANIFEST_BYTES)).toString("utf-8"),
    ) as { schemaVersion?: unknown };
    return typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// ---------------------------------------------------------------------------
// The staged archive, read in place
// ---------------------------------------------------------------------------

interface OpenPart {
  partNumber: number;
  path: string;
  zipfile: yauzl.ZipFile;
  open: boolean;
}

/**
 * Every staged part of one import, open for reading in place. Entries are
 * found by name across the parts and read by offset; nothing is extracted
 * unless a caller asks. Close it when done.
 */
export class StagedArchive {
  /** Entry names under each one- and two-directory prefix (`agents/`, `agents/<id>/`), so a group is found without a scan. */
  private readonly byPrefix = new Map<string, string[]>();

  private constructor(
    private readonly parts: Map<number, OpenPart>,
    private readonly index: Map<string, { part: OpenPart; entry: yauzl.Entry }>,
  ) {
    for (const name of index.keys()) {
      const segments = name.split("/");
      for (let depth = 1; depth <= Math.min(2, segments.length - 1); depth++) {
        const prefix = `${segments.slice(0, depth).join("/")}/`;
        const names = this.byPrefix.get(prefix);
        if (names) {
          names.push(name);
        } else {
          this.byPrefix.set(prefix, [name]);
        }
      }
    }
  }

  /**
   * Open these parts. Every part's `part.json`, when it has one, must name this
   * export and its own number: a part renamed onto another's number, or one
   * from another backup, is refused here. A part without one is read only from
   * a plain backup from before schema 7: every encrypted part, and every part
   * of a schema 7 backup, must carry it. The parts together may list at most
   * `MAX_ARCHIVE_ENTRIES` entries.
   */
  static async open(
    importId: string,
    parts: Array<{ partNumber: number; path: string }>,
    expectedExportId: string | null,
  ): Promise<StagedArchive> {
    const opened = new Map<number, OpenPart>();
    const index = new Map<string, { part: OpenPart; entry: yauzl.Entry }>();
    const headerless: number[] = [];
    let listed = 0;
    try {
      for (const { partNumber, path } of parts.toSorted((a, b) => a.partNumber - b.partNumber)) {
        const zipfile = await openStagedPartZip(path, importId);
        const part: OpenPart = { partNumber, path, zipfile, open: true };
        opened.set(partNumber, part);
        const entries = await indexZipEntries(zipfile);
        listed += entries.size;
        if (listed > archiveLimits().maxEntries) {
          throw new Error("this backup lists more entries than a restore reads");
        }
        const headerEntry = entries.get(PART_HEADER_ENTRY);
        if (!headerEntry) {
          if (path.endsWith(".age")) {
            throw new Error(`part ${partNumber} has no part.json; every encrypted part carries one`);
          }
          headerless.push(partNumber);
        } else {
          const header = parsePartHeader(await readZipEntry(zipfile, headerEntry, 64 * 1024));
          if (
            !header ||
            header.partNumber !== partNumber ||
            (expectedExportId && header.exportId !== expectedExportId)
          ) {
            throw new Error(`part ${partNumber} belongs to another backup or is another part`);
          }
        }
        for (const [name, entry] of entries) {
          if (name === PART_HEADER_ENTRY) {
            continue;
          }
          // Parts are opened in order, so a name in two parts reads as its
          // copy in the later one, as extracting every part in order did.
          index.set(name, { part, entry });
        }
      }
      if (headerless.length > 0 && (await schemaVersionOf(index.get("manifest.json"))) >= BACKUP_SCHEMA_VERSION_V7) {
        throw new Error(`part ${headerless[0]} has no part.json; every part of this backup carries one`);
      }
    } catch (err) {
      for (const part of opened.values()) {
        part.zipfile.close();
      }
      throw err;
    }
    return new StagedArchive(opened, index);
  }

  /** Part numbers open in this archive. */
  get partNumbers(): number[] {
    return [...this.parts.keys()].toSorted((a, b) => a - b);
  }

  /** True when an entry of this name exists. */
  has(name: string): boolean {
    return this.index.has(name);
  }

  /** Entry names equal to `prefix` or under it (`prefix` ending in `/`); every name when empty. */
  entries(prefix = ""): string[] {
    if (prefix === "") {
      return [...this.index.keys()];
    }
    if (!prefix.endsWith("/")) {
      return this.index.has(prefix) ? [prefix] : [];
    }
    const indexed = this.byPrefix.get(prefix);
    if (indexed || prefix.split("/").length <= 3) {
      return [...(indexed ?? [])];
    }
    return [...this.index.keys()].filter((name) => name.startsWith(prefix));
  }

  /** The parts that hold entries under `prefix`. */
  partsOf(prefix: string): number[] {
    const parts = new Set<number>();
    for (const name of this.entries(prefix)) {
      parts.add(this.index.get(name)!.part.partNumber);
    }
    return [...parts];
  }

  /** Which part holds every entry, for consumption tracking. */
  entryParts(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [name, { part }] of this.index) {
      out.set(name, part.partNumber);
    }
    return out;
  }

  private locate(name: string): { part: OpenPart; entry: yauzl.Entry } {
    const found = this.index.get(name);
    if (!found) {
      throw new Error(`archive entry not found: ${name}`);
    }
    if (!found.part.open) {
      throw new Error(`archive entry's part was already consumed: ${name}`);
    }
    return found;
  }

  /** An entry's bytes as a stream, read in place from its part. */
  async openStream(name: string): Promise<Readable> {
    const { part, entry } = this.locate(name);
    return await openZipEntryStream(part.zipfile, entry);
  }

  /** An entry's bytes in memory (for small files: manifests, bundles). */
  async readBuffer(name: string, maxBytes = MAX_IN_MEMORY_ENTRY_BYTES): Promise<Buffer> {
    const { part, entry } = this.locate(name);
    return await readZipEntry(part.zipfile, entry, maxBytes);
  }

  /** Write one entry under `destRoot` at its own relative path; the zip-slip guard applies. `destRoot` is the import's extraction folder, never the staging directory itself. */
  async extractTo(name: string, destRoot: string): Promise<string> {
    const [outPath] = await this.extractAll([name], destRoot);
    return outPath;
  }

  /** Write every entry under `prefix` beneath `destRoot`. Returns how many. */
  async extractPrefix(prefix: string, destRoot: string): Promise<number> {
    const names = this.entries(prefix);
    await this.extractAll(names, destRoot);
    return names.length;
  }

  /**
   * Write entries beneath `destRoot`, holding the space their declared sizes
   * need while they are written, under the runtime's storage policy. The
   * declared size is what the reader holds each entry's bytes to, so the sum
   * bounds what lands; a backup that would not fit is refused before a byte is
   * written. An entry named like one of the staging directory's own files is
   * refused, and no write follows a link: not a folder on the way, not the file.
   */
  private async extractAll(names: string[], destRoot: string): Promise<string[]> {
    const outPaths = names.map((name) => {
      if (isStagingOwnName(name.split("/")[0] ?? "")) {
        throw new Error(`archive entry uses a name the restore keeps for itself: ${name}`);
      }
      return safeStagingPath(destRoot, name);
    });
    const declared = names.reduce((sum, name) => sum + this.locate(name).entry.uncompressedSize, 0);
    const admitted = await reserveStorage({
      demands: [{ path: destRoot, peakBytes: declared, label: "the restore's staging area" }],
    });
    if (!admitted.ok) {
      throw new Error(`there is not room to read this backup: ${admitted.detail}`);
    }
    try {
      for (const [index, name] of names.entries()) {
        mkdirParentUnderRoot(destRoot, outPaths[index]);
        const fd = openSync(outPaths[index], EXTRACT_FILE_FLAGS, 0o600);
        let stream: Readable;
        try {
          stream = await this.openStream(name);
        } catch (err) {
          closeSync(fd);
          throw err;
        }
        await pipeline(stream, createWriteStream(outPaths[index], { fd }));
      }
    } finally {
      admitted.reservation.release();
    }
    return outPaths;
  }

  /** Close one part: its entries can no longer be read, and its file may be deleted. */
  closePart(partNumber: number): void {
    const part = this.parts.get(partNumber);
    if (part?.open) {
      part.open = false;
      part.zipfile.close();
    }
  }

  /** Close every part. */
  close(): void {
    for (const partNumber of this.parts.keys()) {
      this.closePart(partNumber);
    }
  }
}
