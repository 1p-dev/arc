/**
 * The prepared backup and its transport (plan: private-repo/1p/plans/backup-restore/
 * full-export-import.md, "Transport"): whole set or rolling window chosen by
 * free space, parts offered as they are finalised and deleted once delivered,
 * resumable downloads by `Range`, parts identified by their own `part.json`
 * whatever they were renamed to, foreign and tampered parts refused, and a
 * restore that reads the parts in place and deletes each once consumed.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import archiver from "archiver";
import { Parser as TarParser } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplyContext } from "./apply-types.js";
import type { ManifestEntity } from "./manifest.js";

// host_site mounts share the /__files__ namespace and are asked first; none
// exists here, so the handler falls through to the served file.
vi.mock("../agents/tools/host-site.js", () => ({
  tryServeMountedSite: async () => false,
  tryServeMountedSitePost: async () => false,
}));

// A stand-in `skill` applier that records what the staging directory holds
// when it runs: the apply must have extracted this entity's files, and only
// its own.
// Runs once, just before a part's checksum is taken: between the import being read and its count.
const beforeHash = vi.hoisted(() => ({ once: null as null | (() => void) }));
vi.mock("./prepared-set.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./prepared-set.js")>();
  return {
    ...actual,
    sha256File: async (file: string) => {
      const hook = beforeHash.once;
      beforeHash.once = null;
      hook?.();
      return await actual.sha256File(file);
    },
  };
});

const skillApply = vi.hoisted(() => ({
  seen: [] as Array<{ id: string; check: Record<string, boolean>; archive: boolean }>,
  probe: null as null | ((entity: ManifestEntity, ctx: ApplyContext) => Record<string, boolean>),
}));
vi.mock("./apply.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./apply.js")>();
  const applier = {
    type: "skill" as const,
    exists: () => false,
    async apply(entity: ManifestEntity, ctx: ApplyContext): Promise<boolean> {
      skillApply.seen.push({
        id: entity.id,
        check: skillApply.probe ? skillApply.probe(entity, ctx) : {},
        archive: ctx.archive !== undefined,
      });
      return true;
    },
  };
  return {
    ...actual,
    hasApplier: (type: string) => type === "skill" || actual.hasApplier(type as never),
    getApplier: (type: string) => (type === "skill" ? applier : actual.getApplier(type as never)),
  };
});

const { compositeReadsOpenForTests, createServeFileTool, getServedFile, serveFileHttpHandler, serveFilePath } =
  await import("../agents/tools/serve-file.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../player-one-db/orchestration-store.js");
const { resetStorageAdmissionForTests } = await import("../infra/storage-admission.js");
const { formatPartFileName, formatPreparedSetManifestFileName, PART_HEADER_ENTRY } =
  await import("./full-contracts.js");
const {
  EXTRACTED_DIRNAME,
  MAX_BACKUP_PARTS,
  MAX_ARCHIVE_ENTRIES,
  MAX_IN_MEMORY_ENTRY_BYTES,
  MAX_MANIFEST_BYTES,
  StagedArchive,
  indexZipEntries,
  openStagedPartZip,
  setArchiveEntryLimitForTests,
  setEncryptedPartOpener,
  PartLockedError,
} = await import("./import-archive.js");
const { registerBackupGatewayMethods } = await import("./gateway.js");
const { applyImport, previewImport } = await import("./import-run.js");
const staging = await import("./import-staging.js");
const { readMasterManifest } = staging;
const unlock = await import("./import-unlock.js");
const { BackupPassphrase, createAgeEncryptStream, passphrasePartEncryption, readAgeHeaderBase64 } =
  await import("./part-encryption.js");
const { FolderFileCounts, tooManyFilesMessage } = await import("./entry-limit.js");
const prepared = await import("./prepared-set.js");
const registry = await import("./registry.js");
const { ZipPartWriter } = await import("./zip-stream.js");

const GiB = 1024 * 1024 * 1024;
let tmp: string;

function resetServeFileState(): void {
  const g = globalThis as Record<string, unknown>;
  delete g.__serveFileStore;
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backup-transport-")));
  setOrchestrationDbPathForTests(path.join(tmp, "data", "orchestration.db"));
  prepared.setPreparedSetDeliveryGraceForTests(0);
  resetServeFileState();
  skillApply.seen = [];
  skillApply.probe = null;
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  prepared.setPreparedSetDeliveryGraceForTests(null);
  setEncryptedPartOpener(null);
  setArchiveEntryLimitForTests(null);
  vi.useRealTimers();
  resetStorageAdmissionForTests();
  resetServeFileState();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const FLAGS = { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false };

function seedExport(id: string): void {
  registry.createExport({ id, createdBy: "operator", selection: {}, scope: { kind: "global" }, flags: FLAGS });
}

/** GET or HEAD through the real `/__files__` handler; status, headers and body. */
async function fetchServed(
  url: string,
  headers: Record<string, string> = {},
  method = "GET",
): Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }> {
  const res = new PassThrough() as PassThrough & {
    writeHead: (status: number, headers?: Record<string, unknown>) => void;
    statusCode: number;
    sentHeaders: Record<string, unknown>;
  };
  res.statusCode = 0;
  res.sentHeaders = {};
  res.writeHead = (status: number, sent?: Record<string, unknown>) => {
    res.statusCode = status;
    res.sentHeaders = sent ?? {};
  };
  const chunks: Buffer[] = [];
  res.on("data", (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise<void>((resolve) => res.on("finish", () => resolve()));
  await serveFileHttpHandler({ method, url, headers }, res);
  await ended;
  return { status: res.statusCode, headers: res.sentHeaders, body: Buffer.concat(chunks) };
}

/** A schema 1 master manifest: the simplest archive the importer reads, with `skill` entities. */
function masterManifest(exportId: string, partCount: number, entities: ManifestEntity[]): Record<string, unknown> {
  return {
    schemaVersion: 1,
    exportId,
    partNumber: 1,
    partCount,
    platformVersion: "test",
    createdAt: new Date().toISOString(),
    createdBy: { user: "operator" },
    selection: { skills: "all" },
    flags: FLAGS,
    entities,
    parts: [],
  };
}

/** Every entry of a tar, read with node-tar: its name and its bytes. */
async function readTar(buffer: Buffer): Promise<Array<{ name: string; data: Buffer }>> {
  const entries: Array<{ name: string; data: Buffer }> = [];
  await new Promise<void>((resolve, reject) => {
    const parser = new TarParser({
      strict: true,
      onReadEntry: (entry) => {
        const chunks: Buffer[] = [];
        entry.on("data", (chunk: Buffer) => chunks.push(chunk));
        entry.on("end", () => entries.push({ name: entry.path, data: Buffer.concat(chunks) }));
      },
    });
    parser.on("end", () => resolve());
    parser.on("error", reject);
    parser.end(buffer);
  });
  return entries;
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function skillEntity(id: string, partNumber: number, body: string): ManifestEntity {
  return {
    type: "skill",
    id,
    name: id,
    path: `skills/${id}/SKILL.md`,
    sha256: sha256(body),
    bytes: Buffer.byteLength(body),
    deps: [],
    partNumber,
  };
}

/**
 * Two parts: part 1 holds skill `a` (its SKILL.md and a 1 KiB file), part 2
 * holds skill `b` and the master manifest.
 */
async function writeTwoPartArchive(exportId: string, outDir: string): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true });
  const writer = new ZipPartWriter({ outDir, exportId, partBytesThreshold: 1024, compressionLevel: 0 });
  await writer.append("skills/a/SKILL.md", "# a\n");
  await writer.append("skills/a/big.bin", Buffer.alloc(1024, 7));
  await writer.append("skills/b/SKILL.md", "# b\n");
  await writer.append("skills/b/extra.txt", "extra\n");
  await writer.append(
    "manifest.json",
    JSON.stringify(masterManifest(exportId, 2, [skillEntity("a", 1, "# a\n"), skillEntity("b", 2, "# b\n")])),
  );
  const parts = await writer.close();
  expect(parts.map((part) => part.partNumber)).toEqual([1, 2]);
  return parts.map((part) => part.path);
}

/** Copy a file where an upload would have left it, under a name of the browser's choosing. */
function received(importId: string, from: string, uploadName: string): string {
  const target = staging.incomingPartPath(importId, `${uploadName.replace(/[^a-z0-9]/gi, "")}${Math.random()}`);
  fs.copyFileSync(from, target);
  return target;
}

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

describe("a part counted in while its import is closed", () => {
  it("leaves the import closed: a pull refused meanwhile is never reopened as uploading", async () => {
    const [part1, part2] = await writeTwoPartArchive("closedwhile", path.join(tmp, "src-closed"));
    const rec = staging.createImportRecord("operator");
    // The pull refuses the move while part 1 is being read: the import is failed meanwhile (move/target.ts `end`).
    beforeHash.once = () => registry.updateImportStatus(rec.id, "failed", { error: "pull refused: part_too_large" });
    await staging.stageReceivedPart(rec.id, received(rec.id, part1, "a"), "a.zip");
    expect(registry.getImport(rec.id)?.status).toBe("failed");
    // And the next part finds it closed.
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, part2, "b"), "b.zip")).toMatchObject({
      ok: false,
      code: "import_closed",
    });
    expect(registry.getImport(rec.id)?.status).toBe("failed");
  });
});

describe("every part starts with part.json", () => {
  it("is the first entry, stored uncompressed, naming the export and the part", async () => {
    const outDir = path.join(tmp, "parts");
    const paths = await writeTwoPartArchive("exphdr", outDir);
    for (const [index, partPath] of paths.entries()) {
      const bytes = fs.readFileSync(partPath);
      // Local file header: signature, then the method at 8, name length at 26, extra length at 28.
      expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
      expect(bytes.readUInt16LE(8)).toBe(0);
      const nameLength = bytes.readUInt16LE(26);
      const extraLength = bytes.readUInt16LE(28);
      expect(bytes.subarray(30, 30 + nameLength).toString("utf-8")).toBe(PART_HEADER_ENTRY);
      const size = bytes.readUInt32LE(18);
      const start = 30 + nameLength + extraLength;
      const header = JSON.parse(bytes.subarray(start, start + size).toString("utf-8")) as Record<string, unknown>;
      expect(header).toMatchObject({ v: 1, exportId: "exphdr", partNumber: index + 1 });
    }
  });

  it("gives a file larger than a part a part of its own", async () => {
    const outDir = path.join(tmp, "big");
    fs.mkdirSync(outDir);
    const big = path.join(tmp, "big.bin");
    fs.writeFileSync(big, Buffer.alloc(4096, 1));
    const writer = new ZipPartWriter({ outDir, exportId: "expbig", partBytesThreshold: 1024, compressionLevel: 0 });
    await writer.append("small.txt", "small");
    await writer.appendFile(big, "big.bin");
    await writer.append("after.txt", "after");
    const parts = await writer.close();
    // small.txt alone, big.bin alone (over the threshold, so closed at once), after.txt.
    expect(parts).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Whole set or rolling window
// ---------------------------------------------------------------------------

describe("choosing how a backup is prepared", () => {
  const statfs = (freeBytes: number) => async () => ({ totalBytes: 100 * GiB, freeBytes });

  it("prepares the whole set when there is room for every part", async () => {
    const plan = await prepared.planPreparedSet({ archiveBytes: 1 * GiB, statfs: statfs(50 * GiB) });
    expect(plan).toMatchObject({ ok: true, mode: "wholeSet" });
    if (plan.ok) {
      plan.reservation.release();
    }
  });

  it("prepares a rolling window when only two parts fit", async () => {
    const plan = await prepared.planPreparedSet({ archiveBytes: 10 * GiB, statfs: statfs(5 * GiB) });
    expect(plan).toMatchObject({ ok: true, mode: "rollingWindow" });
    if (plan.ok) {
      plan.reservation.release();
    }
  });

  it("refuses before starting, with the numbers, when even two parts do not fit", async () => {
    const plan = await prepared.planPreparedSet({ archiveBytes: 10 * GiB, statfs: statfs(2.5 * GiB) });
    expect(plan).toMatchObject({
      ok: false,
      reason: "wont_fit",
      neededBytes: 2 * prepared.DEFAULT_PART_BYTES,
      freeBytes: 2.5 * GiB,
    });
  });
});

describe("the rolling window", () => {
  it("waits while two parts are on disk, and deletes a part once it is downloaded in full or moved", async () => {
    const exportId = "rolling1";
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "rollingWindow", encrypted: false });
    const outDir = prepared.preparedSetDir(exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const writer = new ZipPartWriter({
      outDir,
      exportId,
      partBytesThreshold: 1024,
      compressionLevel: 0,
      beforeOpenPart: () => prepared.waitForWindowSlot(exportId),
      onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
    });
    await writer.append("one.bin", Buffer.alloc(1024, 1));
    await writer.append("two.bin", Buffer.alloc(1024, 2));

    // Two parts wait on disk: the third does not start.
    let thirdWritten = false;
    const third = writer.append("three.bin", Buffer.alloc(16, 3)).then(() => {
      thirdWritten = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(thirdWritten).toBe(false);
    const waiting = await prepared.preparedSetStatus(exportId);
    expect(waiting?.mode).toBe("rollingWindow");
    expect(waiting?.phase).toBe("waitingForDownload");
    expect(waiting?.parts.map((part) => part.state)).toEqual(["ready", "ready"]);

    // Part 1 is downloaded in full and part 2 asked for: part 1 goes, and the writer carries on.
    const linked = (await prepared.preparedSetStatus(exportId, { links: true }))!;
    const part1 = linked.parts[0];
    const download = await fetchServed(part1.downloadUrl!);
    expect(download.status).toBe(200);
    expect(download.body.length).toBe(part1.bytes);
    expect((await fetchServed(linked.parts[1].downloadUrl!, { range: "bytes=0-0" })).status).toBe(206);
    await third;
    expect(thirdWritten).toBe(true);
    expect(fs.existsSync(path.join(outDir, part1.filename))).toBe(false);

    // Part 2 is confirmed by a move receipt.
    prepared.confirmPartDelivered(exportId, 2);
    expect(fs.existsSync(path.join(outDir, formatPartFileName(exportId, 2, false)))).toBe(false);
    await writer.close();

    const after = await prepared.preparedSetStatus(exportId, { links: true });
    expect(after?.parts.map((part) => [part.partNumber, part.state, part.downloadUrl === null])).toEqual([
      [1, "downloaded", true],
      [2, "moved", true],
      [3, "ready", false],
    ]);
    expect(await prepared.openPreparedPart(exportId, 1)).toBeNull();
    const open3 = await prepared.openPreparedPart(exportId, 3);
    expect(open3?.filename).toBe(formatPartFileName(exportId, 3, false));
    await open3?.handle.close();
  });
});

describe("the whole set", () => {
  it("offers each part as soon as it is written, the manifest once the set is complete, and keeps a part after it is downloaded", async () => {
    const exportId = "whole1";
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "wholeSet", encrypted: false });
    const outDir = prepared.preparedSetDir(exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const events: string[] = [];
    const unsubscribe = prepared.subscribePreparedSet((event) => {
      if (event.exportId === exportId) {
        events.push(event.kind);
      }
    });
    const writer = new ZipPartWriter({
      outDir,
      exportId,
      partBytesThreshold: 1024,
      compressionLevel: 0,
      onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
    });
    await writer.append("one.bin", Buffer.alloc(1024, 1));
    await writer.append("two.bin", Buffer.alloc(16, 2));

    // Part 1 is written while part 2 is still open: it has its size, its SHA-256 and a link, and no manifest yet.
    const building = (await prepared.preparedSetStatus(exportId, { links: true }))!;
    expect(building.parts.map((part) => [part.partNumber, part.state])).toEqual([[1, "ready"]]);
    expect(building.parts[0].bytes).toBeGreaterThan(0);
    expect(building.parts[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(building.parts[0].downloadUrl).toMatch(/part-001\.zip$/);
    expect(building.manifestUrl).toBeNull();
    expect(events).toEqual(["partReady"]);
    // It downloads now, and a broken download resumes by range.
    expect((await fetchServed(building.parts[0].downloadUrl!, { range: "bytes=0-0" })).status).toBe(206);
    const early = await fetchServed(building.parts[0].downloadUrl!);
    expect(early.status).toBe(200);
    expect(early.body.length).toBe(building.parts[0].bytes);
    // The set keeps a downloaded part: only a rolling window deletes one.
    expect(fs.existsSync(path.join(outDir, building.parts[0].filename))).toBe(true);

    const parts = await writer.close();
    const token = building.parts[0].downloadUrl!.split("/")[2]; // secret-scan-ok: a serve link id read from the URL
    const servedUntil = getServedFile(token)!.expiresAt;
    const expiresAt = Date.now() + 48 * 60 * 60 * 1000;
    await prepared.finishPreparedSet({
      exportId,
      manifest: { ...masterManifest(exportId, 2, []), parts: parts.map(({ path: _p, ...rest }) => rest) },
      expiresAt,
    });
    unsubscribe();
    // Part 1 was offered, downloaded, then part 2 offered and the set completed.
    expect(events).toEqual(["partReady", "partDelivered", "partReady", "complete"]);
    // Every part's link now lasts as long as the complete set's.
    expect(servedUntil).toBeLessThan(expiresAt);
    expect(getServedFile(token)!.expiresAt).toBe(expiresAt);

    const ready = await prepared.preparedSetStatus(exportId, { links: true });
    expect(ready?.phase).toBe("done");
    expect(ready).toMatchObject({ warnings: [], warningCount: 0, skipped: [] });
    expect(ready?.manifestUrl).toMatch(/master-manifest\.json$/);
    // The same links as while it was building, the first already downloaded and still offered.
    expect(ready?.parts[0].downloadUrl).toBe(building.parts[0].downloadUrl);
    expect(ready?.parts[0].state).toBe("downloaded");
    expect(fs.existsSync(parts[0].path)).toBe(true);
    const second = await fetchServed(ready!.parts[1].downloadUrl!);
    expect(second.status).toBe(200);

    const manifest = await fetchServed(ready!.manifestUrl!);
    const parsed = JSON.parse(manifest.body.toString("utf-8")) as {
      parts: Array<{ sha256: string }>;
      preparedSet: unknown;
    };
    expect(parsed.parts.map((part) => part.sha256)).toEqual(parts.map((part) => part.sha256));
    expect(parsed.preparedSet).toEqual({ mode: "wholeSet", encrypted: false });

    // The note, offered beside the parts once the set is complete.
    expect(ready?.infoUrl).toMatch(/export-whole1-info\.txt$/);
    const note = (await fetchServed(ready!.infoUrl!)).body.toString("utf-8");
    expect(note).toMatch(/^A Player One backup\n/);
    expect(note).toContain("Parts: 2 parts");

    // The whole set as one file: every part, the manifest and the note, in that order, byte for byte.
    expect(ready?.bundleUrl).toMatch(/export-whole1\.tar$/);
    const whole = await fetchServed(ready!.bundleUrl!);
    expect(whole.status).toBe(200);
    expect(whole.headers["Content-Type"]).toBe("application/x-tar");
    expect(Number(whole.headers["Content-Length"])).toBe(whole.body.length);
    expect(whole.body.length).toBe(ready!.bundleBytes);
    const entries = await readTar(whole.body);
    const manifestName = formatPreparedSetManifestFileName(exportId, false);
    expect(entries.map((entry) => entry.name)).toEqual([
      parts[0].filename,
      parts[1].filename,
      manifestName,
      "info.txt",
    ]);
    expect(entries[0].data.equals(fs.readFileSync(parts[0].path))).toBe(true);
    expect(entries[1].data.equals(fs.readFileSync(parts[1].path))).toBe(true);
    expect(entries[2].data.equals(fs.readFileSync(path.join(outDir, manifestName)))).toBe(true);
    expect(entries[3].data.toString("utf-8")).toBe(note);
    // Its offsets are fixed: a range is the same bytes every time, and resumes on its ETag.
    const slice = await fetchServed(ready!.bundleUrl!, { range: "bytes=700-1300" });
    expect(slice.status).toBe(206);
    expect(slice.body.equals(whole.body.subarray(700, 1301))).toBe(true);
    const resumed = await fetchServed(ready!.bundleUrl!, {
      range: "bytes=1024-",
      "if-range": String(whole.headers.ETag),
    });
    expect(resumed.status).toBe(206);
    expect(resumed.body.equals(whole.body.subarray(1024))).toBe(true);
    // The same link and length when read again.
    const again = await prepared.preparedSetStatus(exportId, { links: true });
    expect(again?.bundleUrl).toBe(ready?.bundleUrl);
    expect(again?.bundleBytes).toBe(ready?.bundleBytes);
  });

  it("offers no single file once a part has changed on disk, and never serves a changed one", async () => {
    const exportId = "whole3";
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "wholeSet", encrypted: false });
    const outDir = prepared.preparedSetDir(exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const writer = new ZipPartWriter({
      outDir,
      exportId,
      onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
    });
    await writer.append("one.txt", "one");
    const parts = await writer.close();
    await prepared.finishPreparedSet({
      exportId,
      manifest: { ...masterManifest(exportId, 1, []), parts: parts.map(({ path: _p, ...rest }) => rest) },
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const url = (await prepared.preparedSetStatus(exportId, { links: true }))!.bundleUrl!;
    fs.appendFileSync(parts[0].path, "tampered");
    expect((await fetchServed(url)).status).toBe(404);
    expect((await prepared.preparedSetStatus(exportId, { links: true }))?.bundleUrl).toBeNull();
  });

  it("stops reading the single file when the client goes away part way", async () => {
    const exportId = "whole4";
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "wholeSet", encrypted: false });
    const outDir = prepared.preparedSetDir(exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const writer = new ZipPartWriter({
      outDir,
      exportId,
      compressionLevel: 0,
      onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
    });
    await writer.append("big.bin", Buffer.alloc(4 * 1024 * 1024, 7));
    const parts = await writer.close();
    await prepared.finishPreparedSet({
      exportId,
      manifest: { ...masterManifest(exportId, 1, []), parts: parts.map(({ path: _p, ...rest }) => rest) },
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const url = (await prepared.preparedSetStatus(exportId, { links: true }))!.bundleUrl!;
    // A client that takes the first chunk, then hangs up.
    const res = new PassThrough({ highWaterMark: 1024 }) as PassThrough & { writeHead: () => void };
    res.writeHead = () => undefined;
    const firstChunk = new Promise<void>((resolve) => res.once("data", () => resolve()));
    await serveFileHttpHandler({ method: "GET", url, headers: {} }, res);
    await firstChunk;
    res.pause();
    expect(compositeReadsOpenForTests()).toBe(1);
    res.destroy();
    await vi.waitFor(() => expect(compositeReadsOpenForTests()).toBe(0), { timeout: 2000 });
  });

  it("keeps its links after a restart, under the same token", async () => {
    const exportId = "whole2";
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "wholeSet", encrypted: false });
    const outDir = prepared.preparedSetDir(exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const writer = new ZipPartWriter({
      outDir,
      exportId,
      onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
    });
    await writer.append("one.txt", "one");
    const parts = await writer.close();
    await prepared.finishPreparedSet({
      exportId,
      manifest: { ...masterManifest(exportId, 1, []), parts: parts.map(({ path: _p, ...rest }) => rest) },
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    registry.markExportReady(exportId, 1, parts[0].bytes, Date.now() + 60 * 60 * 1000);
    const before = (await prepared.preparedSetStatus(exportId, { links: true }))!.parts[0].downloadUrl;

    resetServeFileState(); // the serve store is memory: a restart empties it

    const after = (await prepared.preparedSetStatus(exportId, { links: true }))!.parts[0].downloadUrl;
    expect(after).toBe(before);
    expect((await fetchServed(after!)).status).toBe(200);
  });
});

describe("the note beside a set", () => {
  /** A manifest full of names a note must never repeat. */
  function namedManifest(
    exportId: string,
    parts: Array<{ partNumber: number; filename: string; sha256: string; bytes: number }>,
  ) {
    return {
      ...masterManifest(exportId, parts.length, [skillEntity("zebra-secret-skill", 1, "body")]),
      scope: { kind: "instance" },
      createdAt: "2026-10-01T09:30:00.000Z",
      projects: [
        { sourceId: "p-zebra", name: "Project Zebra Holdings", defaultWorkspaceSourceId: null },
        { sourceId: "p-quokka", name: "Quokka Ventures", defaultWorkspaceSourceId: null },
      ],
      summary: {
        sourceRuntimeVersion: "0.3.278",
        sourceInstanceLabel: "alice-laptop.example.com",
        counts: { agent: 30, skill: 167, chat: 1204, workspace: 12, instance: 1 },
        restoredBytes: 123,
        hasInstanceEntity: true,
        includesSecrets: true,
        encrypted: false,
      },
      parts,
    };
  }

  async function finishedNote(encrypted: boolean): Promise<string> {
    const exportId = encrypted ? "noteenc" : "noteplain";
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "wholeSet", encrypted });
    const outDir = prepared.preparedSetDir(exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const passphrase = BackupPassphrase.from("correct horse battery staple"); // secret-scan-ok: a test passphrase
    const encryption = encrypted ? passphrasePartEncryption(passphrase) : undefined;
    const writer = new ZipPartWriter({
      outDir,
      exportId,
      ...(encryption ? { encryption } : {}),
      onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
    });
    await writer.append("workspaces/zebra/notes.md", "/home/alice/workspaces/zebra secret-token-abc");
    const parts = await writer.close();
    await prepared.finishPreparedSet({
      exportId,
      manifest: namedManifest(
        exportId,
        parts.map(({ path: _p, ...rest }) => rest),
      ) as unknown as Record<string, unknown> & { parts: unknown[] },
      ...(encryption ? { encryption } : {}),
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    const status = (await prepared.preparedSetStatus(exportId, { links: true }))!;
    expect(status.infoUrl).toMatch(new RegExp(`export-${exportId}-info\\.txt$`));
    const body = (await fetchServed(status.infoUrl!)).body;
    // Never encrypted, whatever the set.
    expect(body.subarray(0, 19).toString("utf-8")).toBe("A Player One backup");
    return body.toString("utf-8");
  }

  it("says what the backup holds in counts, and nothing that names the instance or its contents", async () => {
    const note = await finishedNote(false);
    // The facts are there...
    expect(note).toContain("Player One version: 0.3.278");
    expect(note).toContain("Covers: the whole instance, with its settings");
    expect(note).toContain("Holds: 2 projects, 30 agents, 167 shared skills, 12 workspaces, 1,204 chats");
    expect(note).toContain("Secrets: included");
    expect(note).toContain("Encryption: not encrypted.");
    expect(note).toMatch(/Made: 1 October 2026/);
    expect(note).toMatch(/Parts: 1 part, /);
    expect(note).toContain("keep every part, the manifest and this file together");
    // ...and no name, path, address, file or secret from the instance.
    for (const leak of [
      "Zebra",
      "Quokka",
      "alice",
      "example.com",
      "laptop",
      "/home",
      "workspaces/",
      "secret-token",
      "zebra-secret-skill",
      "notes.md",
      "noteplain",
    ]) {
      expect(note, leak).not.toContain(leak);
    }
  });

  it("shows a version only when it reads as a release", async () => {
    const { backupInfoText } = await import("./backup-info.js");
    const note = (version: string) =>
      backupInfoText({
        createdAt: new Date("2026-10-01T09:30:00.000Z"),
        timeZone: "Pacific/Auckland",
        version,
        wholeInstance: true,
        counts: { agent: 2 },
        projects: 0,
        includesSecrets: false,
        encrypted: false,
        partCount: 1,
        totalBytes: 10,
      });
    expect(note("0.3.278")).toContain("Player One version: 0.3.278\n");
    expect(note("0.3.278-rc.1")).toContain("Player One version: 0.3.278-rc.1\n");
    for (const odd of [
      "alice-laptop.example.com",
      "0.3.278\nSecrets: none",
      "/home/alice",
      "b4a551367c2806064dcd62df9f76a5b034572b9c",
    ]) {
      expect(note(odd), odd).toContain("Player One version: unknown\n");
    }
    // The operator's own zone.
    expect(note("0.3.278")).toMatch(/Made: 1 October 2026(,| at) 22:30 GMT\+13/);
  });

  it("says an encrypted backup needs its passphrase, which is stored nowhere", async () => {
    const note = await finishedNote(true);
    expect(note).toContain(
      "Encryption: encrypted with a passphrase, using age (.age files). The passphrase is not stored anywhere",
    );
    expect(note).not.toContain("correct horse");
  });
});

// ---------------------------------------------------------------------------
// Resumable downloads
// ---------------------------------------------------------------------------

describe("the export status", () => {
  it("reads the skipped entities and the token-scan warnings the run recorded", async () => {
    const exportId = "warned1";
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "wholeSet", encrypted: false });
    const { writeAudit } = await import("./audit.js");
    writeAudit("operator", "export.ready", exportId, {
      skipped: [{ type: "skill", id: "empty", reason: "no files" }],
      warnings: [{ kind: "tokenShape", archivePath: "workspaces/w/files/notes.md" }],
      warningCount: 3,
    });
    // As an administrator reads it...
    const status = await prepared.preparedSetStatus(exportId, { paths: true });
    expect(status).toMatchObject({
      skipped: [{ type: "skill", id: "empty", reason: "no files" }],
      warnings: [{ kind: "tokenShape", archivePath: "workspaces/w/files/notes.md" }],
      warningCount: 3,
    });
    // ...and as anyone else does: counted, the flagged file not named (reader-view.ts).
    const read = await prepared.preparedSetStatus(exportId);
    expect(read).toMatchObject({
      skipped: [{ type: "skill", id: "empty", reason: "no files" }],
      warnings: [],
      warningCount: 3,
    });
  });
});

describe("serve-file ranges", () => {
  it("resumes a broken download by Range with If-Range, and counts it downloaded only once every byte went", async () => {
    const file = path.join(tmp, "part.zip");
    const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    fs.writeFileSync(file, bytes);
    let servedInFull = 0;
    const served = serveFilePath(file, {
      filename: "part.zip",
      ttlMinutes: 10,
      etag: sha256(bytes),
      disposition: "attachment",
      onServedInFull: () => {
        servedInFull += 1;
      },
    });
    const url = `/__files__/${served.token}/part.zip`;

    const head = await fetchServed(url, {}, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers["Accept-Ranges"]).toBe("bytes");
    const etag = head.headers.ETag as string;
    expect(etag).toBe(`"${sha256(bytes)}"`);
    expect(head.headers["Content-Disposition"]).toBe('attachment; filename="part.zip"');
    expect(head.body.length).toBe(0);

    // The first attempt got 400 bytes before the network broke.
    const first = await fetchServed(url, { range: "bytes=0-399" });
    expect(first.status).toBe(206);
    expect(first.headers["Content-Range"]).toBe("bytes 0-399/1000");
    expect(first.body.equals(bytes.subarray(0, 400))).toBe(true);
    expect(servedInFull).toBe(0);

    const resumed = await fetchServed(url, { range: "bytes=400-", "if-range": etag });
    expect(resumed.status).toBe(206);
    expect(resumed.headers["Content-Range"]).toBe("bytes 400-999/1000");
    expect(Buffer.concat([first.body, resumed.body]).equals(bytes)).toBe(true);
    expect(servedInFull).toBe(1);

    // A validator that no longer matches gets the whole file, never a range of another one.
    const stale = await fetchServed(url, { range: "bytes=400-", "if-range": '"something-else"' });
    expect(stale.status).toBe(200);
    expect(stale.body.equals(bytes)).toBe(true);

    const beyond = await fetchServed(url, { range: "bytes=1000-" });
    expect(beyond.status).toBe(416);
    expect(beyond.headers["Content-Range"]).toBe("bytes */1000");
  });
});

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

describe("staging a part", () => {
  it("identifies renamed parts by part.json, in any order, and learns the part count from the last one", async () => {
    const [part1, part2] = await writeTwoPartArchive("stageexp1", path.join(tmp, "src"));
    const rec = staging.createImportRecord("operator");

    // The last part first, under a browser's duplicate name: the manifest is known early.
    const last = await staging.stageReceivedPart(rec.id, received(rec.id, part2, "x"), "Backup (2).zip");
    expect(last).toMatchObject({ ok: true, kind: "part", partNumber: 2, complete: false });
    expect(registry.getImport(rec.id)).toMatchObject({ status: "uploading", partCount: 2, exportId: "stageexp1" });
    expect(staging.listImportParts(rec.id).map((part) => [part.partNumber, part.state])).toEqual([
      [1, "waiting"],
      [2, "received"],
    ]);

    const first = await staging.stageReceivedPart(rec.id, received(rec.id, part1, "y"), "download.zip");
    expect(first).toMatchObject({ ok: true, partNumber: 1, complete: true });
    expect(registry.getImport(rec.id)?.status).toBe("staged");
    const stagingDir = staging.importStagingDir(rec.id);
    expect(fs.existsSync(path.join(stagingDir, formatPartFileName("stageexp1", 1, false)))).toBe(true);
    expect(fs.existsSync(path.join(stagingDir, formatPartFileName("stageexp1", 2, false)))).toBe(true);
    expect(fs.readdirSync(path.join(stagingDir, ".incoming"))).toEqual([]);
  });

  it("refuses a part from another backup and a file that is not a part", async () => {
    const [part1] = await writeTwoPartArchive("stageexp2", path.join(tmp, "a"));
    const [foreign] = await writeTwoPartArchive("otherexp", path.join(tmp, "b"));
    const rec = staging.createImportRecord("operator");
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, part1, "p"), "p.zip")).toMatchObject({ ok: true });

    const foreignPath = received(rec.id, foreign, "q");
    const refused = await staging.stageReceivedPart(rec.id, foreignPath, formatPartFileName("stageexp2", 2, false));
    expect(refused).toMatchObject({
      ok: false,
      code: "foreign_part",
      detail: { expectedExportId: "stageexp2", foundExportId: "otherexp" },
    });
    expect(fs.existsSync(foreignPath)).toBe(false);

    const junk = staging.incomingPartPath(rec.id, "junk");
    fs.writeFileSync(junk, "not a zip at all");
    expect(await staging.stageReceivedPart(rec.id, junk, "notes.txt")).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });
    expect(staging.countStagedParts(staging.importStagingDir(rec.id))).toBe(1);
  });

  it("checks each part's SHA-256 against the prepared-set manifest", async () => {
    const [part1, part2] = await writeTwoPartArchive("shaexp", path.join(tmp, "good"));
    // Same export id, same part number, different bytes: a valid zip that is not this backup's part 1.
    const tamperedDir = path.join(tmp, "tampered");
    fs.mkdirSync(tamperedDir);
    const writer = new ZipPartWriter({ outDir: tamperedDir, exportId: "shaexp", compressionLevel: 0 });
    await writer.append("skills/a/SKILL.md", "# tampered\n");
    const [tampered] = await writer.close();

    const sidecar = path.join(tmp, "export-shaexp.master-manifest.json");
    fs.writeFileSync(
      sidecar,
      JSON.stringify({
        ...masterManifest("shaexp", 2, []),
        parts: [part1, part2].map((file, index) => ({
          partNumber: index + 1,
          filename: path.basename(file),
          sha256: sha256(fs.readFileSync(file)),
          bytes: fs.statSync(file).size,
        })),
      }),
    );
    const rec = staging.createImportRecord("operator");
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, sidecar, "m"), "manifest.json")).toMatchObject({
      ok: true,
      kind: "manifest",
    });
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, tampered.path, "t"), "t.zip")).toMatchObject({
      ok: false,
      code: "integrity",
      detail: { partNumber: 1 },
    });
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, part1, "g"), "g.zip")).toMatchObject({ ok: true });
    expect(staging.listImportParts(rec.id).map((part) => [part.partNumber, part.state])).toEqual([
      [1, "verified"],
      [2, "waiting"],
    ]);
  });

  it("stages an encrypted part by its name until unlock, and opens it only through the registered opener", async () => {
    const rec = staging.createImportRecord("operator");
    const agePart = staging.incomingPartPath(rec.id, "age1");
    fs.writeFileSync(agePart, "age-encryption.org/v1\n-> scrypt salt 18\nbody\n");
    expect(await staging.stageReceivedPart(rec.id, agePart, "export-ageexp-part-001 (1).zip.age")).toMatchObject({
      ok: true,
      partNumber: 1,
      filename: formatPartFileName("ageexp", 1, true),
    });
    const sealedManifest = staging.incomingPartPath(rec.id, "age3");
    fs.writeFileSync(sealedManifest, "age-encryption.org/v1\n-> scrypt salt 18\nmanifest\n");
    expect(
      await staging.stageReceivedPart(rec.id, sealedManifest, "export-ageexp.master-manifest.json (1).age"),
    ).toMatchObject({ ok: true, kind: "manifest", filename: "export-ageexp.master-manifest.json.age" });
    const unnamed = staging.incomingPartPath(rec.id, "age2");
    fs.writeFileSync(unnamed, "age-encryption.org/v1\n-> scrypt salt 18\nbody\n");
    expect(await staging.stageReceivedPart(rec.id, unnamed, "renamed.bin")).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });

    const staged = path.join(staging.importStagingDir(rec.id), formatPartFileName("ageexp", 1, true));
    await expect(openStagedPartZip(staged, rec.id)).rejects.toBeInstanceOf(PartLockedError);
    const opener = vi.fn(async () => {
      throw new Error("opened by the age opener");
    });
    setEncryptedPartOpener(opener);
    await expect(openStagedPartZip(staged, rec.id)).rejects.toThrow("opened by the age opener");
    expect(opener).toHaveBeenCalledWith(staged, rec.id);
  });
});

// ---------------------------------------------------------------------------
// Restoring in place
// ---------------------------------------------------------------------------

describe("restoring reads the parts in place", () => {
  it("extracts only primary files to preview, one entity's files to apply it, and deletes each part once consumed", async () => {
    const [part1, part2] = await writeTwoPartArchive("inplace1", path.join(tmp, "src"));
    const rec = staging.createImportRecord("operator");
    await staging.stageReceivedPart(rec.id, received(rec.id, part1, "a"), "a.zip");
    await staging.stageReceivedPart(rec.id, received(rec.id, part2, "b"), "b.zip");
    const stagingDir = staging.importStagingDir(rec.id);
    // Everything read out of the parts lands in the extraction folder, never beside the parts and the index.
    const at = (relative: string) => fs.existsSync(path.join(stagingDir, EXTRACTED_DIRNAME, relative));
    const inStagingRoot = () => fs.readdirSync(stagingDir).toSorted();

    const diff = await previewImport(rec.id);
    expect(diff.entities.map((entity) => entity.id)).toEqual(["a", "b"]);
    expect(inStagingRoot()).toEqual(
      [
        ".incoming",
        ".staging.json",
        EXTRACTED_DIRNAME,
        formatPartFileName("inplace1", 1, false),
        formatPartFileName("inplace1", 2, false),
        "manifest.json",
      ].toSorted(),
    );
    expect(at("skills/a/SKILL.md")).toBe(true);
    expect(at("skills/b/SKILL.md")).toBe(true);
    // Not extracted: the preview does not need them.
    expect(at("skills/a/big.bin")).toBe(false);
    expect(at("skills/b/extra.txt")).toBe(false);

    skillApply.probe = (entity) => ({
      ownFiles: at(`skills/${entity.id}/${entity.id === "a" ? "big.bin" : "extra.txt"}`),
      otherFiles: at(entity.id === "a" ? "skills/b/extra.txt" : "skills/a/big.bin"),
      part1OnDisk: fs.existsSync(path.join(stagingDir, formatPartFileName("inplace1", 1, false))),
    });
    await applyImport(rec.id, { perEntity: {}, missingDeps: "abort" });

    expect(skillApply.seen).toEqual([
      { id: "a", check: { ownFiles: true, otherFiles: false, part1OnDisk: true }, archive: false },
      // Part 1 held only skill `a`: gone before `b` is applied.
      { id: "b", check: { ownFiles: true, otherFiles: false, part1OnDisk: false }, archive: false },
    ]);
    expect(staging.countStagedParts(stagingDir)).toBe(0);
    expect(at("skills/a")).toBe(false);
    expect(at("skills/b")).toBe(false);
    // Applied: the staging, the parts' index with it, is gone; the record stays.
    expect(registry.getImport(rec.id)?.status).toBe("applied");
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(staging.listImportParts(rec.id)).toEqual([]);
  });
});

describe("an item the backup cannot restore", () => {
  /** One part: skills whose manifest rows say what a hostile or broken backup can say about their files. */
  async function stageBrokenItems(exportId: string): Promise<string> {
    const outDir = path.join(tmp, exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const writer = new ZipPartWriter({ outDir, exportId, compressionLevel: 0 });
    await writer.append("skills/good/SKILL.md", "# good\n");
    // A custom-skills folder holding only an operator's NOTES.md, recorded as SKILL.md by the old packer.
    await writer.append("skills/notes/NOTES.md", "operator notes\n");
    await writer.append("skills/altered/SKILL.md", "# altered after the backup\n");
    const rows: ManifestEntity[] = [
      skillEntity("good", 1, "# good\n"),
      skillEntity("notes", 1, "operator notes\n"),
      skillEntity("altered", 1, "# altered\n"),
      { ...skillEntity("escape", 1, "x"), path: "../../outside/SKILL.md" },
      { ...skillEntity("absolute", 1, "x"), path: "/etc/passwd" },
      { ...skillEntity("own-name", 1, "x"), path: ".staging.json" },
      { ...skillEntity("no-path", 1, "x"), path: 42 as unknown as string },
      // Needs one of them: to it, the item is missing.
      { ...skillEntity("needs-notes", 1, "# good\n"), path: "skills/good/SKILL.md", deps: ["skill:notes"] },
    ];
    await writer.append("manifest.json", JSON.stringify(masterManifest(exportId, 1, rows)));
    const [part] = await writer.close();
    const rec = staging.createImportRecord("operator");
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, part.path, "p"), "p.zip")).toMatchObject({
      ok: true,
      complete: true,
    });
    return rec.id;
  }

  it("is named with why and left out, and the preview and the restore of everything else go ahead", async () => {
    const importId = await stageBrokenItems("brokenexp");
    const diff = await previewImport(importId);
    expect(diff.entities.map((entity) => [entity.id, entity.action])).toEqual([
      ["good", "new"],
      ["needs-notes", "missing_dep"],
    ]);
    expect(diff.entities[1]).toMatchObject({ missing: ["skill:notes"] });
    expect(diff.itemProblems).toEqual([
      { type: "skill", id: "notes", name: "notes", problem: "missing_file" },
      { type: "skill", id: "altered", name: "altered", problem: "checksum_mismatch" },
      { type: "skill", id: "escape", name: "escape", problem: "unsafe_path" },
      { type: "skill", id: "absolute", name: "absolute", problem: "unsafe_path" },
      { type: "skill", id: "own-name", name: "own-name", problem: "missing_file" },
      { type: "skill", id: "no-path", name: "no-path", problem: "missing_file" },
    ]);

    await applyImport(importId, { perEntity: {}, missingDeps: "skip" });
    expect(skillApply.seen.map((seen) => seen.id)).toEqual(["good"]);
    expect(registry.getImport(importId)?.status).toBe("applied");
  });

  it("stops the apply when an item the preview was going to restore changed after it", async () => {
    const importId = await stageBrokenItems("changedexp");
    await previewImport(importId);
    fs.writeFileSync(
      path.join(staging.importStagingDir(importId), EXTRACTED_DIRNAME, "skills", "good", "SKILL.md"),
      "# swapped\n",
    );
    await expect(applyImport(importId, { perEntity: {}, missingDeps: "skip" })).rejects.toThrow(
      /skill:good: checksum_mismatch.*preview it again/,
    );
    expect(skillApply.seen).toEqual([]);
  });
});

describe("a pull's parts while they download", () => {
  it("are written inside the import's staging, in a folder made private, which is never made again once discarded", () => {
    const rec = staging.createImportRecord("operator");
    const dir = staging.pullPartialsDir(rec.id);
    expect(dir).toBe(path.join(staging.importStagingDir(rec.id), ".incoming"));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    staging.discardImportStaging(rec.id);
    expect(staging.pullPartialsDir(rec.id)).toBe(dir);
    expect(fs.existsSync(path.dirname(dir))).toBe(false);
  });
});

describe("what a restore extracts", () => {
  it("refuses an entry named like the staging folder's own files, and writes nothing", async () => {
    const header = { v: 1, exportId: "hostexp", partNumber: 1, createdAt: new Date().toISOString() };
    const reserved = [
      ".staging.json",
      ".incoming/u1.part",
      formatPartFileName("hostexp", 2, false),
      "export-hostexp.master-manifest.json",
      `${EXTRACTED_DIRNAME}/skills/a/SKILL.md`,
    ];
    const hostile = await zipOf(path.join(tmp, "hostile.zip"), {
      [PART_HEADER_ENTRY]: JSON.stringify(header),
      ...Object.fromEntries(reserved.map((name) => [name, "x"])),
      "skills/a/SKILL.md": "# a\n",
    });
    const archive = await StagedArchive.open("hostile", [{ partNumber: 1, path: hostile }], "hostexp");
    const dest = path.join(tmp, "dest");
    fs.mkdirSync(dest);
    try {
      for (const name of reserved) {
        await expect(archive.extractTo(name, dest)).rejects.toThrow(/keeps for itself/);
      }
      await expect(archive.extractPrefix("", dest)).rejects.toThrow(/keeps for itself/);
      expect(fs.readdirSync(dest)).toEqual([]);
      expect(await archive.extractTo("skills/a/SKILL.md", dest)).toBe(path.join(dest, "skills", "a", "SKILL.md"));
    } finally {
      archive.close();
    }
  });

  it("never writes through a link, neither a folder on the way nor the file itself", async () => {
    const [part1] = await writeTwoPartArchive("linkexp", path.join(tmp, "links"));
    const archive = await StagedArchive.open("links", [{ partNumber: 1, path: part1 }], "linkexp");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "SKILL.md"), "untouched");
    try {
      const viaFolder = path.join(tmp, "via-folder");
      fs.mkdirSync(viaFolder);
      fs.symlinkSync(outside, path.join(viaFolder, "skills"));
      await expect(archive.extractTo("skills/a/SKILL.md", viaFolder)).rejects.toThrow(/link/);

      const atFile = path.join(tmp, "at-file");
      fs.mkdirSync(path.join(atFile, "skills", "a"), { recursive: true });
      fs.symlinkSync(path.join(outside, "SKILL.md"), path.join(atFile, "skills", "a", "SKILL.md"));
      await expect(archive.extractTo("skills/a/SKILL.md", atFile)).rejects.toThrow(/ELOOP/);

      expect(fs.readdirSync(outside)).toEqual(["SKILL.md"]);
      expect(fs.readFileSync(path.join(outside, "SKILL.md"), "utf-8")).toBe("untouched");
    } finally {
      archive.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Who may see and end a backup's links
// ---------------------------------------------------------------------------

/** A whole set of one part and its manifest, complete and ready. */
async function readyWholeSet(exportId: string): Promise<void> {
  seedExport(exportId);
  prepared.beginPreparedSet({ exportId, mode: "wholeSet", encrypted: false });
  const outDir = prepared.preparedSetDir(exportId);
  fs.mkdirSync(outDir, { recursive: true });
  const writer = new ZipPartWriter({
    outDir,
    exportId,
    onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
  });
  await writer.append("one.txt", "one");
  const parts = await writer.close();
  await prepared.finishPreparedSet({
    exportId,
    manifest: { ...masterManifest(exportId, 1, []), parts: parts.map(({ path: _p, ...rest }) => rest) },
    expiresAt: Date.now() + 60 * 60 * 1000,
  });
  registry.markExportReady(exportId, 1, parts[0].bytes, Date.now() + 60 * 60 * 1000);
}

describe("a backup's links", () => {
  it("are served and returned only when asked for: a read without them serves none, even after a restart", async () => {
    const exportId = "links1";
    await readyWholeSet(exportId);
    const storedToken = registry.getExportPart(exportId, 1)!.serveToken; // secret-scan-ok: a link id, not a credential
    resetServeFileState(); // a restart: the serve store is memory

    const plain = await prepared.preparedSetStatus(exportId);
    expect(plain?.parts.map((part) => [part.state, part.downloadUrl])).toEqual([["ready", null]]);
    expect(plain?.manifestUrl).toBeNull();
    expect(getServedFile(storedToken)).toBeUndefined();
    expect(await prepared.preparedSetOverview(exportId)).toEqual({
      mode: "wholeSet",
      partsOffered: 1,
      warningCount: 0,
    });
    expect(getServedFile(storedToken)).toBeUndefined();

    const linked = await prepared.preparedSetStatus(exportId, { links: true });
    expect(linked?.parts[0].downloadUrl).toBe(`/__files__/${storedToken}/${linked?.parts[0].filename}`);
    expect(linked?.manifestUrl).not.toBeNull();
    expect((await fetchServed(linked!.parts[0].downloadUrl!)).status).toBe(200);
  });

  it("go to an operator.admin caller of backup.export.status and to no other", async () => {
    const exportId = "links2";
    await readyWholeSet(exportId);
    type Handler = (ctx: Record<string, unknown>) => Promise<void> | void;
    const handlers = new Map<string, Handler>();
    registerBackupGatewayMethods(
      { registerGatewayMethod: (name, handler) => handlers.set(name, handler as unknown as Handler) },
      { platformVersion: "test" },
    );
    const status = async (scopes: string[]) => {
      let payload: Record<string, unknown> | undefined;
      await handlers.get("backup.export.status")!({
        params: { exportId },
        respond: (_ok: boolean, answer: Record<string, unknown>) => {
          payload = answer;
        },
        client: { connect: { scopes } },
      });
      return payload as {
        manifestUrl: string | null;
        parts: Array<{ downloadUrl: string | null; serveToken: string }>;
      };
    };

    for (const scopes of [["operator.read"], ["operator.read", "operator.write"]]) {
      const reader = await status(scopes);
      expect(reader.parts.map((part) => [part.downloadUrl, part.serveToken])).toEqual([[null, ""]]);
      expect(reader.manifestUrl).toBeNull();
    }
    const admin = await status(["operator.admin"]);
    expect(admin.parts[0].downloadUrl).toMatch(/^\/__files__\/[0-9a-f]{32}\//);
    expect(admin.parts[0].serveToken).toMatch(/^[0-9a-f]{32}$/);
    expect(admin.manifestUrl).toMatch(/master-manifest\.json$/);
  });

  it("are never listed or ended by an agent's serve_file", async () => {
    const exportId = "links3";
    await readyWholeSet(exportId);
    const url = (await prepared.preparedSetStatus(exportId, { links: true }))!.parts[0].downloadUrl!;
    const token = url.split("/")[2];
    const tool = createServeFileTool({ agentId: "agent-1" });
    const text = (result: { content: Array<{ text: string }> }) =>
      JSON.parse(result.content[0].text) as Record<string, unknown>;

    const listed = text(await tool.execute("call-1", { action: "list" })) as { files: Array<{ token: string }> };
    expect(listed.files.map((file) => file.token)).not.toContain(token);
    expect(text(await tool.execute("call-2", { action: "remove", token }))).toEqual({ removed: false });
    expect((await fetchServed(url)).status).toBe(200);
  });

  it("are withdrawn with a word to the move: a set deleted, expired or failed says it was discarded", async () => {
    await readyWholeSet("discardexp");
    const events: string[] = [];
    const stop = prepared.subscribePreparedSet((event) => events.push(`${event.kind}:${event.exportId}`));
    try {
      prepared.discardPreparedSet("discardexp");
      prepared.failPreparedSet("discardexp", "boom");
    } finally {
      stop();
    }
    expect(events).toEqual(["discarded:discardexp", "discarded:discardexp", "failed:discardexp"]);
  });
});

// ---------------------------------------------------------------------------
// The rolling window keeps a downloaded part a while
// ---------------------------------------------------------------------------

describe("a rolling window's downloaded part", () => {
  it("stays until the next part is asked for and its grace has passed, whichever is later", async () => {
    const exportId = "rolling2";
    const graceMs = 150;
    prepared.setPreparedSetDeliveryGraceForTests(0, graceMs);
    seedExport(exportId);
    prepared.beginPreparedSet({ exportId, mode: "rollingWindow", encrypted: false });
    const outDir = prepared.preparedSetDir(exportId);
    fs.mkdirSync(outDir, { recursive: true });
    const writer = new ZipPartWriter({
      outDir,
      exportId,
      partBytesThreshold: 1024,
      compressionLevel: 0,
      beforeOpenPart: () => prepared.waitForWindowSlot(exportId),
      onPartFinalized: (part) => prepared.registerFinalizedPart(exportId, part),
    });
    await writer.append("one.bin", Buffer.alloc(1024, 1));
    await writer.append("two.bin", Buffer.alloc(1024, 2));
    let thirdWritten = false;
    const third = writer.append("three.bin", Buffer.alloc(16, 3)).then(() => {
      thirdWritten = true;
    });
    const onDisk = (partNumber: number) =>
      fs.existsSync(path.join(outDir, formatPartFileName(exportId, partNumber, false)));
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const links = (await prepared.preparedSetStatus(exportId, { links: true }))!.parts.map((part) => part.downloadUrl!);

    // Sent in full, and the grace passes, but nothing asked for part 2: part 1 stays.
    expect((await fetchServed(links[0])).status).toBe(200);
    await sleep(graceMs * 2);
    expect(onDisk(1)).toBe(true);
    expect(thirdWritten).toBe(false);
    // Part 2 is asked for: part 1 goes and the writer carries on.
    expect((await fetchServed(links[1], { range: "bytes=0-0" })).status).toBe(206);
    expect(onDisk(1)).toBe(false);
    await third;
    await writer.close();

    // Part 3 asked for at once after part 2 went in full: part 2 stays until its grace has passed.
    const part3 = (await prepared.preparedSetStatus(exportId, { links: true }))!.parts[2].downloadUrl!;
    expect((await fetchServed(links[1])).status).toBe(200);
    expect((await fetchServed(part3, { range: "bytes=0-0" })).status).toBe(206);
    expect(onDisk(2)).toBe(true);
    await sleep(graceMs * 2);
    expect(onDisk(2)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// An import's kind, and parts without part.json
// ---------------------------------------------------------------------------

/** A zip of exactly these entries, no part.json unless given: a backup from before schema 7, or a forged part. */
async function zipOf(target: string, entries: Record<string, string>): Promise<string> {
  const archive = archiver("zip", { store: true });
  const done = pipeline(archive, fs.createWriteStream(target));
  for (const [name, body] of Object.entries(entries)) {
    archive.append(Buffer.from(body), { name });
  }
  await archive.finalize();
  await done;
  return target;
}

function writeAgePart(importId: string, name: string): string {
  const file = staging.incomingPartPath(importId, name);
  fs.writeFileSync(file, "age-encryption.org/v1\n-> scrypt salt 18\nbody\n");
  return file;
}

describe("an import's kind", () => {
  it("is fixed by its first file: an encrypted import refuses plain parts and a plain manifest, a plain one encrypted parts", async () => {
    const [plain1] = await writeTwoPartArchive("kindexp", path.join(tmp, "kind"));
    const encrypted = staging.createImportRecord("operator");
    expect(
      await staging.stageReceivedPart(
        encrypted.id,
        writeAgePart(encrypted.id, "a1"),
        formatPartFileName("kindexp", 2, true),
      ),
    ).toMatchObject({ ok: true, partNumber: 2 });
    expect(await staging.stageReceivedPart(encrypted.id, received(encrypted.id, plain1, "p"), "p.zip")).toMatchObject({
      ok: false,
      code: "foreign_part",
      detail: { expectedEncrypted: true, foundEncrypted: false },
    });
    const sidecar = path.join(tmp, "export-kindexp.master-manifest.json");
    fs.writeFileSync(
      sidecar,
      JSON.stringify({
        ...masterManifest("kindexp", 2, []),
        parts: [{ partNumber: 1, filename: "x", sha256: "0", bytes: 1 }],
      }),
    );
    expect(
      await staging.stageReceivedPart(
        encrypted.id,
        received(encrypted.id, sidecar, "m"),
        "export-kindexp.master-manifest.json",
      ),
    ).toMatchObject({ ok: false, code: "foreign_part" });
    const stagingDir = staging.importStagingDir(encrypted.id);
    expect(fs.readdirSync(stagingDir).filter((name) => name.startsWith("export-"))).toEqual([
      formatPartFileName("kindexp", 2, true),
    ]);

    const plain = staging.createImportRecord("operator");
    expect(await staging.stageReceivedPart(plain.id, received(plain.id, plain1, "p"), "p.zip")).toMatchObject({
      ok: true,
    });
    expect(
      await staging.stageReceivedPart(plain.id, writeAgePart(plain.id, "a2"), formatPartFileName("kindexp", 2, true)),
    ).toMatchObject({ ok: false, code: "foreign_part", detail: { expectedEncrypted: false, foundEncrypted: true } });
  });

  it("is fixed by a pull's listing before any part arrives", async () => {
    const [plain1] = await writeTwoPartArchive("pullexp", path.join(tmp, "pull"));
    const rec = staging.createImportRecord("operator", { exportId: "pullexp", encrypted: true });
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, plain1, "p"), "p.zip")).toMatchObject({
      ok: false,
      code: "foreign_part",
      detail: { expectedEncrypted: true, foundEncrypted: false },
    });
    expect(
      await staging.stageReceivedPart(rec.id, writeAgePart(rec.id, "a3"), formatPartFileName("otherexp", 1, true)),
    ).toMatchObject({ ok: false, code: "foreign_part", detail: { expectedExportId: "pullexp" } });
  });

  it("decides which manifest a restore reads from the import's own record, whatever files its folder holds", () => {
    const inPart = { ...masterManifest("sealexp", 1, []), createdBy: { user: "from the authenticated part" } };
    const withBoth = (encrypted: boolean): string => {
      const dir = staging.importStagingDir(
        staging.createImportRecord("operator", { exportId: "sealexp", encrypted }).id,
      );
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(inPart));
      fs.writeFileSync(
        path.join(dir, "export-sealexp.master-manifest.json"),
        JSON.stringify({ ...inPart, createdBy: { user: "from a plaintext sidecar" } }),
      );
      return dir;
    };
    // A plain import reads the sidecar (it carries every part's checksum).
    expect(readMasterManifest(withBoth(false))?.createdBy).toEqual({ user: "from a plaintext sidecar" });
    // An encrypted one never does, even with no `age` file left beside it (its parts consumed).
    const sealed = withBoth(true);
    expect(fs.readdirSync(sealed).some((name) => name.endsWith(".age"))).toBe(false);
    expect(readMasterManifest(sealed)?.createdBy).toEqual({ user: "from the authenticated part" });
  });
});

describe("part.json", () => {
  it("is required of every part of a schema 7 backup, at staging and when the parts are opened", async () => {
    const schema7 = { ...masterManifest("s7exp", 2, []), schemaVersion: 7 };
    const forged = await zipOf(path.join(tmp, "forged.zip"), {
      "skills/a/SKILL.md": "# a\n",
      "manifest.json": JSON.stringify(schema7),
    });
    const rec = staging.createImportRecord("operator");
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, forged, "f"), "backup.zip")).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });

    // A headerless part 1 staged by its name, beside a last part whose part.json and manifest say schema 7.
    const stagingDir = staging.importStagingDir(rec.id);
    await zipOf(path.join(stagingDir, formatPartFileName("s7exp", 1, false)), { "skills/a/SKILL.md": "# a\n" });
    const header = { v: 1, exportId: "s7exp", partNumber: 2, createdAt: new Date().toISOString(), encrypted: false };
    await zipOf(path.join(stagingDir, formatPartFileName("s7exp", 2, false)), {
      [PART_HEADER_ENTRY]: JSON.stringify(header),
      "manifest.json": JSON.stringify(schema7),
    });
    await expect(StagedArchive.open(rec.id, staging.listStagedPartPaths(rec.id), "s7exp")).rejects.toThrow(
      /part 1 has no part\.json/,
    );
  });
});

// ---------------------------------------------------------------------------
// An encrypted import: the passphrase and the parts, in any order
// ---------------------------------------------------------------------------

const PASSPHRASE = "transport canary passphrase 41"; // secret-scan-ok: test passphrase

/** `writeTwoPartArchive`, every part an `age` file under `PASSPHRASE`. */
async function writeEncryptedTwoPartArchive(exportId: string, outDir: string): Promise<string[]> {
  fs.mkdirSync(outDir, { recursive: true });
  const writer = new ZipPartWriter({
    outDir,
    exportId,
    partBytesThreshold: 1024,
    compressionLevel: 0,
    encryption: passphrasePartEncryption(BackupPassphrase.from(PASSPHRASE), { logN: 10 }),
  });
  await writer.append("skills/a/SKILL.md", "# a\n");
  await writer.append("skills/a/big.bin", Buffer.alloc(1024, 7));
  await writer.append("skills/b/SKILL.md", "# b\n");
  await writer.append(
    "manifest.json",
    JSON.stringify(masterManifest(exportId, 2, [skillEntity("a", 1, "# a\n"), skillEntity("b", 2, "# b\n")])),
  );
  const parts = await writer.close();
  expect(parts.map((part) => path.basename(part.path))).toEqual([
    formatPartFileName(exportId, 1, true),
    formatPartFileName(exportId, 2, true),
  ]);
  return parts.map((part) => part.path);
}

/** One `age` file under `PASSPHRASE` holding a zip of these entries. */
async function sealedZipOf(target: string, entries: Record<string, string>): Promise<string> {
  const archive = archiver("zip", { store: true });
  const done = pipeline(
    archive,
    await createAgeEncryptStream(BackupPassphrase.from(PASSPHRASE), { logN: 10 }),
    fs.createWriteStream(target),
  );
  for (const [name, body] of Object.entries(entries)) {
    archive.append(Buffer.from(body), { name });
  }
  await archive.finalize();
  await done;
  return target;
}

describe("an encrypted import", () => {
  let importIds: string[] = [];
  afterEach(() => {
    for (const id of importIds) {
      unlock.forgetImportUnlock(id);
    }
    importIds = [];
  });

  async function encryptedImport(exportId: string): Promise<{ id: string; part1: string; part2: string }> {
    const [part1, part2] = await writeEncryptedTwoPartArchive(exportId, path.join(tmp, exportId));
    const { id } = staging.createImportRecord("operator");
    importIds.push(id);
    return { id, part1, part2 };
  }

  const stage = (id: string, from: string, name: string) =>
    staging.stageReceivedPart(id, received(id, from, "u"), name);
  const unlockWith = (id: string, extra: { ageHeaderBase64?: string } = {}) =>
    unlock.unlockImport({ importId: id, passphrase: PASSPHRASE, actor: "operator", ...extra });
  const statusOf = (id: string) => registry.getImport(id)?.status;

  it("is staged when the passphrase comes after every part", async () => {
    const { id, part1, part2 } = await encryptedImport("encafter");
    await stage(id, part2, path.basename(part2));
    expect(await stage(id, part1, path.basename(part1))).toMatchObject({ ok: true, complete: false });
    // Locked, nothing says how many parts there are.
    expect(registry.getImport(id)).toMatchObject({ status: "uploading", partsReceived: 2 });
    expect(registry.getImport(id)?.partCount ?? null).toBeNull();

    await expect(unlockWith(id)).resolves.toEqual({ ok: true });
    expect(registry.getImport(id)).toMatchObject({ status: "staged", partCount: 2 });
  });

  it("is staged when the passphrase comes before any part, as the Restore tab sends it", async () => {
    const { id, part1, part2 } = await encryptedImport("encbefore");
    // Nothing staged yet: the browser's copy of the last part's header stands in.
    const ageHeaderBase64 = await readAgeHeaderBase64(part2);
    await expect(unlockWith(id, { ageHeaderBase64 })).resolves.toEqual({ ok: true });
    expect(statusOf(id)).toBe("uploading");

    // The last part goes first: read through the held passphrase, its manifest gives the count.
    expect(await stage(id, part2, path.basename(part2))).toMatchObject({ ok: true, partNumber: 2, complete: false });
    expect(registry.getImport(id)).toMatchObject({ status: "uploading", partCount: 2, partsReceived: 1 });
    expect(staging.listImportParts(id).map((part) => [part.partNumber, part.state])).toEqual([
      [1, "waiting"],
      [2, "received"],
    ]);
    expect(await stage(id, part1, path.basename(part1))).toMatchObject({ ok: true, partNumber: 1, complete: true });
    expect(registry.getImport(id)).toMatchObject({ status: "staged", partCount: 2, partsReceived: 2 });
  });

  it("is staged when the passphrase comes between the parts, the last part arriving after it", async () => {
    const { id, part1, part2 } = await encryptedImport("encbetween");
    await stage(id, part1, path.basename(part1));
    // Unlocked with only part 1 in: part 1 has no manifest, so the count is still unknown.
    await expect(unlockWith(id)).resolves.toEqual({ ok: true });
    expect(registry.getImport(id)).toMatchObject({ status: "uploading" });
    expect(registry.getImport(id)?.partCount ?? null).toBeNull();

    expect(await stage(id, part2, path.basename(part2))).toMatchObject({ ok: true, complete: true });
    expect(registry.getImport(id)).toMatchObject({ status: "staged", partCount: 2 });
  });

  it("is staged after a reload mid-upload: the page unlocks again and sends every part again", async () => {
    const { id, part1, part2 } = await encryptedImport("encreload");
    await expect(unlockWith(id, { ageHeaderBase64: await readAgeHeaderBase64(part2) })).resolves.toEqual({ ok: true });
    await stage(id, part2, path.basename(part2));
    // The reloaded page has none of its uploads: it asks for the passphrase again and starts the queue over.
    await expect(unlockWith(id, { ageHeaderBase64: await readAgeHeaderBase64(part2) })).resolves.toEqual({ ok: true });
    expect(registry.getImport(id)).toMatchObject({ status: "uploading", partCount: 2, partsReceived: 1 });
    expect(await stage(id, part2, path.basename(part2))).toMatchObject({ ok: true, partNumber: 2, complete: false });
    expect(await stage(id, part1, path.basename(part1))).toMatchObject({ ok: true, partNumber: 1, complete: true });
    expect(registry.getImport(id)).toMatchObject({ status: "staged", partCount: 2, partsReceived: 2 });
  });

  it("says it waits for the passphrase after a restart, refuses to check until then, and carries on once it is entered again", async () => {
    const { buildImportStatusResponse } = await import("./restore-state.js");
    const { startPreview } = await import("./import-background.js");
    const reported = async (id: string) => {
      const rec = registry.getImport(id);
      if (!rec) {
        throw new Error(`no import ${id}`);
      }
      return await buildImportStatusResponse(rec);
    };
    const { id, part1, part2 } = await encryptedImport("encrestart");
    await unlockWith(id, { ageHeaderBase64: await readAgeHeaderBase64(part2) });
    await stage(id, part2, path.basename(part2));
    await stage(id, part1, path.basename(part1));
    expect(await reported(id)).toMatchObject({ status: "staged" });
    expect((await reported(id)).errorCode).toBeUndefined();

    // A restart: the passphrase was only ever in this process's memory. It was
    // entered before, so the Restore tab is told it is asked for again.
    unlock.forgetImportUnlock(id);
    expect(await reported(id)).toMatchObject({
      status: "staged",
      errorCode: "passphrase_required",
      unlockedBefore: true,
    });
    // The check is refused before it touches the import, rather than stopping on the locked parts.
    expect(() => startPreview(id)).toThrow(/passphrase/);
    expect(registry.getImport(id)?.status).toBe("staged");

    // Entered again, against the parts already here (no header from a dropped file): the check goes on.
    await expect(unlockWith(id)).resolves.toEqual({ ok: true });
    expect((await reported(id)).errorCode).toBeUndefined();
    const diff = await previewImport(id);
    expect(diff.entities.map((entity) => entity.id)).toEqual(["a", "b"]);
    // A plain import never waits for one.
    const [plain1, plain2] = await writeTwoPartArchive("plainrestart", path.join(tmp, "plainrestart"));
    const { id: plainId } = staging.createImportRecord("operator");
    await stage(plainId, plain2, "p2.zip");
    await stage(plainId, plain1, "p1.zip");
    expect(await reported(plainId)).toMatchObject({ status: "staged" });
    expect((await reported(plainId)).errorCode).toBeUndefined();
  });

  it("asks for a passphrase never entered as a first ask, and as asking again only once it was entered and forgotten", async () => {
    const { buildImportStatusResponse } = await import("./restore-state.js");
    const reported = async (id: string) => await buildImportStatusResponse(registry.getImport(id)!);
    const { id, part1, part2 } = await encryptedImport("encfirst");
    await stage(id, part1, path.basename(part1));
    // Wanted, the first time: nothing was unlocked, so nothing was forgotten.
    const first = await reported(id);
    expect(first.errorCode).toBe("passphrase_required");
    expect(first.unlockedBefore).toBeUndefined();
    await expect(unlockWith(id)).resolves.toEqual({ ok: true });
    const held = await reported(id);
    expect(held.errorCode).toBeUndefined();
    expect(held.unlockedBefore).toBeUndefined();
    unlock.forgetImportUnlock(id);
    expect(await reported(id)).toMatchObject({ errorCode: "passphrase_required", unlockedBefore: true });
    // Entered again, the parts go on arriving; the record of the first unlock stays.
    await expect(unlockWith(id)).resolves.toEqual({ ok: true });
    expect(await stage(id, part2, path.basename(part2))).toMatchObject({ ok: true, complete: true });
    expect((await reported(id)).unlockedBefore).toBeUndefined();
  });

  it("names an unlocked part by its own header, not its file name, and refuses one without a header or from another backup", async () => {
    const { id, part1, part2 } = await encryptedImport("encnames");
    await unlockWith(id, { ageHeaderBase64: await readAgeHeaderBase64(part2) });
    // Part 1 renamed onto part 2's name is still part 1, and so is part 1 under a name that is no part's.
    expect(await stage(id, part1, formatPartFileName("encnames", 2, true))).toMatchObject({
      ok: true,
      partNumber: 1,
      filename: formatPartFileName("encnames", 1, true),
    });
    expect(await stage(id, part1, "download.bin")).toMatchObject({ ok: true, partNumber: 1 });
    // An encrypted zip with no part.json is not a part, whatever it is called.
    const headerless = await sealedZipOf(path.join(tmp, "headerless.zip.age"), { "skills/x/SKILL.md": "# x\n" });
    expect(await stage(id, headerless, formatPartFileName("encnames", 2, true))).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });
    // A part whose header names another backup is refused as one, under this backup's name.
    const foreignHeader = {
      v: 1,
      exportId: "otherexp",
      partNumber: 2,
      createdAt: new Date().toISOString(),
      encrypted: true,
    };
    const foreign = await sealedZipOf(path.join(tmp, "foreign.zip.age"), {
      [PART_HEADER_ENTRY]: JSON.stringify(foreignHeader),
    });
    expect(await stage(id, foreign, formatPartFileName("encnames", 2, true))).toMatchObject({
      ok: false,
      code: "foreign_part",
      detail: { expectedExportId: "encnames", foundExportId: "otherexp" },
    });
    // A last part whose manifest claims more parts than a backup has.
    const greedy = await sealedZipOf(path.join(tmp, "greedy.zip.age"), {
      [PART_HEADER_ENTRY]: JSON.stringify({ ...foreignHeader, exportId: "encnames" }),
      "manifest.json": JSON.stringify(masterManifest("encnames", MAX_BACKUP_PARTS + 1, [])),
    });
    expect(await stage(id, greedy, formatPartFileName("encnames", 2, true))).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });
    expect(staging.listImportParts(id).map((part) => part.partNumber)).toEqual([1]);
    expect(registry.getImport(id)?.partCount ?? null).toBeNull();
    // The real last part is still taken, and its manifest counted.
    expect(await stage(id, part2, "download (2).bin")).toMatchObject({ ok: true, partNumber: 2, complete: true });
    expect(registry.getImport(id)).toMatchObject({ status: "staged", partCount: 2 });
  });
});

// ---------------------------------------------------------------------------
// Bounds on what a restore reads
// ---------------------------------------------------------------------------

describe("what a restore reads is bounded", () => {
  it("refuses a part whose manifest declares more parts than a backup has", async () => {
    const outDir = path.join(tmp, "many");
    fs.mkdirSync(outDir);
    const writer = new ZipPartWriter({ outDir, exportId: "manyexp", compressionLevel: 0 });
    await writer.append("manifest.json", JSON.stringify(masterManifest("manyexp", 1_000_000_000, [])));
    const [part] = await writer.close();
    const rec = staging.createImportRecord("operator");
    expect(await staging.stageReceivedPart(rec.id, received(rec.id, part.path, "m"), "m.zip")).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });
    expect(registry.getImport(rec.id)?.partCount).toBeNull();
    expect(staging.listImportParts(rec.id)).toEqual([]);

    const legacy = await zipOf(path.join(tmp, "far.zip"), { "skills/a/SKILL.md": "# a\n" });
    expect(
      await staging.stageReceivedPart(rec.id, received(rec.id, legacy, "l"), "export-manyexp-part-5000.zip"),
    ).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });
  });

  it("refuses parts that list more entries than a restore indexes", async () => {
    const [part1, part2] = await writeTwoPartArchive("entryexp", path.join(tmp, "entries"));
    const rec = staging.createImportRecord("operator");
    await staging.stageReceivedPart(rec.id, received(rec.id, part1, "a"), "a.zip");
    await staging.stageReceivedPart(rec.id, received(rec.id, part2, "b"), "b.zip");
    // Part 1 lists three entries (part.json, SKILL.md, big.bin), part 2 four.
    setArchiveEntryLimitForTests(4);
    await expect(StagedArchive.open(rec.id, staging.listStagedPartPaths(rec.id), "entryexp")).rejects.toThrow(
      /more entries than a restore reads/,
    );
    setArchiveEntryLimitForTests(2);
    const other = staging.createImportRecord("operator");
    expect(await staging.stageReceivedPart(other.id, received(other.id, part1, "c"), "c.zip")).toMatchObject({
      ok: false,
      code: "not_a_backup_part",
    });
  });

  it("indexes at most MAX_ARCHIVE_ENTRIES entries, refusing a part that claims more before reading its directory", async () => {
    expect(MAX_ARCHIVE_ENTRIES).toBe(500_000);
    // A zip64 end record claiming one entry more than a restore indexes, and no directory at all.
    const claiming = (count: number): Buffer => {
      const record = Buffer.alloc(56);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(count), 24);
      record.writeBigUInt64LE(BigInt(count), 32);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeUInt32LE(1, 16);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(0xffff, 8);
      end.writeUInt16LE(0xffff, 10);
      end.writeUInt32LE(0xffffffff, 12);
      end.writeUInt32LE(0xffffffff, 16);
      return Buffer.concat([record, locator, end]);
    };
    const file = path.join(tmp, "claims.zip");
    fs.writeFileSync(file, claiming(MAX_ARCHIVE_ENTRIES + 1));
    const zip = await openStagedPartZip(file, "claims");
    try {
      await expect(indexZipEntries(zip)).rejects.toThrow(
        `lists ${MAX_ARCHIVE_ENTRIES + 1} entries, more than a restore reads`,
      );
    } finally {
      zip.close();
    }
  });

  it("keeps only what reading an entry needs in the index, and reads every entry from it", async () => {
    const [part1] = await writeTwoPartArchive("slimexp", path.join(tmp, "slim"));
    const zip = await openStagedPartZip(part1, "slim");
    try {
      const entries = await indexZipEntries(zip);
      const entry = entries.get("skills/a/SKILL.md")!;
      expect(Object.keys(entry).toSorted()).toEqual(
        [
          "compressedSize",
          "compressionMethod",
          "fileName",
          "generalPurposeBitFlag",
          "relativeOffsetOfLocalHeader",
          "uncompressedSize",
        ].toSorted(),
      );
      const archive = await StagedArchive.open("slim", [{ partNumber: 1, path: part1 }], "slimexp");
      try {
        expect((await archive.readBuffer("skills/a/SKILL.md")).toString()).toBe("# a\n");
        expect((await archive.readBuffer("skills/a/big.bin")).equals(Buffer.alloc(1024, 7))).toBe(true);
      } finally {
        archive.close();
      }
    } finally {
      zip.close();
    }
  });

  it("stops an export before it writes more entries than a restore reads", async () => {
    const outDir = path.join(tmp, "capped");
    fs.mkdirSync(outDir);
    // part.json and two entries fill three; the fourth is refused, a file before it is opened, naming where the files are.
    const writer = new ZipPartWriter({ outDir, exportId: "cappedexp", compressionLevel: 0, maxEntries: 3 });
    await writer.append("skills/a/SKILL.md", "# a\n");
    await writer.append("skills/a/b.md", "# b\n");
    const refusal =
      "This backup would hold more files than the 3 a restore reads. The folders with the most files: skills/a: 2 files. Clean them up or leave them out, then try again.";
    await expect(writer.append("skills/a/c.md", "# c\n")).rejects.toThrow(refusal);
    const source = path.join(tmp, "source.txt");
    fs.writeFileSync(source, "x");
    await expect(writer.appendFile(source, "skills/a/d.md")).rejects.toThrow(refusal);
    expect((await writer.close()).map((part) => part.partNumber)).toEqual([1]);
  });

  it("names the five folders holding the most files, the most specific that explains each, when a backup would hold too many", () => {
    const counts = new FolderFileCounts();
    const add = (folder: string, files: number) => {
      for (let n = 0; n < files; n++) {
        counts.add(`${folder}/file-${n}.js`);
      }
    };
    for (let p = 0; p < 10; p++) {
      add(`workspaces/app/node_modules/package-${p}`, 18_000);
      add(`workspaces/web/node_modules/package-${p}`, 9_000);
    }
    add("workspaces/app/src", 12_000);
    add("chats/main", 7_000);
    add("skills/big", 5_000);
    add("skills/small", 10);
    expect(counts.total).toBe(294_010);
    expect(tooManyFilesMessage(counts.total, 250_000, counts)).toBe(
      "This backup would hold about 294,010 files, more than the 250,000 a restore reads. The folders with the most files: " +
        "workspaces/app/node_modules: 180,000 files; workspaces/web/node_modules: 90,000 files; workspaces/app/src: 12,000 files; " +
        "chats/main: 7,000 files; skills/big: 5,000 files. Clean them up or leave them out, then try again.",
    );
  });

  it("refuses to parse a manifest larger than a restore reads", () => {
    const dir = path.join(tmp, "big-manifest");
    fs.mkdirSync(dir);
    const file = path.join(dir, "manifest.json");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, MAX_MANIFEST_BYTES + 1);
    expect(() => readMasterManifest(dir)).toThrow(/larger than a restore reads/);
  });

  it("refuses to read an entity file larger than a restore holds in memory", async () => {
    const { validateStagedExport } = await import("./import-validate.js");
    const dir = path.join(tmp, "big-entity");
    fs.mkdirSync(path.join(dir, "skills", "a"), { recursive: true });
    const file = path.join(dir, "skills", "a", "SKILL.md");
    fs.writeFileSync(file, "");
    fs.truncateSync(file, MAX_IN_MEMORY_ENTRY_BYTES + 1);
    const master = masterManifest("bigexp", 1, [skillEntity("a", 1, "# a\n")]);
    // Named as an item the restore leaves out (read and hashed, it would be a checksum mismatch).
    expect(validateStagedExport(master as never, dir, 1)).toEqual([
      { entity: expect.objectContaining({ type: "skill", id: "a" }), problem: "too_large" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Space held by uploads
// ---------------------------------------------------------------------------

describe("an upload's held space", () => {
  it("goes back when its import is discarded", () => {
    const rec = staging.createImportRecord("operator");
    const release = vi.fn();
    staging.holdUploadSpace(rec.id, "upload-1", { release });
    staging.discardImportStaging(rec.id);
    expect(release).toHaveBeenCalledTimes(1);
    expect(staging.touchUploadSpace("upload-1")).toBe(false);
  });

  it("goes back after a spell with no chunk, and each chunk starts the spell again", () => {
    vi.useFakeTimers();
    const rec = staging.createImportRecord("operator");
    const release = vi.fn();
    staging.holdUploadSpace(rec.id, "upload-2", { release });
    vi.advanceTimersByTime(staging.UPLOAD_SPACE_IDLE_MS - 1000);
    expect(staging.touchUploadSpace("upload-2")).toBe(true);
    vi.advanceTimersByTime(staging.UPLOAD_SPACE_IDLE_MS - 1000);
    expect(release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2000);
    expect(release).toHaveBeenCalledTimes(1);
    expect(staging.touchUploadSpace("upload-2")).toBe(false);
  });
});
