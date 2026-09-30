// Where the parts of an import land, and how each is counted in.
//
// Parts arrive by upload (the chunked upload in `gateway/easy-http/handler.ts`)
// or by a move (lane 6's `publish`), and both hand the finished file to
// `stageReceivedPart`. A part is identified by what it says about itself, not
// by its file name: its stored `part.json` names the export and the part
// number, so a renamed download still counts. An encrypted part cannot be read
// until unlock, so it is identified by its name (parsed tolerantly), and its
// header is checked when the archive is opened after unlock.
//
// The first part fixes the import's export id; a part from any other backup is
// refused. The master manifest lives in the last part, which the Restore tab
// uploads first, so the part count and summary are known before gigabytes
// move. When the prepared-set manifest is dropped too, every part's SHA-256 is
// checked against it.
//
// Parts are renamed into the staging directory, never copied: an upload writes
// its chunks straight into `.incoming/` beside them, on the same filesystem.
// Per-part state (bytes, checksum, received / verified / consumed) is kept in
// `.staging.json` beside the parts.

import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { writeFile, rename as renameAsync } from "node:fs/promises";
import { join } from "node:path";
import { orchestrationDataDir as dataDir } from "../easy-db/orchestration-store.js";
import { sampleDiskMounts } from "../infra/resource-disk.js";
import { reserveStorage, type StorageAdmissionResult } from "../infra/storage-admission.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { writeAudit } from "./audit.js";
import {
  formatPartFileName,
  formatPreparedSetManifestFileName,
  parsePartFileName,
  type ImportPartStatus,
} from "./full-contracts.js";
import {
  indexZipEntries,
  isAgeFile,
  openStagedPartZip,
  readPartIdentity,
  MAX_MANIFEST_BYTES,
} from "./import-archive.js";
import type { ManifestPart, MasterManifest } from "./manifest.js";
import { sha256File } from "./prepared-set.js";
import { createImport, getImport, updateImportStatus, type ImportRecord } from "./registry.js";

export function importStagingDir(importId: string): string {
  const dir = join(dataDir(), "backups", "imports", importId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Where an upload's chunks are written, inside the staging directory so the finished part is renamed into place. */
export function incomingPartPath(importId: string, uploadId: string): string {
  const dir = join(importStagingDir(importId), ".incoming");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${uploadId}.part`);
}

/** Create a new import record; caller uploads parts via HTTP after this. */
export function createImportRecord(actor: string): ImportRecord {
  const id = randomUUID().replace(/-/g, "").slice(0, 22);
  importStagingDir(id); // ensure dir exists
  const rec = createImport(id, actor);
  writeAudit(actor, "import.upload", id, {});
  return rec;
}

/** Delete an import's staging directory: its parts, uploads in progress and extracted files. */
export function discardImportStaging(importId: string): void {
  rmSync(join(dataDir(), "backups", "imports", importId), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Space
// ---------------------------------------------------------------------------

/**
 * Hold `bytes` on the staging filesystem under the runtime's storage policy
 * (`infra/storage-admission.ts`): what replaces the old 1 GB per-file cap for a
 * backup part. The caller releases the reservation when the part is in.
 */
export async function admitStagingBytes(importId: string, bytes: number): Promise<StorageAdmissionResult> {
  return await reserveStorage({
    demands: [{ path: importStagingDir(importId), peakBytes: bytes, label: "the backup staging area" }],
  });
}

function importsRootDir(): string {
  const dir = join(dataDir(), "backups", "imports");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Free bytes where imports are staged, null when it cannot be measured. */
export async function stagingFreeBytes(): Promise<number | null> {
  const [sample] = await sampleDiskMounts([{ path: importsRootDir(), label: "imports" }]);
  return sample ? sample.freeBytes : null;
}

/**
 * Whether a restore of `bytes` would fit before one is even created: the same
 * policy as each part's admission, asked once for the whole and released at
 * once (each part then holds its own reservation while it uploads).
 */
export async function checkImportFits(bytes: number): Promise<{ ok: true } | { ok: false; detail: string }> {
  const admitted = await reserveStorage({
    demands: [{ path: importsRootDir(), peakBytes: bytes, label: "the backup staging area" }],
  });
  if (!admitted.ok) {
    return { ok: false, detail: admitted.detail };
  }
  admitted.reservation.release();
  return { ok: true };
}

// ---------------------------------------------------------------------------
// The staging index
// ---------------------------------------------------------------------------

type StagedPartState = "received" | "verified" | "consumed";

interface StagedPartRecord {
  partNumber: number;
  filename: string;
  bytes: number;
  sha256: string;
  encrypted: boolean;
  state: StagedPartState;
}

interface IncomingUpload {
  uploadId: string;
  nameHint: string;
  bytes: number;
}

interface StagingIndex {
  v: 1;
  exportId: string | null;
  partCount: number | null;
  parts: Record<string, StagedPartRecord>;
  /** Each part's size and SHA-256 from the prepared-set manifest, once dropped. */
  expected: Record<string, { bytes: number; sha256: string }> | null;
  incoming: Record<string, IncomingUpload>;
}

const STAGING_INDEX_FILE = ".staging.json";

function readIndex(stagingDir: string): StagingIndex {
  try {
    const parsed = JSON.parse(readFileSync(join(stagingDir, STAGING_INDEX_FILE), "utf-8")) as StagingIndex;
    if (parsed && parsed.v === 1) {
      return { ...parsed, incoming: parsed.incoming ?? {} };
    }
  } catch {
    // absent or unreadable: start again from what is on disk
  }
  return { v: 1, exportId: null, partCount: null, parts: {}, expected: null, incoming: {} };
}

async function writeIndex(stagingDir: string, index: StagingIndex): Promise<void> {
  const target = join(stagingDir, STAGING_INDEX_FILE);
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, JSON.stringify(index), "utf-8");
  await renameAsync(temporary, target);
}

/** One staging change at a time per import: parts completing together must not lose each other's record. */
async function withImportLock<T>(importId: string, work: () => Promise<T>): Promise<T> {
  const locks = resolveGlobalMap<string, Promise<void>>(Symbol.for("easy.backup.import-staging.locks"));
  const previous = locks.get(importId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  locks.set(importId, current);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (locks.get(importId) === current) {
      locks.delete(importId);
    }
  }
}

/** Parts in the staging root, by their canonical names. */
function stagedPartFiles(stagingDir: string): Array<{ partNumber: number; filename: string; encrypted: boolean }> {
  let names: string[];
  try {
    names = readdirSync(stagingDir);
  } catch {
    return [];
  }
  const out: Array<{ partNumber: number; filename: string; encrypted: boolean }> = [];
  for (const name of names) {
    const parsed = parsePartFileName(name);
    if (parsed && name === formatPartFileName(parsed.exportId, parsed.partNumber, parsed.encrypted)) {
      out.push({ partNumber: parsed.partNumber, filename: name, encrypted: parsed.encrypted });
    }
  }
  return out.toSorted((a, b) => a.partNumber - b.partNumber);
}

/** Count the distinct parts physically present in a staging dir. */
export function countStagedParts(stagingDir: string): number {
  return new Set(stagedPartFiles(stagingDir).map((part) => part.partNumber)).size;
}

/** The staged parts to open, in order. */
export function listStagedPartPaths(importId: string): Array<{ partNumber: number; path: string }> {
  const stagingDir = importStagingDir(importId);
  return stagedPartFiles(stagingDir).map((part) => ({
    partNumber: part.partNumber,
    path: join(stagingDir, part.filename),
  }));
}

// ---------------------------------------------------------------------------
// Uploads in progress
// ---------------------------------------------------------------------------

/** Record an upload that has started, so the Restore tab can show it receiving. */
export async function noteIncomingUpload(
  importId: string,
  uploadId: string,
  nameHint: string,
  bytes: number,
): Promise<void> {
  await withImportLock(importId, async () => {
    const stagingDir = importStagingDir(importId);
    const index = readIndex(stagingDir);
    index.incoming[uploadId] = { uploadId, nameHint, bytes };
    await writeIndex(stagingDir, index);
  });
}

/** Forget an upload (finished, cancelled or stale) and delete its partial file. */
export async function forgetIncomingUpload(importId: string, uploadId: string): Promise<void> {
  await withImportLock(importId, async () => {
    // Never recreate a staging directory a cancel already deleted.
    const stagingDir = join(dataDir(), "backups", "imports", importId);
    if (!existsSync(stagingDir)) {
      return;
    }
    rmSync(join(stagingDir, ".incoming", `${uploadId}.part`), { force: true });
    const index = readIndex(stagingDir);
    if (index.incoming[uploadId]) {
      delete index.incoming[uploadId];
      await writeIndex(stagingDir, index);
    }
  });
}

// ---------------------------------------------------------------------------
// Counting a part in
// ---------------------------------------------------------------------------

/** Why a received file was not staged. */
export type StageRefusalCode = "not_a_backup_part" | "foreign_part" | "integrity" | "import_closed";

export type StageResult =
  | { ok: true; kind: "part"; partNumber: number; filename: string; complete: boolean }
  | { ok: true; kind: "manifest"; filename: string; complete: boolean }
  | { ok: false; code: StageRefusalCode; message: string; detail?: Record<string, unknown> };

type Identified =
  | { kind: "part"; exportId: string; partNumber: number; encrypted: boolean; manifest: MasterManifest | null }
  | { kind: "manifest"; exportId: string; manifest: MasterManifest & { parts: ManifestPart[] } }
  | { kind: "sealedManifest"; exportId: string }
  | { kind: "unknown" };

/** An encrypted prepared-set manifest's name, a browser's duplicate marker allowed before either extension. */
const SEALED_MANIFEST_NAME_RE =
  /^export-([0-9a-z]{1,64})\.master-manifest(?:\s*\(\d+\)|-\d+)?\.json(?:\s*\(\d+\)|-\d+)?\.age$/i;

/** What a received file is, from its own contents first and its name only when it cannot say. */
async function identify(path: string, nameHint: string, importId: string): Promise<Identified> {
  const byName = parsePartFileName(nameHint);
  if (await isAgeFile(path)) {
    if (byName?.encrypted) {
      return {
        kind: "part",
        exportId: byName.exportId,
        partNumber: byName.partNumber,
        encrypted: true,
        manifest: null,
      };
    }
    const sealed = SEALED_MANIFEST_NAME_RE.exec(nameHint.trim());
    return sealed ? { kind: "sealedManifest", exportId: sealed[1] } : { kind: "unknown" };
  }
  let zip: Awaited<ReturnType<typeof openStagedPartZip>> | null = null;
  try {
    zip = await openStagedPartZip(path, importId);
  } catch {
    zip = null;
  }
  if (zip) {
    try {
      const entries = await indexZipEntries(zip);
      const { header, manifest } = await readPartIdentity(zip, entries);
      if (header) {
        return { kind: "part", exportId: header.exportId, partNumber: header.partNumber, encrypted: false, manifest };
      }
      // An archive from before `part.json`: its name, or its manifest when it is the last part.
      if (byName && !byName.encrypted) {
        return { kind: "part", exportId: byName.exportId, partNumber: byName.partNumber, encrypted: false, manifest };
      }
      if (manifest && typeof manifest.partCount === "number") {
        return {
          kind: "part",
          exportId: manifest.exportId,
          partNumber: manifest.partCount,
          encrypted: false,
          manifest,
        };
      }
      return { kind: "unknown" };
    } finally {
      zip.close();
    }
  }
  // The prepared-set manifest: small JSON naming the export and every part.
  if (statSync(path).size <= MAX_MANIFEST_BYTES) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<MasterManifest>;
      if (
        parsed &&
        typeof parsed.exportId === "string" &&
        /^[0-9a-z]{1,64}$/i.test(parsed.exportId) &&
        Array.isArray(parsed.entities) &&
        Array.isArray(parsed.parts) &&
        parsed.parts.length > 0
      ) {
        return {
          kind: "manifest",
          exportId: parsed.exportId,
          manifest: parsed as MasterManifest & { parts: ManifestPart[] },
        };
      }
    } catch {
      // not JSON
    }
  }
  return { kind: "unknown" };
}

function moveInto(from: string, to: string): void {
  if (from === to) {
    return;
  }
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
      throw err;
    }
    // A move's temporary file on another filesystem: copy once, then drop it.
    copyFileSync(from, to);
    rmSync(from, { force: true });
  }
}

function expectedFromManifest(manifest: { parts: ManifestPart[] }): StagingIndex["expected"] {
  const expected: NonNullable<StagingIndex["expected"]> = {};
  for (const part of manifest.parts) {
    if (Number.isInteger(part.partNumber) && typeof part.sha256 === "string" && typeof part.bytes === "number") {
      expected[String(part.partNumber)] = { bytes: part.bytes, sha256: part.sha256 };
    }
  }
  return expected;
}

/**
 * Count a finished file into an import: identify it, refuse one from another
 * backup, move it into the staging directory under its canonical name, record
 * its size and checksum, learn the part count from the manifest, and promote
 * the import to `staged` once every part is in. Idempotent per part: dropping
 * the same part again replaces it. The received file is gone afterwards either
 * way (staged, or deleted on refusal).
 */
export async function stageReceivedPart(
  importId: string,
  receivedPath: string,
  nameHint: string,
): Promise<StageResult> {
  return await withImportLock(importId, async () => {
    const rec = getImport(importId);
    if (!rec) {
      rmSync(receivedPath, { force: true });
      throw new Error(`import not found: ${importId}`);
    }
    if (rec.status !== "uploading" && rec.status !== "staged") {
      rmSync(receivedPath, { force: true });
      return {
        ok: false,
        code: "import_closed",
        message: `this restore is ${rec.status}; start a new one to add files`,
      };
    }
    const stagingDir = importStagingDir(importId);
    const index = readIndex(stagingDir);
    const found = await identify(receivedPath, nameHint, importId);
    if (found.kind === "unknown") {
      rmSync(receivedPath, { force: true });
      return {
        ok: false,
        code: "not_a_backup_part",
        message: "this file is not a part of an Easy backup",
      };
    }
    const expectedExportId = index.exportId ?? rec.exportId;
    if (expectedExportId && found.exportId !== expectedExportId) {
      rmSync(receivedPath, { force: true });
      return {
        ok: false,
        code: "foreign_part",
        message: "this file belongs to a different backup than the parts already added",
        detail: { expectedExportId, foundExportId: found.exportId },
      };
    }
    index.exportId = found.exportId;

    if (found.kind === "sealedManifest") {
      // Kept beside the parts; it cannot be read before unlock, so it checks nothing yet.
      const filename = formatPreparedSetManifestFileName(found.exportId, true);
      moveInto(receivedPath, join(stagingDir, filename));
      const complete = await settle(importId, rec, index, stagingDir);
      return { ok: true, kind: "manifest", filename, complete };
    }

    if (found.kind === "manifest") {
      const expected = expectedFromManifest(found.manifest);
      const mismatched = Object.values(index.parts)
        .filter((part) => part.state !== "consumed")
        .filter((part) => {
          const want = expected?.[String(part.partNumber)];
          return want && (want.sha256 !== part.sha256 || want.bytes !== part.bytes);
        })
        .map((part) => part.partNumber);
      if (mismatched.length > 0) {
        rmSync(receivedPath, { force: true });
        return {
          ok: false,
          code: "integrity",
          message: "some parts do not match this backup's manifest; drop them again",
          detail: { partNumbers: mismatched },
        };
      }
      const filename = formatPreparedSetManifestFileName(found.exportId, false);
      moveInto(receivedPath, join(stagingDir, filename));
      index.expected = expected;
      index.partCount = found.manifest.partCount ?? found.manifest.parts.length;
      for (const part of Object.values(index.parts)) {
        if (part.state === "received" && expected?.[String(part.partNumber)]) {
          part.state = "verified";
        }
      }
      const complete = await settle(importId, rec, index, stagingDir);
      return { ok: true, kind: "manifest", filename, complete };
    }

    const filename = formatPartFileName(found.exportId, found.partNumber, found.encrypted);
    const dest = join(stagingDir, filename);
    const bytes = statSync(receivedPath).size;
    const sha256 = await sha256File(receivedPath);
    const want = index.expected?.[String(found.partNumber)];
    if (want && (want.sha256 !== sha256 || want.bytes !== bytes)) {
      rmSync(receivedPath, { force: true });
      return {
        ok: false,
        code: "integrity",
        message: `part ${found.partNumber} does not match this backup's manifest; download it again`,
        detail: { partNumber: found.partNumber },
      };
    }
    // One file per part number: a re-drop under the other spelling replaces it.
    rmSync(join(stagingDir, formatPartFileName(found.exportId, found.partNumber, !found.encrypted)), { force: true });
    moveInto(receivedPath, dest);
    index.parts[String(found.partNumber)] = {
      partNumber: found.partNumber,
      filename,
      bytes,
      sha256,
      encrypted: found.encrypted,
      state: want ? "verified" : "received",
    };
    if (found.manifest) {
      // The last part: keep its manifest beside the parts, so the summary is
      // readable before the other parts arrive.
      await writeFile(join(stagingDir, "manifest.json"), JSON.stringify(found.manifest), "utf-8");
      index.partCount = found.manifest.partCount;
    }
    const complete = await settle(importId, rec, index, stagingDir);
    return { ok: true, kind: "part", partNumber: found.partNumber, filename, complete };
  });
}

/** Write the index and bring the import record in line with it; true once every part is in. */
async function settle(importId: string, rec: ImportRecord, index: StagingIndex, stagingDir: string): Promise<boolean> {
  await writeIndex(stagingDir, index);
  const partsReceived = countStagedParts(stagingDir);
  const partCount = index.partCount ?? rec.partCount;
  const complete = partCount != null && partsReceived >= partCount;
  const promote = rec.status === "uploading" && complete;
  updateImportStatus(importId, promote ? "staged" : rec.status, {
    partsReceived,
    partCount: partCount ?? undefined,
    exportId: index.exportId ?? undefined,
  });
  if (promote) {
    writeAudit(rec.createdBy, "import.staged", importId, { exportId: index.exportId, partCount });
  }
  return complete;
}

/**
 * Called after a part has been placed in (or next to) the staging directory
 * by the caller: counts it in through `stageReceivedPart`, and throws when it
 * is refused. Kept for callers that stage a file themselves.
 */
export async function onPartUploaded(importId: string, partPath: string, partFilename: string): Promise<void> {
  const result = await stageReceivedPart(importId, partPath, partFilename);
  if (!result.ok) {
    throw new Error(result.message);
  }
}

/**
 * Re-read what is staged after an unlock: encrypted parts can now be opened,
 * so the last part's manifest gives the part count. Parts whose header names
 * another backup or another number are refused at preview (`StagedArchive.open`).
 */
export async function refreshStagedImport(importId: string): Promise<void> {
  await withImportLock(importId, async () => {
    const rec = getImport(importId);
    if (!rec) {
      throw new Error(`import not found: ${importId}`);
    }
    const stagingDir = importStagingDir(importId);
    const index = readIndex(stagingDir);
    if (index.partCount == null) {
      for (const { path } of listStagedPartPaths(importId).toReversed()) {
        const zip = await openStagedPartZip(path, importId);
        try {
          const { manifest } = await readPartIdentity(zip, await indexZipEntries(zip));
          if (manifest) {
            await writeFile(join(stagingDir, "manifest.json"), JSON.stringify(manifest), "utf-8");
            index.partCount = manifest.partCount;
            break;
          }
        } finally {
          zip.close();
        }
      }
    }
    await settle(importId, rec, index, stagingDir);
  });
}

/** Delete parts whose every entry has been applied or staged, and record them consumed. */
export async function markPartsConsumed(importId: string, partNumbers: number[]): Promise<void> {
  if (partNumbers.length === 0) {
    return;
  }
  await withImportLock(importId, async () => {
    const stagingDir = importStagingDir(importId);
    const index = readIndex(stagingDir);
    const staged = stagedPartFiles(stagingDir);
    for (const partNumber of partNumbers) {
      for (const file of staged.filter((part) => part.partNumber === partNumber)) {
        rmSync(join(stagingDir, file.filename), { force: true });
      }
      const record = index.parts[String(partNumber)];
      if (record) {
        record.state = "consumed";
      }
    }
    await writeIndex(stagingDir, index);
  });
}

/**
 * Every part of an import as the Restore tab shows it: staged parts with their
 * state, uploads in progress with the bytes so far, and the numbers still
 * missing once the part count is known.
 */
export function listImportParts(importId: string): ImportPartStatus[] {
  const stagingDir = join(dataDir(), "backups", "imports", importId);
  if (!existsSync(stagingDir)) {
    return [];
  }
  const index = readIndex(stagingDir);
  const byNumber = new Map<number, ImportPartStatus>();
  for (const part of Object.values(index.parts)) {
    byNumber.set(part.partNumber, {
      partNumber: part.partNumber,
      bytesDone: part.bytes,
      bytes: part.bytes,
      state: part.state,
    });
  }
  for (const upload of Object.values(index.incoming)) {
    const parsed = parsePartFileName(upload.nameHint);
    if (!parsed || byNumber.has(parsed.partNumber)) {
      continue;
    }
    let bytesDone = 0;
    try {
      bytesDone = statSync(join(stagingDir, ".incoming", `${upload.uploadId}.part`)).size;
    } catch {
      bytesDone = 0;
    }
    byNumber.set(parsed.partNumber, {
      partNumber: parsed.partNumber,
      bytesDone,
      bytes: upload.bytes,
      state: "receiving",
    });
  }
  if (index.partCount != null) {
    for (let partNumber = 1; partNumber <= index.partCount; partNumber++) {
      if (!byNumber.has(partNumber)) {
        const want = index.expected?.[String(partNumber)];
        byNumber.set(partNumber, { partNumber, bytesDone: 0, bytes: want?.bytes ?? null, state: "waiting" });
      }
    }
  }
  return [...byNumber.values()].toSorted((a, b) => a.partNumber - b.partNumber);
}
