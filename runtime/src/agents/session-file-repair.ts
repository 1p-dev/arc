import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { resolveStateDir } from "../config/paths.js";
import { recordLoopHolder } from "../infra/loop-holders.js";
import {
  advancePreCompactionMetadataForLinearAppend,
  clonePreCompactionMetadata,
  createPreCompactionMetadataScanBuilder,
  deserializeTranscriptPreCompactionMetadata,
  PRE_COMPACTION_META_SEMANTICS_VERSION,
  resetTranscriptPreCompactionMetadataForTests,
  serializeTranscriptPreCompactionMetadata,
  setTranscriptPreCompactionMetadata,
  type PreCompactionMetadataScanBuilder,
  type SerializedTranscriptPreCompactionMetadata,
  type TranscriptPreCompactionMetadata,
} from "../sessions/session-manager-tail.js";
import { openTranscript, readTranscriptFile } from "../sessions/transcript-file.js";
import { readTranscriptLinesOffLoop } from "../sessions/transcript-line-stream.js";
import { onSessionTranscriptMutation, type TranscriptFileSnapshot } from "../sessions/transcript-mutations.js";
import { isTranscriptSeqEntry, TRANSCRIPT_SEQ_SEMANTICS_VERSION } from "../sessions/transcript-records.js";
import {
  advanceSessionTranscriptSeqSeedFromOffLoopAppend,
  planTailTranscriptAppend,
  seedSessionTranscriptSeqFromOffLoopScan,
} from "../sessions/transcript-seq.js";

type RepairReport = {
  repaired: boolean;
  droppedLines: number;
  backupPath?: string;
  reason?: string;
};

export type RepairScanMode = "hit" | "incremental" | "full";

export type RepairScanStats = {
  mode: RepairScanMode;
  bytesScanned: number;
  durationMs: number;
};

type RepairWatermark = {
  snapshot: TranscriptFileSnapshot;
  verifiedBytes: number;
  headerValid: boolean;
  endsWithNewline: boolean;
  rawSeq: number;
  preCompactionMeta: TranscriptPreCompactionMetadata;
};

export type RebasableRepairWatermark = RepairWatermark;

type PersistedRepairWatermarkV1 = {
  version: 1;
  seqSemanticsVersion: number;
  preCompactionSemanticsVersion: number;
  transcriptPath: string;
  snapshot: TranscriptFileSnapshot;
  verifiedBytes: number;
  headerValid: true;
  endsWithNewline: boolean;
  sampleBytes: number;
  headSha256: string;
  tailSha256: string;
  rawSeq: number;
  preCompactionMeta: SerializedTranscriptPreCompactionMetadata;
};

const MAX_REPAIR_WATERMARKS = 1024;
const NEWLINE_BYTE = 0x0a;
const PERSISTED_WATERMARK_VERSION = 1;
const PERSISTED_WATERMARK_MIN_BYTES = 256 * 1024;
const PERSISTED_WATERMARK_SAMPLE_BYTES = 4096;
const PERSISTED_WATERMARK_MAX_FILES = 512;
const PERSISTED_WATERMARK_PRUNE_TARGET = 256;
const PERSISTED_WATERMARK_PRUNE_INTERVAL = 64;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const REPAIR_WATERMARKS = new Map<string, RepairWatermark>();
const IN_FLIGHT_WARMS = new Map<string, Promise<boolean>>();
let persistedWatermarkWriteCount = 0;

function resolvePersistedWatermarkCacheDir(): string | undefined {
  // Keep isolated unit tests from touching the user's real state dir unless
  // PLAYER_ONE_STATE_DIR is explicitly pointed at a test directory.
  if (process.env.VITEST && !process.env.PLAYER_ONE_STATE_DIR?.trim()) {
    return undefined;
  }
  return path.join(resolveStateDir(), "cache", "transcript-repair-watermarks");
}

function persistedWatermarkFilePath(resolvedTranscriptPath: string): string | undefined {
  const dir = resolvePersistedWatermarkCacheDir();
  if (!dir) {
    return undefined;
  }
  const digest = createHash("sha256").update(resolvedTranscriptPath).digest("hex");
  return path.join(dir, `${digest}.json`);
}

function unlinkPersistedRepairWatermark(resolvedTranscriptPath: string): void {
  const cacheFile = persistedWatermarkFilePath(resolvedTranscriptPath);
  if (!cacheFile) {
    return;
  }
  void fs.unlink(cacheFile).catch(() => undefined);
}

onSessionTranscriptMutation((mutation) => {
  if (mutation.kind === "append") {
    return;
  }
  // An unseeded tail append only adds a line at EOF; the already-verified prefix
  // `[0..verifiedBytes)` is untouched, so keeping the watermark lets the next
  // repair or warm pass verify only the appended bytes incrementally.
  if (mutation.kind === "invalidate" && mutation.reason === "unseeded_append") {
    return;
  }
  REPAIR_WATERMARKS.delete(mutation.path);
  if (mutation.kind !== "invalidate" || mutation.reason !== "evicted") {
    unlinkPersistedRepairWatermark(mutation.path);
  }
});

function setRepairWatermark(resolvedPath: string, watermark: RepairWatermark): void {
  REPAIR_WATERMARKS.delete(resolvedPath);
  while (REPAIR_WATERMARKS.size >= MAX_REPAIR_WATERMARKS) {
    const oldest = REPAIR_WATERMARKS.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    REPAIR_WATERMARKS.delete(oldest);
  }
  REPAIR_WATERMARKS.set(resolvedPath, watermark);
}

function sameFileIdentity(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sameFileSnapshot(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return sameFileIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function statToSnapshot(stat: {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  dev: bigint;
  ino: bigint;
}): TranscriptFileSnapshot | undefined {
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    birthtimeNs: stat.birthtimeNs.toString(),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
}

export function resetSessionFileRepairWatermarkForTests(): void {
  REPAIR_WATERMARKS.clear();
  resetTranscriptPreCompactionMetadataForTests();
}

/**
 * Snapshot an existing clean repair watermark if it matches `expectedSnapshot`
 * exactly. Used by bounded tail-truncate callers to rebase the watermark across
 * a verified truncation of a just-appended synthetic tail line.
 */
export function captureRepairWatermarkForRebase(
  sessionFile: string,
  expectedSnapshot: TranscriptFileSnapshot,
): RebasableRepairWatermark | undefined {
  const resolvedPath = path.resolve(sessionFile);
  const cached = REPAIR_WATERMARKS.get(resolvedPath);
  if (
    !cached ||
    !cached.headerValid ||
    cached.verifiedBytes !== expectedSnapshot.size ||
    !sameFileSnapshot(cached.snapshot, expectedSnapshot)
  ) {
    return undefined;
  }
  return {
    snapshot: cached.snapshot,
    verifiedBytes: cached.verifiedBytes,
    headerValid: cached.headerValid,
    endsWithNewline: cached.endsWithNewline,
    rawSeq: cached.rawSeq,
    preCompactionMeta: clonePreCompactionMetadata(cached.preCompactionMeta),
  };
}

/**
 * Restore a previously captured watermark after a verified bounded tail-truncate
 * returned the file to `watermark.verifiedBytes` on the same inode.
 *
 * Assumes no out-of-band same-inode in-place prefix edit happened between
 * snapshot capture and safe-seam removal during the same turn (Arc's own
 * writers serialize under `sessionLock`).
 */
export function restoreRebasedRepairWatermarkAfterTruncate(params: {
  sessionFile: string;
  watermark: RebasableRepairWatermark;
  postTruncateSnapshot: TranscriptFileSnapshot;
}): void {
  const { watermark, postTruncateSnapshot } = params;
  if (
    !watermark.headerValid ||
    !sameFileIdentity(watermark.snapshot, postTruncateSnapshot) ||
    postTruncateSnapshot.size !== watermark.verifiedBytes
  ) {
    return;
  }
  const resolvedPath = path.resolve(params.sessionFile);
  const rebased: RepairWatermark = {
    snapshot: postTruncateSnapshot,
    verifiedBytes: watermark.verifiedBytes,
    headerValid: true,
    endsWithNewline: watermark.endsWithNewline,
    rawSeq: watermark.rawSeq,
    preCompactionMeta: clonePreCompactionMetadata(watermark.preCompactionMeta),
  };
  setRepairWatermark(resolvedPath, rebased);
  setTranscriptPreCompactionMetadata(resolvedPath, postTruncateSnapshot, rebased.preCompactionMeta);
  seedSessionTranscriptSeqFromOffLoopScan({
    transcriptPath: resolvedPath,
    rawSeq: rebased.rawSeq,
    snapshotBefore: postTruncateSnapshot,
    snapshotAfter: postTruncateSnapshot,
  });
}

function isValidSnapshotObject(raw: unknown): raw is TranscriptFileSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const s = raw as Record<string, unknown>;
  return (
    typeof s.size === "number" &&
    Number.isInteger(s.size) &&
    s.size > 0 &&
    typeof s.mtimeNs === "string" &&
    s.mtimeNs.length > 0 &&
    typeof s.ctimeNs === "string" &&
    s.ctimeNs.length > 0 &&
    typeof s.birthtimeNs === "string" &&
    s.birthtimeNs.length > 0 &&
    typeof s.dev === "string" &&
    s.dev.length > 0 &&
    typeof s.ino === "string" &&
    s.ino.length > 0
  );
}

async function readExactFromHandle(
  handle: Awaited<ReturnType<typeof openTranscript>>,
  length: number,
  position: number,
): Promise<Buffer | undefined> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      return undefined;
    }
    offset += bytesRead;
  }
  return buffer;
}

async function readHeadAndTailFingerprints(
  handle: Awaited<ReturnType<typeof openTranscript>>,
  size: number,
): Promise<
  | {
      sampleBytes: number;
      headSha256: string;
      tailSha256: string;
      endsWithNewline: boolean;
    }
  | undefined
> {
  if (size <= 0) {
    return undefined;
  }
  const sampleBytes = Math.min(PERSISTED_WATERMARK_SAMPLE_BYTES, size);
  const head = await readExactFromHandle(handle, sampleBytes, 0);
  if (!head) {
    return undefined;
  }
  const tail = sampleBytes === size ? head : await readExactFromHandle(handle, sampleBytes, size - sampleBytes);
  if (!tail) {
    return undefined;
  }
  return {
    sampleBytes,
    headSha256: createHash("sha256").update(head).digest("hex"),
    tailSha256: createHash("sha256").update(tail).digest("hex"),
    endsWithNewline: tail[tail.length - 1] === NEWLINE_BYTE,
  };
}

/**
 * Atomically persist a verified clean watermark for large transcripts so a
 * gateway restart does not re-scan 100 MB+ files when the file on disk is
 * completely unchanged. Best-effort: cache I/O failures never break turns.
 */
async function persistRepairWatermark(resolvedPath: string, watermark: RepairWatermark): Promise<void> {
  if (
    !watermark.headerValid ||
    watermark.verifiedBytes < PERSISTED_WATERMARK_MIN_BYTES ||
    watermark.verifiedBytes !== watermark.snapshot.size
  ) {
    return;
  }
  const cacheFile = persistedWatermarkFilePath(resolvedPath);
  if (!cacheFile) {
    return;
  }
  let handle: Awaited<ReturnType<typeof openTranscript>> | undefined;
  let fingerprints:
    | {
        sampleBytes: number;
        headSha256: string;
        tailSha256: string;
        endsWithNewline: boolean;
      }
    | undefined;
  try {
    handle = await openTranscript(resolvedPath);
    const statBefore = statToSnapshot(await handle.stat({ bigint: true }));
    if (!statBefore || !sameFileSnapshot(watermark.snapshot, statBefore)) {
      return;
    }
    fingerprints = await readHeadAndTailFingerprints(handle, statBefore.size);
    const statAfter = statToSnapshot(await handle.stat({ bigint: true }));
    if (!fingerprints || !statAfter || !sameFileSnapshot(watermark.snapshot, statAfter)) {
      return;
    }
  } catch {
    return;
  } finally {
    await handle?.close().catch(() => undefined);
  }

  const payload: PersistedRepairWatermarkV1 = {
    version: PERSISTED_WATERMARK_VERSION,
    seqSemanticsVersion: TRANSCRIPT_SEQ_SEMANTICS_VERSION,
    preCompactionSemanticsVersion: PRE_COMPACTION_META_SEMANTICS_VERSION,
    transcriptPath: resolvedPath,
    snapshot: watermark.snapshot,
    verifiedBytes: watermark.verifiedBytes,
    headerValid: true,
    endsWithNewline: fingerprints.endsWithNewline,
    sampleBytes: fingerprints.sampleBytes,
    headSha256: fingerprints.headSha256,
    tailSha256: fingerprints.tailSha256,
    rawSeq: watermark.rawSeq,
    preCompactionMeta: serializeTranscriptPreCompactionMetadata(watermark.preCompactionMeta),
  };

  const cacheDir = path.dirname(cacheFile);
  const tmpPath = `${cacheFile}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(tmpPath, JSON.stringify(payload), { encoding: "utf-8", mode: 0o600 });
    await fs.rename(tmpPath, cacheFile);
    persistedWatermarkWriteCount += 1;
    if (persistedWatermarkWriteCount % PERSISTED_WATERMARK_PRUNE_INTERVAL === 0) {
      await pruneExcessPersistedWatermarks(cacheDir);
    }
  } catch {
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

/**
 * Bound on-disk cache growth when transcripts are archived or deleted: when
 * the cache directory exceeds `PERSISTED_WATERMARK_MAX_FILES`, drop oldest
 * entries down to `PERSISTED_WATERMARK_PRUNE_TARGET` (best-effort).
 */
async function pruneExcessPersistedWatermarks(cacheDir: string): Promise<void> {
  try {
    const names = (await fs.readdir(cacheDir)).filter((name) => name.endsWith(".json"));
    if (names.length <= PERSISTED_WATERMARK_MAX_FILES) {
      return;
    }
    const stats = await Promise.all(
      names.map(async (name) => {
        const fullPath = path.join(cacheDir, name);
        try {
          const stat = await fs.stat(fullPath);
          return { fullPath, mtimeMs: stat.mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );
    const live = stats.filter((entry): entry is { fullPath: string; mtimeMs: number } => Boolean(entry));
    live.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = live.slice(0, Math.max(0, live.length - PERSISTED_WATERMARK_PRUNE_TARGET));
    await Promise.all(toRemove.map((entry) => fs.unlink(entry.fullPath).catch(() => undefined)));
  } catch {
    // Best-effort pruning; never fail a turn.
  }
}

type LoadedPersistedRepairWatermark =
  | { kind: "exact"; watermark: RepairWatermark; sampleBytesRead: number }
  | { kind: "appended"; watermark: RepairWatermark; sampleBytesRead: number };

/**
 * Load and strictly verify a persisted watermark against the live file on disk.
 *
 * Any difference in `dev`, `ino`, `birthtimeNs`, shrink (`size < verifiedBytes`),
 * same-size `mtimeNs`/`ctimeNs` drift, head 4 KB SHA-256, boundary-tail 4 KB
 * SHA-256, missing trailing newline at the persisted boundary, or post-read stat
 * stability rejects the cache file and forces a full repair scan so a damaged,
 * truncated, or externally-edited file can never skip repair.
 *
 * When the file grew on the same inode after the persisted watermark AND the
 * verified prefix `[0..verifiedBytes)` still ends in `\n` with matching head and
 * boundary-tail SHA-256 hashes, returns `kind: "appended"` so callers can run an
 * incremental check over only the appended delta bytes instead of re-scanning a
 * 100 MB+ transcript from byte 0.
 */
async function loadPersistedRepairWatermark(resolvedPath: string): Promise<LoadedPersistedRepairWatermark | undefined> {
  const cacheFile = persistedWatermarkFilePath(resolvedPath);
  if (!cacheFile) {
    return undefined;
  }
  let rawText: string;
  try {
    rawText = await fs.readFile(cacheFile, "utf-8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    unlinkPersistedRepairWatermark(resolvedPath);
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    unlinkPersistedRepairWatermark(resolvedPath);
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.version !== PERSISTED_WATERMARK_VERSION ||
    record.seqSemanticsVersion !== TRANSCRIPT_SEQ_SEMANTICS_VERSION ||
    record.preCompactionSemanticsVersion !== PRE_COMPACTION_META_SEMANTICS_VERSION ||
    record.transcriptPath !== resolvedPath ||
    record.headerValid !== true ||
    typeof record.endsWithNewline !== "boolean" ||
    typeof record.rawSeq !== "number" ||
    !Number.isInteger(record.rawSeq) ||
    record.rawSeq < 0 ||
    !isValidSnapshotObject(record.snapshot) ||
    record.verifiedBytes !== record.snapshot.size ||
    record.sampleBytes !== Math.min(PERSISTED_WATERMARK_SAMPLE_BYTES, record.snapshot.size) ||
    typeof record.headSha256 !== "string" ||
    !SHA256_HEX_RE.test(record.headSha256) ||
    typeof record.tailSha256 !== "string" ||
    !SHA256_HEX_RE.test(record.tailSha256)
  ) {
    unlinkPersistedRepairWatermark(resolvedPath);
    return undefined;
  }
  const preCompactionMeta = deserializeTranscriptPreCompactionMetadata(record.preCompactionMeta);
  if (!preCompactionMeta) {
    unlinkPersistedRepairWatermark(resolvedPath);
    return undefined;
  }

  let handle: Awaited<ReturnType<typeof openTranscript>> | undefined;
  try {
    handle = await openTranscript(resolvedPath);
    const statBefore = statToSnapshot(await handle.stat({ bigint: true }));
    if (!statBefore || !sameFileIdentity(record.snapshot, statBefore) || statBefore.size < record.snapshot.size) {
      unlinkPersistedRepairWatermark(resolvedPath);
      return undefined;
    }
    const isExact = statBefore.size === record.snapshot.size;
    if (isExact) {
      if (!sameFileSnapshot(record.snapshot, statBefore)) {
        unlinkPersistedRepairWatermark(resolvedPath);
        return undefined;
      }
    } else if (!record.endsWithNewline) {
      unlinkPersistedRepairWatermark(resolvedPath);
      return undefined;
    }
    const liveFingerprints = await readHeadAndTailFingerprints(handle, record.verifiedBytes);
    const statAfter = statToSnapshot(await handle.stat({ bigint: true }));
    if (
      !liveFingerprints ||
      !statAfter ||
      !sameFileSnapshot(statBefore, statAfter) ||
      liveFingerprints.sampleBytes !== record.sampleBytes ||
      liveFingerprints.headSha256 !== record.headSha256 ||
      liveFingerprints.tailSha256 !== record.tailSha256 ||
      liveFingerprints.endsWithNewline !== record.endsWithNewline ||
      (!isExact && !liveFingerprints.endsWithNewline)
    ) {
      unlinkPersistedRepairWatermark(resolvedPath);
      return undefined;
    }
    const sampleBytesRead =
      liveFingerprints.sampleBytes === record.verifiedBytes
        ? liveFingerprints.sampleBytes
        : liveFingerprints.sampleBytes * 2;
    if (isExact) {
      return {
        kind: "exact",
        sampleBytesRead,
        watermark: {
          snapshot: statAfter,
          verifiedBytes: statAfter.size,
          headerValid: true,
          endsWithNewline: record.endsWithNewline,
          rawSeq: record.rawSeq,
          preCompactionMeta,
        },
      };
    }
    return {
      kind: "appended",
      sampleBytesRead,
      watermark: {
        snapshot: record.snapshot,
        verifiedBytes: record.verifiedBytes,
        headerValid: true,
        endsWithNewline: true,
        rawSeq: record.rawSeq,
        preCompactionMeta,
      },
    };
  } catch (err) {
    if ((err as { code?: unknown } | undefined)?.code === "ENOENT") {
      unlinkPersistedRepairWatermark(resolvedPath);
    }
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

type FullOffLoopTranscriptScan = {
  scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>>;
  droppedLines: number;
  parsedEntries: number;
  rawSeq: number;
  firstEntry: unknown;
  preCompactionMetaBuilder: PreCompactionMetadataScanBuilder;
};

/**
 * Single shared off-loop full scan used by both `repairSessionFileIfNeeded` and
 * `warmTranscriptSeedFromWatermarkOrScan` so their parsing, sequence counting,
 * and clean-watermark criteria cannot drift apart.
 */
async function scanTranscriptOffLoop(
  resolvedPath: string,
  loopHolderName: "turn:session-repair:full" | "transcript:warm:full",
): Promise<FullOffLoopTranscriptScan> {
  let droppedLines = 0;
  let parsedEntries = 0;
  let rawSeq = 0;
  let firstEntry: unknown;
  const preCompactionMetaBuilder = createPreCompactionMetadataScanBuilder();
  const scan = await readTranscriptLinesOffLoop(resolvedPath, (line) => {
    if (!line.trim()) {
      return;
    }
    try {
      const entry = JSON.parse(line);
      if (parsedEntries === 0) {
        firstEntry = entry;
      }
      parsedEntries += 1;
      if (isTranscriptSeqEntry(entry)) {
        rawSeq += 1;
      }
      preCompactionMetaBuilder.observe(entry);
    } catch {
      droppedLines += 1;
    }
  });
  if (scan.maxSliceMs >= 1) {
    recordLoopHolder(loopHolderName, Math.round(scan.maxSliceMs));
  }
  return { scan, droppedLines, parsedEntries, rawSeq, firstEntry, preCompactionMetaBuilder };
}

async function recordCleanScanWatermark(resolvedPath: string, result: FullOffLoopTranscriptScan): Promise<void> {
  const { scan, droppedLines, parsedEntries, rawSeq, firstEntry, preCompactionMetaBuilder } = result;
  if (
    droppedLines !== 0 ||
    parsedEntries === 0 ||
    !isSessionHeader(firstEntry) ||
    scan.changedUnderRead ||
    !scan.snapshotBefore ||
    !scan.snapshotAfter
  ) {
    return;
  }
  const preCompactionMeta = preCompactionMetaBuilder.finalize();
  const nextWatermark: RepairWatermark = {
    snapshot: scan.snapshotAfter,
    verifiedBytes: scan.snapshotAfter.size,
    headerValid: true,
    endsWithNewline: scan.endsWithNewline,
    rawSeq,
    preCompactionMeta,
  };
  setRepairWatermark(resolvedPath, nextWatermark);
  setTranscriptPreCompactionMetadata(resolvedPath, scan.snapshotAfter, preCompactionMeta);
  seedSessionTranscriptSeqFromOffLoopScan({
    transcriptPath: resolvedPath,
    rawSeq,
    snapshotBefore: scan.snapshotBefore,
    snapshotAfter: scan.snapshotAfter,
  });
  await persistRepairWatermark(resolvedPath, nextWatermark);
}

function hydrateInMemoryFromPersistedWatermark(resolvedPath: string, watermark: RepairWatermark): void {
  setRepairWatermark(resolvedPath, watermark);
  setTranscriptPreCompactionMetadata(resolvedPath, watermark.snapshot, watermark.preCompactionMeta);
  seedSessionTranscriptSeqFromOffLoopScan({
    transcriptPath: resolvedPath,
    rawSeq: watermark.rawSeq,
    snapshotBefore: watermark.snapshot,
    snapshotAfter: watermark.snapshot,
  });
}

function isSessionHeader(entry: unknown): entry is { type: string; id: string } {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const record = entry as { type?: unknown; id?: unknown };
  return record.type === "session" && typeof record.id === "string" && record.id.length > 0;
}

type IncrementalWatermarkCheckResult =
  | { status: "clean"; mode: "hit" | "incremental"; bytesScanned: number }
  | { status: "fallback" }
  | { status: "error"; err: unknown };

async function tryIncrementalWatermarkCheck(
  resolvedPath: string,
  cached: RepairWatermark,
): Promise<IncrementalWatermarkCheckResult> {
  if (!cached.headerValid || cached.verifiedBytes <= 0) {
    return { status: "fallback" };
  }
  let current: TranscriptFileSnapshot | undefined;
  let boundaryIsNewline = false;
  let handle: Awaited<ReturnType<typeof openTranscript>> | undefined;
  try {
    handle = await openTranscript(resolvedPath);
    current = statToSnapshot(await handle.stat({ bigint: true }));
    if (!current || !sameFileIdentity(cached.snapshot, current)) {
      return { status: "fallback" };
    }
    if (sameFileSnapshot(cached.snapshot, current)) {
      setRepairWatermark(resolvedPath, cached);
      setTranscriptPreCompactionMetadata(resolvedPath, cached.snapshot, cached.preCompactionMeta);
      seedSessionTranscriptSeqFromOffLoopScan({
        transcriptPath: resolvedPath,
        rawSeq: cached.rawSeq,
        snapshotBefore: cached.snapshot,
        snapshotAfter: current,
      });
      return { status: "clean", mode: "hit", bytesScanned: 0 };
    }
    if (current.size <= cached.verifiedBytes || !cached.endsWithNewline) {
      return { status: "fallback" };
    }
    const boundary = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(boundary, 0, 1, cached.verifiedBytes - 1);
    boundaryIsNewline = bytesRead === 1 && boundary[0] === NEWLINE_BYTE;
  } catch (err) {
    return { status: "error", err };
  } finally {
    await handle?.close().catch(() => undefined);
  }
  if (!boundaryIsNewline) {
    return { status: "fallback" };
  }

  let droppedLines = 0;
  let appendedRawSeq = 0;
  let nonLinearAppend = false;
  const nextPreCompactionMeta = clonePreCompactionMetadata(cached.preCompactionMeta);
  let scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>>;
  try {
    scan = await readTranscriptLinesOffLoop(
      resolvedPath,
      (line) => {
        if (!line.trim()) {
          return;
        }
        try {
          const entry = JSON.parse(line);
          if (isTranscriptSeqEntry(entry)) {
            appendedRawSeq += 1;
          }
          if (!nonLinearAppend && !advancePreCompactionMetadataForLinearAppend(nextPreCompactionMeta, entry)) {
            nonLinearAppend = true;
          }
        } catch {
          droppedLines += 1;
        }
      },
      { startOffset: cached.verifiedBytes },
    );
  } catch (err) {
    return { status: "error", err };
  }

  if (scan.maxSliceMs >= 1) {
    recordLoopHolder("turn:session-repair:watermark", Math.round(scan.maxSliceMs));
  }
  if (droppedLines > 0 || nonLinearAppend || scan.changedUnderRead || !scan.snapshotAfter) {
    return { status: "fallback" };
  }
  if (!sameFileIdentity(cached.snapshot, scan.snapshotAfter) || scan.snapshotAfter.size <= cached.verifiedBytes) {
    return { status: "fallback" };
  }
  const nextRawSeq = cached.rawSeq + appendedRawSeq;
  setRepairWatermark(resolvedPath, {
    snapshot: scan.snapshotAfter,
    verifiedBytes: scan.snapshotAfter.size,
    headerValid: true,
    endsWithNewline: scan.endsWithNewline,
    rawSeq: nextRawSeq,
    preCompactionMeta: nextPreCompactionMeta,
  });
  setTranscriptPreCompactionMetadata(resolvedPath, scan.snapshotAfter, nextPreCompactionMeta);
  if (
    !advanceSessionTranscriptSeqSeedFromOffLoopAppend({
      transcriptPath: resolvedPath,
      fromSnapshot: cached.snapshot,
      toSnapshot: scan.snapshotAfter,
      appendedRawSeq,
    })
  ) {
    seedSessionTranscriptSeqFromOffLoopScan({
      transcriptPath: resolvedPath,
      rawSeq: nextRawSeq,
      snapshotBefore: scan.snapshotAfter,
      snapshotAfter: scan.snapshotAfter,
    });
  }
  return { status: "clean", mode: "incremental", bytesScanned: scan.bytesRead };
}

async function tryHydratePersistedRepairWatermark(resolvedPath: string): Promise<IncrementalWatermarkCheckResult> {
  const persisted = await loadPersistedRepairWatermark(resolvedPath);
  if (!persisted) {
    return { status: "fallback" };
  }
  if (persisted.kind === "exact") {
    hydrateInMemoryFromPersistedWatermark(resolvedPath, persisted.watermark);
    return { status: "clean", mode: "hit", bytesScanned: persisted.sampleBytesRead };
  }
  const inc = await tryIncrementalWatermarkCheck(resolvedPath, persisted.watermark);
  if (inc.status === "clean") {
    const updated = REPAIR_WATERMARKS.get(resolvedPath);
    if (updated) {
      await persistRepairWatermark(resolvedPath, updated);
    }
    return inc;
  }
  REPAIR_WATERMARKS.delete(resolvedPath);
  if (inc.status === "fallback" || (inc.err as { code?: unknown } | undefined)?.code === "ENOENT") {
    unlinkPersistedRepairWatermark(resolvedPath);
  }
  return inc;
}

export async function repairSessionFileIfNeeded(params: {
  sessionFile: string;
  warn?: (message: string) => void;
  onScan?: (stats: RepairScanStats) => void;
}): Promise<RepairReport> {
  const sessionFile = params.sessionFile.trim();
  if (!sessionFile) {
    return { repaired: false, droppedLines: 0, reason: "missing session file" };
  }
  const startedAt = performance.now();
  const reportScan = (mode: RepairScanMode, bytesScanned: number): void => {
    params.onScan?.({
      mode,
      bytesScanned,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    });
  };
  const resolvedPath = path.resolve(sessionFile);

  const cached = REPAIR_WATERMARKS.get(resolvedPath);
  if (cached) {
    const inc = await tryIncrementalWatermarkCheck(resolvedPath, cached);
    if (inc.status === "clean") {
      reportScan(inc.mode, inc.bytesScanned);
      return { repaired: false, droppedLines: 0 };
    }
    REPAIR_WATERMARKS.delete(resolvedPath);
    if (inc.status === "error") {
      const code = (inc.err as { code?: unknown } | undefined)?.code;
      if (code === "ENOENT") {
        return { repaired: false, droppedLines: 0, reason: "missing session file" };
      }
      const reason = `failed to read session file: ${inc.err instanceof Error ? inc.err.message : "unknown error"}`;
      params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
      return { repaired: false, droppedLines: 0, reason };
    }
  } else {
    const persisted = await tryHydratePersistedRepairWatermark(resolvedPath);
    if (persisted.status === "clean") {
      reportScan(persisted.mode, persisted.bytesScanned);
      return { repaired: false, droppedLines: 0 };
    }
    if (persisted.status === "error") {
      const code = (persisted.err as { code?: unknown } | undefined)?.code;
      if (code === "ENOENT") {
        return { repaired: false, droppedLines: 0, reason: "missing session file" };
      }
      const reason = `failed to read session file: ${persisted.err instanceof Error ? persisted.err.message : "unknown error"}`;
      params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
      return { repaired: false, droppedLines: 0, reason };
    }
  }

  // THE SCAN IS STREAMED, and only the repair itself materialises the file.
  //
  // Warm turns hit the incremental watermark above and validate only newly
  // appended bytes. Cold turns (first turn after boot, inode change, shrink, or
  // malformed tail) stream the full file in 64 KB chunks with 10 ms `setImmediate`
  // yields, establish the watermark, and seed `transcript-seq`'s cache off-loop
  // so the next append avoids a synchronous `readFileSync` full-file scan.
  let fullScan: FullOffLoopTranscriptScan;
  try {
    fullScan = await scanTranscriptOffLoop(resolvedPath, "turn:session-repair:full");
  } catch (err) {
    const code = (err as { code?: unknown } | undefined)?.code;
    if (code === "ENOENT") {
      return { repaired: false, droppedLines: 0, reason: "missing session file" };
    }
    const reason = `failed to read session file: ${err instanceof Error ? err.message : "unknown error"}`;
    params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines: 0, reason };
  }

  const { droppedLines, parsedEntries, firstEntry } = fullScan;

  if (parsedEntries === 0) {
    reportScan("full", fullScan.scan.bytesRead);
    return { repaired: false, droppedLines, reason: "empty session file" };
  }

  if (!isSessionHeader(firstEntry)) {
    reportScan("full", fullScan.scan.bytesRead);
    params.warn?.(`session file repair skipped: invalid session header (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines, reason: "invalid session header" };
  }

  if (droppedLines === 0) {
    await recordCleanScanWatermark(resolvedPath, fullScan);
    reportScan("full", fullScan.scan.bytesRead);
    return { repaired: false, droppedLines: 0 };
  }

  let content: string;
  try {
    // turn-path: whole-read allowed because this is the repair itself, not the
    // scan: it is reached only after the streamed scan above found a malformed
    // line, it rewrites the file, and its output is byte for byte what it has
    // always been (93d0935e9).
    content = await readTranscriptFile(sessionFile);
  } catch (err) {
    const reason = `failed to read session file: ${err instanceof Error ? err.message : "unknown error"}`;
    params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines, reason };
  }
  const entries: unknown[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Counted by the scan above; this pass only has to leave it out.
    }
  }
  const cleaned = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  const backupPath = `${sessionFile}.bak-${process.pid}-${Date.now()}`;
  const tmpPath = `${sessionFile}.repair-${process.pid}-${Date.now()}.tmp`;
  try {
    const stat = await fs.stat(sessionFile).catch(() => null);
    await fs.writeFile(backupPath, content, "utf-8");
    if (stat) {
      await fs.chmod(backupPath, stat.mode);
    }
    await fs.writeFile(tmpPath, cleaned, "utf-8");
    if (stat) {
      await fs.chmod(tmpPath, stat.mode);
    }
    await fs.rename(tmpPath, sessionFile);
    REPAIR_WATERMARKS.delete(resolvedPath);
    unlinkPersistedRepairWatermark(resolvedPath);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch (cleanupErr) {
      params.warn?.(
        `session file repair cleanup failed: ${cleanupErr instanceof Error ? cleanupErr.message : "unknown error"} (${path.basename(
          tmpPath,
        )})`,
      );
    }
    return {
      repaired: false,
      droppedLines,
      reason: `repair failed: ${err instanceof Error ? err.message : "unknown error"}`,
    };
  }

  params.warn?.(`session file repaired: dropped ${droppedLines} malformed line(s) (${path.basename(sessionFile)})`);
  reportScan("full", fullScan.scan.bytesRead);
  return { repaired: true, droppedLines, backupPath };
}

/**
 * Ensure `transcript-seq`'s cache is seeded for `transcriptPath` without
 * re-scanning the entire transcript when a warm repair watermark can advance
 * incrementally over only newly appended bytes, and coalescing concurrent cold
 * scans on the same path into a single off-loop pass that warms repair,
 * pre-compaction metadata, and sequence caches together.
 */
export async function warmTranscriptSeedFromWatermarkOrScan(transcriptPath: string): Promise<boolean> {
  const trimmed = transcriptPath.trim();
  if (!trimmed) {
    return false;
  }
  const resolvedPath = path.resolve(trimmed);
  if (planTailTranscriptAppend(resolvedPath)) {
    return true;
  }
  const existing = IN_FLIGHT_WARMS.get(resolvedPath);
  if (existing) {
    return await existing;
  }
  const run = (async (): Promise<boolean> => {
    if (planTailTranscriptAppend(resolvedPath)) {
      return true;
    }
    const cached = REPAIR_WATERMARKS.get(resolvedPath);
    if (cached) {
      const inc = await tryIncrementalWatermarkCheck(resolvedPath, cached);
      if (inc.status === "clean") {
        return Boolean(planTailTranscriptAppend(resolvedPath));
      }
      REPAIR_WATERMARKS.delete(resolvedPath);
      if (inc.status === "error") {
        return false;
      }
    } else {
      const persisted = await tryHydratePersistedRepairWatermark(resolvedPath);
      if (persisted.status === "clean") {
        return Boolean(planTailTranscriptAppend(resolvedPath));
      }
      if (persisted.status === "error") {
        return false;
      }
    }

    let fullScan: FullOffLoopTranscriptScan;
    try {
      fullScan = await scanTranscriptOffLoop(resolvedPath, "transcript:warm:full");
    } catch {
      return false;
    }

    const { scan, rawSeq } = fullScan;
    if (scan.changedUnderRead || !scan.snapshotBefore || !scan.snapshotAfter) {
      return false;
    }
    await recordCleanScanWatermark(resolvedPath, fullScan);
    return seedSessionTranscriptSeqFromOffLoopScan({
      transcriptPath: resolvedPath,
      rawSeq,
      snapshotBefore: scan.snapshotBefore,
      snapshotAfter: scan.snapshotAfter,
    });
  })();
  IN_FLIGHT_WARMS.set(resolvedPath, run);
  try {
    return await run;
  } finally {
    if (IN_FLIGHT_WARMS.get(resolvedPath) === run) {
      IN_FLIGHT_WARMS.delete(resolvedPath);
    }
  }
}

/**
 * Incrementally advance an existing in-memory repair watermark at clean turn
 * teardown and persist it to disk so a subsequent process restart verifies only
 * 8 KB of head/tail samples instead of rescanning the full transcript. Never
 * triggers a full-file scan; best-effort so turn teardown never fails.
 */
export async function refreshAndPersistSessionFileRepairWatermark(sessionFile: string): Promise<void> {
  const trimmed = sessionFile.trim();
  if (!trimmed) {
    return;
  }
  const resolvedPath = path.resolve(trimmed);
  const cached = REPAIR_WATERMARKS.get(resolvedPath);
  if (!cached) {
    return;
  }
  try {
    const inc = await tryIncrementalWatermarkCheck(resolvedPath, cached);
    if (inc.status === "clean") {
      const updated = REPAIR_WATERMARKS.get(resolvedPath);
      if (updated) {
        await persistRepairWatermark(resolvedPath, updated);
      }
      return;
    }
    REPAIR_WATERMARKS.delete(resolvedPath);
    unlinkPersistedRepairWatermark(resolvedPath);
  } catch {
    // Best-effort turn-end acceleration; never interfere with lock release.
  }
}
