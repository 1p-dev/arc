// Where the parts of an import land, and how each is counted in.
//
// Parts arrive by upload (the chunked upload in `gateway/player-one-http/handler.ts`)
// or by a move (lane 6's `publish`), and both hand the finished file to
// `stageReceivedPart`. A part is identified by what it says about itself, not
// by its file name: its stored `part.json` names the export and the part
// number, so a renamed download still counts. An encrypted part that arrives
// after its import is unlocked is read the same way, through the passphrase
// the import holds. One that arrives before cannot be read yet, so it is
// identified by its name (parsed tolerantly), read when the import is unlocked
// (`refreshStagedImport`), and its header is checked when the archive is
// opened for the preview. Either way round, the last part's manifest gives the
// part count, and the import becomes staged once every part is in.
//
// The first part fixes the import's export id and whether it is encrypted (a
// pull knows both from the listing, before any part); a part from any other
// backup, or of the other kind, is refused, and an encrypted import takes no
// plaintext manifest beside its parts. The master manifest lives in the last
// part, which the Restore tab uploads first, so the part count and summary are
// known before gigabytes move. When the prepared-set manifest is dropped too,
// every part's SHA-256 is checked against it. A backup declares at most
// `MAX_BACKUP_PARTS` parts.
//
// Parts are renamed into the staging directory, never copied: an upload writes
// its chunks straight into `.incoming/` beside them, on the same filesystem,
// and so does a pull (`pullPartialsDir`, `import-staging-dir.ts`). Per-part
// state (bytes, checksum, received / verified / consumed) is kept in
// `.staging.json` beside the parts. What a preview or an apply reads out of
// the parts goes into `extracted/` (`importExtractDir`), never beside the
// parts and the index.

import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { writeFile, rename as renameAsync, rm } from "node:fs/promises";
import { join } from "node:path";
import { sampleDiskMounts } from "../infra/resource-disk.js";
import { reserveStorage, type StorageAdmissionResult } from "../infra/storage-admission.js";
import { getTaggedLogger } from "../logging/tagged-log.js";
import { orchestrationDataDir as dataDir } from "../player-one-db/orchestration-store.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { writeAudit } from "./audit.js";
import {
  BACKUP_SCHEMA_VERSION_V7,
  formatPartFileName,
  formatPreparedSetManifestFileName,
  parsePartFileName,
  type ImportPartStatus,
} from "./full-contracts.js";
import {
  EXTRACTED_DIRNAME,
  indexZipEntries,
  isAgeFile,
  openStagedPartZip,
  readPartIdentity,
  MAX_BACKUP_PARTS,
  MAX_MANIFEST_BYTES,
} from "./import-archive.js";
import { IMPORT_ID_RE, importStagingPath as stagingPath } from "./import-staging-dir.js";
import { emitImportEvent } from "./job-events.js";
import { isMasterManifest, type ManifestPart, type MasterManifest } from "./manifest.js";
import { sha256File } from "./prepared-set.js";
import {
  createImport,
  getImport,
  markImportStagingCleared,
  updateImportStatus,
  type ImportRecord,
} from "./registry.js";
import { patchRestoreState } from "./restore-state.js";

export { IMPORT_ID_RE, pullPartialsDir } from "./import-staging-dir.js";

/** An upload id as it names a file in `.incoming/`: never a path. */
const INCOMING_UPLOAD_ID_RE = /^[0-9a-z][0-9a-z._-]{0,127}$/i;

export function importStagingDir(importId: string): string {
  const dir = stagingPath(importId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Where an upload's chunks are written, inside the staging directory so the
 * finished part is renamed into place, without creating anything. Always
 * computed from the two ids, never read back from anywhere.
 */
export function incomingPartPathFor(importId: string, uploadId: string): string {
  if (!INCOMING_UPLOAD_ID_RE.test(uploadId)) {
    throw new Error("invalid upload id");
  }
  return join(stagingPath(importId), ".incoming", `${uploadId}.part`);
}

/** Where an upload's chunks are written, its directory created. */
export function incomingPartPath(importId: string, uploadId: string): string {
  const path = incomingPartPathFor(importId, uploadId);
  mkdirSync(join(importStagingDir(importId), ".incoming"), { recursive: true });
  return path;
}

/** Where a preview and an apply extract the entries they read from the parts. Created on first use. */
export function importExtractDir(importId: string): string {
  const dir = join(importStagingDir(importId), EXTRACTED_DIRNAME);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Create a new import record; caller uploads parts via HTTP after this. A pull
 * passes what its listing says (`source`): the export id and whether the parts
 * are encrypted are then fixed before the first part arrives.
 */
export function createImportRecord(
  actor: string,
  source?: { exportId: string; encrypted: boolean },
  options: { startedBySessionKey?: string | null } = {},
): ImportRecord {
  const id = randomUUID().replace(/-/g, "").slice(0, 22);
  const dir = importStagingDir(id);
  if (source) {
    const index = readIndex(dir);
    index.exportId = source.exportId;
    index.encrypted = source.encrypted;
    writeIndexSync(dir, index);
  }
  const rec = createImport(id, actor, options);
  writeAudit(actor, "import.upload", id, {});
  return rec;
}

/** Delete an import's staging directory (its parts, uploads in progress and extracted files) and give back its uploads' space. */
export function discardImportStaging(importId: string): void {
  releaseImportUploadSpace(importId);
  rmSync(stagingPath(importId), { recursive: true, force: true });
}

/**
 * Deletes the staging of an import that is applied, keeps its record, and
 * marks it cleared (`markImportStagingCleared`): nothing reads the staging
 * again (its parts were consumed as they were read, and a full restore's own
 * files wait under `.restore/`, not here). Deleted without blocking the event
 * loop: an older import's extracted entries can run to gigabytes. A failed or
 * needs_attention import keeps its staging, for the look the operator may
 * take. False when the import is not applied.
 */
export async function discardAppliedImportStaging(importId: string): Promise<boolean> {
  if (getImport(importId)?.status !== "applied") {
    return false;
  }
  releaseImportUploadSpace(importId);
  await rm(stagingPath(importId), { recursive: true, force: true });
  markImportStagingCleared(importId);
  return true;
}

/**
 * `discardAppliedImportStaging` where the restore is already in place: a
 * delete that fails is a line in the log, and the applied-staging sweep tries
 * again, since the import is not marked cleared.
 */
export async function discardStagingOfApplied(importId: string): Promise<void> {
  try {
    await discardAppliedImportStaging(importId);
  } catch (error) {
    getTaggedLogger("backup-import").warn(
      { evt: "applied-staging-discard-failed", importId, error: String(error) },
      "could not delete an applied import's staging; the applied-staging sweep tries again",
    );
  }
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

// ---------------------------------------------------------------------------
// Space held by uploads in progress
// ---------------------------------------------------------------------------

/** An upload's reserved space goes back after this long with no chunk; its next chunk is admitted again. */
export const UPLOAD_SPACE_IDLE_MS = 10 * 60 * 1000;

interface UploadSpaceHold {
  importId: string;
  release: () => void;
  timer: ReturnType<typeof setTimeout>;
}

function uploadHolds(): Map<string, UploadSpaceHold> {
  return resolveGlobalMap<string, UploadSpaceHold>(Symbol.for("player-one.backup.import-staging.upload-holds"));
}

function idleTimer(uploadId: string): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => releaseUploadSpace(uploadId), UPLOAD_SPACE_IDLE_MS);
  timer.unref?.();
  return timer;
}

/**
 * Hold an upload's admitted space (`admitStagingBytes`) until the part is in,
 * the upload or its import is cancelled, or no chunk comes for
 * `UPLOAD_SPACE_IDLE_MS`. Replaces any hold the upload had.
 */
export function holdUploadSpace(importId: string, uploadId: string, reservation: { release: () => void }): void {
  releaseUploadSpace(uploadId);
  uploadHolds().set(uploadId, { importId, release: reservation.release, timer: idleTimer(uploadId) });
}

/** A chunk arrived: the hold's idle clock starts again. False when the upload holds nothing (it went idle, or a restart). */
export function touchUploadSpace(uploadId: string): boolean {
  const hold = uploadHolds().get(uploadId);
  if (!hold) {
    return false;
  }
  clearTimeout(hold.timer);
  hold.timer = idleTimer(uploadId);
  return true;
}

/** Give back an upload's held space. Idempotent. */
export function releaseUploadSpace(uploadId: string): void {
  const hold = uploadHolds().get(uploadId);
  if (!hold) {
    return;
  }
  clearTimeout(hold.timer);
  uploadHolds().delete(uploadId);
  hold.release();
}

function releaseImportUploadSpace(importId: string): void {
  for (const [uploadId, hold] of uploadHolds()) {
    if (hold.importId === importId) {
      releaseUploadSpace(uploadId);
    }
  }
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
  /** Whether this import's parts are encrypted: fixed by its first file, or by a pull's listing. Null until then. */
  encrypted?: boolean | null;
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

function writeIndexSync(stagingDir: string, index: StagingIndex): void {
  writeFileSync(join(stagingDir, STAGING_INDEX_FILE), JSON.stringify(index), "utf-8");
}

/** Whether the import's parts are encrypted, as its index has it; null while nothing has fixed it. */
function importEncrypted(index: StagingIndex): boolean | null {
  if (typeof index.encrypted === "boolean") {
    return index.encrypted;
  }
  const first = Object.values(index.parts)[0];
  return first ? first.encrypted : null;
}

async function writeIndex(stagingDir: string, index: StagingIndex): Promise<void> {
  const target = join(stagingDir, STAGING_INDEX_FILE);
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, JSON.stringify(index), "utf-8");
  await renameAsync(temporary, target);
}

/** Keep the backup's master manifest beside the parts, as `manifest.json`: written aside and renamed into place. */
async function writeStagedManifestFile(stagingDir: string, content: string | Buffer): Promise<void> {
  const target = join(stagingDir, "manifest.json");
  const temporary = `${target}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, content, { flag: "wx" });
  await renameAsync(temporary, target);
}

/** The last part's master manifest, as the preview read it from the parts, kept beside them. */
export async function writeStagedManifest(importId: string, content: Buffer): Promise<void> {
  await writeStagedManifestFile(importStagingDir(importId), content);
}

/** Parse a staged manifest file, refusing one larger than a restore reads. */
function readManifestFile(path: string): unknown {
  if (statSync(path).size > MAX_MANIFEST_BYTES) {
    throw new Error("the backup's manifest is larger than a restore reads");
  }
  return JSON.parse(readFileSync(path, "utf-8"));
}

/**
 * The staged master manifest: the prepared-set manifest when it was dropped
 * too (it carries every part's checksum), else `manifest.json` as the staging
 * kept it from the last part. Which one is decided by the import's own record:
 * a plaintext prepared-set manifest is read only for an import whose record
 * says it is not encrypted. An encrypted backup's manifest is only ever the one
 * its last part carried, which unlock authenticated.
 */
export function readMasterManifest(stagingDir: string): MasterManifest | null {
  const plain = importEncrypted(readIndex(stagingDir)) === false;
  const sidecars = plain ? readdirSync(stagingDir).filter((f) => f.endsWith(".master-manifest.json")) : [];
  if (sidecars.length > 0) {
    return readManifestFile(join(stagingDir, sidecars[0])) as MasterManifest;
  }
  const candidate = join(stagingDir, "manifest.json");
  if (existsSync(candidate)) {
    const parsed = readManifestFile(candidate) as MasterManifest;
    if (isMasterManifest(parsed)) {
      return parsed;
    }
  }
  return null;
}

/** One staging change at a time per import: parts completing together must not lose each other's record. */
async function withImportLock<T>(importId: string, work: () => Promise<T>): Promise<T> {
  const locks = resolveGlobalMap<string, Promise<void>>(Symbol.for("player-one.backup.import-staging.locks"));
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

/** Parts in the staging root, by their canonical names, of the import's own kind (encrypted or not) once that is fixed. */
function stagedPartFiles(stagingDir: string): Array<{ partNumber: number; filename: string; encrypted: boolean }> {
  let names: string[];
  try {
    names = readdirSync(stagingDir);
  } catch {
    return [];
  }
  const encrypted = importEncrypted(readIndex(stagingDir));
  const out: Array<{ partNumber: number; filename: string; encrypted: boolean }> = [];
  for (const name of names) {
    const parsed = parsePartFileName(name);
    if (
      parsed &&
      parsed.partNumber <= MAX_BACKUP_PARTS &&
      (encrypted === null || parsed.encrypted === encrypted) &&
      name === formatPartFileName(parsed.exportId, parsed.partNumber, parsed.encrypted)
    ) {
      out.push({ partNumber: parsed.partNumber, filename: name, encrypted: parsed.encrypted });
    }
  }
  return out.toSorted((a, b) => a.partNumber - b.partNumber);
}

/** Whether an import's parts are encrypted, as its staging index has it: false while nothing has said, and for an import with no staging. */
export function isImportEncrypted(importId: string): boolean {
  if (!IMPORT_ID_RE.test(importId)) {
    return false;
  }
  const stagingDir = stagingPath(importId);
  return existsSync(stagingDir) && importEncrypted(readIndex(stagingDir)) === true;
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

/** Forget an upload (finished, cancelled or stale), delete its partial file and give back its space. */
export async function forgetIncomingUpload(importId: string, uploadId: string): Promise<void> {
  releaseUploadSpace(uploadId);
  // Both ids name paths: anything else is nothing this import holds.
  if (!IMPORT_ID_RE.test(importId) || !INCOMING_UPLOAD_ID_RE.test(uploadId)) {
    return;
  }
  await withImportLock(importId, async () => {
    // Never recreate a staging directory a cancel already deleted.
    const stagingDir = stagingPath(importId);
    if (!existsSync(stagingDir)) {
      return;
    }
    rmSync(incomingPartPathFor(importId, uploadId), { force: true });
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

/**
 * What an encrypted part says about itself, read through the passphrase its
 * import holds: its `part.json` and, for the last part, the master manifest.
 * Null while the import is locked, and for a part the held passphrase does not
 * open or whose zip cannot be read: the preview, which opens every part, is
 * what refuses those.
 */
async function readEncryptedPartIdentity(
  path: string,
  importId: string,
): Promise<Awaited<ReturnType<typeof readPartIdentity>> | null> {
  let zip: Awaited<ReturnType<typeof openStagedPartZip>>;
  try {
    zip = await openStagedPartZip(path, importId);
  } catch {
    return null;
  }
  try {
    return await readPartIdentity(zip, await indexZipEntries(zip));
  } catch {
    return null;
  } finally {
    zip.close();
  }
}

/** What a received file is, from its own contents first and its name only when it cannot say. */
async function identify(path: string, nameHint: string, importId: string): Promise<Identified> {
  const byName = parsePartFileName(nameHint);
  if (await isAgeFile(path)) {
    const sealedManifest = SEALED_MANIFEST_NAME_RE.exec(nameHint.trim());
    if (sealedManifest) {
      return { kind: "sealedManifest", exportId: sealedManifest[1] };
    }
    // Unlocked, the part is read like a plain one: by its own header, with
    // the manifest when it is the last part, so the part count is learned
    // whether the passphrase came before the part or after it
    // (`refreshStagedImport`). Locked, its name is all there is.
    const sealed = await readEncryptedPartIdentity(path, importId);
    if (sealed) {
      // Every encrypted part carries `part.json` (`StagedArchive.open`).
      return sealed.header
        ? {
            kind: "part",
            exportId: sealed.header.exportId,
            partNumber: sealed.header.partNumber,
            encrypted: true,
            manifest: sealed.manifest,
          }
        : { kind: "unknown" };
    }
    return byName?.encrypted
      ? { kind: "part", exportId: byName.exportId, partNumber: byName.partNumber, encrypted: true, manifest: null }
      : { kind: "unknown" };
  }
  let zip: Awaited<ReturnType<typeof openStagedPartZip>> | null = null;
  try {
    zip = await openStagedPartZip(path, importId);
  } catch {
    zip = null;
  }
  if (zip) {
    try {
      let identity: Awaited<ReturnType<typeof readPartIdentity>>;
      try {
        identity = await readPartIdentity(zip, await indexZipEntries(zip));
      } catch {
        // A zip listing more entries than a restore reads, or one whose directory cannot be read.
        return { kind: "unknown" };
      }
      const { header, manifest } = identity;
      if (header) {
        return { kind: "part", exportId: header.exportId, partNumber: header.partNumber, encrypted: false, manifest };
      }
      // Every part of a schema 7 backup carries `part.json`.
      if (
        manifest &&
        typeof manifest.schemaVersion === "number" &&
        manifest.schemaVersion >= BACKUP_SCHEMA_VERSION_V7
      ) {
        return { kind: "unknown" };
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

/** A part number a backup can have. */
function isPartNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_BACKUP_PARTS;
}

/** Why a file's numbers are not a backup's: a part number or part count out of range, or more parts listed than a backup has. */
function outOfRange(found: Exclude<Identified, { kind: "unknown" | "sealedManifest" }>): boolean {
  if (found.kind === "manifest") {
    const partCount = found.manifest.partCount ?? found.manifest.parts.length;
    return found.manifest.parts.length > MAX_BACKUP_PARTS || !isPartNumber(partCount);
  }
  const partCount = found.manifest?.partCount;
  return !isPartNumber(found.partNumber) || (partCount !== undefined && !isPartNumber(partCount));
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
        message: "this file is not a part of a Player One backup",
      };
    }
    if (found.kind !== "sealedManifest" && outOfRange(found)) {
      rmSync(receivedPath, { force: true });
      return {
        ok: false,
        code: "not_a_backup_part",
        message: "this file names more parts than a Player One backup has",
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
    // An encrypted backup's parts and manifest are all `age` files, a plain one's none: the first file fixes which.
    const foundEncrypted = found.kind === "sealedManifest" || (found.kind === "part" && found.encrypted);
    const expectedEncrypted = importEncrypted(index);
    if (expectedEncrypted !== null && foundEncrypted !== expectedEncrypted) {
      rmSync(receivedPath, { force: true });
      return {
        ok: false,
        code: "foreign_part",
        message: expectedEncrypted
          ? "this file is not encrypted, and the backup's other files are"
          : "this file is encrypted, and the backup's other files are not",
        detail: { expectedEncrypted, foundEncrypted },
      };
    }
    index.exportId = found.exportId;
    index.encrypted = foundEncrypted;

    if (found.kind === "sealedManifest") {
      // Kept beside the parts and never read: the part count comes from the
      // last part's own manifest, which the same passphrase opens, so an
      // encrypted restore reaches staged with or without this file.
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
      await writeStagedManifestFile(stagingDir, JSON.stringify(found.manifest));
      index.partCount = found.manifest.partCount;
    }
    const complete = await settle(importId, rec, index, stagingDir);
    return { ok: true, kind: "part", partNumber: found.partNumber, filename, complete };
  });
}

/**
 * Write the index and bring the import record in line with it; true once every
 * part is in. The status is read again here, after the awaits: `rec` was read
 * before the part was, and meanwhile the import may have been closed (a pull
 * refused, which fails it, `move/target.ts`). Writing `rec`'s status back
 * reopened such an import as `uploading`, for parts that would never come.
 */
async function settle(importId: string, rec: ImportRecord, index: StagingIndex, stagingDir: string): Promise<boolean> {
  await writeIndex(stagingDir, index);
  const current = getImport(importId) ?? rec;
  const partsReceived = countStagedParts(stagingDir);
  const partCount = index.partCount ?? current.partCount;
  const complete = partCount != null && partsReceived >= partCount;
  const promote = current.status === "uploading" && complete;
  const nextStatus = promote ? "staged" : current.status;
  updateImportStatus(importId, nextStatus, {
    partsReceived,
    partCount: partCount ?? undefined,
    exportId: index.exportId ?? undefined,
  });
  const bytesReceived = Object.values(index.parts).reduce((sum, part) => sum + part.bytes, 0);
  patchRestoreState(importId, {
    bytesReceived,
    ...(promote ? { phase: "checking" as const } : {}),
  });
  emitImportEvent({ kind: "partReceived", importId, partsReceived, partCount: partCount ?? null });
  if (promote) {
    writeAudit(rec.createdBy, "import.staged", importId, { exportId: index.exportId, partCount });
    emitImportEvent({ kind: "phaseChanged", importId, status: "staged", phase: "checking" });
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
 * Re-read what is staged after an unlock: the encrypted parts that arrived
 * while the import was locked can now be opened, so the last part's manifest
 * gives the part count. A part that arrives after the unlock is read as it
 * arrives (`identify`); between the two, the order of the passphrase and the
 * parts does not matter. A part the passphrase does not open is passed over
 * here, and parts whose header names another backup or another number are
 * refused at preview (`StagedArchive.open`).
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
        const manifest = (await readEncryptedPartIdentity(path, importId))?.manifest;
        if (manifest && isPartNumber(manifest.partCount)) {
          await writeStagedManifestFile(stagingDir, JSON.stringify(manifest));
          index.partCount = manifest.partCount;
          break;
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
  if (!IMPORT_ID_RE.test(importId)) {
    return [];
  }
  const stagingDir = stagingPath(importId);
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
      bytesDone = statSync(incomingPartPathFor(importId, upload.uploadId)).size;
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
    for (let partNumber = 1; partNumber <= Math.min(index.partCount, MAX_BACKUP_PARTS); partNumber++) {
      if (!byNumber.has(partNumber)) {
        const want = index.expected?.[String(partNumber)];
        byNumber.set(partNumber, { partNumber, bytesDone: 0, bytes: want?.bytes ?? null, state: "waiting" });
      }
    }
  }
  return [...byNumber.values()].toSorted((a, b) => a.partNumber - b.partNumber);
}
