import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import {
  getSessionTranscriptMutationCursor,
  invalidateSessionTranscriptMutation,
  MAX_SESSION_TRANSCRIPT_MUTATION_PATHS,
  onSessionTranscriptMutation,
  publishSessionTranscriptAppend,
  type SessionTranscriptInvalidationReason,
  type TranscriptFileSnapshot,
} from "./transcript-mutations.js";
import { isTranscriptSeqEntry } from "./transcript-records.js";

const TRACKER_INSTALLED = Symbol("openclaw.session.transcriptSeqTracker");
const APPEND_ENTRY_METHOD = "_appendEntry" as const;
const UTF8 = "utf8";
const NEWLINE = 0x0a;

type SessionManagerInternals = {
  [APPEND_ENTRY_METHOD]?: (entry: SessionEntry) => void;
  fileEntries?: unknown[];
  flushed?: boolean;
  [TRACKER_INSTALLED]?: boolean;
};

type TranscriptSeqState = {
  rawSeq: number;
  reliable: boolean;
  fileEntries: unknown[] | undefined;
  fileEntryCount: number | undefined;
  sessionFile?: string;
  snapshot?: TranscriptFileSnapshot;
  mutationGeneration?: number;
  mutationLineage?: number;
  lastEntryId?: string;
  lastEntrySeq?: number;
};

type MutationBeforeAppend = {
  path: string;
  snapshot: TranscriptFileSnapshot | undefined;
  generation: number;
  lineage: number;
  flushed: boolean;
};

type MutationProof =
  | {
      ok: true;
      snapshot: TranscriptFileSnapshot;
      generation: number;
      lineage: number;
    }
  | { ok: false };

type BigIntStatLike = {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  dev: bigint;
  ino: bigint;
};

type PersistedSeqSeed = {
  rawSeq: number;
  lastEntryId?: string;
  lastEntrySeq?: number;
  snapshot: TranscriptFileSnapshot;
  generation: number;
  lineage: number;
};

const TRACKER_STATES = new WeakMap<SessionManager, TranscriptSeqState>();
const PERSISTED_SEED_CACHE = new Map<string, PersistedSeqSeed>();
let FULL_REWRITE_RECOVERY = new WeakSet<SessionManager>();
let persistedSeedFullScans = 0;

onSessionTranscriptMutation((mutation) => {
  if (mutation.kind !== "append") {
    PERSISTED_SEED_CACHE.delete(mutation.path);
  }
});

function readFileEntries(sessionManager: SessionManager): unknown[] | undefined {
  return (sessionManager as unknown as SessionManagerInternals).fileEntries;
}

function resolveSessionFile(sessionManager: SessionManager): string | undefined {
  const sessionFile = sessionManager.getSessionFile();
  return typeof sessionFile === "string" && sessionFile.trim()
    ? path.resolve(sessionFile)
    : undefined;
}

function toTranscriptFileSnapshot(stat: BigIntStatLike): TranscriptFileSnapshot | undefined {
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

function snapshotTranscriptPath(transcriptPath: string): TranscriptFileSnapshot | undefined {
  try {
    return toTranscriptFileSnapshot(statSync(transcriptPath, { bigint: true }));
  } catch {
    return undefined;
  }
}

function snapshotTranscriptFd(fd: number): TranscriptFileSnapshot | undefined {
  try {
    return toTranscriptFileSnapshot(fstatSync(fd, { bigint: true }));
  } catch {
    return undefined;
  }
}

function snapshotsEqual(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return (
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function snapshotsShareFileIdentity(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return a.birthtimeNs === b.birthtimeNs && a.dev === b.dev && a.ino === b.ino;
}

function mutationCursorsEqual(
  seed: Pick<PersistedSeqSeed, "generation" | "lineage">,
  cursor: { generation: number; lineage: number },
): boolean {
  return seed.generation === cursor.generation && seed.lineage === cursor.lineage;
}

function cachePersistedSeed(transcriptPath: string, seed: PersistedSeqSeed): void {
  PERSISTED_SEED_CACHE.delete(transcriptPath);
  while (PERSISTED_SEED_CACHE.size >= MAX_SESSION_TRANSCRIPT_MUTATION_PATHS) {
    const oldestPath = PERSISTED_SEED_CACHE.keys().next().value as string | undefined;
    if (oldestPath === undefined) {
      break;
    }
    PERSISTED_SEED_CACHE.delete(oldestPath);
  }
  PERSISTED_SEED_CACHE.set(transcriptPath, seed);
}

function readCachedTranscriptSeed(
  transcriptPath: string,
  lastEntryId?: string,
): PersistedSeqSeed | undefined {
  const cached = PERSISTED_SEED_CACHE.get(transcriptPath);
  if (!cached || (lastEntryId && cached.lastEntryId !== lastEntryId)) {
    return undefined;
  }
  const snapshot = snapshotTranscriptPath(transcriptPath);
  const cursor = getSessionTranscriptMutationCursor(transcriptPath);
  if (
    !snapshot ||
    !snapshotsEqual(snapshot, cached.snapshot) ||
    !mutationCursorsEqual(cached, cursor)
  ) {
    PERSISTED_SEED_CACHE.delete(transcriptPath);
    return undefined;
  }
  PERSISTED_SEED_CACHE.delete(transcriptPath);
  PERSISTED_SEED_CACHE.set(transcriptPath, cached);
  return cached;
}

function readExact(fd: number, buffer: Buffer, position: number): boolean {
  let offset = 0;
  while (offset < buffer.length) {
    const bytesRead = readSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (bytesRead <= 0) {
      return false;
    }
    offset += bytesRead;
  }
  return true;
}

function verifyAppendedBytes(params: {
  path: string;
  from: TranscriptFileSnapshot;
  to: TranscriptFileSnapshot;
  expected: Buffer;
}): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(params.path, "r");
    const openedSnapshot = snapshotTranscriptFd(fd);
    if (!openedSnapshot || !snapshotsEqual(openedSnapshot, params.to)) {
      return undefined;
    }
    if (params.from.size > 0) {
      const previousByte = Buffer.alloc(1);
      if (!readExact(fd, previousByte, params.from.size - 1) || previousByte[0] !== NEWLINE) {
        return undefined;
      }
    }
    const actual = Buffer.alloc(params.expected.length);
    if (!readExact(fd, actual, params.from.size) || !actual.equals(params.expected)) {
      return undefined;
    }
    const finalFdSnapshot = snapshotTranscriptFd(fd);
    const finalPathSnapshot = snapshotTranscriptPath(params.path);
    if (
      !finalFdSnapshot ||
      !finalPathSnapshot ||
      !snapshotsEqual(finalFdSnapshot, params.to) ||
      !snapshotsEqual(finalPathSnapshot, params.to)
    ) {
      return undefined;
    }
    return createHash("sha256").update(actual).digest("hex");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function invalidateMutationPaths(
  paths: Array<string | undefined>,
  reason: SessionTranscriptInvalidationReason,
): void {
  for (const transcriptPath of new Set(paths.filter((value): value is string => Boolean(value)))) {
    invalidateSessionTranscriptMutation({ path: transcriptPath, reason });
  }
}

function captureMutationBeforeAppend(
  sessionManager: SessionManager,
): MutationBeforeAppend | undefined {
  const transcriptPath = resolveSessionFile(sessionManager);
  if (!transcriptPath) {
    return undefined;
  }
  const cursor = getSessionTranscriptMutationCursor(transcriptPath);
  return {
    path: transcriptPath,
    snapshot: snapshotTranscriptPath(transcriptPath),
    generation: cursor.generation,
    lineage: cursor.lineage,
    flushed: (sessionManager as unknown as SessionManagerInternals).flushed === true,
  };
}

function recordTranscriptMutation(
  sessionManager: SessionManager,
  before: MutationBeforeAppend | undefined,
  entry: SessionEntry,
): MutationProof {
  const currentPath = resolveSessionFile(sessionManager);
  if (!before && !currentPath) {
    return { ok: false };
  }
  if (!before || !currentPath || currentPath !== before.path) {
    invalidateMutationPaths([before?.path, currentPath], "reset");
    return { ok: false };
  }

  const after = snapshotTranscriptPath(currentPath);
  if (!before.snapshot || !after) {
    invalidateMutationPaths([currentPath], "replace");
    return { ok: false };
  }
  if (!before.flushed) {
    invalidateMutationPaths([currentPath], "non_append");
    return { ok: false };
  }
  if (!snapshotsShareFileIdentity(before.snapshot, after)) {
    invalidateMutationPaths([currentPath], "replace");
    return { ok: false };
  }
  if (after.size <= before.snapshot.size) {
    invalidateMutationPaths(
      [currentPath],
      after.size < before.snapshot.size ? "truncate" : "non_append",
    );
    return { ok: false };
  }

  const expected = Buffer.from(`${JSON.stringify(entry)}\n`, UTF8);
  if (after.size !== before.snapshot.size + expected.length) {
    invalidateMutationPaths([currentPath], "writer_gap");
    return { ok: false };
  }
  const appendSha256 = verifyAppendedBytes({
    path: currentPath,
    from: before.snapshot,
    to: after,
    expected,
  });
  if (!appendSha256) {
    invalidateMutationPaths([currentPath], "writer_gap");
    return { ok: false };
  }

  const certificate = publishSessionTranscriptAppend({
    path: currentPath,
    from: before.snapshot,
    to: after,
    byteStart: before.snapshot.size,
    byteEnd: after.size,
    appendSha256,
    entryId: entry.id,
    entryType: entry.type,
  });
  const cursor = getSessionTranscriptMutationCursor(currentPath);
  if (
    !certificate ||
    certificate.generation !== before.generation + 1 ||
    cursor.generation !== certificate.generation ||
    cursor.lineage !== before.lineage
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    snapshot: after,
    generation: certificate.generation,
    lineage: cursor.lineage,
  };
}

function readStableTranscriptSeed(
  transcriptPath: string,
  lastEntryId?: string,
): { rawSeq: number; lastEntrySeq?: number; snapshot: TranscriptFileSnapshot } | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, "r");
    persistedSeedFullScans += 1;
    const before = snapshotTranscriptFd(fd);
    if (!before) {
      return undefined;
    }
    const raw = readFileSync(fd, UTF8);
    const afterFd = snapshotTranscriptFd(fd);
    const afterPath = snapshotTranscriptPath(transcriptPath);
    if (
      !afterFd ||
      !afterPath ||
      !snapshotsEqual(before, afterFd) ||
      !snapshotsEqual(afterFd, afterPath)
    ) {
      return undefined;
    }

    let rawSeq = 0;
    let lastEntrySeq: number | undefined;
    for (const line of raw.split("\n")) {
      if (!line.trim()) {
        continue;
      }
      try {
        const entry = JSON.parse(line) as { id?: unknown };
        if (!isTranscriptSeqEntry(entry)) {
          continue;
        }
        rawSeq += 1;
        if (entry.id === lastEntryId) {
          lastEntrySeq = rawSeq;
        }
      } catch {
        // The paged reader also ignores malformed transcript rows.
      }
    }
    return {
      rawSeq,
      snapshot: afterFd,
      ...(lastEntrySeq === undefined ? {} : { lastEntrySeq }),
    };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function seedPersistedTranscript(
  transcriptPath: string,
  lastEntryId?: string,
): PersistedSeqSeed | undefined {
  const cached = readCachedTranscriptSeed(transcriptPath, lastEntryId);
  if (cached) {
    return cached;
  }
  const seed = readStableTranscriptSeed(transcriptPath, lastEntryId);
  if (!seed) {
    return undefined;
  }
  const cursor = getSessionTranscriptMutationCursor(transcriptPath);
  const persistedSeed: PersistedSeqSeed = {
    ...seed,
    generation: cursor.generation,
    lineage: cursor.lineage,
    ...(lastEntryId ? { lastEntryId } : {}),
  };
  cachePersistedSeed(transcriptPath, persistedSeed);
  return persistedSeed;
}

function rebuildTranscriptSeqState(
  sessionManager: SessionManager,
  lastEntryId?: string,
): TranscriptSeqState {
  const sessionFile = resolveSessionFile(sessionManager);
  const persistedSeed = sessionFile ? seedPersistedTranscript(sessionFile, lastEntryId) : undefined;
  let rawSeq = persistedSeed?.rawSeq ?? 0;
  let lastEntrySeq = persistedSeed?.lastEntrySeq;
  if (!persistedSeed) {
    for (const entry of sessionManager.getEntries()) {
      if (isTranscriptSeqEntry(entry)) {
        rawSeq += 1;
        if (entry.id === lastEntryId) {
          lastEntrySeq = rawSeq;
        }
      }
    }
  }
  const fileEntries = readFileEntries(sessionManager);
  const state: TranscriptSeqState = {
    rawSeq,
    reliable: sessionFile ? Boolean(persistedSeed) : true,
    fileEntries,
    fileEntryCount: fileEntries?.length,
    ...(sessionFile ? { sessionFile } : {}),
    ...(persistedSeed
      ? {
          snapshot: persistedSeed.snapshot,
          mutationGeneration: persistedSeed.generation,
          mutationLineage: persistedSeed.lineage,
        }
      : {}),
    ...(lastEntryId ? { lastEntryId } : {}),
    ...(lastEntrySeq === undefined ? {} : { lastEntrySeq }),
  };
  TRACKER_STATES.set(sessionManager, state);
  return state;
}

function ensureTranscriptSeqState(sessionManager: SessionManager): TranscriptSeqState {
  const state = TRACKER_STATES.get(sessionManager);
  if (!state) {
    return rebuildTranscriptSeqState(sessionManager);
  }
  const fileEntries = readFileEntries(sessionManager);
  const currentSessionFile = resolveSessionFile(sessionManager);
  if (
    fileEntries !== state.fileEntries ||
    fileEntries?.length !== state.fileEntryCount ||
    currentSessionFile !== state.sessionFile
  ) {
    invalidateMutationPaths([state.sessionFile, currentSessionFile], "reset");
    return rebuildTranscriptSeqState(sessionManager);
  }
  return state;
}

function recordAppendedEntry(
  sessionManager: SessionManager,
  stateBeforeAppend: TranscriptSeqState,
  entry: SessionEntry,
  appendTrusted: boolean,
  proof: MutationProof,
): void {
  const fileEntries = readFileEntries(sessionManager);
  const appendWasContiguous =
    fileEntries === stateBeforeAppend.fileEntries &&
    (fileEntries === undefined ||
      fileEntries.length === (stateBeforeAppend.fileEntryCount ?? 0) + 1);

  if (!appendWasContiguous) {
    rebuildTranscriptSeqState(sessionManager, entry.id);
    return;
  }

  stateBeforeAppend.fileEntries = fileEntries;
  stateBeforeAppend.fileEntryCount = fileEntries?.length;
  stateBeforeAppend.lastEntryId = entry.id;
  if (!stateBeforeAppend.reliable || !appendTrusted) {
    stateBeforeAppend.reliable = false;
    stateBeforeAppend.lastEntrySeq = undefined;
    return;
  }

  const consumesSeq = isTranscriptSeqEntry(entry);
  if (consumesSeq) {
    stateBeforeAppend.rawSeq += 1;
  }
  if (proof.ok) {
    stateBeforeAppend.snapshot = proof.snapshot;
    stateBeforeAppend.mutationGeneration = proof.generation;
    stateBeforeAppend.mutationLineage = proof.lineage;
  }
  stateBeforeAppend.lastEntrySeq = consumesSeq ? stateBeforeAppend.rawSeq : undefined;
  if (stateBeforeAppend.sessionFile && proof.ok) {
    cachePersistedSeed(stateBeforeAppend.sessionFile, {
      rawSeq: stateBeforeAppend.rawSeq,
      lastEntryId: entry.id,
      ...(stateBeforeAppend.lastEntrySeq === undefined
        ? {}
        : { lastEntrySeq: stateBeforeAppend.lastEntrySeq }),
      snapshot: proof.snapshot,
      generation: proof.generation,
      lineage: proof.lineage,
    });
  }
}

function isStateAlignedBeforeAppend(
  state: TranscriptSeqState,
  before: MutationBeforeAppend | undefined,
): boolean {
  if (!state.reliable) {
    return false;
  }
  if (!state.sessionFile) {
    return before === undefined;
  }
  return Boolean(
    before?.snapshot &&
    before.path === state.sessionFile &&
    state.snapshot &&
    snapshotsEqual(before.snapshot, state.snapshot) &&
    before.generation === state.mutationGeneration &&
    before.lineage === state.mutationLineage,
  );
}

/**
 * Install one tracker at SessionManager's central append boundary. Existing entries are counted
 * once from a stable transcript snapshot; normal appends then update the raw sequence in O(1).
 */
export function installSessionTranscriptSeqTracker(sessionManager: SessionManager): void {
  const internals = sessionManager as unknown as SessionManagerInternals;
  if (internals[TRACKER_INSTALLED]) {
    return;
  }

  rebuildTranscriptSeqState(sessionManager);
  const originalAppendEntry = internals[APPEND_ENTRY_METHOD]?.bind(sessionManager);
  if (!originalAppendEntry) {
    return;
  }

  internals[APPEND_ENTRY_METHOD] = (entry) => {
    const stateBeforeAppend = ensureTranscriptSeqState(sessionManager);
    const mutationBeforeAppend = captureMutationBeforeAppend(sessionManager);
    const stateAlignedBeforeAppend = isStateAlignedBeforeAppend(
      stateBeforeAppend,
      mutationBeforeAppend,
    );
    try {
      originalAppendEntry(entry);
    } catch (error) {
      stateBeforeAppend.reliable = false;
      invalidateMutationPaths(
        [mutationBeforeAppend?.path, resolveSessionFile(sessionManager)],
        "writer_gap",
      );
      throw error;
    }
    let proof: MutationProof = { ok: false };
    try {
      proof = recordTranscriptMutation(sessionManager, mutationBeforeAppend, entry);
    } catch {
      stateBeforeAppend.reliable = false;
      // Sequence metadata is an accelerator. A later pager read remains authoritative.
      invalidateMutationPaths(
        [mutationBeforeAppend?.path, resolveSessionFile(sessionManager)],
        "writer_gap",
      );
    }
    try {
      const isInMemoryAppend = !stateBeforeAppend.sessionFile && !mutationBeforeAppend;
      recordAppendedEntry(
        sessionManager,
        stateBeforeAppend,
        entry,
        stateAlignedBeforeAppend && (proof.ok || isInMemoryAppend),
        proof,
      );
    } catch {
      stateBeforeAppend.reliable = false;
      // Sequence metadata is an accelerator. A later pager read remains authoritative.
    }
  };
  internals[TRACKER_INSTALLED] = true;
}

/** Allow one authoritative rescan after a known full-file SessionManager rewrite. */
export function markSessionTranscriptSeqFullRewrite(sessionManager: SessionManager): void {
  FULL_REWRITE_RECOVERY.add(sessionManager);
}

/** Return an exact sequence only for the most recently tracked append. */
export function getSessionTranscriptSeqForEntry(
  sessionManager: SessionManager,
  entryId: string,
): number | undefined {
  let state = ensureTranscriptSeqState(sessionManager);
  // A new disk-backed Pi session, or a preserved user-only branch, is rewritten
  // in full when its first assistant arrives. That cannot satisfy the normal
  // one-line append proof. Recover once from the now-stable file instead of
  // leaving the tracker permanently unreliable for the rest of the run.
  const knownFullRewrite = FULL_REWRITE_RECOVERY.delete(sessionManager);
  if (
    !state.reliable &&
    (!state.snapshot || knownFullRewrite) &&
    state.sessionFile &&
    snapshotTranscriptPath(state.sessionFile)
  ) {
    state = rebuildTranscriptSeqState(sessionManager, entryId);
  }
  if (state.reliable && state.sessionFile) {
    const currentSnapshot = snapshotTranscriptPath(state.sessionFile);
    const currentCursor = getSessionTranscriptMutationCursor(state.sessionFile);
    if (
      !currentSnapshot ||
      !state.snapshot ||
      !snapshotsEqual(currentSnapshot, state.snapshot) ||
      currentCursor.generation !== state.mutationGeneration ||
      currentCursor.lineage !== state.mutationLineage
    ) {
      state.reliable = false;
    }
  }
  return state.reliable && state.lastEntryId === entryId ? state.lastEntrySeq : undefined;
}

export function resetSessionTranscriptSeqSeedCacheForTest(): void {
  PERSISTED_SEED_CACHE.clear();
  FULL_REWRITE_RECOVERY = new WeakSet<SessionManager>();
  persistedSeedFullScans = 0;
}

export function getSessionTranscriptSeqSeedCacheStatsForTest(): {
  entries: number;
  fullScans: number;
} {
  return { entries: PERSISTED_SEED_CACHE.size, fullScans: persistedSeedFullScans };
}
