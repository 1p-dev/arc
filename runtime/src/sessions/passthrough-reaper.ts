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
  prepareChatTrashAbsenceCheck,
  prepareChatTrashProofCapture,
  verifyCapturedChatTrashGenerationsAbsent,
  type ChatTrashAbsenceListing,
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
// Every ten minutes, so a backlog drains several times an hour, while a run
// with nothing to do costs bounded scans only (#10).
const REAP_INTERVAL_MS = 10 * 60 * 1000;
// Its own figure, not derived from the interval: running more often must not
// shorten the wait a quarantined transcript serves before it is removed.
const QUARANTINE_GRACE_MS = 2 * 60 * 60 * 1000;
// One batch: the work one sweep did before #10. A run does batches until its
// backlog is empty or one of the run's bounds below is reached.
const MAX_CANDIDATES_PER_BATCH = 500;
const RESERVED_CANDIDATES_PER_SOURCE = MAX_CANDIDATES_PER_BATCH / 2;
const MAX_SCANNED_ROWS_PER_SOURCE_PER_BATCH = MAX_CANDIDATES_PER_BATCH;
// Mature (or invalid) manifests one batch handles. A manifest still inside its
// grace costs one read and none of this budget.
const MAX_QUARANTINES_PER_BATCH = 500;
// Manifests one run reads, young ones included, so a directory of young
// quarantines cannot make one run read without end.
const MAX_QUARANTINE_VISITS_PER_RUN = 5_000;
// Inside the maintenance scheduler's 30s default ceiling, so a run ends before
// the scheduler reports it. The manifest walk and the candidate loop look at
// the clock before every item, and a batch's candidate half starts only while
// the last one would still fit in what is left.
const RUN_WORK_BUDGET_MS = 20_000;
// The manifest walk's share of the budget while candidates are left, so a walk
// slowed by its disk cannot take the time the candidates need (#10).
const WALK_BUDGET_WHILE_CANDIDATES_LEFT_MS = RUN_WORK_BUDGET_MS / 2;
// A last bound on one run, whatever the clock says.
const MAX_BATCHES_PER_RUN = 20;
// Catalogue rows at or past the cutoff a run reads, in a single page, once it
// has read the expired range to its end, to find the rows whose updatedAt is
// not in the canonical form the expired range relies on. The next such run
// reads on from the last row read, so once the backlog has cleared every such
// row is judged within ceil(fresh rows / 2,000) runs, and a run with nothing
// to do never walks the whole fresh population (#10). A run that stops before
// the end of the expired range reads no page and leaves the cursor where it was.
const CATALOGUE_SPELLING_ROWS_PER_RUN = 2_000;
// A mature quarantine that keeps failing is preserved on its third failure.
const MAX_QUARANTINE_FAILURES = 3;
// At most one failure counts per hour, the interval the cap was set against, so
// the three span two hours or more however often the reaper runs: a short Store
// or catalogue outage must not preserve every quarantine it touches (#10).
const QUARANTINE_FAILURE_SPACING_MS = 60 * 60 * 1000;
const QUARANTINE_MANIFEST_SUFFIX = ".quarantine.json";

/** The reaper's bounds, for tests that drive a run to one of them. */
export const PASSTHROUGH_REAPER_BOUNDS = Object.freeze({
  intervalMs: REAP_INTERVAL_MS,
  quarantineGraceMs: QUARANTINE_GRACE_MS,
  maxCandidatesPerBatch: MAX_CANDIDATES_PER_BATCH,
  maxQuarantinesPerBatch: MAX_QUARANTINES_PER_BATCH,
  maxQuarantineVisitsPerRun: MAX_QUARANTINE_VISITS_PER_RUN,
  runWorkBudgetMs: RUN_WORK_BUDGET_MS,
  walkBudgetWhileCandidatesLeftMs: WALK_BUDGET_WHILE_CANDIDATES_LEFT_MS,
  maxBatchesPerRun: MAX_BATCHES_PER_RUN,
  catalogueSpellingRowsPerRun: CATALOGUE_SPELLING_ROWS_PER_RUN,
  maxQuarantineFailures: MAX_QUARANTINE_FAILURES,
  quarantineFailureSpacingMs: QUARANTINE_FAILURE_SPACING_MS,
});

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

/** A catalogue row's place in (updatedAt, sessionKey) order. */
type CatalogueCursor = {
  updatedAt: string;
  sessionKey: string;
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

/**
 * Its paths are spelled as the store directory was when it was written, which
 * an older manifest can name by a name the directory no longer has. The drain
 * compares and probes them only through manifestPathSpelling.
 */
type QuarantineManifestV1 = {
  version: 1;
  sessionKey: string;
  generationId: string;
  originalPath: string;
  observedAtMs: number;
  revalidations: number;
  failures: number;
  /**
   * When the last counted failure was recorded. Optional: a manifest an older
   * build wrote has none, parses as before, and counts its next failure.
   */
  lastFailureAtMs?: number;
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

/**
 * Why a run ended. `backlog_empty`: both candidate sources were scanned to
 * their end and every quarantine manifest was visited. `time_budget`: the run's
 * work budget was spent, or would have been by one more candidate half, with
 * work left. `visit_cap`: nothing else was left, but some manifests were not
 * visited this run. `batch_cap`: the run did its last allowed batch with work
 * left. `source_failed`: nothing else was left, but reading the Store, the
 * catalogue or the quarantine manifests failed, so the run could not tell
 * whether a backlog was left. The next run carries on from where this one
 * stopped in every case.
 */
export type PassthroughReapStopReason = "backlog_empty" | "time_budget" | "visit_cap" | "batch_cap" | "source_failed";

/** One run's totals, across every batch it did. */
export type PassthroughReapResult = Readonly<{
  scannedStoreRows: number;
  expiredCandidates: number;
  removed: number;
  deferred: number;
  /** Batches begun. The last can stop after its quarantine half. */
  batches: number;
  /** Quarantined transcripts removed after their grace. */
  drainedQuarantines: number;
  /**
   * Mature or invalid manifests the run handled without removing their
   * transcript: preserved, restored, revalidated, or left for a later run.
   */
  undrainedQuarantines: number;
  stopReason: PassthroughReapStopReason;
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
  /**
   * Passthrough catalogue rows at or past the cutoff, in (updatedAt,
   * sessionKey) order, after `after` when it is given. The reaper judges the
   * ones whose updatedAt is not canonical, which the expired range cannot see.
   */
  listCatalogueRowsPastCutoff: (
    cutoffIso: string,
    after: CatalogueCursor | null,
    limit: number,
  ) => Iterable<CatalogueCandidate>;
  captureMetadataIdentity: (sessionKey: string) => MetadataIdentityExpectation;
  deleteMetadataExact: (
    sessionKey: string,
    expectation: MetadataIdentityExpectation,
    cutoffIso: string,
    allowTrashDelete: boolean,
  ) => MetadataDeleteResult;
  /**
   * Lists the directories a captureProof call lists, asynchronously and in
   * short stretches, into its capture context, so the synchronous capture finds
   * them already listed rather than blocking the event loop on a large
   * directory (#10).
   */
  prepareProofCapture: typeof prepareChatTrashProofCapture;
  captureProof: typeof captureChatTrashProof;
  /**
   * Lists, once and asynchronously, the directories a batch's absence checks
   * look at, after the batch has removed their files, so no check lists the
   * passthrough directory synchronously of its own (#10).
   */
  prepareAbsenceCheck: typeof prepareChatTrashAbsenceCheck;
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

/**
 * `filePath` spelled under `canonicalDirectory`, the realpath the manifest walk
 * lists, or null when it is not written in resolved form or its parent is not
 * inside that directory by `parentWithin`'s rule.
 *
 * The state directory has moved under live installs (~/.openclaw, then ~/.easy,
 * now ~/.1p, each older name left behind as a symlink), and a quarantine
 * manifest keeps the paths it was written with. Compared as strings with the
 * paths the walk builds, such a manifest never recognised its own quarantine
 * among its siblings and waited on itself for ever (#10).
 *
 * Only the parent is asked about: the last component is kept as written, so a
 * symlink there is judged by the checks that follow and never followed here.
 * The joined path is under `canonicalDirectory` by construction, so whether it
 * is strictly inside is a question of strings.
 */
function canonicalEntryPath(
  canonicalDirectory: string,
  filePath: string,
  parentWithin: (parent: string) => string | null,
): string | null {
  if (path.resolve(filePath) !== filePath) {
    return null;
  }
  const parent = parentWithin(path.dirname(filePath));
  if (parent === null) {
    return null;
  }
  const canonical = path.join(canonicalDirectory, parent, path.basename(filePath));
  const relative = relativeWithin(canonicalDirectory, canonical, { realpath: false });
  return relative !== null && relative.length > 0 ? canonical : null;
}

/**
 * Every path one quarantine manifest names, spelled under `canonicalDirectory`
 * (canonicalEntryPath), so a manifest written under any alias drains exactly
 * as one written under the canonical spelling. The drain reads its paths
 * through this once and compares and probes only these spellings.
 *
 * The filesystem is asked about one directory at most: the one originalPath
 * is in, with relativeWithin's realpath fallback, the containment rule
 * isInsideDirectory uses. Its remainder is reused for every other path written
 * in that same directory, which holds a manifest's sibling quarantines and its
 * proof's store paths, since each quarantine is minted beside its transcript.
 * A manifest under the canonical spelling places it lexically and makes no
 * system call; one under an old name pays one fallback per visit.
 *
 * A path in any other directory is asked about by its own rule. A sibling
 * keeps containment's realpath fallback, so one outside the store under every
 * spelling is null and cleanupSiblingsState still reports "unsafe". A proof
 * path is placed lexically only and otherwise stays as written: every proof
 * carries the legacy `<configHome>/sessions` candidate, which is never inside
 * the store, and a fallback for it on every visit would only be thrown away.
 * A proof path under some other alias of the store therefore keeps its
 * spelling, and the absence check lists that directory under it, as it did
 * before any proof was respelled.
 */
function manifestPathSpelling(
  canonicalDirectory: string,
  writtenOriginalPath: string,
): {
  originalPath: string | null;
  sibling: (filePath: string) => string | null;
  proofPath: (filePath: string) => string;
} {
  const originalParent = path.dirname(writtenOriginalPath);
  let originalRemainder: string | null | undefined;
  const parentWithin =
    (realpath: boolean) =>
    (parent: string): string | null => {
      if (parent !== originalParent) {
        return relativeWithin(canonicalDirectory, parent, { realpath });
      }
      if (originalRemainder === undefined) {
        originalRemainder = relativeWithin(canonicalDirectory, parent);
      }
      return originalRemainder;
    };
  const contained = parentWithin(true);
  const lexical = parentWithin(false);
  return {
    originalPath: canonicalEntryPath(canonicalDirectory, writtenOriginalPath, contained),
    sibling: (filePath) => canonicalEntryPath(canonicalDirectory, filePath, contained),
    proofPath: (filePath) => canonicalEntryPath(canonicalDirectory, filePath, lexical) ?? filePath,
  };
}

/**
 * A manifest's cleanup proof with its paths spelled by `spell`
 * (manifestPathSpelling). A batch's absence checks share one listing keyed by
 * directory, so a proof under an old spelling would have the directory listed
 * a second time. The parse does not look inside a proof, so one whose shape is
 * not a snapshot's goes on as written, for the absence check to refuse as it
 * always has.
 */
function canonicalProofPaths(
  proof: ChatTrashProofSnapshotV1,
  spell: (filePath: string) => string,
): ChatTrashProofSnapshotV1 {
  try {
    return {
      ...proof,
      generations: proof.generations.map((generation) => ({
        ...generation,
        candidatePaths: generation.candidatePaths.map(spell),
        variants: generation.variants.map((variant) => ({ ...variant, path: spell(variant.path) })),
      })),
    };
  } catch {
    return proof;
  }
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

/**
 * The passthrough catalogue rows that sort before the cutoff, in order: a
 * range on the (agentId, updatedAt, sessionKey) index, with a lookup of each
 * row's sessionId, so the source ends at the cutoff rather than after every
 * fresh row, and its last page costs a few rows (#10).
 * The rows past the cutoff that this range cannot judge, those whose updatedAt
 * is not canonical, are read a page a run by listCatalogueRowsPastCutoff.
 */
function listExpiredCatalogueRows(cutoffIso: string, offset: number, limit: number): Iterable<CatalogueCandidate> {
  return getChatCatalogDb()
    .prepare(
      `SELECT sessionKey, sessionId, agentId, updatedAt
         FROM session_index
        WHERE agentId = ? AND updatedAt < ?
        ORDER BY updatedAt, sessionKey
        LIMIT ? OFFSET ?`,
    )
    .iterate(PASSTHROUGH_AGENT_ID, cutoffIso, limit, offset) as Iterable<CatalogueCandidate>;
}

/**
 * One page of the passthrough catalogue rows at or past the cutoff, after
 * `after` in (updatedAt, sessionKey) order, or from the cutoff. Either way a
 * range on the (agentId, updatedAt, sessionKey) index, so a page costs its own
 * rows wherever it starts.
 */
function listCatalogueRowsPastCutoff(
  cutoffIso: string,
  after: CatalogueCursor | null,
  limit: number,
): Iterable<CatalogueCandidate> {
  const db = getChatCatalogDb();
  // A cursor the cutoff has since passed reads from the cutoff: the rows
  // between the two now belong to the expired range.
  if (after && after.updatedAt >= cutoffIso) {
    return db
      .prepare(
        `SELECT sessionKey, sessionId, agentId, updatedAt
           FROM session_index
          WHERE agentId = ? AND (updatedAt, sessionKey) > (?, ?)
          ORDER BY updatedAt, sessionKey
          LIMIT ?`,
      )
      .iterate(PASSTHROUGH_AGENT_ID, after.updatedAt, after.sessionKey, limit) as Iterable<CatalogueCandidate>;
  }
  return db
    .prepare(
      `SELECT sessionKey, sessionId, agentId, updatedAt
         FROM session_index
        WHERE agentId = ? AND updatedAt >= ?
        ORDER BY updatedAt, sessionKey
        LIMIT ?`,
    )
    .iterate(PASSTHROUGH_AGENT_ID, cutoffIso, limit) as Iterable<CatalogueCandidate>;
}

/**
 * Whether `value` is exactly what toISOString writes for the time it names.
 * Such strings are 24 characters with a four-digit year, so they sort in time
 * order: one at or past the cutoff's own string is at or past the cutoff, and
 * the candidate check would skip it as fresh. Any other spelling at or past
 * the cutoff, malformed ones included, has to be judged.
 */
function isCanonicalIsoTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || value.length !== 24) {
    return false;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

/** The catalogue source's two queries, for tests that count what they read. */
export const PASSTHROUGH_CATALOGUE_QUERIES = Object.freeze({
  listExpiredCatalogueRows,
  listCatalogueRowsPastCutoff,
});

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
  listCatalogueRowsPastCutoff,
  captureMetadataIdentity: captureExactMetadataIdentity,
  deleteMetadataExact,
  prepareProofCapture: prepareChatTrashProofCapture,
  captureProof: captureChatTrashProof,
  prepareAbsenceCheck: prepareChatTrashAbsenceCheck,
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
    // An unreadable failure stamp is dropped rather than refused: without it
    // the next failure counts at once, as it did before the stamp existed.
    const lastFailureAtMs =
      typeof parsed.lastFailureAtMs === "number" && Number.isFinite(parsed.lastFailureAtMs)
        ? parsed.lastFailureAtMs
        : undefined;
    return { ...(parsed as QuarantineManifestV1), failures: parsed.failures ?? 0, lastFailureAtMs };
  } catch {
    return null;
  }
}

/**
 * The time to stamp on a quarantine manifest: now, read when the stamp is
 * written, so a quarantine made late in a long run still serves its whole
 * grace. Never earlier than the run's start, which the grace is judged against.
 */
function manifestStamp(runNow: number, deps: PassthroughReaperDependencies): number {
  const current = deps.now();
  return Number.isFinite(current) && current > runNow ? current : runNow;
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
      observedAtMs: manifestStamp(params.now, params.deps),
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
  now: number,
  deps: PassthroughReaperDependencies,
): Promise<void> {
  // A failure inside the hour after the last counted one is the same outage:
  // the manifest is left as it is and tried again next run.
  const sinceLastFailure = now - (manifest.lastFailureAtMs ?? Number.NaN);
  if (Number.isFinite(sinceLastFailure) && sinceLastFailure >= 0 && sinceLastFailure < QUARANTINE_FAILURE_SPACING_MS) {
    return;
  }
  const failures = manifest.failures + 1;
  if (failures >= MAX_QUARANTINE_FAILURES) {
    await retireQuarantineManifest(manifestPath, deps);
    return;
  }
  try {
    await writeQuarantineManifestAtomic(
      manifestPath,
      { ...manifest, failures, ...(Number.isFinite(now) ? { lastFailureAtMs: now } : {}) },
      deps,
    );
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

/**
 * Whether every other quarantine of the manifest's proof is gone. Each sibling
 * comes spelled under the store directory, or null for one outside it under
 * every spelling, so the manifest knows its own quarantine however its paths
 * were written, and still waits for a sibling written under another name.
 */
async function cleanupSiblingsState(params: {
  siblingQuarantinePaths: readonly (string | null)[];
  quarantinePath: string;
  deps: PassthroughReaperDependencies;
}): Promise<"ready" | "wait" | "unsafe"> {
  for (const sibling of params.siblingQuarantinePaths) {
    if (sibling === null) {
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

/**
 * What one manifest visit did. `skipped`: still inside its grace, or already
 * gone, so it cost a read and nothing else. `handled`: mature or invalid, and
 * retired, restored, revalidated or kept for a later run. `drained`: its
 * quarantined transcript was removed.
 */
type QuarantineVisitOutcome = "skipped" | "handled" | "drained";

/**
 * A removal whose history indexes go once the files are proven absent. The
 * batch that made it confirms all of its removals together, against one
 * listing taken after the last of them (confirmAbsencesAndDropHistory).
 */
type PendingAbsenceCheck = {
  proof: ChatTrashProofSnapshotV1;
  /** Which removal it follows, for its log lines. */
  label: "post-delete" | "delayed";
};

async function drainQuarantineManifest(params: {
  manifestPath: string;
  quarantinePath: string;
  now: number;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
  pendingAbsence: PendingAbsenceCheck[];
}): Promise<QuarantineVisitOutcome> {
  const { manifestPath, quarantinePath, now, storePath, canonicalStoreDirectory, deps } = params;
  let manifest: QuarantineManifestV1;
  try {
    const parsed = parseQuarantineManifest(await deps.readTextFile(manifestPath));
    if (!parsed) {
      await retireQuarantineManifest(manifestPath, deps);
      return "handled";
    }
    manifest = parsed;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return "skipped";
    }
    await retireQuarantineManifest(manifestPath, deps);
    return "handled";
  }

  // Every path the manifest names is read under the spelling of the directory
  // the walk lists, and only those spellings are compared or probed from here
  // on. The manifest keeps its own spelling: a rewrite below writes it as it
  // was read (#10).
  const spelling = manifestPathSpelling(canonicalStoreDirectory, manifest.originalPath);
  const originalPath = spelling.originalPath;
  if (originalPath === null) {
    await retireQuarantineManifest(manifestPath, deps);
    return "handled";
  }
  if (now - manifest.observedAtMs < QUARANTINE_GRACE_MS) {
    return "skipped";
  }
  // Past the grace, so a young manifest never pays for its proof's paths.
  const cleanup = manifest.cleanup && {
    proof: canonicalProofPaths(manifest.cleanup.proof, spelling.proofPath),
    siblingQuarantinePaths: manifest.cleanup.siblingQuarantinePaths.map(spelling.sibling),
  };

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
      return "handled";
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      await removeFileBestEffort(manifestPath, deps);
    } else {
      await recordMatureQuarantineFailure(manifestPath, manifest, now, deps);
    }
    return "handled";
  }

  let storeEntry: SessionStoreReadResult;
  let metadata: MetadataIdentityExpectation;
  try {
    storeEntry = deps.readStoreEntry(storePath, manifest.sessionKey);
    metadata = deps.captureMetadataIdentity(manifest.sessionKey);
  } catch {
    await recordMatureQuarantineFailure(manifestPath, manifest, now, deps);
    return "handled";
  }
  if (storeEntry.state === "unavailable") {
    await recordMatureQuarantineFailure(manifestPath, manifest, now, deps);
    return "handled";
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
    return "handled";
  }

  try {
    await deps.lstat(originalPath);
    await retireQuarantineManifest(manifestPath, deps);
    return "handled";
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      await recordMatureQuarantineFailure(manifestPath, manifest, now, deps);
      return "handled";
    }
  }

  if (!sameQuarantineObservation(stat, manifest.observation)) {
    if (manifest.revalidations >= 1) {
      await retireQuarantineManifest(manifestPath, deps);
      return "handled";
    }
    try {
      await writeQuarantineManifestAtomic(
        manifestPath,
        {
          ...manifest,
          observedAtMs: manifestStamp(now, deps),
          revalidations: manifest.revalidations + 1,
          observation: quarantineObservation(stat),
        },
        deps,
      );
    } catch {
      await retireQuarantineManifest(manifestPath, deps);
    }
    return "handled";
  }

  let siblingState: "ready" | "wait" | "unsafe";
  try {
    siblingState = await cleanupSiblingsState({
      siblingQuarantinePaths: cleanup?.siblingQuarantinePaths ?? [],
      quarantinePath,
      deps,
    });
  } catch {
    await recordMatureQuarantineFailure(manifestPath, manifest, now, deps);
    return "handled";
  }
  if (siblingState === "wait") {
    return "handled";
  }
  if (siblingState === "unsafe") {
    await retireQuarantineManifest(manifestPath, deps);
    return "handled";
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
        return "handled";
      }
      try {
        await writeQuarantineManifestAtomic(
          manifestPath,
          {
            ...manifest,
            observedAtMs: manifestStamp(now, deps),
            revalidations: manifest.revalidations + 1,
            observation: quarantineObservation(finalStat),
          },
          deps,
        );
      } catch {
        await retireQuarantineManifest(manifestPath, deps);
      }
      return "handled";
    }
    const finalStoreEntry = deps.readStoreEntry(storePath, manifest.sessionKey);
    const finalMetadata = deps.captureMetadataIdentity(manifest.sessionKey);
    if (finalStoreEntry.state === "unavailable") {
      await recordMatureQuarantineFailure(manifestPath, manifest, now, deps);
      return "handled";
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
      return "handled";
    }
    await deps.unlink(quarantinePath);
    await removeFileBestEffort(manifestPath, deps);
    if (cleanup) {
      params.pendingAbsence.push({ proof: cleanup.proof, label: "delayed" });
    }
    return "drained";
  } catch {
    await recordMatureQuarantineFailure(manifestPath, manifest, now, deps);
    return "handled";
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Drop the history indexes of a batch's removals whose files are proven
 * absent. Each check used to list the passthrough directory synchronously of
 * its own, 120 to 160ms on a tenant's 107,000 entries, once for every drained
 * quarantine (#10). The batch now lists it once, asynchronously and after its
 * last removal, and each check reads the listing; a directory the listing
 * could not read is listed by the check itself, as before. A removal whose
 * session has a reference again keeps its indexes, as before. One check a
 * turn of the event loop, since a drop writes to its database. The checks do
 * not look at the run's clock, so the last batch's checks run past the budget
 * (startPassthroughReaper says by how much).
 */
async function confirmAbsencesAndDropHistory(params: {
  checks: readonly PendingAbsenceCheck[];
  storePath: string;
  deps: PassthroughReaperDependencies;
  log: Logger;
}): Promise<void> {
  const { checks, storePath, deps, log } = params;
  if (checks.length === 0) {
    return;
  }
  let listing: ChatTrashAbsenceListing | undefined;
  try {
    listing = await deps.prepareAbsenceCheck(checks.map((check) => check.proof));
  } catch {
    // Each check then lists for itself, as it did before.
    listing = undefined;
  }
  for (const [index, { proof, label }] of checks.entries()) {
    if (index > 0) {
      await yieldToEventLoop();
    }
    try {
      const storeEntry = deps.readStoreEntry(storePath, proof.sessionKey);
      const metadata = deps.captureMetadataIdentity(proof.sessionKey);
      if (storeEntry.state !== "missing" || metadata.catalogue || metadata.trash) {
        continue;
      }
      const absence = deps.verifyAbsence(proof, listing);
      if (!absence.capturedGenerationsAbsent || absence.probeErrors.length > 0) {
        continue;
      }
      const history = deps.dropHistoryIndexes(proof);
      if (!history.ok) {
        log.warn(`[passthrough-reaper] ${label} history-index cleanup was incomplete`);
      }
    } catch (error) {
      log.warn(`[passthrough-reaper] ${label} history-index cleanup failed: ${errorMessage(error)}`);
    }
  }
}

// The last manifest each store directory's walk visited, so the next run starts
// at the first name after it. A name rather than an index: a run drains
// manifests before the cursor, and an index would then land past manifests the
// walk never reached.
const quarantineScanCursors = new Map<string, string>();

/** Where in the sorted names a walk starts: the first name after `last`, wrapping round. */
function walkStart(names: readonly string[], last: string | undefined): number {
  if (last === undefined) {
    return 0;
  }
  let low = 0;
  let high = names.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (names[middle].localeCompare(last) <= 0) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low < names.length ? low : 0;
}

/**
 * One run's walk over the quarantine manifests. The directory is listed once,
 * by the run's first batch, and the walk visits each listed manifest at most
 * once per run. Quarantines the run makes itself are not listed, and are young
 * anyway.
 */
type QuarantineDrainRun = {
  names: readonly string[] | null;
  start: number;
  visited: number;
  visitLimit: number;
  /** Mature or invalid manifests handled this run, drained ones included. */
  handled: number;
  /** Quarantined transcripts removed this run. */
  drained: number;
  /** Every listed manifest was visited, or there was nothing to list. */
  complete: boolean;
  /** The walk stopped at MAX_QUARANTINE_VISITS_PER_RUN with manifests unvisited. */
  capped: boolean;
  /** Listing the directory failed, so this run has no manifests to visit. */
  failed: boolean;
};

function newQuarantineDrainRun(): QuarantineDrainRun {
  return {
    names: null,
    start: 0,
    visited: 0,
    visitLimit: 0,
    handled: 0,
    drained: 0,
    complete: false,
    capped: false,
    failed: false,
  };
}

/** Whether the walk has manifests left to visit this run. */
function hasManifestsLeft(run: QuarantineDrainRun): boolean {
  return !run.complete && !run.capped && !run.failed;
}

/**
 * One batch's share of the walk: it goes on until MAX_QUARANTINES_PER_BATCH
 * mature or invalid manifests have been handled, the run's visits are spent, or
 * the walk's time is, which it looks at before every visit. It yields between
 * two visits, so a visit that does its reads without real I/O cannot run into
 * the next one in the same tick. A young manifest is skipped at the price of
 * its read, and never counts against the batch's budget, so young quarantines
 * (a busy tenant makes hundreds every batch) cannot keep a mature one waiting.
 * Adds what it did to the run's counts.
 */
async function drainMatureQuarantines(params: {
  run: QuarantineDrainRun;
  now: number;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
  log: Logger;
  outOfTime: () => boolean;
  pendingAbsence: PendingAbsenceCheck[];
}): Promise<void> {
  const { run, canonicalStoreDirectory } = params;
  if (!hasManifestsLeft(run)) {
    return;
  }
  if (!run.names) {
    let listed: string[];
    try {
      listed = (await params.deps.listDirectory(canonicalStoreDirectory))
        .filter((name) => name.startsWith(".passthrough-reaper-") && name.endsWith(QUARANTINE_MANIFEST_SUFFIX))
        .toSorted((left, right) => left.localeCompare(right));
    } catch (error) {
      // No directory has no quarantines in it. Any other failure leaves the
      // run unable to say whether any are waiting.
      if (errorCode(error) === "ENOENT") {
        run.complete = true;
      } else {
        params.log.warn(`[passthrough-reaper] quarantine scan failed: ${errorMessage(error)}`);
        run.failed = true;
      }
      return;
    }
    if (listed.length === 0) {
      quarantineScanCursors.delete(canonicalStoreDirectory);
      run.complete = true;
      return;
    }
    run.names = listed;
    run.start = walkStart(listed, quarantineScanCursors.get(canonicalStoreDirectory));
    run.visitLimit = Math.min(listed.length, MAX_QUARANTINE_VISITS_PER_RUN);
  }

  const names = run.names;
  let handledThisBatch = 0;
  while (run.visited < run.visitLimit && handledThisBatch < MAX_QUARANTINES_PER_BATCH) {
    if (run.visited > 0) {
      await yieldToEventLoop();
    }
    if (params.outOfTime()) {
      return;
    }
    const name = names[(run.start + run.visited) % names.length];
    run.visited += 1;
    quarantineScanCursors.set(canonicalStoreDirectory, name);
    const manifestPath = path.join(canonicalStoreDirectory, name);
    const outcome = await drainQuarantineManifest({
      manifestPath,
      quarantinePath: manifestPath.slice(0, -".json".length),
      now: params.now,
      storePath: params.storePath,
      canonicalStoreDirectory,
      deps: params.deps,
      pendingAbsence: params.pendingAbsence,
    });
    if (outcome !== "skipped") {
      handledThisBatch += 1;
      run.handled += 1;
    }
    if (outcome === "drained") {
      run.drained += 1;
    }
  }
  if (run.visited >= run.visitLimit) {
    if (run.visitLimit < names.length) {
      run.capped = true;
    } else {
      run.complete = true;
    }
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
  pendingAbsence: PendingAbsenceCheck[];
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
      const captureParams = {
        sessionKey: candidate.sessionKey,
        agentId: PASSTHROUGH_AGENT_ID,
        currentSessionId: generationId,
        storePath,
        sessionFile: generationId === candidate.sessionId ? candidate.sessionFile : undefined,
        captureContext,
        ...proofParent(candidate.storeEntry),
      };
      // The run's first capture would otherwise list the whole passthrough
      // directory in one tick. Listed here, the capture only looks names up.
      await deps.prepareProofCapture(captureParams);
      const proof = deps.captureProof(captureParams);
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
    params.pendingAbsence.push({ proof, label: "post-delete" });
  }
  return { removed: referencesRemoved || removedTranscript };
}

// Where the next page of each candidate source starts, per store path, so a run
// that stops before a source's end leaves the rest to the next run.
const candidateScanOffsets = new Map<string, { store: number; catalogue: number }>();

// Where the next run's page of catalogue rows past the cutoff starts, per store
// path: after the last row the previous page read, or at the cutoff when there
// is none.
const catalogueSpellingCursors = new Map<string, CatalogueCursor>();

/** One candidate source across a run: the Store, or the chat catalogue. */
type CandidateSourceRun = {
  /** Scanned to its end this run: a fresh row, the last row, or a failed read. */
  ended: boolean;
  /** A read failed this run, so the source ended without reaching its end. */
  failed: boolean;
  /** Pages read this run. Only the first may restart a stale offset at the oldest row. */
  pages: number;
  /** Every key this run's pages have passed, so a removal can move the offset back. */
  passedKeys: Set<string>;
};

/**
 * The catalogue source reads the rows before the cutoff, then one page of the
 * rows past it, for the updatedAt spellings that sort there without naming a
 * time there. It has ended when both are done.
 */
type CatalogueSourceRun = CandidateSourceRun & {
  /** The rows before the cutoff have been read to their end this run. */
  expiredRangeEnded: boolean;
  /** This run's page of rows past the cutoff has been read. */
  pastCutoffPageRead: boolean;
};

function newCandidateSourceRun(): CandidateSourceRun {
  return { ended: false, failed: false, pages: 0, passedKeys: new Set() };
}

function newCatalogueSourceRun(): CatalogueSourceRun {
  return { ...newCandidateSourceRun(), expiredRangeEnded: false, pastCutoffPageRead: false };
}

type ReapRunTotals = {
  scannedStoreRows: number;
  expiredCandidates: number;
  removed: number;
  deferred: number;
  deferredReasons: Map<string, number>;
};

/**
 * A removed row no longer sits before its source's offset, and every row
 * behind it has moved up one place. Without this the next page would start
 * that many rows too far on and skip them until the next pass. A row counted
 * here that is in fact still listed is read again, which its exact guards make
 * harmless.
 */
function moveOffsetBackForRemovals(offset: number, source: CandidateSourceRun, removedKeys: ReadonlySet<string>) {
  let removedBehind = 0;
  for (const key of removedKeys) {
    if (source.passedKeys.delete(key)) {
      removedBehind += 1;
    }
  }
  return Math.max(0, offset - removedBehind);
}

/** A row one source's page passed in this batch. */
type PassedRow = {
  sessionKey: string;
  /**
   * The lowest place the row can hold in its source's order as the batch read
   * it. Exact for the catalogue. A Store page hands back its unreadable rows
   * apart from the others, so a row's place among the other kind is unknown,
   * and is taken as none of them before it.
   */
  place: number;
};

/**
 * Where a source reads from next when its batch stopped with some of its
 * candidates unprocessed: at its first unprocessed candidate, moved back for
 * the rows removed before it, those this batch passed and those the run's
 * earlier batches passed. Undefined when the source has none.
 *
 * The rows the batch processed before the stop, kept ones included, are not
 * read again until the source's next pass, as when a batch ends, so a head of
 * rows kept on every visit cannot hold the source still (#10). None of the
 * unprocessed ones waits for that pass. In the Store, where a place is a lower
 * bound, a few processed rows may be read again, which their exact guards make
 * harmless.
 */
function resumeAtFirstUnprocessed(
  passed: readonly PassedRow[],
  isUnprocessed: (sessionKey: string) => boolean,
  source: CandidateSourceRun,
  removedKeys: ReadonlySet<string>,
): number | undefined {
  const passedThisBatch = new Set<string>();
  let removedSoFar = 0;
  let resume: number | undefined;
  // In the order the batch passed them, so a removal counts against every
  // row passed after it. A Store page's unreadable rows come first, which can
  // only move a place back.
  for (const row of passed) {
    passedThisBatch.add(row.sessionKey);
    if (isUnprocessed(row.sessionKey)) {
      resume = Math.min(resume ?? Number.POSITIVE_INFINITY, row.place - removedSoFar);
    } else if (removedKeys.has(row.sessionKey)) {
      removedSoFar += 1;
    }
  }
  if (resume === undefined) {
    return undefined;
  }
  let removedBeforeBatch = 0;
  for (const key of removedKeys) {
    if (!passedThisBatch.has(key) && source.passedKeys.has(key)) {
      removedBeforeBatch += 1;
    }
  }
  return Math.max(0, resume - removedBeforeBatch);
}

/** The two lists taken in turn, each in its own order. */
function takeInTurn<T>(first: readonly T[], second: readonly T[]): T[] {
  const out: T[] = [];
  for (let index = 0; index < Math.max(first.length, second.length); index += 1) {
    if (index < first.length) {
      out.push(first[index]);
    }
    if (index < second.length) {
      out.push(second[index]);
    }
  }
  return out;
}

/**
 * One batch of candidates: at most MAX_CANDIDATES_PER_BATCH, half of them
 * reserved for each source, at most MAX_SCANNED_ROWS_PER_SOURCE_PER_BATCH rows
 * read from each source's offset-paged part. A source that reached its end
 * earlier in the run is not read again in it.
 *
 * The candidates are processed one a turn of the event loop, the Store's and
 * the catalogue's in turn, so a batch the budget stops early has moved both
 * sources on. One whose files are already gone does its exact deletes
 * synchronously, a commit each, so a count of candidates between two yields
 * would let that many run in one tick (#10). The run's clock is read before
 * each candidate after the first; when it has run out, the batch stops and
 * leaves the rest to the next run, each source reading on from its first
 * unprocessed candidate.
 */
async function reapCandidateBatch(params: {
  now: number;
  cutoff: number;
  cutoffIso: string;
  storePath: string;
  canonicalStoreDirectory: string;
  captureContext: ChatTrashProofCaptureContext;
  scanOffsets: { store: number; catalogue: number };
  sources: { store: CandidateSourceRun; catalogue: CatalogueSourceRun };
  totals: ReapRunTotals;
  deps: PassthroughReaperDependencies;
  log: Logger;
  outOfTime: () => boolean;
  pendingAbsence: PendingAbsenceCheck[];
}): Promise<{ stoppedOnTime: boolean }> {
  const { now, cutoff, cutoffIso, storePath, canonicalStoreDirectory, captureContext, scanOffsets, sources } = params;
  const { totals, deps, log, outOfTime } = params;
  const candidates = new Map<string, ReapCandidate>();
  // Candidates the catalogue source found; the rest came from the Store.
  const catalogueOrigin = new Set<string>();
  // What a batch that stops early needs to put each source back to its first
  // unprocessed candidate: the rows each offset-paged source passed, and the
  // rows read past the cutoff with the cursor their page was read after.
  const passed: { store: PassedRow[]; catalogue: PassedRow[] } = { store: [], catalogue: [] };
  const pastCutoffRows: CatalogueCursor[] = [];
  const batchStartSpellingCursor = catalogueSpellingCursors.get(storePath);
  let storeRowsRemaining = MAX_SCANNED_ROWS_PER_SOURCE_PER_BATCH;
  let catalogueRowsRemaining = MAX_SCANNED_ROWS_PER_SOURCE_PER_BATCH;
  let storeExhausted = sources.store.ended;
  let catalogueExhausted = sources.catalogue.ended;

  const collectStoreCandidates = (limit: number): void => {
    if (limit <= 0 || storeExhausted || storeRowsRemaining <= 0) {
      return;
    }
    try {
      const pageLimit = Math.min(limit, storeRowsRemaining);
      let offset = scanOffsets.store;
      let page = deps.listStoreRows(storePath, offset, pageLimit);
      // An offset an earlier run left can lie past the rows that remain, and
      // the pass then starts again at the oldest row. Later in the run an empty
      // page is the end of the pass.
      if (page.scanned === 0 && offset > 0 && sources.store.pages === 0) {
        offset = 0;
        page = deps.listStoreRows(storePath, offset, pageLimit);
      }
      sources.store.pages += 1;
      const rows = [...page.rows];
      totals.scannedStoreRows += page.scanned;
      storeRowsRemaining -= page.scanned;
      let reachedFreshRows = false;
      for (const [index, corrupt] of page.corruptRows.entries()) {
        sources.store.passedKeys.add(corrupt.sessionKey);
        passed.store.push({ sessionKey: corrupt.sessionKey, place: offset + index });
        if (!isReapableSessionKey(corrupt.sessionKey)) {
          continue;
        }
        if (corrupt.updatedAt >= cutoff) {
          reachedFreshRows = true;
          break;
        }
        catalogueOrigin.delete(corrupt.sessionKey);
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
      for (const [index, { sessionKey, entry }] of rows.entries()) {
        sources.store.passedKeys.add(sessionKey);
        passed.store.push({ sessionKey, place: offset + index });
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
        catalogueOrigin.delete(sessionKey);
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
      sources.store.ended ||= sourceEnded;
    } catch (error) {
      storeExhausted = true;
      sources.store.ended = true;
      sources.store.failed = true;
      log.warn(`[passthrough-reaper] scan failed: ${errorMessage(error)}`);
    }
  };

  // The candidate check for one catalogue row. Throws when the Store cannot
  // be read, which ends the source for the run.
  const judgeCatalogueRow = (row: CatalogueCandidate): void => {
    if (
      row.agentId !== PASSTHROUGH_AGENT_ID ||
      !isReapableSessionKey(row.sessionKey) ||
      candidates.has(row.sessionKey)
    ) {
      return;
    }
    const timestampMs = toEpochMs(row.updatedAt);
    const sessionId = row.sessionId.trim();
    if (timestampMs > 0 && timestampMs >= cutoff) {
      return;
    }
    const storeRead = deps.readStoreEntry(storePath, row.sessionKey);
    if (storeRead.state === "unavailable") {
      throw new Error("session_store_unavailable");
    }
    if (storeRead.state === "found") {
      return;
    }
    if (storeRead.state === "corrupt") {
      if (storeRead.updatedAt >= cutoff) {
        return;
      }
      catalogueOrigin.add(row.sessionKey);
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
      return;
    }
    catalogueOrigin.add(row.sessionKey);
    candidates.set(row.sessionKey, {
      source: "catalogue",
      sessionKey: row.sessionKey,
      sessionId,
      timestampMs,
    });
  };

  // One page a run of the rows at or past the cutoff, from where the last
  // page stopped. The canonical ones are fresh; the rest are judged.
  const readPastCutoffPage = (): void => {
    sources.catalogue.pastCutoffPageRead = true;
    const rows = [
      ...deps.listCatalogueRowsPastCutoff(
        cutoffIso,
        catalogueSpellingCursors.get(storePath) ?? null,
        CATALOGUE_SPELLING_ROWS_PER_RUN,
      ),
    ];
    let last: CatalogueCursor | undefined;
    let filled = false;
    for (const row of rows) {
      if (candidates.size >= MAX_CANDIDATES_PER_BATCH) {
        filled = true;
        break;
      }
      if (!isCanonicalIsoTimestamp(row.updatedAt)) {
        judgeCatalogueRow(row);
      }
      last = { updatedAt: row.updatedAt, sessionKey: row.sessionKey };
      pastCutoffRows.push(last);
    }
    if (!filled && rows.length < CATALOGUE_SPELLING_ROWS_PER_RUN) {
      // The last row past the cutoff has been read: the next page starts at
      // the cutoff again.
      catalogueSpellingCursors.delete(storePath);
    } else if (last) {
      catalogueSpellingCursors.set(storePath, last);
    }
  };

  const collectCatalogueCandidates = (limit: number): void => {
    if (limit <= 0 || catalogueExhausted) {
      return;
    }
    const catalogue = sources.catalogue;
    try {
      if (!catalogue.expiredRangeEnded) {
        if (catalogueRowsRemaining <= 0) {
          catalogueExhausted = true;
          return;
        }
        const pageLimit = Math.min(limit, catalogueRowsRemaining);
        let offset = scanOffsets.catalogue;
        let rows = [...deps.listExpiredCatalogueRows(cutoffIso, offset, pageLimit)];
        if (rows.length === 0 && offset > 0 && catalogue.pages === 0) {
          offset = 0;
          rows = [...deps.listExpiredCatalogueRows(cutoffIso, offset, pageLimit)];
        }
        catalogue.pages += 1;
        catalogueRowsRemaining -= rows.length;
        // A page asks for no more rows than the batch has room for, so the batch
        // never fills partway through one and the offset moves past every row.
        for (const [index, row] of rows.entries()) {
          if (candidates.size >= MAX_CANDIDATES_PER_BATCH) {
            break;
          }
          catalogue.passedKeys.add(row.sessionKey);
          passed.catalogue.push({ sessionKey: row.sessionKey, place: offset + index });
          judgeCatalogueRow(row);
        }
        const rangeEnded = rows.length < pageLimit;
        scanOffsets.catalogue = rangeEnded ? 0 : offset + rows.length;
        catalogue.expiredRangeEnded = rangeEnded;
        if (!rangeEnded) {
          catalogueExhausted = catalogueRowsRemaining <= 0;
          return;
        }
      }
      if (!catalogue.pastCutoffPageRead) {
        if (candidates.size >= MAX_CANDIDATES_PER_BATCH) {
          // The next batch reads it.
          catalogueExhausted = true;
          return;
        }
        readPastCutoffPage();
      }
      catalogueExhausted = true;
      catalogue.ended = true;
    } catch (error) {
      catalogueExhausted = true;
      catalogue.ended = true;
      catalogue.failed = true;
      log.warn(`[passthrough-reaper] catalogue retry scan failed: ${errorMessage(error)}`);
    }
  };

  collectStoreCandidates(RESERVED_CANDIDATES_PER_SOURCE);
  collectCatalogueCandidates(RESERVED_CANDIDATES_PER_SOURCE);
  let fillStoreNext = true;
  while (candidates.size < MAX_CANDIDATES_PER_BATCH && (!storeExhausted || !catalogueExhausted)) {
    const remaining = MAX_CANDIDATES_PER_BATCH - candidates.size;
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

  const removedKeys = new Set<string>();
  // The Store's candidates and the catalogue's in turn, each source's in the
  // order it read them, so a batch the budget stops early has moved both
  // sources on, as their reserved halves intend (#10).
  const order = takeInTurn(
    [...candidates.values()].filter((candidate) => !catalogueOrigin.has(candidate.sessionKey)),
    [...candidates.values()].filter((candidate) => catalogueOrigin.has(candidate.sessionKey)),
  );
  let processed = 0;
  for (const candidate of order) {
    if (processed > 0) {
      await yieldToEventLoop();
      if (outOfTime()) {
        break;
      }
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
      pendingAbsence: params.pendingAbsence,
    });
    if (outcome.removed) {
      totals.removed += 1;
      removedKeys.add(candidate.sessionKey);
    }
    if (outcome.deferredReason) {
      totals.deferred += 1;
      const category = outcome.deferredReason.split(":", 1)[0] ?? "unknown";
      totals.deferredReasons.set(category, (totals.deferredReasons.get(category) ?? 0) + 1);
    }
    processed += 1;
  }
  totals.expiredCandidates += processed;

  // When the budget stopped the batch, a source with an unprocessed candidate
  // reads on from the first of them. A source with none moves its offset back
  // for the rows removed behind it.
  const unprocessed = new Set(order.slice(processed).map((candidate) => candidate.sessionKey));
  const unprocessedFromStore = (key: string) => unprocessed.has(key) && !catalogueOrigin.has(key);
  const unprocessedFromCatalogue = (key: string) => unprocessed.has(key) && catalogueOrigin.has(key);
  const storeResume = resumeAtFirstUnprocessed(passed.store, unprocessedFromStore, sources.store, removedKeys);
  if (storeResume !== undefined) {
    scanOffsets.store = storeResume;
  } else if (!sources.store.ended) {
    scanOffsets.store = moveOffsetBackForRemovals(scanOffsets.store, sources.store, removedKeys);
  }
  const catalogueResume = resumeAtFirstUnprocessed(
    passed.catalogue,
    unprocessedFromCatalogue,
    sources.catalogue,
    removedKeys,
  );
  if (catalogueResume !== undefined) {
    scanOffsets.catalogue = catalogueResume;
  } else if (!sources.catalogue.expiredRangeEnded) {
    scanOffsets.catalogue = moveOffsetBackForRemovals(scanOffsets.catalogue, sources.catalogue, removedKeys);
  }
  // The page past the cutoff is read by keyset, so removals do not move it:
  // the next run's page starts after the row before the first unprocessed one.
  const firstUnprocessedPastCutoff = pastCutoffRows.findIndex((row) => unprocessedFromCatalogue(row.sessionKey));
  if (firstUnprocessedPastCutoff >= 0) {
    const before =
      firstUnprocessedPastCutoff > 0 ? pastCutoffRows[firstUnprocessedPastCutoff - 1] : batchStartSpellingCursor;
    if (before) {
      catalogueSpellingCursors.set(storePath, before);
    } else {
      catalogueSpellingCursors.delete(storePath);
    }
  }
  return { stoppedOnTime: unprocessed.size > 0 };
}

/**
 * Run the passthrough retention reaper once. A run works in batches until both
 * candidate sources have been scanned to their end and every quarantine
 * manifest has been visited, or until one of its bounds stops it: the work
 * budget, the manifest visit cap or the batch cap. Its manifest walk and its
 * candidates are both cut short by the budget, the walk at half of it while
 * candidates are left, and it yields between batches, between two candidates
 * and between two manifest visits. Exported for focused tests.
 */
export async function reapPassthroughSessionsOnce(
  log: Logger,
  dependencyOverrides: Partial<PassthroughReaperDependencies> = {},
): Promise<PassthroughReapResult> {
  const deps = { ...DEFAULT_DEPENDENCIES, ...dependencyOverrides };
  const now = deps.now();
  // The work budget is on the clock the retention cutoff uses. A reading that
  // cannot be compared counts as spent, so the run stops at its next look at
  // the clock.
  const deadline = now + RUN_WORK_BUDGET_MS;
  const walkDeadline = now + WALK_BUDGET_WHILE_CANDIDATES_LEFT_MS;
  const outOfTime = (): boolean => !(deps.now() < deadline);
  // Whether `ms` more work still ends inside the budget.
  const fitsInBudget = (ms: number): boolean => deps.now() + ms < deadline;
  const cutoff = now - RETENTION_MS;
  const cutoffIso = new Date(cutoff).toISOString();
  const storePath = deps.resolvePassthroughStorePath();
  const canonicalStoreDirectory = await canonicalDirectory(storePath, deps);
  const scanOffsets = candidateScanOffsets.get(storePath) ?? { store: 0, catalogue: 0 };
  candidateScanOffsets.set(storePath, scanOffsets);
  const sources = { store: newCandidateSourceRun(), catalogue: newCatalogueSourceRun() };
  const candidatesLeft = (): boolean => !sources.store.ended || !sources.catalogue.ended;
  // While candidates are left the walk stops at its share of the budget, so a
  // walk slowed by its disk leaves the candidates the other half.
  const walkOutOfTime = (): boolean => outOfTime() || (candidatesLeft() && !(deps.now() < walkDeadline));
  const drain = newQuarantineDrainRun();
  const totals: ReapRunTotals = {
    scannedStoreRows: 0,
    expiredCandidates: 0,
    removed: 0,
    deferred: 0,
    deferredReasons: new Map(),
  };
  // One directory inventory for the run, as there was one per sweep before.
  // Without it a large backlog rescans and sorts the same passthrough
  // transcript directory once per candidate. The run's first candidate lists
  // it, asynchronously (prepareProofCapture), and a run with no candidate never
  // does. A listing that failed is not kept: the next capture lists again.
  const captureContext = createChatTrashProofCaptureContext();
  // A batch's candidate half starts only while the last one would still fit in
  // what is left of the budget, so a run seldom has to cut one short.
  let lastCandidateHalfMs = 0;
  let batches = 0;
  // The batch's removals whose history indexes wait for their absence check.
  const pendingAbsence: PendingAbsenceCheck[] = [];

  const reapBatch = async (): Promise<PassthroughReapStopReason | null> => {
    await drainMatureQuarantines({
      run: drain,
      now,
      storePath,
      canonicalStoreDirectory,
      deps,
      log,
      outOfTime: walkOutOfTime,
      pendingAbsence,
    });
    if (candidatesLeft() && !fitsInBudget(lastCandidateHalfMs)) {
      return "time_budget";
    }
    const candidateHalfStartedAt = deps.now();
    const batch = await reapCandidateBatch({
      now,
      cutoff,
      cutoffIso,
      storePath,
      canonicalStoreDirectory,
      captureContext,
      scanOffsets,
      sources,
      totals,
      deps,
      log,
      outOfTime,
      pendingAbsence,
    });
    lastCandidateHalfMs = Math.max(0, deps.now() - candidateHalfStartedAt);
    if (batch.stoppedOnTime) {
      return "time_budget";
    }
    if (!candidatesLeft() && !hasManifestsLeft(drain)) {
      if (sources.store.failed || sources.catalogue.failed || drain.failed) {
        return "source_failed";
      }
      return drain.capped ? "visit_cap" : "backlog_empty";
    }
    // A batch left with manifests only has no candidate half to fit.
    if (!fitsInBudget(candidatesLeft() ? lastCandidateHalfMs : 0)) {
      return "time_budget";
    }
    if (batches >= MAX_BATCHES_PER_RUN) {
      return "batch_cap";
    }
    return null;
  };

  let stopReason: PassthroughReapStopReason | null = null;
  while (stopReason === null) {
    batches += 1;
    stopReason = await reapBatch();
    // Every batch, the last included, confirms what it removed.
    await confirmAbsencesAndDropHistory({ checks: pendingAbsence.splice(0), storePath, deps, log });
    if (stopReason === null) {
      // Never two batches in one tick, so the loop polls I/O between them.
      await yieldToEventLoop();
    }
  }

  // One line per run that found work or left some, so the journal shows
  // whether the reaper keeps up: any stop but backlog_empty had more than it
  // could do, or could not tell. A run that found nothing and left nothing
  // stays quiet; the scheduler's hourly summary counts it.
  const elapsedMs = deps.now() - now;
  const undrainedQuarantines = drain.handled - drain.drained;
  if (totals.expiredCandidates > 0 || drain.handled > 0 || stopReason !== "backlog_empty") {
    log.info(
      `[passthrough-reaper] evt=passthrough_reaper_run batches=${batches} ` +
        `candidates=${totals.expiredCandidates} removed=${totals.removed} ` +
        `drainedQuarantines=${drain.drained} undrainedQuarantines=${undrainedQuarantines} ` +
        `deferred=${totals.deferred} stopped=${stopReason} ` +
        `elapsedMs=${Number.isFinite(elapsedMs) ? Math.round(elapsedMs) : "unknown"}`,
    );
  }
  if (totals.deferredReasons.size > 0) {
    log.warn(
      `[passthrough-reaper] retry summary: ${[...totals.deferredReasons]
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ")}`,
    );
  }
  return {
    scannedStoreRows: totals.scannedStoreRows,
    expiredCandidates: totals.expiredCandidates,
    removed: totals.removed,
    deferred: totals.deferred,
    batches,
    drainedQuarantines: drain.drained,
    undrainedQuarantines,
    stopReason,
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
 * Start the passthrough reaper: a job on the gateway's maintenance scheduler
 * (#13), first run at its start, then every ten minutes, never in the same tick
 * as another maintenance job. Each run works through the backlog in batches
 * until it is empty or another batch would not fit in the run's 20s work
 * budget (#10). Safe to call more than once. Once per process, so it keeps its
 * job across an in-process restart, which hands it on to the next scheduler.
 * `dependencyOverrides` reaches each run, for tests.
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
      `interval ${REAP_INTERVAL_MS / 60_000}m, run budget ${RUN_WORK_BUDGET_MS / 1_000}s, ` +
      `quarantine grace ${QUARANTINE_GRACE_MS / 3_600_000}h)`,
  );

  // The boot sequence calls this: a refusal degrades the reaper, never the boot.
  //
  // The default ceiling, on purpose. While a run is inside its ceiling no other
  // maintenance job starts, so a longer one would hold the operator timeout
  // sweep, the dedupe sweep and the job orchestrator's recovery for as long. A
  // run keeps to a 20s work budget: its manifest walk and its candidate loop
  // look at the clock before every item, the walk stopping at half the budget
  // while candidates are left, and the candidates the budget leaves
  // unprocessed wait for the next run. What follows the last item does not
  // look at the clock: the last batch's absence checks, one asynchronous
  // listing and then one check for each quarantine the batch drained (up to
  // 500) and for each transcript generation its candidates removed (usually
  // one a candidate, up to 500 candidates). A check is a Store read, the
  // catalogue and Trash reads of the identity check, a stat of its own paths
  // and, once they are gone, one commit to 1p.db a generation for its history
  // indexes. So a run passes its budget by one item and those checks: a
  // fraction of a second when the removed chats have no history indexes, as
  // internal ones seldom do, and seconds when hundreds of them do (a commit
  // took 3.5 to 6.5ms on the development box), so the run still ends inside
  // the 30s ceiling. Where the listing could not read the
  // directory, each check lists it itself, as every check did before #10, 120
  // to 160ms a check on a directory of 100,000 entries, and such a run can end
  // well past the ceiling.
  // The scheduler would then report the run, let the other jobs run beside it
  // (the run yields between batches, between two candidates and between two
  // manifest visits, so they never share its tick) and not start it again
  // until it ends. The over-ceiling lines are the record of such a run.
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
