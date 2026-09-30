// Reads dropped files in the browser, before anything is uploaded, to say what
// each one is: a part of a backup (which backup, which part), the backup's
// manifest, or something else. A part identifies itself whatever it was
// renamed to: its first zip entry is a stored `part.json` (PART_HEADER_ENTRY).
// An encrypted part starts with the `age` header instead, so it is known by
// its name and the `age` magic line. Parts of backups made before schema 7
// have no `part.json` and are known by their name.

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

export type ReadResult =
  | { kind: "part"; part: DroppedPart }
  | { kind: "manifest"; manifest: DroppedManifest }
  | { kind: "rejected"; file: RejectedFile };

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

/** Says what one dropped file is. Never throws: an unreadable file is a rejection. */
export async function readDroppedFile(file: File): Promise<ReadResult> {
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
  const results = await Promise.all(files.map((file) => readDroppedFile(file)));
  const parts: DroppedPart[] = [];
  const rejected: RejectedFile[] = [];
  let manifest: DroppedManifest | null = null;
  for (const result of results) {
    if (result.kind === "part") parts.push(result.part);
    else if (result.kind === "manifest") {
      if (manifest) rejected.push({ name: result.manifest.name, reason: "duplicate" });
      else manifest = result.manifest;
    } else rejected.push(result.file);
  }
  return { parts, manifest, rejected };
}
