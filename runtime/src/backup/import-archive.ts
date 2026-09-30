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
// archive safe.

import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { AGE_FILE_MAGIC, PART_HEADER_ENTRY, type PartHeader } from "./full-contracts.js";
import { isMasterManifest, type MasterManifest } from "./manifest.js";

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

/**
 * The staged master manifest: the prepared-set manifest when it was dropped
 * too (it carries every part's checksum), else `manifest.json` as the staging
 * extracted it from the last part.
 */
export function readMasterManifest(stagingDir: string): MasterManifest | null {
  const sidecars = readdirSync(stagingDir).filter((f) => f.endsWith(".master-manifest.json"));
  if (sidecars.length > 0) {
    const raw = readFileSync(join(stagingDir, sidecars[0]), "utf-8");
    return JSON.parse(raw) as MasterManifest;
  }
  const candidate = join(stagingDir, "manifest.json");
  if (existsSync(candidate)) {
    const raw = readFileSync(candidate, "utf-8");
    const parsed = JSON.parse(raw) as MasterManifest;
    if (isMasterManifest(parsed)) {
      return parsed;
    }
  }
  return null;
}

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

/** Every file entry of an open zip by name, read from its central directory. */
export async function indexZipEntries(zipfile: yauzl.ZipFile): Promise<Map<string, yauzl.Entry>> {
  return await new Promise<Map<string, yauzl.Entry>>((resolveIndex, reject) => {
    const entries = new Map<string, yauzl.Entry>();
    const onEntry = (entry: yauzl.Entry): void => {
      // A name written twice reads as its last copy, as extracting the part did.
      if (!entry.fileName.endsWith("/")) {
        entries.set(entry.fileName, entry);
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

/** The master manifest lists every entity; generous, and still a bound on what is read into memory. */
export const MAX_MANIFEST_BYTES = 256 * 1024 * 1024;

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
   * from another backup, is refused here.
   */
  static async open(
    importId: string,
    parts: Array<{ partNumber: number; path: string }>,
    expectedExportId: string | null,
  ): Promise<StagedArchive> {
    const opened = new Map<number, OpenPart>();
    const index = new Map<string, { part: OpenPart; entry: yauzl.Entry }>();
    try {
      for (const { partNumber, path } of parts.toSorted((a, b) => a.partNumber - b.partNumber)) {
        const zipfile = await openStagedPartZip(path, importId);
        const part: OpenPart = { partNumber, path, zipfile, open: true };
        opened.set(partNumber, part);
        const entries = await indexZipEntries(zipfile);
        const headerEntry = entries.get(PART_HEADER_ENTRY);
        if (headerEntry) {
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
  async readBuffer(name: string, maxBytes = MAX_MANIFEST_BYTES): Promise<Buffer> {
    const { part, entry } = this.locate(name);
    return await readZipEntry(part.zipfile, entry, maxBytes);
  }

  /** Write one entry under `destRoot` at its own relative path; the zip-slip guard applies. */
  async extractTo(name: string, destRoot: string): Promise<string> {
    const outPath = safeStagingPath(destRoot, name);
    const stream = await this.openStream(name);
    mkdirSync(dirname(outPath), { recursive: true });
    await pipeline(stream, createWriteStream(outPath));
    return outPath;
  }

  /** Write every entry under `prefix` beneath `destRoot`. Returns how many. */
  async extractPrefix(prefix: string, destRoot: string): Promise<number> {
    const names = this.entries(prefix);
    for (const name of names) {
      await this.extractTo(name, destRoot);
    }
    return names.length;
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
