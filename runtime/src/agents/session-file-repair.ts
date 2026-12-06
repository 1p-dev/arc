import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { recordLoopHolder } from "../infra/loop-holders.js";
import {
  advancePreCompactionMetadataForLinearAppend,
  clonePreCompactionMetadata,
  createPreCompactionMetadataScanBuilder,
  resetTranscriptPreCompactionMetadataForTests,
  setTranscriptPreCompactionMetadata,
  type TranscriptPreCompactionMetadata,
} from "../sessions/session-manager-tail.js";
import { openTranscript, readTranscriptFile } from "../sessions/transcript-file.js";
import { readTranscriptLinesOffLoop } from "../sessions/transcript-line-stream.js";
import { onSessionTranscriptMutation, type TranscriptFileSnapshot } from "../sessions/transcript-mutations.js";
import { isTranscriptSeqEntry } from "../sessions/transcript-records.js";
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

type RepairWatermark = {
  snapshot: TranscriptFileSnapshot;
  verifiedBytes: number;
  headerValid: boolean;
  endsWithNewline: boolean;
  rawSeq: number;
  preCompactionMeta: TranscriptPreCompactionMetadata;
};

export type RebasableRepairWatermark = RepairWatermark;

const MAX_REPAIR_WATERMARKS = 1024;
const NEWLINE_BYTE = 0x0a;
const REPAIR_WATERMARKS = new Map<string, RepairWatermark>();
const IN_FLIGHT_WARMS = new Map<string, Promise<boolean>>();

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

function isSessionHeader(entry: unknown): entry is { type: string; id: string } {
  if (!entry || typeof entry !== "object") {
    return false;
  }
  const record = entry as { type?: unknown; id?: unknown };
  return record.type === "session" && typeof record.id === "string" && record.id.length > 0;
}

async function tryIncrementalWatermarkCheck(
  resolvedPath: string,
  cached: RepairWatermark,
): Promise<{ status: "clean" } | { status: "fallback" } | { status: "error"; err: unknown }> {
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
      return { status: "clean" };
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
  if (!sameFileIdentity(cached.snapshot, scan.snapshotAfter) || scan.snapshotAfter.size < cached.verifiedBytes) {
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
  return { status: "clean" };
}

export async function repairSessionFileIfNeeded(params: {
  sessionFile: string;
  warn?: (message: string) => void;
}): Promise<RepairReport> {
  const sessionFile = params.sessionFile.trim();
  if (!sessionFile) {
    return { repaired: false, droppedLines: 0, reason: "missing session file" };
  }
  const resolvedPath = path.resolve(sessionFile);

  const cached = REPAIR_WATERMARKS.get(resolvedPath);
  if (cached) {
    const inc = await tryIncrementalWatermarkCheck(resolvedPath, cached);
    if (inc.status === "clean") {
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
  }

  // THE SCAN IS STREAMED, and only the repair itself materialises the file.
  //
  // Warm turns hit the incremental watermark above and validate only newly
  // appended bytes. Cold turns (first turn after boot, inode change, shrink, or
  // malformed tail) stream the full file in 1 MB chunks with 10 ms `setImmediate`
  // yields, establish the watermark, and seed `transcript-seq`'s cache off-loop
  // so the next append avoids a synchronous `readFileSync` full-file scan.
  let droppedLines = 0;
  let parsedEntries = 0;
  let rawSeq = 0;
  let firstEntry: unknown;
  const preCompactionMetaBuilder = createPreCompactionMetadataScanBuilder();
  let scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>>;
  try {
    scan = await readTranscriptLinesOffLoop(resolvedPath, (line) => {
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
  } catch (err) {
    const code = (err as { code?: unknown } | undefined)?.code;
    if (code === "ENOENT") {
      return { repaired: false, droppedLines: 0, reason: "missing session file" };
    }
    const reason = `failed to read session file: ${err instanceof Error ? err.message : "unknown error"}`;
    params.warn?.(`session file repair skipped: ${reason} (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines: 0, reason };
  }

  if (scan.maxSliceMs >= 1) {
    recordLoopHolder("turn:session-repair:full", Math.round(scan.maxSliceMs));
  }

  if (parsedEntries === 0) {
    return { repaired: false, droppedLines, reason: "empty session file" };
  }

  if (!isSessionHeader(firstEntry)) {
    params.warn?.(`session file repair skipped: invalid session header (${path.basename(sessionFile)})`);
    return { repaired: false, droppedLines, reason: "invalid session header" };
  }

  if (droppedLines === 0) {
    if (!scan.changedUnderRead && scan.snapshotBefore && scan.snapshotAfter) {
      const preCompactionMeta = preCompactionMetaBuilder.finalize();
      setRepairWatermark(resolvedPath, {
        snapshot: scan.snapshotAfter,
        verifiedBytes: scan.snapshotAfter.size,
        headerValid: true,
        endsWithNewline: scan.endsWithNewline,
        rawSeq,
        preCompactionMeta,
      });
      setTranscriptPreCompactionMetadata(resolvedPath, scan.snapshotAfter, preCompactionMeta);
      seedSessionTranscriptSeqFromOffLoopScan({
        transcriptPath: resolvedPath,
        rawSeq,
        snapshotBefore: scan.snapshotBefore,
        snapshotAfter: scan.snapshotAfter,
      });
    }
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
    }

    let droppedLines = 0;
    let parsedEntries = 0;
    let rawSeq = 0;
    let firstEntry: unknown;
    const preCompactionMetaBuilder = createPreCompactionMetadataScanBuilder();
    let scan: Awaited<ReturnType<typeof readTranscriptLinesOffLoop>>;
    try {
      scan = await readTranscriptLinesOffLoop(resolvedPath, (line) => {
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
    } catch {
      return false;
    }

    if (scan.maxSliceMs >= 1) {
      recordLoopHolder("transcript:warm:full", Math.round(scan.maxSliceMs));
    }
    if (scan.changedUnderRead || !scan.snapshotBefore || !scan.snapshotAfter) {
      return false;
    }
    if (droppedLines === 0 && parsedEntries > 0 && isSessionHeader(firstEntry)) {
      const preCompactionMeta = preCompactionMetaBuilder.finalize();
      setRepairWatermark(resolvedPath, {
        snapshot: scan.snapshotAfter,
        verifiedBytes: scan.snapshotAfter.size,
        headerValid: true,
        endsWithNewline: scan.endsWithNewline,
        rawSeq,
        preCompactionMeta,
      });
      setTranscriptPreCompactionMetadata(resolvedPath, scan.snapshotAfter, preCompactionMeta);
    }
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
