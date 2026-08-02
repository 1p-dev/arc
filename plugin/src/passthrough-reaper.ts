/**
 * Permanent retention cleanup for the internal passthrough agent.
 *
 * A candidate is eligible only when authoritative passthrough metadata says it
 * is at least 72 hours old. Cleanup is exact-key and generation-bound: delete
 * and verify the runtime row first, then remove every proven transcript
 * generation and its paging index, then remove the exact catalogue metadata.
 * A file found only by directory enumeration is never a deletion candidate.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  captureChatTrashProof,
  dropCapturedChatTrashHistoryIndexes,
  getChatCatalogDb,
  verifyCapturedChatTrashGenerationsAbsent,
  type ChatTrashProofSnapshotV1,
} from "openclaw/plugin-sdk/chat-catalog";
import {
  loadConfig,
  resolveStorePath,
  SessionStore,
  type SessionEntry,
} from "openclaw/plugin-sdk/config-runtime";

import { getDb as getOrchestrationDb, sqlParams } from "./db.js";
import { REPORT_PRUNE_SEED_SQL } from "./report-prune.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const PASSTHROUGH_SESSION_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:`;
const RETENTION_MS = 72 * 60 * 60 * 1000;
const REAP_INTERVAL_MS = 60 * 60 * 1000;

type ReaperSessionEntry = SessionEntry & {
  createdAt?: unknown;
};

type CatalogueCandidate = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  updatedAt: string;
};

type ReapCandidate = {
  source: "store" | "catalogue";
  sessionKey: string;
  sessionId: string;
  sessionFile?: string;
  timestampMs: number;
  storeEntry?: ReaperSessionEntry;
};

interface Logger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

export type PassthroughReapResult = Readonly<{
  scannedStoreRows: number;
  expiredCandidates: number;
  removed: number;
  deferred: number;
}>;

export type PassthroughReaperDependencies = {
  now: () => number;
  resolvePassthroughStorePath: () => string;
  scanStore: (
    storePath: string,
    visit: (sessionKey: string, entry: ReaperSessionEntry) => void,
  ) => void;
  readStoreEntry: (storePath: string, sessionKey: string) => ReaperSessionEntry | undefined;
  deleteStoreEntry: (storePath: string, sessionKey: string) => Promise<number>;
  restoreStoreEntryIfAbsent: (
    storePath: string,
    sessionKey: string,
    entry: ReaperSessionEntry,
  ) => Promise<boolean>;
  listExpiredCatalogueRows: (cutoffIso: string) => Iterable<CatalogueCandidate>;
  assertMetadataIdentity: (sessionKey: string, sessionId: string) => void;
  deleteMetadataExact: (sessionKey: string, sessionId: string) => void;
  captureProof: typeof captureChatTrashProof;
  verifyAbsence: typeof verifyCapturedChatTrashGenerationsAbsent;
  dropHistoryIndexes: typeof dropCapturedChatTrashHistoryIndexes;
  unlink: (filePath: string) => Promise<void>;
  realpath: (filePath: string) => Promise<string>;
};

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  const value = (error as { code?: unknown }).code;
  return typeof value === "string" ? value : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toEpochMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function cleanSessionId(entry: ReaperSessionEntry | undefined): string {
  return typeof entry?.sessionId === "string" ? entry.sessionId.trim() : "";
}

function cleanSessionFile(entry: ReaperSessionEntry | undefined): string | undefined {
  return typeof entry?.sessionFile === "string" && entry.sessionFile.trim()
    ? entry.sessionFile.trim()
    : undefined;
}

function entryTimestamp(entry: ReaperSessionEntry | undefined): number {
  return toEpochMs(entry?.updatedAt ?? entry?.createdAt);
}

function isPassthroughSessionKey(sessionKey: string): boolean {
  return sessionKey.startsWith(PASSTHROUGH_SESSION_PREFIX);
}

function isInsideDirectory(directory: string, filePath: string): boolean {
  const relative = path.relative(directory, filePath);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function hasPassthroughSessionNamespace(filePath: string): boolean {
  const segments = path.resolve(filePath).split(/[\\/]+/).map((segment) => segment.toLowerCase());
  for (let index = 0; index + 2 < segments.length; index += 1) {
    if (
      segments[index] === "agents" &&
      segments[index + 1] === PASSTHROUGH_AGENT_ID &&
      segments[index + 2] === "sessions"
    ) {
      return true;
    }
  }
  return false;
}

function assertProofSafe(
  proof: ChatTrashProofSnapshotV1,
  candidate: ReapCandidate,
  canonicalStoreDirectory: string,
): void {
  if (
    proof.agentId !== PASSTHROUGH_AGENT_ID ||
    proof.sessionKey !== candidate.sessionKey ||
    proof.currentSessionId !== candidate.sessionId
  ) {
    throw new Error("passthrough_proof_identity_mismatch");
  }
  if (!isPassthroughSessionKey(proof.sessionKey)) {
    throw new Error("passthrough_session_key_namespace_mismatch");
  }
  if (
    !["complete", "current_absent"].includes(proof.lineageStatus) ||
    proof.probeErrors.length > 0 ||
    proof.issues.length > 0 ||
    !proof.generationIds.includes(candidate.sessionId)
  ) {
    throw new Error(`passthrough_transcript_proof_${proof.lineageStatus}`);
  }
  for (const generation of proof.generations) {
    if (!proof.generationIds.includes(generation.sessionId)) {
      throw new Error("passthrough_proof_generation_mismatch");
    }
    for (const variant of generation.variants) {
      const resolved = path.resolve(variant.path);
      if (
        !isInsideDirectory(canonicalStoreDirectory, resolved) &&
        !hasPassthroughSessionNamespace(resolved)
      ) {
        throw new Error("passthrough_transcript_path_outside_namespace");
      }
    }
  }
}

type MetadataIdentity = {
  chat: { sessionId: string; agentId: string } | null;
  trash: {
    agentId: string;
    sessionKey: string;
    currentSessionId: string;
    parentKey: string | null;
  } | null;
  childCount: number;
};

function readMetadataIdentity(sessionKey: string): MetadataIdentity {
  const db = getChatCatalogDb();
  const chat = db
    .prepare("SELECT sessionId, agentId FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as { sessionId: string; agentId: string } | undefined;
  const trashRow = db
    .prepare(
      `SELECT parentKey, snapshotJson
         FROM trash_index
        WHERE entityType = 'chat' AND entityKey = ?`,
    )
    .get(sessionKey) as { parentKey: string | null; snapshotJson: string } | undefined;
  let trash: MetadataIdentity["trash"] = null;
  if (trashRow) {
    const snapshot = JSON.parse(trashRow.snapshotJson) as Record<string, unknown>;
    trash = {
      agentId: typeof snapshot.agentId === "string" ? snapshot.agentId : "",
      sessionKey: typeof snapshot.sessionKey === "string" ? snapshot.sessionKey : "",
      currentSessionId:
        typeof snapshot.currentSessionId === "string" ? snapshot.currentSessionId : "",
      parentKey: trashRow.parentKey,
    };
  }
  const children = db
    .prepare(
      `SELECT COUNT(*) AS count
         FROM trash_index
        WHERE entityType = 'chat' AND parentKey = ?`,
    )
    .get(sessionKey) as { count: number };
  return {
    chat: chat ?? null,
    trash,
    childCount: Number(children.count),
  };
}

function assertExactMetadataIdentity(sessionKey: string, sessionId: string): void {
  if (!isPassthroughSessionKey(sessionKey)) {
    throw new Error("passthrough_session_key_namespace_mismatch");
  }
  const identity = readMetadataIdentity(sessionKey);
  if (
    identity.chat &&
    (identity.chat.agentId !== PASSTHROUGH_AGENT_ID || identity.chat.sessionId !== sessionId)
  ) {
    throw new Error("passthrough_catalogue_identity_mismatch");
  }
  if (
    identity.trash &&
    (identity.trash.agentId !== PASSTHROUGH_AGENT_ID ||
      identity.trash.sessionKey !== sessionKey ||
      identity.trash.currentSessionId !== sessionId)
  ) {
    throw new Error("passthrough_trash_identity_mismatch");
  }
  if (identity.trash?.parentKey && !isPassthroughSessionKey(identity.trash.parentKey)) {
    throw new Error("passthrough_trash_parent_namespace_mismatch");
  }
  // This retention path is deliberately exact-key only. A Trash subtree is
  // never expanded here, even if a corrupt parent link points at the target.
  if (identity.childCount > 0) {
    throw new Error("passthrough_trash_children_present");
  }
}

function clearNudgeStateExact(sessionKey: string): void {
  const db = getOrchestrationDb();
  db.prepare("DELETE FROM session_nudge_state WHERE sessionKey = ?").run(...sqlParams(sessionKey));
  if (
    db
      .prepare("SELECT 1 FROM session_nudge_state WHERE sessionKey = ?")
      .get(...sqlParams(sessionKey))
  ) {
    throw new Error("passthrough_nudge_delete_unverified");
  }
}

function deleteMetadataExact(sessionKey: string, sessionId: string): void {
  clearNudgeStateExact(sessionKey);
  const db = getChatCatalogDb();
  const seedReportPrune = db.prepare(REPORT_PRUNE_SEED_SQL);
  db.exec("BEGIN IMMEDIATE");
  try {
    assertExactMetadataIdentity(sessionKey, sessionId);
    seedReportPrune.run(sessionKey, new Date().toISOString(), sessionId, sessionKey);
    db.prepare(
      `DELETE FROM trash_index
        WHERE entityType = 'chat' AND entityKey = ?
          AND snapshotVersion = 1
          AND json_extract(snapshotJson, '$.agentId') = ?
          AND json_extract(snapshotJson, '$.currentSessionId') = ?`,
    ).run(sessionKey, PASSTHROUGH_AGENT_ID, sessionId);
    db.prepare(
      "DELETE FROM session_index WHERE sessionKey = ? AND agentId = ? AND sessionId = ?",
    ).run(sessionKey, PASSTHROUGH_AGENT_ID, sessionId);
    const remaining = db
      .prepare("SELECT agentId, sessionId FROM session_index WHERE sessionKey = ?")
      .get(sessionKey) as { agentId: string; sessionId: string } | undefined;
    if (remaining) throw new Error("passthrough_catalogue_delete_unverified");
    db.prepare("DELETE FROM session_projects WHERE session_key = ?").run(sessionKey);
    if (
      db
        .prepare("SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?")
        .get(sessionKey) ||
      db.prepare("SELECT 1 FROM session_projects WHERE session_key = ?").get(sessionKey)
    ) {
      throw new Error("passthrough_metadata_delete_unverified");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function listExpiredCatalogueRows(cutoffIso: string): Iterable<CatalogueCandidate> {
  return getChatCatalogDb()
    .prepare(
      `SELECT sessionKey, sessionId, agentId, updatedAt
         FROM session_index
        WHERE agentId = ? AND updatedAt < ?
        ORDER BY updatedAt, sessionKey`,
    )
    .iterate(PASSTHROUGH_AGENT_ID, cutoffIso) as Iterable<CatalogueCandidate>;
}

const DEFAULT_DEPENDENCIES: PassthroughReaperDependencies = {
  now: Date.now,
  resolvePassthroughStorePath: () =>
    resolveStorePath(loadConfig().session?.store, { agentId: PASSTHROUGH_AGENT_ID }),
  scanStore: (storePath, visit) => {
    SessionStore.forEach(storePath, (row) => {
      visit(row.sessionKey, row.entry as ReaperSessionEntry);
    });
  },
  readStoreEntry: (storePath, sessionKey) =>
    SessionStore.get(storePath, sessionKey) as ReaperSessionEntry | undefined,
  deleteStoreEntry: (storePath, sessionKey) => SessionStore.delete(storePath, [sessionKey]),
  restoreStoreEntryIfAbsent: async (storePath, sessionKey, entry) => {
    await SessionStore.mutate(storePath, sessionKey, (existing) =>
      existing ? undefined : (entry as SessionEntry),
    );
    return Boolean(SessionStore.get(storePath, sessionKey));
  },
  listExpiredCatalogueRows,
  assertMetadataIdentity: assertExactMetadataIdentity,
  deleteMetadataExact,
  captureProof: captureChatTrashProof,
  verifyAbsence: verifyCapturedChatTrashGenerationsAbsent,
  dropHistoryIndexes: dropCapturedChatTrashHistoryIndexes,
  unlink: fs.unlink,
  realpath: fs.realpath,
};

async function canonicalDirectory(storePath: string, deps: PassthroughReaperDependencies) {
  const directory = path.resolve(path.dirname(storePath));
  try {
    return await deps.realpath(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return directory;
    throw error;
  }
}

function proofParent(entry: ReaperSessionEntry | undefined): {
  parentKey?: string;
  parentRelation?: "spawnedBy" | "parentSessionKey";
} {
  if (typeof entry?.spawnedBy === "string" && entry.spawnedBy.trim()) {
    return { parentKey: entry.spawnedBy.trim(), parentRelation: "spawnedBy" };
  }
  if (typeof entry?.parentSessionKey === "string" && entry.parentSessionKey.trim()) {
    return {
      parentKey: entry.parentSessionKey.trim(),
      parentRelation: "parentSessionKey",
    };
  }
  return {};
}

async function removeProofFiles(
  proof: ChatTrashProofSnapshotV1,
  deps: PassthroughReaperDependencies,
): Promise<void> {
  const paths = new Set<string>();
  for (const generation of proof.generations) {
    for (const variant of generation.variants) paths.add(variant.path);
  }
  for (const filePath of paths) {
    try {
      await deps.unlink(filePath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
}

async function restoreRetrySource(
  candidate: ReapCandidate,
  storePath: string,
  deps: PassthroughReaperDependencies,
  log: Logger,
): Promise<void> {
  if (candidate.source !== "store" || !candidate.storeEntry) return;
  try {
    if (
      !(await deps.restoreStoreEntryIfAbsent(storePath, candidate.sessionKey, candidate.storeEntry))
    ) {
      log.warn("[passthrough-reaper] failed to restore a retryable runtime marker");
    }
  } catch (error) {
    log.warn(
      `[passthrough-reaper] failed to restore a retryable runtime marker: ${errorMessage(error)}`,
    );
  }
}

async function processCandidate(params: {
  candidate: ReapCandidate;
  cutoff: number;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
  log: Logger;
}): Promise<boolean> {
  const { candidate, cutoff, storePath, canonicalStoreDirectory, deps, log } = params;
  let proof: ChatTrashProofSnapshotV1;
  try {
    deps.assertMetadataIdentity(candidate.sessionKey, candidate.sessionId);
    proof = deps.captureProof({
      sessionKey: candidate.sessionKey,
      agentId: PASSTHROUGH_AGENT_ID,
      currentSessionId: candidate.sessionId,
      storePath,
      sessionFile: candidate.sessionFile,
      ...proofParent(candidate.storeEntry),
    });
    assertProofSafe(proof, candidate, canonicalStoreDirectory);
  } catch (error) {
    log.warn(`[passthrough-reaper] candidate proof deferred: ${errorMessage(error)}`);
    return false;
  }

  let removedStoreRow = false;
  try {
    const current = deps.readStoreEntry(storePath, candidate.sessionKey);
    if (candidate.source === "store") {
      if (
        !current ||
        cleanSessionId(current) !== candidate.sessionId ||
        cleanSessionFile(current) !== candidate.sessionFile ||
        !(entryTimestamp(current) > 0 && entryTimestamp(current) < cutoff)
      ) {
        throw new Error("passthrough_store_identity_changed");
      }
      const removed = await deps.deleteStoreEntry(storePath, candidate.sessionKey);
      if (removed !== 1) throw new Error("passthrough_store_delete_count_unverified");
      removedStoreRow = true;
    } else if (current) {
      throw new Error("passthrough_orphan_store_row_reappeared");
    }
    if (deps.readStoreEntry(storePath, candidate.sessionKey)) {
      throw new Error("passthrough_store_delete_unverified");
    }
  } catch (error) {
    if (removedStoreRow) await restoreRetrySource(candidate, storePath, deps, log);
    log.warn(`[passthrough-reaper] store delete deferred: ${errorMessage(error)}`);
    return false;
  }

  try {
    await removeProofFiles(proof, deps);
    const absence = deps.verifyAbsence(proof);
    if (!absence.capturedGenerationsAbsent || absence.probeErrors.length > 0) {
      throw new Error(
        absence.probeErrors.length > 0
          ? "passthrough_transcript_absence_probe_failed"
          : "passthrough_transcript_remaining",
      );
    }
    const history = deps.dropHistoryIndexes(proof);
    if (!history.ok) throw new Error("passthrough_history_index_delete_failed");
  } catch (error) {
    if (removedStoreRow) await restoreRetrySource(candidate, storePath, deps, log);
    log.warn(`[passthrough-reaper] transcript cleanup deferred: ${errorMessage(error)}`);
    return false;
  }

  try {
    deps.deleteMetadataExact(candidate.sessionKey, candidate.sessionId);
  } catch (error) {
    log.warn(`[passthrough-reaper] metadata cleanup deferred: ${errorMessage(error)}`);
    return false;
  }
  return true;
}

/** Run one bounded, exact passthrough retention sweep. Exported for focused tests. */
export async function reapPassthroughSessionsOnce(
  log: Logger,
  dependencyOverrides: Partial<PassthroughReaperDependencies> = {},
): Promise<PassthroughReapResult> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  const now = deps.now();
  const cutoff = now - RETENTION_MS;
  const cutoffIso = new Date(cutoff).toISOString();
  const storePath = deps.resolvePassthroughStorePath();
  const canonicalStoreDirectory = await canonicalDirectory(storePath, deps);
  const storeKeys = new Set<string>();
  const candidates = new Map<string, ReapCandidate>();
  let scannedStoreRows = 0;

  try {
    deps.scanStore(storePath, (sessionKey, entry) => {
      scannedStoreRows += 1;
      storeKeys.add(sessionKey);
      if (!isPassthroughSessionKey(sessionKey)) return;
      const timestampMs = entryTimestamp(entry);
      const sessionId = cleanSessionId(entry);
      if (!(timestampMs > 0 && timestampMs < cutoff) || !sessionId) return;
      candidates.set(sessionKey, {
        source: "store",
        sessionKey,
        sessionId,
        sessionFile: cleanSessionFile(entry),
        timestampMs,
        storeEntry: entry,
      });
    });
  } catch (error) {
    log.warn(`[passthrough-reaper] scan failed: ${errorMessage(error)}`);
    return { scannedStoreRows, expiredCandidates: 0, removed: 0, deferred: 0 };
  }

  try {
    for (const row of deps.listExpiredCatalogueRows(cutoffIso)) {
      if (
        row.agentId !== PASSTHROUGH_AGENT_ID ||
        !isPassthroughSessionKey(row.sessionKey) ||
        storeKeys.has(row.sessionKey) ||
        candidates.has(row.sessionKey)
      ) {
        continue;
      }
      const timestampMs = toEpochMs(row.updatedAt);
      const sessionId = row.sessionId.trim();
      if (!(timestampMs > 0 && timestampMs < cutoff) || !sessionId) continue;
      candidates.set(row.sessionKey, {
        source: "catalogue",
        sessionKey: row.sessionKey,
        sessionId,
        timestampMs,
      });
    }
  } catch (error) {
    // Runtime-backed candidates remain safe to process. Catalogue-only retry
    // candidates wait for the next sweep if this secondary read fails.
    log.warn(`[passthrough-reaper] catalogue retry scan failed: ${errorMessage(error)}`);
  }

  let removed = 0;
  let deferred = 0;
  for (const candidate of candidates.values()) {
    if (
      await processCandidate({
        candidate,
        cutoff,
        storePath,
        canonicalStoreDirectory,
        deps,
        log,
      })
    ) {
      removed += 1;
    } else {
      deferred += 1;
    }
  }

  if (removed > 0 || deferred > 0) {
    log.info(
      `[passthrough-reaper] permanently removed ${removed} expired session(s); ` +
        `${deferred} deferred for a safe retry`,
    );
  }
  return {
    scannedStoreRows,
    expiredCandidates: candidates.size,
    removed,
    deferred,
  };
}

let intervalHandle: ReturnType<typeof setInterval> | null = null;

/** Start the hourly passthrough reaper. Safe to call more than once. */
export function startPassthroughReaper(log: Logger): void {
  if (intervalHandle) return;
  if ((globalThis as any).__reaperStarted) return;
  (globalThis as any).__reaperStarted = true;

  log.info(
    `[passthrough-reaper] starting (retention ${RETENTION_MS / 3_600_000}h, ` +
      `interval ${REAP_INTERVAL_MS / 60_000}m)`,
  );

  reapPassthroughSessionsOnce(log).catch((error) =>
    log.warn(`[passthrough-reaper] initial reap failed: ${errorMessage(error)}`),
  );
  intervalHandle = setInterval(() => {
    reapPassthroughSessionsOnce(log).catch((error) =>
      log.warn(`[passthrough-reaper] reap failed: ${errorMessage(error)}`),
    );
  }, REAP_INTERVAL_MS);
  intervalHandle.unref?.();
}
