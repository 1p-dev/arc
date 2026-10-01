// Reads dropped files in the browser, before anything is uploaded, to say what
// each one is: a part of a backup (which backup, which part), the backup's
// manifest, or something else. A part identifies itself whatever it was
// renamed to: its first zip entry is a stored `part.json` (PART_HEADER_ENTRY).
// An encrypted part starts with the `age` header instead, so it is known by
// its name and the `age` magic line. Parts of backups made before schema 7
// have no `part.json` and are known by their name.
//
// A backup downloaded as one file is an uncompressed tar of the parts, the
// manifest and a note: its entries are read from their headers and each is
// handed on as a slice of the dropped file, never copied, so they upload and
// are checked exactly as parts dropped one by one. The note (`info.txt`, or
// `export-<id>-info.txt` beside the parts) is for people and is passed over.

import {
  AGE_FILE_MAGIC,
  PART_HEADER_ENTRY,
  formatPartFileName,
  formatPreparedSetManifestFileName,
  parsePartFileName,
  type ManifestSummaryV7,
  type PartHeader,
} from "@/gateway/backupApi";
import type { DroppedManifest, DroppedPart, RejectReason, RejectedFile } from "./restore-state";

/** How much of each file is read to identify it. */
const HEAD_BYTES = 64 * 1024;

const ZIP_LOCAL_HEADER = 0x04034b50;
const MANIFEST_NAME_RE = /^export-([0-9a-z]{1,64})\.master-manifest(?:\s*\(\d+\)|-\d+)?\.json(\.age)?$/i;
/** The note a set carries: `info.txt` in the single file, `export-<id>-info.txt` beside the parts, however the browser renamed a copy. */
const INFO_NAME_RE = /^(?:export-[0-9a-z]{1,64}-)?info(?:\s*\(\d+\)|-\d+)?\.txt$/i;
/** A note is a few hundred bytes; anything this size or larger with its name is not one. */
const INFO_MAX_BYTES = 64 * 1024;

const TAR_BLOCK = 512;
/** More entries than any set holds: a file claiming more is not one of ours. */
const TAR_MAX_ENTRIES = 10_000;

export type ReadResult =
  | { kind: "part"; part: DroppedPart }
  | { kind: "manifest"; manifest: DroppedManifest }
  | { kind: "rejected"; file: RejectedFile }
  /** The set's note: for people, passed over without a word. */
  | { kind: "ignored"; name: string }
  /** A backup downloaded as one file: its entries, each a slice of it, and what a cut-short file lacks. */
  | { kind: "bundle"; name: string; files: File[]; missing: string | null };

function reject(name: string, reason: RejectReason): ReadResult {
  return { kind: "rejected", file: { name, reason } };
}

async function readHead(file: Blob, bytes = HEAD_BYTES): Promise<Uint8Array> {
  const slice = file.slice(0, Math.min(bytes, file.size));
  return new Uint8Array(await slice.arrayBuffer());
}

function startsWithText(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * The `age` header: every line up to and including the `--- <mac>` line. The
 * runtime checks a passphrase against it (`backup.import.unlock`) in about a
 * second, before a byte of the part is uploaded. Null when the header runs
 * past what was read.
 */
export function ageHeader(bytes: Uint8Array): Uint8Array | null {
  let lineStart = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0x0a) continue;
    if (bytes[lineStart] === 0x2d && bytes[lineStart + 1] === 0x2d && bytes[lineStart + 2] === 0x2d) {
      return bytes.slice(0, i + 1);
    }
    lineStart = i + 1;
  }
  return null;
}

interface ZipEntryHead {
  name: string;
  method: number;
  data: Uint8Array;
}

/** The first local entry of a zip, read from its first bytes. */
export function firstZipEntry(bytes: Uint8Array): ZipEntryHead | null {
  if (bytes.length < 30) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== ZIP_LOCAL_HEADER) return null;
  const flags = view.getUint16(6, true);
  const method = view.getUint16(8, true);
  let size = view.getUint32(18, true);
  const nameLength = view.getUint16(26, true);
  const extraLength = view.getUint16(28, true);
  const nameStart = 30;
  const dataStart = nameStart + nameLength + extraLength;
  if (dataStart > bytes.length) return null;
  const name = new TextDecoder().decode(bytes.slice(nameStart, nameStart + nameLength));
  if ((flags & 0x08) !== 0 && size === 0 && method === 0) {
    // Sizes follow the data (a streamed entry): the stored data ends where the
    // next record begins.
    for (let i = dataStart; i + 4 <= bytes.length; i += 1) {
      const signature = view.getUint32(i, true);
      if (signature === 0x08074b50 || signature === ZIP_LOCAL_HEADER || signature === 0x02014b50) {
        size = i - dataStart;
        break;
      }
    }
  }
  if (dataStart + size > bytes.length) return null;
  return { name, method, data: bytes.slice(dataStart, dataStart + size) };
}

export function parsePartHeader(entry: ZipEntryHead | null): PartHeader | null {
  if (!entry || entry.name !== PART_HEADER_ENTRY || entry.method !== 0) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(entry.data)) as Partial<PartHeader>;
    if (
      parsed.v === 1 &&
      typeof parsed.exportId === "string" &&
      /^[0-9a-z]{1,64}$/i.test(parsed.exportId) &&
      typeof parsed.partNumber === "number" &&
      Number.isInteger(parsed.partNumber) &&
      parsed.partNumber >= 1
    ) {
      return parsed as PartHeader;
    }
  } catch {
    // Not a header after all.
  }
  return null;
}

function readManifestJson(text: string): { partCount: number | null; summary: ManifestSummaryV7 | null } {
  try {
    const parsed = JSON.parse(text) as { parts?: unknown; summary?: ManifestSummaryV7; partCount?: unknown };
    const partCount = Array.isArray(parsed.parts) && parsed.parts.length > 0
      ? parsed.parts.length
      : typeof parsed.partCount === "number"
        ? parsed.partCount
        : null;
    return { partCount, summary: parsed.summary ?? null };
  } catch {
    return { partCount: null, summary: null };
  }
}

function headerText(block: Uint8Array, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return new TextDecoder().decode(end === -1 ? field : field.subarray(0, end));
}

/** A ustar number: octal text, or base-256 when its first byte has the top bit set. Null when it is neither. */
function headerNumber(block: Uint8Array, start: number, length: number): number | null {
  if ((block[start] & 0x80) !== 0) {
    let value = block[start] & 0x7f;
    for (let i = start + 1; i < start + length; i += 1) value = value * 256 + block[i];
    return Number.isSafeInteger(value) ? value : null;
  }
  const text = headerText(block, start, length).trim();
  return /^[0-7]*$/.test(text) ? (text === "" ? 0 : parseInt(text, 8)) : null;
}

function headerChecksumMatches(block: Uint8Array): boolean {
  const stored = headerNumber(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  return stored === sum;
}

function isTar(head: Uint8Array): boolean {
  return head.length >= TAR_BLOCK && headerText(head, 257, 6).startsWith("ustar") && headerChecksumMatches(head.subarray(0, TAR_BLOCK));
}

/** A ustar archive's regular files, and what is missing when the file was cut short. */
export interface TarListing {
  entries: Array<{ name: string; offset: number; size: number }>;
  /** Null when the archive is whole; else the entry cut off, or what followed the last whole one. */
  missing: string | null;
}

/**
 * The regular files of a ustar archive, each as its name and where its bytes
 * are. Null when it is not one this could have written: a bad checksum, or an
 * entry that is not a plain file with a plain name. An archive cut short (an
 * entry running past the end, or no closing blocks) lists the entries that are
 * whole and names what is missing.
 */
export async function readTarEntries(file: Blob): Promise<TarListing | null> {
  const entries: TarListing["entries"] = [];
  let offset = 0;
  let closed = false;
  while (offset + TAR_BLOCK <= file.size) {
    const block = new Uint8Array(await file.slice(offset, offset + TAR_BLOCK).arrayBuffer());
    if (block.every((byte) => byte === 0)) {
      closed = true;
      break;
    }
    if (!headerText(block, 257, 6).startsWith("ustar") || !headerChecksumMatches(block)) return null;
    const type = block[156];
    const size = headerNumber(block, 124, 12);
    const prefix = headerText(block, 345, 155);
    const name = headerText(block, 0, 100);
    if ((type !== 0x30 && type !== 0) || size === null || prefix !== "") return null;
    if (!/^[^/\\]+$/.test(name) || name === "." || name === "..") return null;
    const start = offset + TAR_BLOCK;
    if (start + size > file.size) return { entries, missing: name };
    entries.push({ name, offset: start, size });
    if (entries.length > TAR_MAX_ENTRIES) return null;
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  if (!closed) {
    const last = entries.at(-1);
    return { entries, missing: last ? `Whatever followed ${last.name}` : "Everything" };
  }
  return { entries, missing: null };
}

/** Says what one dropped file is. Never throws: an unreadable file is a rejection. */
export async function readDroppedFile(file: File): Promise<ReadResult> {
  if (INFO_NAME_RE.test(file.name.trim()) && file.size < INFO_MAX_BYTES) {
    return { kind: "ignored", name: file.name };
  }
  const manifestName = MANIFEST_NAME_RE.exec(file.name.trim());
  let head: Uint8Array;
  try {
    head = await readHead(file);
  } catch {
    return reject(file.name, "unreadable");
  }

  if (manifestName) {
    const exportId = manifestName[1];
    const encrypted = startsWithText(head, AGE_FILE_MAGIC);
    let partCount: number | null = null;
    let summary: ManifestSummaryV7 | null = null;
    if (!encrypted) {
      try {
        ({ partCount, summary } = readManifestJson(await file.text()));
      } catch {
        return reject(file.name, "unreadable");
      }
    }
    return {
      kind: "manifest",
      manifest: {
        key: formatPreparedSetManifestFileName(exportId, encrypted),
        name: file.name,
        file,
        exportId,
        encrypted,
        partCount,
        summary,
      },
    };
  }

  if (isTar(head)) {
    let listing: TarListing | null;
    try {
      listing = await readTarEntries(file);
    } catch {
      return reject(file.name, "unreadable");
    }
    if (!listing) return reject(file.name, "notBackup");
    if (listing.entries.length === 0 && !listing.missing) return reject(file.name, "notBackup");
    return {
      kind: "bundle",
      name: file.name,
      files: listing.entries.map(
        (entry) => new File([file.slice(entry.offset, entry.offset + entry.size)], entry.name, { lastModified: file.lastModified }),
      ),
      missing: listing.missing,
    };
  }

  if (startsWithText(head, AGE_FILE_MAGIC)) {
    // Encrypted: the header is ciphertext, so the name is all there is.
    const byName = parsePartFileName(file.name);
    if (!byName) return reject(file.name, "renamedEncrypted");
    const header = ageHeader(head);
    return {
      kind: "part",
      part: {
        key: formatPartFileName(byName.exportId, byName.partNumber, true),
        name: file.name,
        file,
        exportId: byName.exportId,
        partNumber: byName.partNumber,
        encrypted: true,
        bytes: file.size,
        identifiedBy: "name",
        createdAt: null,
        ageHeaderBase64: header ? toBase64(header) : null,
      },
    };
  }

  const entry = firstZipEntry(head);
  const header = parsePartHeader(entry);
  if (header) {
    return {
      kind: "part",
      part: {
        key: formatPartFileName(header.exportId, header.partNumber, false),
        name: file.name,
        file,
        exportId: header.exportId,
        partNumber: header.partNumber,
        encrypted: false,
        bytes: file.size,
        identifiedBy: "header",
        createdAt: typeof header.createdAt === "string" ? header.createdAt : null,
        ageHeaderBase64: null,
      },
    };
  }

  if (entry) {
    // A zip without a part header: a part from before schema 7, known by
    // its name, or the zip of parts the old "Download all" built.
    const byName = parsePartFileName(file.name);
    if (byName && !byName.encrypted) {
      return {
        kind: "part",
        part: {
          key: formatPartFileName(byName.exportId, byName.partNumber, false),
          name: file.name,
          file,
          exportId: byName.exportId,
          partNumber: byName.partNumber,
          encrypted: false,
          bytes: file.size,
          identifiedBy: "name",
          createdAt: null,
          ageHeaderBase64: null,
        },
      };
    }
    if (parsePartFileName(entry.name)) return reject(file.name, "zipOfParts");
  }
  return reject(file.name, "notBackup");
}

/** Reads a whole drop, a few files at once. */
export async function readDrop(files: readonly File[]): Promise<{
  parts: DroppedPart[];
  manifest: DroppedManifest | null;
  rejected: RejectedFile[];
}> {
  const results: ReadResult[] = [];
  for (const result of await Promise.all(files.map((file) => readDroppedFile(file)))) {
    if (result.kind !== "bundle") {
      results.push(result);
      continue;
    }
    // The single file's entries, read as if dropped one by one, one at a time so a
    // backup of many parts never has every part's head in memory at once; one more
    // archive inside is not ours.
    for (const file of result.files) {
      const inner = await readDroppedFile(file);
      results.push(inner.kind === "bundle" ? reject(inner.name, "notBackup") : inner);
    }
    // A file cut short: the whole entries go on, and what is missing is named.
    if (result.missing) results.push(reject(`${result.missing} (in ${result.name})`, "cutShort"));
  }
  const parts: DroppedPart[] = [];
  const rejected: RejectedFile[] = [];
  let manifest: DroppedManifest | null = null;
  for (const result of results) {
    if (result.kind === "part") parts.push(result.part);
    else if (result.kind === "manifest") {
      if (manifest) rejected.push({ name: result.manifest.name, reason: "duplicate" });
      else manifest = result.manifest;
    } else if (result.kind === "rejected") rejected.push(result.file);
  }
  return { parts, manifest, rejected };
}
