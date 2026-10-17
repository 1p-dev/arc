/**
 * Permanent retention cleanup for the internal passthrough agent.
 *
 * Each stale passthrough-owned surface is retired with its own exact guard.
 * Fresh runtime, catalogue, Trash, or transcript evidence preserves the chat.
 * Proven transcript generations are removed; unproven files are left alone
 * while their stale runtime/catalogue references are retired terminally. A
 * file found only by directory enumeration is never a deletion candidate.
 */

import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isOperatorPassthroughSessionKey } from "../agents/policy/system-agents.js";
import { relativeWithin } from "../canon/paths.js";
import { getChatCatalogDb } from "../chat-catalog/store.js";
import { loadConfig } from "../config/io.js";
import { resolveStorePath, SessionStore } from "../config/sessions.js";
import type { SessionDbEntryReadResult as SessionStoreReadResult } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  captureChatTrashProof,
  createChatTrashProofCaptureContext,
  dropCapturedChatTrashHistoryIndexes,
  verifyCapturedChatTrashGenerationsAbsent,
  type ChatTrashProofSnapshotV1,
  type ChatTrashProofCaptureContext,
  type ChatTrashTranscriptVariantProof,
} from "../gateway/chat-trash-proof.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { REPORT_PRUNE_SEED_SQL } from "../trash/report-prune.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const PASSTHROUGH_SESSION_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:`;
const RETENTION_MS = 72 * 60 * 60 * 1000;
const REAP_INTERVAL_MS = 60 * 60 * 1000;
const MAX_CANDIDATES_PER_SWEEP = 500;
const RESERVED_CANDIDATES_PER_SOURCE = MAX_CANDIDATES_PER_SWEEP / 2;
const MAX_SCANNED_ROWS_PER_SOURCE_PER_SWEEP = MAX_CANDIDATES_PER_SWEEP;
const QUARANTINE_GRACE_MS = 2 * REAP_INTERVAL_MS;
const MAX_QUARANTINES_PER_SWEEP = 500;
const MAX_QUARANTINE_FAILURES = 3;
const QUARANTINE_MANIFEST_SUFFIX = ".quarantine.json";
const YIELD_EVERY_CANDIDATES = 25;

type ReaperSessionEntry = SessionEntry;

type StoreCandidateRow = {
  sessionKey: string;
  entry: ReaperSessionEntry;
};

type StoreCandidatePage = {
  rows: readonly StoreCandidateRow[];
  corruptRows: readonly {
    sessionKey: string;
    updatedAt: number;
    identity: string;
  }[];
  scanned: number;
};

type CatalogueCandidate = {
  sessionKey: string;
  sessionId: string;
  agentId: string;
  updatedAt: string;
};

type ReapCandidate = {
  source: "store" | "store_corrupt" | "catalogue";
  sessionKey: string;
  sessionId: string;
  sessionFile?: string;
  timestampMs: number;
  storeEntry?: ReaperSessionEntry;
  corruptStoreIdentity?: { updatedAt: number; identity: string };
};

type CatalogueIdentity = {
  sessionId: string;
  agentId: string;
  updatedAt: string;
  deletedAt: string | null;
};

type TrashIdentity = {
  parentKey: string | null;
  deletedAt: string;
  snapshotVersion: number;
  snapshotJson: string;
  agentId: string | null;
  sessionKey: string | null;
  currentSessionId: string | null;
  malformed: boolean;
};

export type MetadataIdentityExpectation = {
  catalogue: CatalogueIdentity | null;
  trash: TrashIdentity | null;
  childCount: number;
};

type MetadataDeleteResult = {
  catalogueDeleted: boolean;
  trashDeleted: boolean;
};

type QuarantineObservation = {
  size: number;
  mtimeMs: number;
  dev: number;
  ino: number;
};

type QuarantineManifestV1 = {
  version: 1;
  sessionKey: string;
  generationId: string;
  originalPath: string;
  observedAtMs: number;
  revalidations: number;
  failures: number;
  observation: QuarantineObservation;
  cleanup?: {
    proof: ChatTrashProofSnapshotV1;
    siblingQuarantinePaths: string[];
  };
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
  listStoreRows: (storePath: string, offset: number, limit: number) => StoreCandidatePage;
  readStoreEntry: (storePath: string, sessionKey: string) => SessionStoreReadResult;
  deleteStoreEntry: (
    storePath: string,
    sessionKey: string,
    expectation: { sessionId: string; updatedAt: number; sessionFile: string | null },
  ) => Promise<"deleted" | "missing" | "conflict">;
  deleteCorruptStoreEntry: (
    storePath: string,
    sessionKey: string,
    expectation: { updatedAt: number; identity: string },
  ) => Promise<"deleted" | "missing" | "conflict" | "unavailable">;
  restoreStoreEntryIfAbsent: (storePath: string, sessionKey: string, entry: ReaperSessionEntry) => Promise<boolean>;
  listExpiredCatalogueRows: (cutoffIso: string, offset: number, limit: number) => Iterable<CatalogueCandidate>;
  captureMetadataIdentity: (sessionKey: string) => MetadataIdentityExpectation;
  deleteMetadataExact: (
    sessionKey: string,
    expectation: MetadataIdentityExpectation,
    cutoffIso: string,
    allowTrashDelete: boolean,
  ) => MetadataDeleteResult;
  captureProof: typeof captureChatTrashProof;
  verifyAbsence: typeof verifyCapturedChatTrashGenerationsAbsent;
  dropHistoryIndexes: typeof dropCapturedChatTrashHistoryIndexes;
  unlink: (filePath: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  /**
   * One signature, like every other slot here. `typeof fs.lstat` carries the
   * three bigint overloads, and a function value can only satisfy an overloaded
   * type by matching all of them, so the slot could not be doubled without a
   * cast: the failure-injection case in passthrough-reaper.test.ts was
   * unassignable by construction. The reaper calls it with a path and nothing
   * else, and `fs.lstat` still assigns to this.
   */
  lstat: (filePath: string) => Promise<Stats>;
  realpath: (filePath: string) => Promise<string>;
  listDirectory: (directory: string) => Promise<string[]>;
  readTextFile: (filePath: string) => Promise<string>;
  writeTextFile: (filePath: string, content: string) => Promise<void>;
};

function errorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return null;
  }
  const value = (error as { code?: unknown }).code;
  return typeof value === "string" ? value : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toEpochMs(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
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
  return typeof entry?.sessionFile === "string" && entry.sessionFile.trim() ? entry.sessionFile.trim() : undefined;
}

function entryTimestamp(entry: ReaperSessionEntry | undefined): number {
  return toEpochMs(entry?.updatedAt);
}

function isPassthroughSessionKey(sessionKey: string): boolean {
  return sessionKey.startsWith(PASSTHROUGH_SESSION_PREFIX);
}

/**
 * Whether this sweep may take the key at all.
 *
 * The namespace check above is the safety assertion every proof and identity
 * guard below uses, and it stays exactly as broad as it was. This is the
 * narrower question the two candidate collectors ask: an `agent:passthrough:aa:`
 * key is a chat the operator started from the chat UI, it is listed in the
 * sidebar and it is never expired (operator ruling, 2026-09-04). Everything
 * else the agent serves -- Fold's file summaries, the auto-titler, provider
 * probes, the flowdown lint, the flow runtime, and any scope-less key -- expires
 * on the usual schedule.
 *
 * A quarantine an older build already opened is still drained: the transcript
 * has been moved aside by then and the drain finishes what it started.
 */
function isReapableSessionKey(sessionKey: string): boolean {
  return isPassthroughSessionKey(sessionKey) && !isOperatorPassthroughSessionKey(sessionKey);
}

/**
 * Strictly inside: the directory itself is not one of its own files.
 *
 * Through the canon API, because the store directory is derived from the
 * resolver while the session file path is PERSISTED in the session record --
 * and this side was already realpath-canonical while the other was not, so
 * after the 2026-09-02 spelling flip no candidate was ever proved deletable
 * and passthrough sessions stopped being reaped at all.
 */
function isInsideDirectory(directory: string, filePath: string): boolean {
  const relative = relativeWithin(directory, filePath);
  return relative !== null && relative.length > 0;
}

type ProofDisposition = "deletable" | "fresh" | "unproven";

function inspectProof(
  proof: ChatTrashProofSnapshotV1,
  candidate: ReapCandidate,
  canonicalStoreDirectory: string,
  cutoff: number,
): ProofDisposition {
  if (
    proof.agentId !== PASSTHROUGH_AGENT_ID ||
    proof.sessionKey !== candidate.sessionKey ||
    proof.currentSessionId !== candidate.sessionId
  ) {
    return "unproven";
  }
  if (!isPassthroughSessionKey(proof.sessionKey)) {
    return "unproven";
  }
  let pathsSafe = true;
  let hasFreshVariant = false;
  for (const generation of proof.generations) {
    if (!proof.generationIds.includes(generation.sessionId)) {
      pathsSafe = false;
    }
    for (const variant of generation.variants) {
      const resolved = path.resolve(variant.path);
      if (!isInsideDirectory(canonicalStoreDirectory, resolved)) {
        pathsSafe = false;
        continue;
      }
      if (variant.header.id !== generation.sessionId) {
        pathsSafe = false;
      }
      if (variant.mtimeMs >= cutoff) {
        hasFreshVariant = true;
      }
    }
  }
  if (hasFreshVariant) {
    return "fresh";
  }
  if (
    pathsSafe &&
    ["complete", "current_absent"].includes(proof.lineageStatus) &&
    proof.probeErrors.length === 0 &&
    proof.issues.length === 0 &&
    proof.generationIds.includes(candidate.sessionId)
  ) {
    return "deletable";
  }
  return "unproven";
}

function readMetadataIdentity(sessionKey: string): MetadataIdentityExpectation {
  const db = getChatCatalogDb();
  const catalogue = db
    .prepare("SELECT sessionId, agentId, updatedAt, deletedAt FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as CatalogueIdentity | undefined;
  const trashRow = db
    .prepare(
      `SELECT parentKey, deletedAt, snapshotVersion, snapshotJson
         FROM trash_index
        WHERE entityType = 'chat' AND entityKey = ?`,
    )
    .get(sessionKey) as
    | {
        parentKey: string | null;
        deletedAt: string;
        snapshotVersion: number;
        snapshotJson: string;
      }
    | undefined;
  let trash: TrashIdentity | null = null;
  if (trashRow) {
    try {
      const snapshot = JSON.parse(trashRow.snapshotJson) as Record<string, unknown>;
      trash = {
        ...trashRow,
        agentId: typeof snapshot.agentId === "string" ? snapshot.agentId : null,
        sessionKey: typeof snapshot.sessionKey === "string" ? snapshot.sessionKey : null,
        currentSessionId: typeof snapshot.currentSessionId === "string" ? snapshot.currentSessionId : null,
        malformed: false,
      };
    } catch {
      trash = {
        ...trashRow,
        agentId: null,
        sessionKey: null,
        currentSessionId: null,
        malformed: true,
      };
    }
  }
  const children = db
    .prepare(
      `SELECT COUNT(*) AS count
         FROM trash_index
        WHERE entityType = 'chat' AND parentKey = ?`,
    )
    .get(sessionKey) as { count: number };
  return {
    catalogue: catalogue ?? null,
    trash,
    childCount: children.count,
  };
}

function captureExactMetadataIdentity(sessionKey: string): MetadataIdentityExpectation {
  if (!isPassthroughSessionKey(sessionKey)) {
    throw new Error("passthrough_session_key_namespace_mismatch");
  }
  return readMetadataIdentity(sessionKey);
}

function hasFreshOwnedMetadata(sessionKey: string, expectation: MetadataIdentityExpectation, cutoff: number): boolean {
  const catalogue = expectation.catalogue;
  if (
    catalogue?.agentId === PASSTHROUGH_AGENT_ID &&
    (toEpochMs(catalogue.updatedAt) >= cutoff || toEpochMs(catalogue.deletedAt) >= cutoff)
  ) {
    return true;
  }
  const trash = expectation.trash;
  return Boolean(
    trash &&
    !trash.malformed &&
    trash.agentId === PASSTHROUGH_AGENT_ID &&
    trash.sessionKey === sessionKey &&
    toEpochMs(trash.deletedAt) >= cutoff,
  );
}

function deleteMetadataExact(
  sessionKey: string,
  expectation: MetadataIdentityExpectation,
  cutoffIso: string,
  allowTrashDelete: boolean,
): MetadataDeleteResult {
  const db = getChatCatalogDb();
  const seedReportPrune = db.prepare(REPORT_PRUNE_SEED_SQL);
  db.exec("BEGIN IMMEDIATE");
  try {
    let catalogueDeleted = false;
    const catalogue = expectation.catalogue;
    const cutoffMs = toEpochMs(cutoffIso);
    const catalogueUpdatedAtMs = toEpochMs(catalogue?.updatedAt);
    const catalogueUpdatedAtMalformed = Boolean(catalogue && !Number.isFinite(Date.parse(catalogue.updatedAt)));
    const catalogueDeletedAtMs = toEpochMs(catalogue?.deletedAt);
    if (
      catalogue?.agentId === PASSTHROUGH_AGENT_ID &&
      (catalogueUpdatedAtMalformed || catalogueUpdatedAtMs < cutoffMs) &&
      (!catalogue.deletedAt || catalogueDeletedAtMs === 0 || catalogueDeletedAtMs < cutoffMs)
    ) {
      const removedCatalogue = db
        .prepare(
          `DELETE FROM session_index
            WHERE sessionKey = ?
              AND agentId = ?
              AND sessionId = ?
              AND updatedAt = ?
              AND deletedAt IS ?`,
        )
        .run(sessionKey, PASSTHROUGH_AGENT_ID, catalogue.sessionId, catalogue.updatedAt, catalogue.deletedAt);
      catalogueDeleted = Number(removedCatalogue.changes ?? 0) === 1;
    }

    let trashDeleted = false;
    const trash = expectation.trash;
    if (
      allowTrashDelete &&
      trash &&
      !trash.malformed &&
      trash.snapshotVersion === 1 &&
      trash.agentId === PASSTHROUGH_AGENT_ID &&
      trash.sessionKey === sessionKey &&
      Boolean(trash.currentSessionId) &&
      toEpochMs(trash.deletedAt) > 0 &&
      toEpochMs(trash.deletedAt) < cutoffMs &&
      (!trash.parentKey || isPassthroughSessionKey(trash.parentKey)) &&
      expectation.childCount === 0
    ) {
      const removedTrash = db
        .prepare(
          `DELETE FROM trash_index
            WHERE entityType = 'chat'
              AND entityKey = ?
              AND parentKey IS ?
              AND deletedAt = ?
              AND snapshotVersion = ?
              AND snapshotJson = ?
              AND NOT EXISTS (
                SELECT 1 FROM trash_index AS child
                 WHERE child.entityType = 'chat' AND child.parentKey = ?
              )`,
        )
        .run(sessionKey, trash.parentKey, trash.deletedAt, trash.snapshotVersion, trash.snapshotJson, sessionKey);
      trashDeleted = Number(removedTrash.changes ?? 0) === 1;
    }

    const remainingCatalogue = db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(sessionKey);
    const reportPruneSessionId = catalogueDeleted
      ? catalogue?.sessionId.trim()
      : trashDeleted
        ? trash?.currentSessionId?.trim()
        : "";
    if (!remainingCatalogue && reportPruneSessionId) {
      seedReportPrune.run(sessionKey, new Date().toISOString(), reportPruneSessionId, sessionKey);
    }
    db.prepare(
      `DELETE FROM session_projects
        WHERE session_key = ?
          AND NOT EXISTS (SELECT 1 FROM session_index WHERE sessionKey = ?)
          AND NOT EXISTS (
            SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?
          )`,
    ).run(sessionKey, sessionKey, sessionKey);
    // The turn-number latch goes with the session. A passthrough run usually
    // has no catalogue row, so no report prune is seeded for it and the prune
    // slice's own delete never sees it (#784).
    db.prepare(
      `DELETE FROM session_turn_state
        WHERE sessionKey = ?
          AND NOT EXISTS (SELECT 1 FROM session_index WHERE sessionKey = ?)
          AND NOT EXISTS (
            SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?
          )`,
    ).run(sessionKey, sessionKey, sessionKey);
    db.exec("COMMIT");
    return { catalogueDeleted, trashDeleted };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function listExpiredCatalogueRows(_cutoffIso: string, offset: number, limit: number): Iterable<CatalogueCandidate> {
  return getChatCatalogDb()
    .prepare(
      `SELECT sessionKey, sessionId, agentId, updatedAt
         FROM session_index
        WHERE agentId = ?
        ORDER BY updatedAt, sessionKey
        LIMIT ? OFFSET ?`,
    )
    .iterate(PASSTHROUGH_AGENT_ID, limit, offset) as Iterable<CatalogueCandidate>;
}

const DEFAULT_DEPENDENCIES: PassthroughReaperDependencies = {
  now: Date.now,
  resolvePassthroughStorePath: () => resolveStorePath(loadConfig().session?.store, { agentId: PASSTHROUGH_AGENT_ID }),
  listStoreRows: (storePath, offset, limit) => {
    const page = SessionStore.listPage(storePath, { offset, limit, order: "oldest" });
    return {
      rows: page.rows as StoreCandidateRow[],
      corruptRows: page.corruptRows,
      scanned: page.scanned,
    };
  },
  readStoreEntry: (storePath, sessionKey) => SessionStore.getStrict(storePath, sessionKey),
  deleteStoreEntry: (storePath, sessionKey, expectation) =>
    SessionStore.deleteIfSessionId(storePath, sessionKey, expectation.sessionId, {
      expectedUpdatedAt: expectation.updatedAt,
      expectedSessionFile: expectation.sessionFile,
    }),
  deleteCorruptStoreEntry: (storePath, sessionKey, expectation) =>
    SessionStore.deleteCorrupt(storePath, sessionKey, expectation),
  restoreStoreEntryIfAbsent: async (storePath, sessionKey, entry) => {
    await SessionStore.mutate(storePath, sessionKey, (existing) => (existing ? undefined : entry));
    return SessionStore.getStrict(storePath, sessionKey).state === "found";
  },
  listExpiredCatalogueRows,
  captureMetadataIdentity: captureExactMetadataIdentity,
  deleteMetadataExact,
  captureProof: captureChatTrashProof,
  verifyAbsence: verifyCapturedChatTrashGenerationsAbsent,
  dropHistoryIndexes: dropCapturedChatTrashHistoryIndexes,
  unlink: fs.unlink,
  rename: fs.rename,
  lstat: fs.lstat,
  realpath: fs.realpath,
  listDirectory: (directory) => fs.readdir(directory),
  readTextFile: (filePath) => fs.readFile(filePath, "utf8"),
  writeTextFile: (filePath, content) => fs.writeFile(filePath, content, "utf8"),
};

async function canonicalDirectory(storePath: string, deps: PassthroughReaperDependencies) {
  const directory = path.resolve(path.dirname(storePath));
  try {
    return await deps.realpath(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return directory;
    }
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

async function readTranscriptHeaderId(filePath: string): Promise<string | null> {
  let descriptor: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    descriptor = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, 0);
    const text = buffer.toString("utf8", 0, bytesRead);
    const firstLine = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
    const parsed = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
    return parsed.type === "session" && typeof parsed.id === "string" ? parsed.id.trim() || null : null;
  } catch {
    return null;
  } finally {
    await descriptor?.close().catch(() => undefined);
  }
}

function sameVariantStat(
  stat: Awaited<ReturnType<typeof fs.lstat>>,
  variant: ChatTrashTranscriptVariantProof,
): boolean {
  return Number(stat.size) === variant.size && Math.trunc(Number(stat.mtimeMs)) === Math.trunc(variant.mtimeMs);
}

function quarantineObservation(stat: Awaited<ReturnType<typeof fs.lstat>>): QuarantineObservation {
  return {
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
    dev: Number(stat.dev),
    ino: Number(stat.ino),
  };
}

function sameQuarantineObservation(
  stat: Awaited<ReturnType<typeof fs.lstat>>,
  observation: QuarantineObservation,
): boolean {
  return (
    Number(stat.size) === observation.size &&
    Math.trunc(Number(stat.mtimeMs)) === Math.trunc(observation.mtimeMs) &&
    Number(stat.dev) === observation.dev &&
    Number(stat.ino) === observation.ino
  );
}

function parseQuarantineManifest(raw: string): QuarantineManifestV1 | null {
  try {
    const parsed = JSON.parse(raw) as Partial<QuarantineManifestV1>;
    const observation = parsed.observation;
    if (
      parsed.version !== 1 ||
      typeof parsed.sessionKey !== "string" ||
      !isPassthroughSessionKey(parsed.sessionKey) ||
      typeof parsed.generationId !== "string" ||
      !parsed.generationId.trim() ||
      typeof parsed.originalPath !== "string" ||
      !path.isAbsolute(parsed.originalPath) ||
      typeof parsed.observedAtMs !== "number" ||
      !Number.isFinite(parsed.observedAtMs) ||
      typeof parsed.revalidations !== "number" ||
      !Number.isInteger(parsed.revalidations) ||
      parsed.revalidations < 0 ||
      (parsed.failures !== undefined &&
        (typeof parsed.failures !== "number" || !Number.isInteger(parsed.failures) || parsed.failures < 0)) ||
      !observation ||
      ![observation.size, observation.mtimeMs, observation.dev, observation.ino].every(
        (value) => typeof value === "number" && Number.isFinite(value),
      )
    ) {
      return null;
    }
    const cleanup = parsed.cleanup;
    if (
      cleanup !== undefined &&
      (!cleanup ||
        cleanup.proof?.version !== 1 ||
        cleanup.proof.agentId !== PASSTHROUGH_AGENT_ID ||
        cleanup.proof.sessionKey !== parsed.sessionKey ||
        !Array.isArray(cleanup.siblingQuarantinePaths) ||
        !cleanup.siblingQuarantinePaths.every(
          (candidate) => typeof candidate === "string" && path.isAbsolute(candidate),
        ))
    ) {
      return null;
    }
    return { ...(parsed as QuarantineManifestV1), failures: parsed.failures ?? 0 };
  } catch {
    return null;
  }
}

async function removeFileBestEffort(filePath: string, deps: PassthroughReaperDependencies): Promise<void> {
  try {
    await deps.unlink(filePath);
  } catch {
    // A later sweep can retry material quarantine cleanup.
  }
}

async function retireQuarantineManifest(manifestPath: string, deps: PassthroughReaperDependencies): Promise<void> {
  const terminalPath = `${manifestPath}.${randomUUID()}.preserved`;
  try {
    await deps.rename(manifestPath, terminalPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      await removeFileBestEffort(manifestPath, deps);
    }
  }
}

async function writeQuarantineManifestAtomic(
  manifestPath: string,
  manifest: QuarantineManifestV1,
  deps: PassthroughReaperDependencies,
): Promise<void> {
  const temporaryPath = `${manifestPath}.${randomUUID()}.tmp`;
  try {
    await deps.writeTextFile(temporaryPath, JSON.stringify(manifest));
    await deps.rename(temporaryPath, manifestPath);
  } finally {
    await removeFileBestEffort(temporaryPath, deps);
  }
}

async function restoreQuarantinedFileBestEffort(
  quarantinePath: string,
  originalPath: string,
  deps: PassthroughReaperDependencies,
): Promise<"restored" | "original_exists" | "failed"> {
  try {
    await deps.lstat(originalPath);
    return "original_exists";
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      return "failed";
    }
  }
  try {
    await deps.rename(quarantinePath, originalPath);
    return "restored";
  } catch {
    // Preserve the quarantine rather than overwrite a path recreated by a live writer.
    return "failed";
  }
}

async function quarantineAndRemoveProofFiles(params: {
  proof: ChatTrashProofSnapshotV1;
  cutoff: number;
  now: number;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
}): Promise<{ removed: boolean; clean: boolean; historyDeferred: boolean }> {
  const variants = new Map<string, { generationId: string; variant: ChatTrashTranscriptVariantProof }>();
  for (const generation of params.proof.generations) {
    for (const variant of generation.variants) {
      variants.set(path.resolve(variant.path), { generationId: generation.sessionId, variant });
    }
  }

  let removed = false;
  let clean = true;
  const quarantined: Array<{
    manifest: QuarantineManifestV1;
    manifestPath: string;
    quarantinePath: string;
  }> = [];
  for (const [resolvedPath, captured] of variants) {
    let canonicalPath: string;
    let before: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      canonicalPath = await params.deps.realpath(resolvedPath);
      before = await params.deps.lstat(resolvedPath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        continue;
      }
      clean = false;
      continue;
    }
    if (
      canonicalPath !== resolvedPath ||
      !isInsideDirectory(params.canonicalStoreDirectory, canonicalPath) ||
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.mtimeMs >= params.cutoff ||
      !sameVariantStat(before, captured.variant) ||
      (await readTranscriptHeaderId(canonicalPath)) !== captured.generationId
    ) {
      clean = false;
      continue;
    }

    const quarantinePath = path.join(path.dirname(canonicalPath), `.passthrough-reaper-${randomUUID()}.quarantine`);
    const manifestPath = `${quarantinePath}.json`;
    const manifest: QuarantineManifestV1 = {
      version: 1,
      sessionKey: params.proof.sessionKey,
      generationId: captured.generationId,
      originalPath: canonicalPath,
      observedAtMs: params.now,
      revalidations: 0,
      failures: 0,
      observation: quarantineObservation(before),
    };
    try {
      await writeQuarantineManifestAtomic(manifestPath, manifest, params.deps);
    } catch {
      clean = false;
      continue;
    }
    try {
      await params.deps.rename(canonicalPath, quarantinePath);
    } catch (error) {
      await removeFileBestEffort(manifestPath, params.deps);
      if (errorCode(error) !== "ENOENT") {
        clean = false;
      }
      continue;
    }

    let quarantinedSafe = false;
    try {
      const after = await params.deps.lstat(quarantinePath);
      quarantinedSafe =
        after.isFile() &&
        !after.isSymbolicLink() &&
        after.mtimeMs < params.cutoff &&
        sameVariantStat(after, captured.variant) &&
        sameQuarantineObservation(after, manifest.observation) &&
        (await readTranscriptHeaderId(quarantinePath)) === captured.generationId;
    } catch {
      quarantinedSafe = false;
    }
    let metadataAbsent = false;
    try {
      const current = params.deps.readStoreEntry(params.storePath, params.proof.sessionKey);
      const metadata = params.deps.captureMetadataIdentity(params.proof.sessionKey);
      metadataAbsent = current.state === "missing" && !metadata.catalogue && !metadata.trash;
    } catch {
      metadataAbsent = false;
    }
    if (!quarantinedSafe || !metadataAbsent) {
      clean = false;
      const restored = await restoreQuarantinedFileBestEffort(quarantinePath, canonicalPath, params.deps);
      if (restored === "restored") {
        await removeFileBestEffort(manifestPath, params.deps);
      }
      continue;
    }
    // The source references are terminally retired now, but the inode remains
    // linked through quarantine. A later sweep removes it only after a full
    // grace period with unchanged identity and another metadata-absence check.
    removed = true;
    quarantined.push({ manifest, manifestPath, quarantinePath });
  }
  if (clean && quarantined.length > 0) {
    const cleanupOwner = quarantined.at(-1)!;
    try {
      await writeQuarantineManifestAtomic(
        cleanupOwner.manifestPath,
        {
          ...cleanupOwner.manifest,
          cleanup: {
            proof: params.proof,
            siblingQuarantinePaths: quarantined.map((item) => item.quarantinePath),
          },
        },
        params.deps,
      );
    } catch {
      clean = false;
    }
  }
  return { removed, clean, historyDeferred: quarantined.length > 0 };
}

function hasAnyMetadataReference(storeEntry: SessionStoreReadResult, metadata: MetadataIdentityExpectation): boolean {
  return Boolean(storeEntry.state !== "missing" || metadata.catalogue || metadata.trash);
}

function hasOwnedMetadataReference(
  sessionKey: string,
  storeEntry: SessionStoreReadResult,
  metadata: MetadataIdentityExpectation,
): boolean {
  return Boolean(
    storeEntry.state === "found" ||
    storeEntry.state === "corrupt" ||
    metadata.catalogue?.agentId === PASSTHROUGH_AGENT_ID ||
    (metadata.trash &&
      !metadata.trash.malformed &&
      metadata.trash.agentId === PASSTHROUGH_AGENT_ID &&
      metadata.trash.sessionKey === sessionKey),
  );
}

async function recordMatureQuarantineFailure(
  manifestPath: string,
  manifest: QuarantineManifestV1,
  deps: PassthroughReaperDependencies,
): Promise<void> {
  const failures = manifest.failures + 1;
  if (failures >= MAX_QUARANTINE_FAILURES) {
    await retireQuarantineManifest(manifestPath, deps);
    return;
  }
  try {
    await writeQuarantineManifestAtomic(manifestPath, { ...manifest, failures }, deps);
  } catch {
    await retireQuarantineManifest(manifestPath, deps);
  }
}

async function restoreForOwnedReference(params: {
  manifestPath: string;
  quarantinePath: string;
  originalPath: string;
  deps: PassthroughReaperDependencies;
}): Promise<void> {
  const restored = await restoreQuarantinedFileBestEffort(params.quarantinePath, params.originalPath, params.deps);
  if (restored === "restored") {
    await removeFileBestEffort(params.manifestPath, params.deps);
  } else {
    await retireQuarantineManifest(params.manifestPath, params.deps);
  }
}

async function cleanupSiblingsState(params: {
  manifest: QuarantineManifestV1;
  quarantinePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
}): Promise<"ready" | "wait" | "unsafe"> {
  const siblings = params.manifest.cleanup?.siblingQuarantinePaths ?? [];
  for (const siblingRaw of siblings) {
    const sibling = path.resolve(siblingRaw);
    if (sibling !== siblingRaw || !isInsideDirectory(params.canonicalStoreDirectory, sibling)) {
      return "unsafe";
    }
    if (sibling === params.quarantinePath) {
      continue;
    }
    try {
      await params.deps.lstat(`${sibling}.json`);
      return "wait";
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
    }
    try {
      await params.deps.lstat(sibling);
      return "unsafe";
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        throw error;
      }
    }
  }
  return "ready";
}

async function drainQuarantineManifest(params: {
  manifestPath: string;
  quarantinePath: string;
  now: number;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
  log: Logger;
}): Promise<boolean> {
  const { manifestPath, quarantinePath, now, storePath, canonicalStoreDirectory, deps, log } = params;
  let manifest: QuarantineManifestV1;
  try {
    const parsed = parseQuarantineManifest(await deps.readTextFile(manifestPath));
    if (!parsed) {
      await retireQuarantineManifest(manifestPath, deps);
      return false;
    }
    manifest = parsed;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      await retireQuarantineManifest(manifestPath, deps);
    }
    return false;
  }

  const originalPath = path.resolve(manifest.originalPath);
  if (originalPath !== manifest.originalPath || !isInsideDirectory(canonicalStoreDirectory, originalPath)) {
    await retireQuarantineManifest(manifestPath, deps);
    return false;
  }
  if (now - manifest.observedAtMs < QUARANTINE_GRACE_MS) {
    return false;
  }

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    const canonicalQuarantinePath = await deps.realpath(quarantinePath);
    stat = await deps.lstat(quarantinePath);
    if (
      canonicalQuarantinePath !== quarantinePath ||
      !isInsideDirectory(canonicalStoreDirectory, canonicalQuarantinePath) ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      (await readTranscriptHeaderId(canonicalQuarantinePath)) !== manifest.generationId
    ) {
      await retireQuarantineManifest(manifestPath, deps);
      return false;
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      await removeFileBestEffort(manifestPath, deps);
    } else {
      await recordMatureQuarantineFailure(manifestPath, manifest, deps);
    }
    return false;
  }

  let storeEntry: SessionStoreReadResult;
  let metadata: MetadataIdentityExpectation;
  try {
    storeEntry = deps.readStoreEntry(storePath, manifest.sessionKey);
    metadata = deps.captureMetadataIdentity(manifest.sessionKey);
  } catch {
    await recordMatureQuarantineFailure(manifestPath, manifest, deps);
    return false;
  }
  if (storeEntry.state === "unavailable") {
    await recordMatureQuarantineFailure(manifestPath, manifest, deps);
    return false;
  }
  if (hasAnyMetadataReference(storeEntry, metadata)) {
    if (hasOwnedMetadataReference(manifest.sessionKey, storeEntry, metadata)) {
      await restoreForOwnedReference({
        manifestPath,
        quarantinePath,
        originalPath,
        deps,
      });
    } else {
      await retireQuarantineManifest(manifestPath, deps);
    }
    return false;
  }

  try {
    await deps.lstat(originalPath);
    await retireQuarantineManifest(manifestPath, deps);
    return false;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      await recordMatureQuarantineFailure(manifestPath, manifest, deps);
      return false;
    }
  }

  if (!sameQuarantineObservation(stat, manifest.observation)) {
    if (manifest.revalidations >= 1) {
      await retireQuarantineManifest(manifestPath, deps);
      return false;
    }
    try {
      await writeQuarantineManifestAtomic(
        manifestPath,
        {
          ...manifest,
          observedAtMs: now,
          revalidations: manifest.revalidations + 1,
          observation: quarantineObservation(stat),
        },
        deps,
      );
    } catch {
      await retireQuarantineManifest(manifestPath, deps);
    }
    return false;
  }

  let siblingState: "ready" | "wait" | "unsafe";
  try {
    siblingState = await cleanupSiblingsState({
      manifest,
      quarantinePath,
      canonicalStoreDirectory,
      deps,
    });
  } catch {
    await recordMatureQuarantineFailure(manifestPath, manifest, deps);
    return false;
  }
  if (siblingState === "wait") {
    return false;
  }
  if (siblingState === "unsafe") {
    await retireQuarantineManifest(manifestPath, deps);
    return false;
  }

  // Re-read the file and every source immediately before unlink. This catches
  // appends and producer resurrection that occur during the drain checks.
  try {
    const finalStat = await deps.lstat(quarantinePath);
    if (
      !finalStat.isFile() ||
      finalStat.isSymbolicLink() ||
      !sameQuarantineObservation(finalStat, manifest.observation) ||
      (await readTranscriptHeaderId(quarantinePath)) !== manifest.generationId
    ) {
      if (manifest.revalidations >= 1) {
        await retireQuarantineManifest(manifestPath, deps);
        return false;
      }
      try {
        await writeQuarantineManifestAtomic(
          manifestPath,
          {
            ...manifest,
            observedAtMs: now,
            revalidations: manifest.revalidations + 1,
            observation: quarantineObservation(finalStat),
          },
          deps,
        );
      } catch {
        await retireQuarantineManifest(manifestPath, deps);
      }
      return false;
    }
    const finalStoreEntry = deps.readStoreEntry(storePath, manifest.sessionKey);
    const finalMetadata = deps.captureMetadataIdentity(manifest.sessionKey);
    if (finalStoreEntry.state === "unavailable") {
      await recordMatureQuarantineFailure(manifestPath, manifest, deps);
      return false;
    }
    if (hasAnyMetadataReference(finalStoreEntry, finalMetadata)) {
      if (hasOwnedMetadataReference(manifest.sessionKey, finalStoreEntry, finalMetadata)) {
        await restoreForOwnedReference({
          manifestPath,
          quarantinePath,
          originalPath,
          deps,
        });
      } else {
        await retireQuarantineManifest(manifestPath, deps);
      }
      return false;
    }
    await deps.unlink(quarantinePath);
    await removeFileBestEffort(manifestPath, deps);
    if (manifest.cleanup) {
      try {
        const postStore = deps.readStoreEntry(storePath, manifest.sessionKey);
        const postMetadata = deps.captureMetadataIdentity(manifest.sessionKey);
        if (postStore.state === "missing" && !postMetadata.catalogue && !postMetadata.trash) {
          const absence = deps.verifyAbsence(manifest.cleanup.proof);
          if (absence.capturedGenerationsAbsent && absence.probeErrors.length === 0) {
            const history = deps.dropHistoryIndexes(manifest.cleanup.proof);
            if (!history.ok) {
              log.warn("[passthrough-reaper] delayed history-index cleanup was incomplete");
            }
          }
        }
      } catch (error) {
        log.warn(`[passthrough-reaper] delayed history-index cleanup failed: ${errorMessage(error)}`);
      }
    }
    return true;
  } catch {
    await recordMatureQuarantineFailure(manifestPath, manifest, deps);
    return false;
  }
}

const quarantineScanOffsets = new Map<string, number>();

async function drainMatureQuarantines(params: {
  now: number;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
  log: Logger;
}): Promise<void> {
  let names: string[];
  try {
    names = (await params.deps.listDirectory(params.canonicalStoreDirectory))
      .filter((name) => name.startsWith(".passthrough-reaper-") && name.endsWith(QUARANTINE_MANIFEST_SUFFIX))
      .toSorted((left, right) => left.localeCompare(right));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      params.log.warn(`[passthrough-reaper] quarantine scan failed: ${errorMessage(error)}`);
    }
    return;
  }
  if (names.length === 0) {
    quarantineScanOffsets.delete(params.canonicalStoreDirectory);
    return;
  }

  const start = (quarantineScanOffsets.get(params.canonicalStoreDirectory) ?? 0) % names.length;
  const count = Math.min(MAX_QUARANTINES_PER_SWEEP, names.length);
  quarantineScanOffsets.set(params.canonicalStoreDirectory, (start + count) % names.length);
  let drained = 0;
  for (let index = 0; index < count; index += 1) {
    const name = names[(start + index) % names.length];
    const manifestPath = path.join(params.canonicalStoreDirectory, name);
    const quarantinePath = manifestPath.slice(0, -".json".length);
    if (
      await drainQuarantineManifest({
        manifestPath,
        quarantinePath,
        now: params.now,
        storePath: params.storePath,
        canonicalStoreDirectory: params.canonicalStoreDirectory,
        deps: params.deps,
        log: params.log,
      })
    ) {
      drained += 1;
    }
  }
  if (drained > 0) {
    params.log.info(`[passthrough-reaper] drained ${drained} mature quarantine(s)`);
  }
}

async function restoreRetrySource(
  candidate: ReapCandidate,
  storePath: string,
  deps: PassthroughReaperDependencies,
  log: Logger,
): Promise<void> {
  if (candidate.source !== "store" || !candidate.storeEntry) {
    return;
  }
  try {
    if (!(await deps.restoreStoreEntryIfAbsent(storePath, candidate.sessionKey, candidate.storeEntry))) {
      log.warn("[passthrough-reaper] failed to restore a retryable runtime marker");
    }
  } catch (error) {
    log.warn(`[passthrough-reaper] failed to restore a retryable runtime marker: ${errorMessage(error)}`);
  }
}

async function processCandidate(params: {
  candidate: ReapCandidate;
  now: number;
  cutoff: number;
  storePath: string;
  canonicalStoreDirectory: string;
  captureContext: ChatTrashProofCaptureContext;
  deps: PassthroughReaperDependencies;
  log: Logger;
}): Promise<{ removed: boolean; deferredReason?: string }> {
  const { candidate, now, cutoff, storePath, canonicalStoreDirectory, captureContext, deps, log } = params;
  let metadataExpectation: MetadataIdentityExpectation;
  try {
    metadataExpectation = deps.captureMetadataIdentity(candidate.sessionKey);
  } catch (error) {
    return { removed: false, deferredReason: `metadata_read:${errorMessage(error)}` };
  }

  if (candidate.source === "catalogue" && metadataExpectation.catalogue?.agentId !== PASSTHROUGH_AGENT_ID) {
    return { removed: false };
  }

  const generationIds = new Set<string>();
  if (candidate.sessionId) {
    generationIds.add(candidate.sessionId);
  }
  if (metadataExpectation.catalogue?.agentId === PASSTHROUGH_AGENT_ID) {
    const catalogueSessionId = metadataExpectation.catalogue.sessionId.trim();
    if (catalogueSessionId) {
      generationIds.add(catalogueSessionId);
    }
  }
  const trash = metadataExpectation.trash;
  if (
    trash &&
    !trash.malformed &&
    trash.agentId === PASSTHROUGH_AGENT_ID &&
    trash.sessionKey === candidate.sessionKey
  ) {
    const trashSessionId = trash.currentSessionId?.trim();
    if (trashSessionId) {
      generationIds.add(trashSessionId);
    }
  }

  const proofs = new Map<string, { proof: ChatTrashProofSnapshotV1; disposition: ProofDisposition }>();
  for (const generationId of generationIds) {
    try {
      const proof = deps.captureProof({
        sessionKey: candidate.sessionKey,
        agentId: PASSTHROUGH_AGENT_ID,
        currentSessionId: generationId,
        storePath,
        sessionFile: generationId === candidate.sessionId ? candidate.sessionFile : undefined,
        captureContext,
        ...proofParent(candidate.storeEntry),
      });
      const disposition = inspectProof(
        proof,
        { ...candidate, sessionId: generationId },
        canonicalStoreDirectory,
        cutoff,
      );
      proofs.set(generationId, { proof, disposition });
    } catch {
      // An unproven generation's references can still be retired exactly. Its
      // files are left untouched and will no longer drive future sweeps.
    }
  }
  if (
    [...proofs.values()].some(({ disposition }) => disposition === "fresh") ||
    hasFreshOwnedMetadata(candidate.sessionKey, metadataExpectation, cutoff)
  ) {
    return { removed: false };
  }

  let removedStoreRow = false;
  let storeAbsent = candidate.source === "catalogue";
  try {
    const currentRead = deps.readStoreEntry(storePath, candidate.sessionKey);
    if (currentRead.state === "unavailable") {
      throw new Error("session_store_unavailable");
    }
    if (candidate.source === "store") {
      if (currentRead.state !== "found") {
        return { removed: false };
      }
      const current = currentRead.entry;
      if (
        cleanSessionId(current) !== candidate.sessionId ||
        cleanSessionFile(current) !== candidate.sessionFile ||
        entryTimestamp(current) >= cutoff
      ) {
        return { removed: false };
      }
      const removed = await deps.deleteStoreEntry(storePath, candidate.sessionKey, {
        sessionId: candidate.sessionId,
        updatedAt: candidate.storeEntry!.updatedAt,
        sessionFile: candidate.sessionFile ?? null,
      });
      if (removed === "conflict") {
        return { removed: false };
      }
      removedStoreRow = removed === "deleted";
      const afterDelete = deps.readStoreEntry(storePath, candidate.sessionKey);
      if (afterDelete.state === "unavailable") {
        throw new Error("session_store_unavailable");
      }
      if (
        removedStoreRow &&
        afterDelete.state === "found" &&
        cleanSessionId(afterDelete.entry) === candidate.sessionId &&
        cleanSessionFile(afterDelete.entry) === candidate.sessionFile &&
        afterDelete.entry.updatedAt === candidate.storeEntry!.updatedAt
      ) {
        return { removed: false, deferredReason: "store_delete:absence_unverified" };
      }
      storeAbsent = afterDelete.state === "missing";
    } else if (candidate.source === "store_corrupt") {
      const expected = candidate.corruptStoreIdentity!;
      if (
        currentRead.state !== "corrupt" ||
        currentRead.updatedAt !== expected.updatedAt ||
        currentRead.identity !== expected.identity ||
        currentRead.updatedAt >= cutoff
      ) {
        return { removed: false };
      }
      const removed = await deps.deleteCorruptStoreEntry(storePath, candidate.sessionKey, expected);
      if (removed === "conflict") {
        return { removed: false };
      }
      if (removed === "unavailable") {
        throw new Error("session_store_unavailable");
      }
      removedStoreRow = removed === "deleted";
      const afterDelete = deps.readStoreEntry(storePath, candidate.sessionKey);
      if (afterDelete.state === "unavailable") {
        throw new Error("session_store_unavailable");
      }
      storeAbsent = afterDelete.state === "missing";
    } else {
      if (currentRead.state !== "missing") {
        return { removed: false };
      }
      storeAbsent = true;
    }
  } catch (error) {
    if (removedStoreRow) {
      await restoreRetrySource(candidate, storePath, deps, log);
    }
    return { removed: false, deferredReason: `store_delete:${errorMessage(error)}` };
  }
  if (!storeAbsent) {
    return { removed: removedStoreRow };
  }

  const trashProof = trash?.currentSessionId ? proofs.get(trash.currentSessionId.trim()) : undefined;
  const allowTrashDelete = trashProof?.disposition === "deletable";
  let metadata: MetadataDeleteResult;
  try {
    metadata = deps.deleteMetadataExact(
      candidate.sessionKey,
      metadataExpectation,
      new Date(cutoff).toISOString(),
      allowTrashDelete,
    );
  } catch (error) {
    if (removedStoreRow) {
      await restoreRetrySource(candidate, storePath, deps, log);
    }
    return { removed: false, deferredReason: `metadata_cleanup:${errorMessage(error)}` };
  }

  const referencesRemoved = removedStoreRow || metadata.catalogueDeleted || metadata.trashDeleted;
  let postMetadata: MetadataIdentityExpectation;
  let postStoreEntry: SessionStoreReadResult;
  try {
    postMetadata = deps.captureMetadataIdentity(candidate.sessionKey);
    postStoreEntry = deps.readStoreEntry(storePath, candidate.sessionKey);
  } catch (error) {
    log.warn(`[passthrough-reaper] post-delete identity verification failed: ${errorMessage(error)}`);
    return { removed: referencesRemoved };
  }
  if (postStoreEntry.state === "unavailable") {
    log.warn("[passthrough-reaper] post-delete identity verification failed: session store unavailable");
    return { removed: referencesRemoved };
  }
  if (postStoreEntry.state !== "missing" || postMetadata.catalogue || postMetadata.trash) {
    return { removed: referencesRemoved };
  }

  let removedTranscript = false;
  for (const { proof, disposition } of proofs.values()) {
    if (disposition !== "deletable") {
      continue;
    }
    const fileResult = await quarantineAndRemoveProofFiles({
      proof,
      now,
      cutoff,
      storePath,
      canonicalStoreDirectory,
      deps,
    });
    removedTranscript ||= fileResult.removed;
    if (!fileResult.clean) {
      continue;
    }
    if (fileResult.historyDeferred) {
      continue;
    }
    try {
      const absence = deps.verifyAbsence(proof);
      if (!absence.capturedGenerationsAbsent || absence.probeErrors.length > 0) {
        continue;
      }
      const history = deps.dropHistoryIndexes(proof);
      if (!history.ok) {
        log.warn("[passthrough-reaper] post-delete history-index cleanup was incomplete");
      }
    } catch (error) {
      log.warn(`[passthrough-reaper] post-delete history-index cleanup failed: ${errorMessage(error)}`);
    }
  }
  return { removed: referencesRemoved || removedTranscript };
}

const candidateScanOffsets = new Map<string, { store: number; catalogue: number }>();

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
  await drainMatureQuarantines({ now, storePath, canonicalStoreDirectory, deps, log });
  const candidates = new Map<string, ReapCandidate>();
  let scannedStoreRows = 0;
  let storeRowsRemaining = MAX_SCANNED_ROWS_PER_SOURCE_PER_SWEEP;
  let catalogueRowsRemaining = MAX_SCANNED_ROWS_PER_SOURCE_PER_SWEEP;
  const scanOffsets = candidateScanOffsets.get(storePath) ?? { store: 0, catalogue: 0 };
  candidateScanOffsets.set(storePath, scanOffsets);
  let storeExhausted = false;
  let catalogueExhausted = false;

  const collectStoreCandidates = (limit: number): void => {
    if (limit <= 0 || storeExhausted || storeRowsRemaining <= 0) {
      return;
    }
    try {
      const pageLimit = Math.min(limit, storeRowsRemaining);
      let offset = scanOffsets.store;
      let page = deps.listStoreRows(storePath, offset, pageLimit);
      if (page.scanned === 0 && offset > 0) {
        offset = 0;
        page = deps.listStoreRows(storePath, offset, pageLimit);
      }
      const rows = [...page.rows];
      scannedStoreRows += page.scanned;
      storeRowsRemaining -= page.scanned;
      let reachedFreshRows = false;
      for (const corrupt of page.corruptRows) {
        if (!isReapableSessionKey(corrupt.sessionKey)) {
          continue;
        }
        if (corrupt.updatedAt >= cutoff) {
          reachedFreshRows = true;
          break;
        }
        candidates.set(corrupt.sessionKey, {
          source: "store_corrupt",
          sessionKey: corrupt.sessionKey,
          sessionId: "",
          timestampMs: corrupt.updatedAt,
          corruptStoreIdentity: {
            updatedAt: corrupt.updatedAt,
            identity: corrupt.identity,
          },
        });
      }
      for (const { sessionKey, entry } of rows) {
        if (!isReapableSessionKey(sessionKey)) {
          continue;
        }
        const timestampMs = toEpochMs(entry.updatedAt);
        const sessionId = cleanSessionId(entry);
        // Invalid passthrough timestamps cannot establish liveness. Exact
        // ownership/proof checks below retire them terminally.
        if (timestampMs >= cutoff) {
          reachedFreshRows = true;
          break;
        }
        candidates.set(sessionKey, {
          source: "store",
          sessionKey,
          sessionId,
          sessionFile: cleanSessionFile(entry),
          timestampMs,
          storeEntry: entry,
        });
      }
      const sourceEnded = reachedFreshRows || page.scanned < pageLimit;
      scanOffsets.store = sourceEnded ? 0 : offset + page.scanned;
      storeExhausted = sourceEnded || storeRowsRemaining <= 0;
    } catch (error) {
      storeExhausted = true;
      log.warn(`[passthrough-reaper] scan failed: ${errorMessage(error)}`);
    }
  };

  const collectCatalogueCandidates = (limit: number): void => {
    if (limit <= 0 || catalogueExhausted || catalogueRowsRemaining <= 0) {
      return;
    }
    try {
      const pageLimit = Math.min(limit, catalogueRowsRemaining);
      let offset = scanOffsets.catalogue;
      let rows = [...deps.listExpiredCatalogueRows(cutoffIso, offset, pageLimit)];
      if (rows.length === 0 && offset > 0) {
        offset = 0;
        rows = [...deps.listExpiredCatalogueRows(cutoffIso, offset, pageLimit)];
      }
      catalogueRowsRemaining -= rows.length;
      for (const row of rows) {
        if (candidates.size >= MAX_CANDIDATES_PER_SWEEP) {
          break;
        }
        if (
          row.agentId !== PASSTHROUGH_AGENT_ID ||
          !isReapableSessionKey(row.sessionKey) ||
          candidates.has(row.sessionKey)
        ) {
          continue;
        }
        const timestampMs = toEpochMs(row.updatedAt);
        const sessionId = row.sessionId.trim();
        if (timestampMs > 0 && timestampMs >= cutoff) {
          continue;
        }
        const storeRead = deps.readStoreEntry(storePath, row.sessionKey);
        if (storeRead.state === "unavailable") {
          throw new Error("session_store_unavailable");
        }
        if (storeRead.state === "found") {
          continue;
        }
        if (storeRead.state === "corrupt") {
          if (storeRead.updatedAt >= cutoff) {
            continue;
          }
          candidates.set(row.sessionKey, {
            source: "store_corrupt",
            sessionKey: row.sessionKey,
            sessionId: "",
            timestampMs: storeRead.updatedAt,
            corruptStoreIdentity: {
              updatedAt: storeRead.updatedAt,
              identity: storeRead.identity,
            },
          });
          continue;
        }
        candidates.set(row.sessionKey, {
          source: "catalogue",
          sessionKey: row.sessionKey,
          sessionId,
          timestampMs,
        });
      }
      const sourceEnded = rows.length < pageLimit;
      scanOffsets.catalogue = sourceEnded ? 0 : offset + rows.length;
      catalogueExhausted = sourceEnded || catalogueRowsRemaining <= 0;
    } catch (error) {
      catalogueExhausted = true;
      log.warn(`[passthrough-reaper] catalogue retry scan failed: ${errorMessage(error)}`);
    }
  };

  collectStoreCandidates(RESERVED_CANDIDATES_PER_SOURCE);
  collectCatalogueCandidates(RESERVED_CANDIDATES_PER_SOURCE);
  let fillStoreNext = true;
  while (candidates.size < MAX_CANDIDATES_PER_SWEEP && (!storeExhausted || !catalogueExhausted)) {
    const remaining = MAX_CANDIDATES_PER_SWEEP - candidates.size;
    const chunk = Math.min(RESERVED_CANDIDATES_PER_SOURCE, remaining);
    const sizeBefore = candidates.size;
    if ((fillStoreNext && !storeExhausted) || catalogueExhausted) {
      collectStoreCandidates(chunk);
    } else {
      collectCatalogueCandidates(chunk);
    }
    fillStoreNext = !fillStoreNext;
    if (candidates.size === sizeBefore && storeExhausted && catalogueExhausted) {
      break;
    }
  }

  let removed = 0;
  let deferred = 0;
  const deferredReasons = new Map<string, number>();
  // Reuse the directory inventory across the sweep. Without this, a large
  // backlog rescans and sorts the same passthrough transcript directory once
  // per candidate.
  const captureContext = createChatTrashProofCaptureContext();
  let processedCandidates = 0;
  for (const candidate of candidates.values()) {
    if (processedCandidates > 0 && processedCandidates % YIELD_EVERY_CANDIDATES === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const outcome = await processCandidate({
      candidate,
      now,
      cutoff,
      storePath,
      canonicalStoreDirectory,
      captureContext,
      deps,
      log,
    });
    if (outcome.removed) {
      removed += 1;
    }
    if (outcome.deferredReason) {
      deferred += 1;
      const category = outcome.deferredReason.split(":", 1)[0] ?? "unknown";
      deferredReasons.set(category, (deferredReasons.get(category) ?? 0) + 1);
    }
    processedCandidates += 1;
  }

  if (removed > 0 || deferred > 0) {
    log.info(
      `[passthrough-reaper] permanently removed ${removed} expired session(s); ` +
        `${deferred} transient failure(s) will retry`,
    );
  }
  if (deferredReasons.size > 0) {
    log.warn(
      `[passthrough-reaper] retry summary: ${[...deferredReasons]
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ")}`,
    );
  }
  return {
    scannedStoreRows,
    expiredCandidates: candidates.size,
    removed,
    deferred,
  };
}

type PassthroughReaperState = {
  started: boolean;
  /** Takes the reaper's job off the maintenance scheduler. */
  unregister: (() => void) | null;
};

/**
 * One sweep per process. The plugin's register runs twice per boot and,
 * outside a dist runtime, the plugin loader evaluates this module a second
 * time in a graph of its own, so the start guard lives on the process-wide
 * singleton rather than in module scope; `passthrough-reaper-start.test.ts`
 * proves it holds across a second evaluation.
 */
const reaperState = resolveGlobalSingleton(
  Symbol.for("player-one.sessions.passthrough-reaper"),
  (): PassthroughReaperState => ({ started: false, unregister: null }),
);

/**
 * Start the hourly passthrough reaper: a job on the gateway's maintenance
 * scheduler (#13), first run at its start, then hourly, never in the same tick
 * as another maintenance job. Safe to call more than once. Once per process, so
 * it keeps its job across an in-process restart, which hands it on to the next
 * scheduler. `dependencyOverrides` reaches each sweep, for tests.
 */
export function startPassthroughReaper(
  log: Logger,
  dependencyOverrides: Partial<PassthroughReaperDependencies> = {},
): void {
  if (reaperState.started) {
    return;
  }
  reaperState.started = true;

  log.info(
    `[passthrough-reaper] starting (retention ${RETENTION_MS / 3_600_000}h, ` +
      `interval ${REAP_INTERVAL_MS / 60_000}m)`,
  );

  // The boot sequence calls this: a refusal degrades the reaper, never the boot.
  //
  // The default ceiling, on purpose. A full sweep (up to 500 candidates and 500
  // quarantined files, on the volume) can run past 30s on a slow disk, and while
  // a run is inside its ceiling no other maintenance job starts: a longer one
  // would hold the operator timeout sweep, the dedupe sweep and the job
  // orchestrator's recovery for as long. Past the ceiling the scheduler reports
  // the sweep, lets the other jobs run beside it (it yields every 25
  // candidates, so they never share its tick) and does not start it again
  // until it ends. The over-ceiling lines are the record of a long sweep.
  try {
    reaperState.unregister = registerMaintenanceJob({
      name: "passthrough-reaper",
      label: "Internal session cleanup",
      description:
        "Deletes the sessions of the runtime's own model calls, such as chat titles, file summaries and provider tests, once they have gone three days without activity. Chats people started are kept.",
      intervalMs: REAP_INTERVAL_MS,
      initialDelayMs: 0,
      run: () => reapPassthroughSessionsOnce(log, dependencyOverrides),
      onError: (error) => log.warn(`[passthrough-reaper] reap failed: ${errorMessage(error)}`),
    });
  } catch (error) {
    log.warn(`[passthrough-reaper] not scheduled, so no session will be reaped: ${errorMessage(error)}`);
  }
}

/** Takes the reaper off the scheduler and forgets it started. Tests only. */
export function stopPassthroughReaperForTests(): void {
  reaperState.unregister?.();
  reaperState.unregister = null;
  reaperState.started = false;
}
