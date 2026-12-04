/**
 * Permanent retention cleanup for the internal passthrough agent.
 *
 * Each stale passthrough-owned surface is retired with its own exact guard.
 * Fresh runtime, catalogue, Trash, or transcript evidence preserves the chat.
 * Proven transcript generations are removed; unproven files are left alone
 * while their stale runtime/catalogue references are retired terminally. A
 * file found only by directory enumeration is never a deletion candidate of
 * those passes. The leftover sweep (#10) is the one place that deletes what a
 * listing found, and only what nothing else will ever remove: a preserved
 * quarantine seven days after it was preserved, and an orphan transcript seven
 * days after it last changed, each after every reference check (sweepLeftovers).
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
import { parseUsageCountedSessionIdFromFileName } from "../config/sessions/artifacts.js";
import {
  dbFindSessionReferences,
  dbListQuarantinedSessionRowsPage,
  dbListStoredSessionFilesPage,
  type SessionDbEntryReadResult as SessionStoreReadResult,
} from "../config/sessions/sessions-db.js";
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
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { REPORT_PRUNE_SEED_SQL } from "../trash/report-prune.js";
import { bumpTrashStoreRevision } from "../trash/store.js";
import { normalizeInputProvenance, readHttpApiSourceChannel } from "./input-provenance.js";
import { leadLinkOf } from "./session-lineage.js";
import { isMidTurnMessageCustomType } from "./transcript-records.js";

const PASSTHROUGH_AGENT_ID = "passthrough";
const PASSTHROUGH_SESSION_PREFIX = `agent:${PASSTHROUGH_AGENT_ID}:`;
const RETENTION_MS = 72 * 60 * 60 * 1000;
// The one-off namespaces below (#10, operator decision 2026-10-18).
const ONE_OFF_RETENTION_MS = 6 * 60 * 60 * 1000;
// A preserved quarantine, or an orphan transcript, is reclaimed this long after
// it was preserved or last changed (#10, operator decision 2026-10-18).
const LEFTOVER_RECLAIM_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
// A one-off session's transcripts are read for a person's turn up to this size
// each; a larger one keeps 72 hours unread (readPersonTurn).
const PERSON_TURN_READ_MAX_BYTES = 2 * 1024 * 1024;

/** What `randomUUID` writes, and nothing else: lower-case, hyphenated. */
const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/**
 * The passthrough namespaces kept six hours without activity instead of 72
 * (#10, operator decision 2026-10-18). Six hours goes only to a namespace whose
 * sessions are provably one request each, or that no person can continue; each
 * key is matched whole, in the exact shape its minter writes it. Everything
 * else keeps 72 hours, so a namespace added later is safe until someone proves
 * otherwise and adds it here.
 *
 * Six hours:
 * - `openai:<uuid>`: `/v1/chat/completions` with neither a `user` field nor a
 *   session-key header (resolveSessionKey in gateway/http-utils.ts). A fresh
 *   UUID per request, never sent back to the caller, so no later API request
 *   can name it. This is Fold's "summarise this file" traffic.
 * - `openai:<uuid>:proxy:<uuid>`: the same ingress in proxy mode, which adds a
 *   fresh UUID to every request's key (gateway/openai-http.ts).
 * - `openresponses:<uuid>`: `/v1/responses` with no `user` or session-key
 *   header. Its caller continues it only through `previous_response_id`, which
 *   the gateway remembers for 30 minutes after the last response, in memory
 *   (gateway/openresponses-http.ts), so after six hours without activity no
 *   request can reach it.
 * - `prepared-task:<id>`: a prepared agent task, the flowdown lint's two
 *   reviews and summarise_file's chunks (agents/prepared-agent-task.ts). One
 *   run, and the task deletes its session when the run ends; nothing resumes a
 *   task after a restart, and an agent cannot send into a passthrough session.
 *   What is left here is a task a crash interrupted.
 * - `auto-title:<uuid>`, `summarise-file:<uuid>`, `test:<provider>/<model>`:
 *   the browser auto-titler, the first summarise_file and the provider Test
 *   button. Nothing mints these any more (the gateway titles a chat with one
 *   direct completion, summarise_file runs prepared tasks, and providers.probe
 *   makes a direct call with no session); the sessions left are each one call
 *   that no surface lists or reopens.
 *
 * 72 hours:
 * - `openai-user:<user>`, `openresponses-user:<user>`: the API caller's own
 *   `user` value names one session for every request that sends it, which is
 *   how an app keeps a conversation going.
 * - `flow-runtime:<run>:<call>`: a flow run can wait for an answer and resume
 *   later, and a call's session continuing after the wait is not ruled out.
 * - Any key a caller names through the session-key header, any other scope and
 *   any key without one.
 * - `aa:<uuid>`, the operator's own chats, are never expired at all
 *   (isOperatorPassthroughSessionKey).
 *
 * The session-key header lets a caller name any key, so one that copies a
 * minted shape exactly is taken for minted.
 *
 * A PERSON CAN STILL REACH EVERY ONE OF THESE, so the six hours are for a
 * session nobody has touched. Search indexes passthrough chats and opens a hit
 * on the chat page, whose composer does not look at the key's namespace, and
 * the agent RPC runs a turn into a passthrough session (allowPassthroughSession
 * in gateway/server-methods/agent.ts). So a one-off key keeps 72 hours as soon
 * as it shows anything a person did (personInvolved, read by
 * readMetadataIdentity): a turn written through the agent RPC or chat.send,
 * which records the catalogue's lastExternalUserAt, as the HTTP ingress never
 * does; a pin, an archive or a title a person gave it; a project it was filed
 * in; or a Trash row, since a person put it there and can restore it. A
 * catalogue row made again after it was deleted has no lastExternalUserAt, so
 * the person's turn is also looked for in the transcripts, which keep it
 * (readPersonTurn). Opening one and reading it leaves none of these, and it
 * keeps six hours. None of these marks moves a time the deletes compare, so
 * they are read again as the deletes run (processCandidateAt): just before
 * them, then the Store title under the store lock and 1p.db inside the
 * catalogue delete's transaction.
 */
const ONE_OFF_SESSION_KEYS: readonly RegExp[] = [
  new RegExp(`^agent:passthrough:openai:${UUID_SOURCE}(?::proxy:${UUID_SOURCE})?$`),
  new RegExp(`^agent:passthrough:openresponses:${UUID_SOURCE}$`),
  /^agent:passthrough:prepared-task:\S+$/,
  new RegExp(`^agent:passthrough:auto-title:${UUID_SOURCE}$`),
  new RegExp(`^agent:passthrough:summarise-file:${UUID_SOURCE}$`),
  /^agent:passthrough:test:[^/\s]+\/\S+$/,
];

function isOneOffSessionKey(sessionKey: string): boolean {
  return ONE_OFF_SESSION_KEYS.some((pattern) => pattern.test(sessionKey));
}

/**
 * How long the namespace of `sessionKey` keeps a passthrough session without
 * activity, or null for one that is never expired: an operator chat, or a key
 * outside the passthrough namespace. A one-off key's six hours become 72 for a
 * session a person has touched (processCandidate, personInvolved).
 */
export function passthroughRetentionMs(sessionKey: string): number | null {
  if (!isReapableSessionKey(sessionKey)) {
    return null;
  }
  return isOneOffSessionKey(sessionKey) ? ONE_OFF_RETENTION_MS : RETENTION_MS;
}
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
// The leftover sweep's share of a run (#10). Names it looks at, per kind; the
// next run goes on from the name after the last one looked at.
const LEFTOVER_PRESERVED_VISITS_PER_RUN = 1_000;
const LEFTOVER_ORPHAN_VISITS_PER_RUN = 2_000;
// Quarantine manifests read per run to learn which generations they name.
const LEFTOVER_MANIFEST_READS_PER_RUN = 2_000;
// Directory entries the sweep's listing takes between two turns of the event
// loop, as the proof listing does (gateway/chat-trash-proof.ts).
const LEFTOVER_LISTING_YIELD_EVERY = 512;
// Generations one indexed reference lookup asks about.
const LEFTOVER_REFERENCE_CHUNK = 200;
// Rows one page of a reference scan reads.
const LEFTOVER_SCAN_PAGE_ROWS = 2_000;
// Pages of JSON blobs: Trash snapshots, and the Store rows a migration
// quarantined.
const LEFTOVER_TRASH_PAGE_ROWS = 200;
const LEFTOVER_QUARANTINED_ROW_PAGE_ROWS = 200;

/** The reaper's bounds, for tests that drive a run to one of them. */
export const PASSTHROUGH_REAPER_BOUNDS = Object.freeze({
  retentionMs: RETENTION_MS,
  oneOffRetentionMs: ONE_OFF_RETENTION_MS,
  leftoverReclaimAfterMs: LEFTOVER_RECLAIM_AFTER_MS,
  personTurnReadMaxBytes: PERSON_TURN_READ_MAX_BYTES,
  leftoverPreservedVisitsPerRun: LEFTOVER_PRESERVED_VISITS_PER_RUN,
  leftoverOrphanVisitsPerRun: LEFTOVER_ORPHAN_VISITS_PER_RUN,
  leftoverManifestReadsPerRun: LEFTOVER_MANIFEST_READS_PER_RUN,
  leftoverTrashPageRows: LEFTOVER_TRASH_PAGE_ROWS,
  leftoverQuarantinedRowPageRows: LEFTOVER_QUARANTINED_ROW_PAGE_ROWS,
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
    titleSource?: string | null;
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
  /** A corrupt Store row's titleSource column, which sits outside its data_json. */
  corruptStoreTitleSource?: string | null;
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
  /**
   * Whether 1p.db shows something a person did to the chat: a turn written
   * through the agent RPC or chat.send (the catalogue's lastExternalUserAt),
   * a pin, an archive or a title they gave it, or a project it was filed in.
   * Only `false` lets a one-off key keep six hours (#10), and then only when
   * its transcripts show no person's turn either (readPersonTurn); left out,
   * the session keeps 72.
   */
  personInvolved?: boolean;
};

type MetadataDeleteResult = {
  catalogueDeleted: boolean;
  trashDeleted: boolean;
  /**
   * Asked to keep a session a person has touched, the delete found that one
   * had, and deleted nothing (#10).
   */
  personInvolved?: boolean;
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

/**
 * How the run's leftover sweep ended (#10). `complete`: it looked at what its
 * bounds allowed and judged all of it. `partial`: the run's budget ran out, or
 * it could not learn every quarantine manifest's generations, so some of what
 * it looked at waits for a later run. `skipped`: no budget was left for it.
 * `failed`: the directory could not be listed.
 */
export type PassthroughLeftoverSweepStatus = "complete" | "partial" | "skipped" | "failed";

/** One run's totals, across every batch it did. */
export type PassthroughReapResult = Readonly<{
  scannedStoreRows: number;
  expiredCandidates: number;
  removed: number;
  /** Of `removed`, the sessions removed under the six-hour one-off retention. */
  removedOneOff: number;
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
  leftovers: PassthroughLeftoverSweepStatus;
  /** Preserved quarantines deleted with their transcripts, seven days on. */
  preservedReclaimed: number;
  /** Preserved quarantines seven days old or more that were kept this run. */
  preservedKept: number;
  /** Orphan transcripts deleted, with their archives, seven days unchanged. */
  orphansRemoved: number;
  /**
   * Transcripts seven days unchanged that nothing names and that were kept
   * all the same: a header that is not their own, a read that failed, or a
   * change between the checks. One something names is no orphan, and is not
   * counted.
   */
  orphansKept: number;
  /** Bytes of the files the leftover sweep deleted. */
  leftoverBytes: number;
}>;

/**
 * One transcript generation the leftover sweep is about to delete, as its
 * reference checks ask about it: the generation id, the file names it has in
 * the store directory, the absolute paths a stored `sessionFile` could name
 * them by, in each spelling the sweep knows of, and the session keys it is
 * known to belong to. Only a preserved quarantine knows one, from its
 * manifest; an orphan transcript names no session.
 */
export type LeftoverGeneration = Readonly<{
  id: string;
  fileNames: readonly string[];
  filePaths: readonly string[];
  sessionKeys?: readonly string[];
}>;

/** A directory entry, as `fs.Dir` hands one back. */
export type LeftoverDirectoryEntry = {
  name: string;
  isFile: () => boolean;
  isSymbolicLink: () => boolean;
};

export type PassthroughReaperDependencies = {
  now: () => number;
  resolvePassthroughStorePath: () => string;
  listStoreRows: (storePath: string, offset: number, limit: number) => StoreCandidatePage;
  readStoreEntry: (storePath: string, sessionKey: string) => SessionStoreReadResult;
  /**
   * `keepUserTitle` makes a row whose title a person gave it a conflict, read
   * under the store lock a title write takes (#10).
   */
  deleteStoreEntry: (
    storePath: string,
    sessionKey: string,
    expectation: {
      sessionId: string;
      updatedAt: number;
      sessionFile: string | null;
      keepUserTitle?: boolean;
    },
  ) => Promise<"deleted" | "missing" | "conflict">;
  deleteCorruptStoreEntry: (
    storePath: string,
    sessionKey: string,
    expectation: { updatedAt: number; identity: string; keepUserTitle?: boolean },
  ) => Promise<"deleted" | "missing" | "conflict" | "unavailable">;
  /** Puts back a Store row the run deleted, with its title columns (#10). */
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
  /**
   * With `keepIfPersonInvolved`, deletes nothing when 1p.db now shows a person
   * touched the session or it has a Trash row, read inside the delete's own
   * transaction, and says so (#10).
   */
  deleteMetadataExact: (
    sessionKey: string,
    expectation: MetadataIdentityExpectation,
    cutoffIso: string,
    allowTrashDelete: boolean,
    keepIfPersonInvolved?: boolean,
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
  /**
   * The leftover sweep's listing of the store directory, read entry by entry
   * off the main thread, as `fs.opendir` reads (#10).
   */
  openDirectory: (directory: string) => Promise<AsyncIterable<LeftoverDirectoryEntry>>;
  /**
   * Which of `generations` an indexed point lookup finds named: a Store row in
   * any namespace whose sessionId is the id or whose stored sessionFile is one
   * of its file names or paths, or a passthrough catalogue row with that
   * sessionId. Synchronous and cheap, so the sweep asks it again immediately
   * before each delete. Throws when a store cannot be read.
   */
  findGenerationReferences: (generations: readonly LeftoverGeneration[]) => Set<string>;
  /**
   * The rest of the check, which no index answers: a stored sessionFile in any
   * namespace and under any spelling of its directory whose file name is one of
   * the generation's, a catalogue row of any agent with that sessionId, a
   * Trash entry whose snapshot names the id, or a Store row a migration
   * quarantined (sessions_quarantine) whose key is one of the generation's
   * sessions or whose key or raw text names its id or a file name of it. Read
   * a page at a time with a turn of the event loop between pages, once per
   * sweep, and given up for the run, as null, when `outOfTime` says so between
   * two pages. Throws when a store or table cannot be read.
   */
  scanGenerationReferences: (
    generations: readonly LeftoverGeneration[],
    outOfTime: () => boolean,
  ) => Promise<Set<string> | null>;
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
 * on its namespace's schedule: six hours for a session in the one-off
 * namespaces (ONE_OFF_SESSION_KEYS) that no person has touched, and 72 for the
 * rest (#10).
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
    personInvolved: readPersonInvolved(db, sessionKey),
  };
}

/**
 * Whether 1p.db shows something a person did to the chat (#10).
 * lastExternalUserAt is written by the agent RPC and chat.send for an external
 * user's turn, the chat page's among them, and never by the HTTP ingress
 * (sessions/operator-engagement.ts reads it the same way). Two primary-key
 * lookups.
 */
function readPersonInvolved(db: ReturnType<typeof getChatCatalogDb>, sessionKey: string): boolean {
  const involvement = db
    .prepare(
      `SELECT EXISTS (
                SELECT 1 FROM session_index
                 WHERE sessionKey = ?
                   AND (length(trim(COALESCE(lastExternalUserAt, ''))) > 0
                        OR isPinned = 1
                        OR isArchived = 1
                        OR titleSource = 'user')
              )
           OR EXISTS (
                SELECT 1 FROM session_projects WHERE session_key = ? AND project_id <> ?
              ) AS involved`,
    )
    .get(sessionKey, sessionKey, DEFAULT_PROJECT_ID) as { involved: number };
  return involvement.involved !== 0;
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
  keepIfPersonInvolved = false,
): MetadataDeleteResult {
  const db = getChatCatalogDb();
  const seedReportPrune = db.prepare(REPORT_PRUNE_SEED_SQL);
  db.exec("BEGIN IMMEDIATE");
  try {
    // Read under the write lock this transaction holds, so a pin, an archive,
    // a title, a project or a Trash row that landed after the reaper last
    // looked is seen here, and none can land between this read and the
    // deletes. None of them moves the times the deletes below compare (#10).
    if (
      keepIfPersonInvolved &&
      (readPersonInvolved(db, sessionKey) ||
        db.prepare("SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?").get(sessionKey))
    ) {
      db.exec("ROLLBACK");
      return { catalogueDeleted: false, trashDeleted: false, personInvolved: true };
    }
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
    if (trashDeleted) {
      bumpTrashStoreRevision();
    }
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

const UUID_GLOBAL = new RegExp(UUID_SOURCE, "g");
const UUID_EXACT = new RegExp(`^${UUID_SOURCE}$`);

/** The last component of a stored path, whichever separator it was written with. */
function storedFileName(value: string): string {
  return value.split(/[\\/]/).at(-1) ?? value;
}

/** Every UUID-shaped string in `text`, lower-case as `randomUUID` writes them. */
function uuidsIn(text: string): Set<string> {
  return new Set(text.toLowerCase().match(UUID_GLOBAL) ?? []);
}

/** The default findGenerationReferences: indexed point lookups only. */
function findGenerationReferences(generations: readonly LeftoverGeneration[]): Set<string> {
  const referenced = new Set<string>();
  if (generations.length === 0) {
    return referenced;
  }
  const store = dbFindSessionReferences(
    generations.map((generation) => generation.id),
    generations.flatMap((generation) => [...generation.filePaths, ...generation.fileNames]),
  );
  for (const generation of generations) {
    if (
      store.sessionIds.has(generation.id) ||
      [...generation.filePaths, ...generation.fileNames].some((value) => store.sessionFiles.has(value))
    ) {
      referenced.add(generation.id);
    }
  }
  const db = getChatCatalogDb();
  const ids = generations.map((generation) => generation.id);
  for (let offset = 0; offset < ids.length; offset += LEFTOVER_REFERENCE_CHUNK) {
    const chunk = ids.slice(offset, offset + LEFTOVER_REFERENCE_CHUNK);
    const rows = db
      .prepare(
        `SELECT sessionId FROM session_index
          WHERE agentId = ? AND sessionId IN (${chunk.map(() => "?").join(", ")})`,
      )
      .all(PASSTHROUGH_AGENT_ID, ...chunk) as Array<{ sessionId: string }>;
    for (const row of rows) {
      referenced.add(row.sessionId);
    }
  }
  return referenced;
}

/** The default scanGenerationReferences: four paged reads, a yield and a look at the clock between pages. */
async function scanGenerationReferences(
  generations: readonly LeftoverGeneration[],
  outOfTime: () => boolean,
): Promise<Set<string> | null> {
  const referenced = new Set<string>();
  if (generations.length === 0) {
    return referenced;
  }
  const ids = generations.map((generation) => generation.id);
  const idSet = new Set(ids);
  const idByFileName = new Map<string, string>();
  for (const generation of generations) {
    for (const fileName of generation.fileNames) {
      idByFileName.set(fileName, generation.id);
    }
  }
  // A stored sessionFile names its transcript under whatever spelling of the
  // state directory it was written with (~/.openclaw, ~/.easy and ~/.1p have
  // each been it), so only its file name is compared: any directory counts.
  let afterFile = "";
  for (;;) {
    const page = dbListStoredSessionFilesPage(afterFile, LEFTOVER_SCAN_PAGE_ROWS);
    for (const value of page) {
      const id = idByFileName.get(storedFileName(value));
      if (id) {
        referenced.add(id);
      }
    }
    if (page.length < LEFTOVER_SCAN_PAGE_ROWS) {
      break;
    }
    afterFile = page.at(-1)!;
    await yieldToEventLoop();
    if (outOfTime()) {
      return null;
    }
  }
  const db = getChatCatalogDb();
  let afterKey = "";
  for (;;) {
    await yieldToEventLoop();
    if (outOfTime()) {
      return null;
    }
    const rows = db
      .prepare(
        `SELECT sessionKey, sessionId FROM session_index
          WHERE sessionKey > ? ORDER BY sessionKey LIMIT ?`,
      )
      .all(afterKey, LEFTOVER_SCAN_PAGE_ROWS) as Array<{ sessionKey: string; sessionId: string }>;
    for (const row of rows) {
      const sessionId = row.sessionId.trim();
      if (idSet.has(sessionId)) {
        referenced.add(sessionId);
      }
    }
    if (rows.length < LEFTOVER_SCAN_PAGE_ROWS) {
      break;
    }
    afterKey = rows.at(-1)!.sessionKey;
  }
  // A snapshot is searched for the UUIDs in it, each looked up among the ids,
  // so a page costs the length of its snapshots whatever the number of ids:
  // up to 3,000 can reach this scan in one run, and testing each id against
  // each row made one 200-row page a stretch of 95 to 240ms (#10 review); now
  // 2.5 to 5ms. An id that is not a UUID, which only a preserved manifest's
  // generationId can be, takes a substring search of each snapshot, measured
  // at 2.5 to 9ms for 1,000 such ids on a page of 2KB snapshots.
  const otherIds = ids.filter((id) => !UUID_EXACT.test(id));
  let afterTrash = { entityType: "", entityKey: "" };
  for (;;) {
    await yieldToEventLoop();
    if (outOfTime()) {
      return null;
    }
    const rows = db
      .prepare(
        `SELECT entityType, entityKey, snapshotJson FROM trash_index
          WHERE (entityType, entityKey) > (?, ?)
          ORDER BY entityType, entityKey LIMIT ?`,
      )
      .all(afterTrash.entityType, afterTrash.entityKey, LEFTOVER_TRASH_PAGE_ROWS) as Array<{
      entityType: string;
      entityKey: string;
      snapshotJson: string;
    }>;
    for (const row of rows) {
      for (const uuid of uuidsIn(row.snapshotJson)) {
        if (idSet.has(uuid)) {
          referenced.add(uuid);
        }
      }
      for (const id of otherIds) {
        if (row.snapshotJson.includes(id)) {
          referenced.add(id);
        }
      }
    }
    if (rows.length < LEFTOVER_TRASH_PAGE_ROWS) {
      break;
    }
    afterTrash = { entityType: rows.at(-1)!.entityType, entityKey: rows.at(-1)!.entityKey };
  }
  // The Store rows a sessions.db migration moved to sessions_quarantine
  // because their data_json was not JSON. Such a row is a session the
  // operator can still recover, so one that names a generation keeps it, as a
  // Trash row does: by its key, when that is the session a preserved
  // quarantine came from, or by the generation's id or a file name of it in
  // its key or its raw text. The text does not parse, so it is searched as a
  // snapshot is, for the UUIDs in it; an id or a file name without the id's
  // UUID in it takes a substring search. Rows are added only when the store is
  // opened and migrated, which happens before this scan's first read, so none
  // appears between the scan and a delete. A table that cannot be read throws,
  // and the sweep keeps every candidate.
  const idsBySessionKey = new Map<string, string[]>();
  const otherNeedles: Array<{ needle: string; id: string }> = [];
  for (const generation of generations) {
    for (const sessionKey of generation.sessionKeys ?? []) {
      const key = sessionKey.trim();
      if (key) {
        idsBySessionKey.set(key, [...(idsBySessionKey.get(key) ?? []), generation.id]);
      }
    }
    for (const value of [generation.id, ...generation.fileNames]) {
      if (value && !uuidsIn(value).has(generation.id)) {
        otherNeedles.push({ needle: value, id: generation.id });
      }
    }
  }
  let afterRowid = 0;
  for (;;) {
    await yieldToEventLoop();
    if (outOfTime()) {
      return null;
    }
    const rows = dbListQuarantinedSessionRowsPage(afterRowid, LEFTOVER_QUARANTINED_ROW_PAGE_ROWS);
    for (const row of rows) {
      for (const id of idsBySessionKey.get(row.sessionKey.trim()) ?? []) {
        referenced.add(id);
      }
      const text = `${row.sessionKey}\n${row.dataText}`;
      for (const uuid of uuidsIn(text)) {
        if (idSet.has(uuid)) {
          referenced.add(uuid);
        }
      }
      for (const { needle, id } of otherNeedles) {
        if (text.includes(needle)) {
          referenced.add(id);
        }
      }
    }
    if (rows.length < LEFTOVER_QUARANTINED_ROW_PAGE_ROWS) {
      break;
    }
    afterRowid = rows.at(-1)!.rowid;
  }
  return referenced;
}

/** The leftover sweep's default reference scan, for tests that time its pages. */
export const PASSTHROUGH_LEFTOVER_QUERIES = Object.freeze({ scanGenerationReferences });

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
      keepUserTitle: expectation.keepUserTitle,
    }),
  deleteCorruptStoreEntry: (storePath, sessionKey, expectation) =>
    SessionStore.deleteCorrupt(storePath, sessionKey, expectation),
  restoreStoreEntryIfAbsent: async (storePath, sessionKey, entry) => {
    await SessionStore.restoreIfAbsent(storePath, sessionKey, entry);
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
  // A small buffer, as the proof listing reads: Node hands buffered entries out
  // with an array shift, so a large one is slower, not faster.
  openDirectory: (directory) => fs.opendir(directory, { bufferSize: 1_024 }),
  findGenerationReferences,
  scanGenerationReferences,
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
  const link = leadLinkOf(entry);
  return link ? { parentKey: link.key, parentRelation: link.relation } : {};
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
    if (filePath.endsWith(QUARANTINE_MANIFEST_SUFFIX)) {
      noteQuarantineManifestRemoved(deps.listDirectory, path.dirname(filePath), path.basename(filePath));
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT" && filePath.endsWith(QUARANTINE_MANIFEST_SUFFIX)) {
      noteQuarantineManifestRemoved(deps.listDirectory, path.dirname(filePath), path.basename(filePath));
    }
    // A later sweep can retry material quarantine cleanup.
  }
}

/**
 * Preserve a manifest by renaming it to `<manifest>.<preservedAtMs>.<uuid>.preserved`.
 * The time in the name is when it was preserved, for the leftover sweep's
 * seven days (#10): a rename keeps a file's mtime, so the file cannot say. A
 * build before #10 wrote `<manifest>.<uuid>.preserved`, with no time, and the
 * sweep reads those by their ctime instead (preservedAtMs).
 */
async function retireQuarantineManifest(manifestPath: string, deps: PassthroughReaperDependencies): Promise<void> {
  const preservedAtMs = deps.now();
  const stamp = Number.isFinite(preservedAtMs) && preservedAtMs > 0 ? `${Math.trunc(preservedAtMs)}.` : "";
  const terminalPath = `${manifestPath}.${stamp}${randomUUID()}.preserved`;
  try {
    await deps.rename(manifestPath, terminalPath);
    noteQuarantineManifestRemoved(deps.listDirectory, path.dirname(manifestPath), path.basename(manifestPath));
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      noteQuarantineManifestRemoved(deps.listDirectory, path.dirname(manifestPath), path.basename(manifestPath));
    } else {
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
    noteQuarantineManifestAdded(params.deps.listDirectory, params.canonicalStoreDirectory, path.basename(manifestPath));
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
      noteQuarantineManifestRemoved(deps.listDirectory, canonicalStoreDirectory, path.basename(manifestPath));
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

/**
 * In-memory index of active `.passthrough-reaper-*.quarantine.json` manifests
 * per `(listDirectory implementation, canonicalStoreDirectory)`.
 *
 * Quarantine files stay directly in the sessions directory so an older build
 * on rollback still sees and drains every file this build quarantined. Only
 * this reaper creates those manifests; seeding the set with one directory
 * listing on first sight per process and updating it on write/drain/retire
 * (plus refreshing on a 24 h safety interval or when the daily leftover sweep
 * lists the directory) eliminates the 10-minute full `readdir` of multi-thousand
 * entry sessions folders while keeping 100% rollback compatibility.
 */
const QUARANTINE_INDEX_RECONCILE_MS = 24 * 60 * 60 * 1000;
const LEFTOVER_LISTING_CACHE_MAX_DIRS = 32;
const LEFTOVER_DIR_RACY_WINDOW_MS = 2_000;

type KnownQuarantineDir = {
  manifests: Set<string>;
  syncedAtMs: number;
};

type QuarantineIndexStore = {
  byLister: WeakMap<PassthroughReaperDependencies["listDirectory"], Map<string, KnownQuarantineDir>>;
  counters: {
    dirListings: number;
    cacheHits: number;
  };
};

type LeftoverDirStamp = {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
};

type CachedLeftoverDir = {
  stamp: LeftoverDirStamp;
  listing: LeftoverListing;
  /**
   * Earliest `now` at which a file previously proven younger than
   * `LEFTOVER_RECLAIM_AFTER_MS` can become eligible. Entries are recorded only
   * while strictly younger (`now < dueAt`) and discarded on directory stamp
   * change or once `now >= dueAt`, so files already past seven days (including
   * ones kept because SQLite references them) are always re-checked.
   */
  youngDueAtMs: Map<string, number>;
};

type LeftoverListingCacheStore = {
  byDir: Map<string, CachedLeftoverDir>;
  counters: {
    dirListings: number;
    dirCacheHits: number;
    youngSkips: number;
  };
};

const quarantineIndexStore = resolveGlobalSingleton(
  Symbol.for("player-one.sessions.passthrough-reaper.quarantine-index"),
  (): QuarantineIndexStore => ({
    byLister: new WeakMap(),
    counters: { dirListings: 0, cacheHits: 0 },
  }),
);

const leftoverListingCacheStore = resolveGlobalSingleton(
  Symbol.for("player-one.sessions.passthrough-reaper.leftover-listing-cache"),
  (): LeftoverListingCacheStore => ({
    byDir: new Map(),
    counters: { dirListings: 0, dirCacheHits: 0, youngSkips: 0 },
  }),
);

/** Filesystem work counters for quarantine-drain tests and probes. */
export const passthroughReaperQuarantineScanCounters = quarantineIndexStore.counters;

/** Filesystem work counters for leftover-sweep tests and probes. */
export const passthroughReaperLeftoverScanCounters = leftoverListingCacheStore.counters;

export function resetPassthroughReaperQuarantineCacheForTests(): void {
  quarantineIndexStore.byLister = new WeakMap();
  quarantineIndexStore.counters.dirListings = 0;
  quarantineIndexStore.counters.cacheHits = 0;
  leftoverListingCacheStore.byDir.clear();
  leftoverListingCacheStore.counters.dirListings = 0;
  leftoverListingCacheStore.counters.dirCacheHits = 0;
  leftoverListingCacheStore.counters.youngSkips = 0;
}

function readLeftoverDirStamp(stat: Stats): LeftoverDirStamp | null {
  const dev = Number(stat.dev);
  const ino = Number(stat.ino);
  const mtimeMs = Number(stat.mtimeMs);
  const ctimeMs = Number(stat.ctimeMs);
  if (!Number.isFinite(dev) || !Number.isFinite(ino) || !Number.isFinite(mtimeMs) || !Number.isFinite(ctimeMs)) {
    return null;
  }
  return { dev, ino, mtimeMs, ctimeMs };
}

function sameLeftoverDirStamp(left: LeftoverDirStamp, right: LeftoverDirStamp): boolean {
  return (
    left.dev === right.dev && left.ino === right.ino && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
  );
}

function invalidateLeftoverListingCache(directory: string): void {
  leftoverListingCacheStore.byDir.delete(path.resolve(directory));
}

function quarantineDirMapFor(lister: PassthroughReaperDependencies["listDirectory"]): Map<string, KnownQuarantineDir> {
  let map = quarantineIndexStore.byLister.get(lister);
  if (!map) {
    map = new Map();
    quarantineIndexStore.byLister.set(lister, map);
  }
  return map;
}

function noteQuarantineManifestAdded(
  lister: PassthroughReaperDependencies["listDirectory"],
  directory: string,
  manifestName: string,
): void {
  const entry = quarantineIndexStore.byLister.get(lister)?.get(path.resolve(directory));
  if (entry) {
    entry.manifests.add(manifestName);
  }
}

function noteQuarantineManifestRemoved(
  lister: PassthroughReaperDependencies["listDirectory"],
  directory: string,
  manifestName: string,
): void {
  const entry = quarantineIndexStore.byLister.get(lister)?.get(path.resolve(directory));
  if (entry) {
    entry.manifests.delete(manifestName);
  }
}

function syncQuarantineManifestIndex(
  lister: PassthroughReaperDependencies["listDirectory"],
  directory: string,
  manifests: Iterable<string>,
  nowMs: number,
): void {
  quarantineDirMapFor(lister).set(path.resolve(directory), {
    manifests: new Set(manifests),
    syncedAtMs: nowMs,
  });
}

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
    const resolvedDir = path.resolve(canonicalStoreDirectory);
    const cachedDir = quarantineIndexStore.byLister.get(params.deps.listDirectory)?.get(resolvedDir);
    const canUseCachedIndex =
      cachedDir !== undefined &&
      Number.isFinite(params.now) &&
      params.now - cachedDir.syncedAtMs >= 0 &&
      params.now - cachedDir.syncedAtMs < QUARANTINE_INDEX_RECONCILE_MS;
    let listed: string[];
    if (canUseCachedIndex) {
      quarantineIndexStore.counters.cacheHits += 1;
      listed = [...cachedDir.manifests].toSorted((left, right) => left.localeCompare(right));
    } else {
      quarantineIndexStore.counters.dirListings += 1;
      try {
        listed = (await params.deps.listDirectory(canonicalStoreDirectory))
          .filter((name) => name.startsWith(".passthrough-reaper-") && name.endsWith(QUARANTINE_MANIFEST_SUFFIX))
          .toSorted((left, right) => left.localeCompare(right));
      } catch (error) {
        // No directory has no quarantines in it. Any other failure leaves the
        // run unable to say whether any are waiting.
        if (errorCode(error) === "ENOENT") {
          syncQuarantineManifestIndex(params.deps.listDirectory, resolvedDir, [], params.now);
          run.complete = true;
        } else {
          params.log.warn(`[passthrough-reaper] quarantine scan failed: ${errorMessage(error)}`);
          run.failed = true;
        }
        return;
      }
      syncQuarantineManifestIndex(params.deps.listDirectory, resolvedDir, listed, params.now);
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

/**
 * The run's retention cutoffs: activity before `long` has expired for every
 * reapable key, before `oneOff` for a one-off key (ONE_OFF_SESSION_KEYS).
 * `scan` is the later of the two, where the candidate sources stop reading.
 */
type RetentionCutoffs = Readonly<{
  long: number;
  oneOff: number;
  scan: number;
}>;

function retentionCutoffs(now: number): RetentionCutoffs {
  const long = now - RETENTION_MS;
  const oneOff = now - ONE_OFF_RETENTION_MS;
  return { long, oneOff, scan: Math.max(long, oneOff) };
}

/** The cutoff a key's activity is judged against: its namespace's retention. */
function keyCutoff(cutoffs: RetentionCutoffs, sessionKey: string): number {
  return isOneOffSessionKey(sessionKey) ? cutoffs.oneOff : cutoffs.long;
}

async function processCandidate(params: {
  candidate: ReapCandidate;
  now: number;
  cutoffs: RetentionCutoffs;
  storePath: string;
  canonicalStoreDirectory: string;
  captureContext: ChatTrashProofCaptureContext;
  deps: PassthroughReaperDependencies;
  log: Logger;
  pendingAbsence: PendingAbsenceCheck[];
}): Promise<{ removed: boolean; oneOff: boolean; deferredReason?: string }> {
  const { candidate, cutoffs, storePath, canonicalStoreDirectory, captureContext, deps } = params;
  let metadataExpectation: MetadataIdentityExpectation;
  try {
    metadataExpectation = deps.captureMetadataIdentity(candidate.sessionKey);
  } catch (error) {
    return {
      removed: false,
      oneOff: false,
      deferredReason: `metadata_read:${errorMessage(error)}`,
    };
  }

  if (candidate.source === "catalogue" && metadataExpectation.catalogue?.agentId !== PASSTHROUGH_AGENT_ID) {
    return { removed: false, oneOff: false };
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

  // Captured before any cutoff is chosen: the one-off check below reads the
  // transcripts they found, and the cutoff then judges them.
  const captured = new Map<string, ChatTrashProofSnapshotV1>();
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
      captured.set(generationId, deps.captureProof(captureParams));
    } catch {
      // An unproven generation's references can still be retired exactly. Its
      // files are left untouched and will no longer drive future sweeps.
    }
  }

  // Every check below judges activity against this one cutoff. A one-off key
  // keeps six hours only while nothing shows a person touched it: no Trash
  // row, since a person put it there and can restore it from there, nothing
  // in 1p.db (personInvolved, where only `false` counts), no title a person
  // gave it in the Store, a corrupt row's included, and no person's turn in
  // its transcripts (#10). The transcripts are read last, and only when the
  // two cutoffs could judge the session differently; a generation whose
  // transcripts could not be captured cannot be read, and keeps 72 hours.
  // processCandidateAt reads 1p.db and the Store title again as it deletes,
  // since none of these moves the times its deletes compare.
  const oneOff =
    isOneOffSessionKey(candidate.sessionKey) &&
    !metadataExpectation.trash &&
    metadataExpectation.personInvolved === false &&
    (candidate.storeEntry?.titleSource ?? candidate.corruptStoreTitleSource) !== "user" &&
    (judgedAlikeByEitherCutoff(candidate, metadataExpectation, captured, cutoffs) ||
      (captured.size === generationIds.size &&
        (await readPersonTurn(captured.values(), canonicalStoreDirectory, deps)) === "none"));
  const cutoff = oneOff ? cutoffs.oneOff : cutoffs.long;
  const outcome = await processCandidateAt({
    ...params,
    cutoff,
    oneOff,
    metadataExpectation,
    captured,
  });
  return { ...outcome, oneOff: outcome.removed && oneOff };
}

/**
 * Whether the six-hour cutoff and the 72-hour one would judge a candidate
 * alike, so that its transcripts need not be read for a person's turn: every
 * time the judgement compares with the cutoff, the candidate's own, its Store
 * row's, its catalogue row's and each captured transcript's mtime, is a
 * number older than the 72-hour cutoff, and so older than both. A positive
 * test: a time that is not a finite number has the transcripts read.
 */
function judgedAlikeByEitherCutoff(
  candidate: ReapCandidate,
  metadataExpectation: MetadataIdentityExpectation,
  captured: ReadonlyMap<string, ChatTrashProofSnapshotV1>,
  cutoffs: RetentionCutoffs,
): boolean {
  const times = [candidate.timestampMs];
  if (candidate.storeEntry) {
    times.push(entryTimestamp(candidate.storeEntry));
  }
  if (candidate.corruptStoreIdentity) {
    times.push(candidate.corruptStoreIdentity.updatedAt);
  }
  const catalogue = metadataExpectation.catalogue;
  if (catalogue) {
    times.push(toEpochMs(catalogue.updatedAt), toEpochMs(catalogue.deletedAt));
  }
  for (const proof of captured.values()) {
    for (const generation of proof.generations) {
      for (const variant of generation.variants) {
        times.push(variant.mtimeMs);
      }
    }
  }
  return Number.isFinite(cutoffs.long) && times.every((time) => Number.isFinite(time) && time < cutoffs.long);
}

/**
 * Whether a provenance a transcript records is a person's: an external user's
 * turn that is not an app's on the HTTP API. The agent RPC and chat.send write
 * the catalogue's lastExternalUserAt for exactly these turns, and write the
 * same provenance onto the message, so this reads that signal back from the
 * transcript.
 */
function isPersonProvenance(value: unknown): boolean {
  return normalizeInputProvenance(value)?.kind === "external_user" && readHttpApiSourceChannel(value) === undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Whether one parsed transcript line is a person's message, or one steered
 * into a running turn: a user message, or a mid-turn record, whose provenance
 * is a person's. Nothing more is asked of it, so a turn that carries no text
 * still counts.
 */
function recordsPersonTurn(entry: unknown): boolean {
  const record = asObject(entry);
  const message = asObject(record?.message);
  if (record?.type === "message" && message?.role === "user" && isPersonProvenance(message.provenance)) {
    return true;
  }
  return (
    record?.type === "custom_message" &&
    isMidTurnMessageCustomType(record.customType) &&
    isPersonProvenance(asObject(record.details)?.inputProvenance)
  );
}

/**
 * Whether a one-off session's transcripts record a person's turn (#10): a
 * message written for an external user, or steered into a running turn for
 * one, and not by an app on the API. The catalogue's lastExternalUserAt says
 * the same, and no rebuild, reindex or repair writes over it, but a row made
 * again after it was deleted does not carry it: a chat put back by an adopt
 * or a chat import (sessions/session-restore.ts writes its row through
 * importChats), or rows the session hooks and a reindex bring back after the
 * catalogue was emptied. The transcript keeps the turn for as long as the
 * session lasts.
 *
 * Every transcript of every generation is read: live, deleted and reset.
 * "unknown", which keeps 72 hours, when one is not a regular file inside the
 * store directory, is larger than PERSON_TURN_READ_MAX_BYTES, cannot be read,
 * or has a line naming an external user that does not parse. One already gone
 * says nothing.
 */
async function readPersonTurn(
  proofs: Iterable<ChatTrashProofSnapshotV1>,
  canonicalStoreDirectory: string,
  deps: PassthroughReaperDependencies,
): Promise<"person" | "none" | "unknown"> {
  const paths = new Set<string>();
  for (const proof of proofs) {
    for (const generation of proof.generations) {
      for (const variant of generation.variants) {
        paths.add(variant.path);
      }
    }
  }
  for (const filePath of paths) {
    // Only a regular file inside the store directory, by lstat, so no link is
    // followed and no device or pipe is read.
    if (!isInsideDirectory(canonicalStoreDirectory, path.resolve(filePath))) {
      return "unknown";
    }
    const stat = await lstatRegularFile(filePath, deps);
    if (stat === null) {
      continue;
    }
    if (stat === "unsafe" || !(Number(stat.size) <= PERSON_TURN_READ_MAX_BYTES)) {
      return "unknown";
    }
    let text: string;
    try {
      text = await deps.readTextFile(filePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        continue;
      }
      return "unknown";
    }
    if (text.length > PERSON_TURN_READ_MAX_BYTES) {
      return "unknown";
    }
    for (const line of text.split("\n")) {
      // Only a line that names an external user can be a person's turn, and
      // the rest are not parsed.
      if (!line.includes("external_user")) {
        continue;
      }
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        return "unknown";
      }
      if (recordsPersonTurn(entry)) {
        return "person";
      }
    }
  }
  return "none";
}

/**
 * Whether a session judged by the six-hour cutoff still shows nothing a person
 * did in 1p.db and has no Trash row, read again just before the deletes (#10).
 * A read that fails shows nothing either way, and keeps the session.
 */
function stillUntouchedInMetadata(sessionKey: string, deps: PassthroughReaperDependencies): boolean {
  try {
    const current = deps.captureMetadataIdentity(sessionKey);
    return current.personInvolved === false && !current.trash;
  } catch {
    return false;
  }
}

async function processCandidateAt(params: {
  candidate: ReapCandidate;
  now: number;
  cutoff: number;
  /**
   * The cutoff is the six-hour one, given because nothing showed a person had
   * touched the session. The deletes then check that again as they run.
   */
  oneOff: boolean;
  metadataExpectation: MetadataIdentityExpectation;
  captured: ReadonlyMap<string, ChatTrashProofSnapshotV1>;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
  log: Logger;
  pendingAbsence: PendingAbsenceCheck[];
}): Promise<{ removed: boolean; deferredReason?: string }> {
  const {
    candidate,
    now,
    cutoff,
    oneOff,
    metadataExpectation,
    captured,
    storePath,
    canonicalStoreDirectory,
    deps,
    log,
  } = params;
  const trash = metadataExpectation.trash;

  const proofs = new Map<string, { proof: ChatTrashProofSnapshotV1; disposition: ProofDisposition }>();
  for (const [generationId, proof] of captured) {
    try {
      const disposition = inspectProof(
        proof,
        { ...candidate, sessionId: generationId },
        canonicalStoreDirectory,
        cutoff,
      );
      proofs.set(generationId, { proof, disposition });
    } catch {
      // As a capture that failed: the generation stays unproven.
    }
  }
  if (
    [...proofs.values()].some(({ disposition }) => disposition === "fresh") ||
    hasFreshOwnedMetadata(candidate.sessionKey, metadataExpectation, cutoff)
  ) {
    return { removed: false };
  }

  // What gave a one-off session six hours was read before the awaits above,
  // and a pin, an archive, a title or a project filing made since moves none
  // of the times the deletes below compare. So 1p.db is read again here,
  // before anything is deleted, and then each delete checks again as it
  // runs: the Store delete for a title a person gave the row, under the store
  // lock a title write takes, and the catalogue delete for 1p.db's marks and a
  // Trash row, inside its transaction. A session that now shows a person is
  // kept, and the next run judges it by 72 hours (#10).
  if (oneOff && !stillUntouchedInMetadata(candidate.sessionKey, deps)) {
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
        keepUserTitle: oneOff,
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
      const removed = await deps.deleteCorruptStoreEntry(storePath, candidate.sessionKey, {
        ...expected,
        keepUserTitle: oneOff,
      });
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
      oneOff,
    );
  } catch (error) {
    if (removedStoreRow) {
      await restoreRetrySource(candidate, storePath, deps, log);
    }
    return { removed: false, deferredReason: `metadata_cleanup:${errorMessage(error)}` };
  }
  // A person touched the session after the check above, while the Store
  // delete waited for its lock. 1p.db kept everything and the transcripts are
  // untouched, so a readable Store row goes back with the title the listing
  // read, as after a failed delete, and the session is kept. A person's title
  // written since would have refused the delete; an automatic one written
  // since gives way to the older one. A corrupt row cannot be written back,
  // so it stays deleted, and a later run finds the session through the
  // catalogue (#10).
  if (metadata.personInvolved) {
    if (removedStoreRow) {
      await restoreRetrySource(candidate, storePath, deps, log);
    }
    return { removed: false };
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
  removedOneOff: number;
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
  cutoffs: RetentionCutoffs;
  /** `cutoffs.scan`, as the catalogue's updatedAt strings are written. */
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
  const { now, cutoffs, cutoffIso, storePath, canonicalStoreDirectory, captureContext, scanOffsets, sources } = params;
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
        if (corrupt.updatedAt >= cutoffs.scan) {
          reachedFreshRows = true;
          break;
        }
        // Past the one-off cutoff but inside its own namespace's 72 hours.
        if (corrupt.updatedAt >= keyCutoff(cutoffs, corrupt.sessionKey)) {
          continue;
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
          corruptStoreTitleSource: corrupt.titleSource,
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
        // ownership/proof checks below retire them terminally. The rows come
        // oldest first, so the first one fresh for every namespace ends the
        // source; one past the one-off cutoff that keeps 72 hours is passed.
        if (timestampMs >= cutoffs.scan) {
          reachedFreshRows = true;
          break;
        }
        if (timestampMs >= keyCutoff(cutoffs, sessionKey)) {
          continue;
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
    const cutoff = keyCutoff(cutoffs, row.sessionKey);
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
        corruptStoreTitleSource: storeRead.titleSource,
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
      cutoffs,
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
    if (outcome.oneOff) {
      totals.removedOneOff += 1;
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

// ---------------------------------------------------------------------------
// Leftovers: preserved quarantines and orphan transcripts (#10)
//
// Two kinds of file the passes above never remove (operator decisions of
// 2026-10-18). A preserved quarantine, a manifest retireQuarantineManifest set
// aside with the transcript it quarantined, is reclaimed seven days after it
// was preserved. An orphan transcript, a `<uuid>.jsonl` in the store directory
// that nothing names, is deleted after seven days without a change. Both are
// re-checked against every reference immediately before the delete, and both
// fail closed: a reference, a read that fails or a file that changed keeps it.
// ---------------------------------------------------------------------------

const QUARANTINE_FILE_PREFIX = ".passthrough-reaper-";

/**
 * `<manifest>.<preservedAtMs>.<uuid>.preserved` from retireQuarantineManifest,
 * or `<manifest>.<uuid>.preserved` from a build before #10. Group 1 is the
 * quarantined transcript's name, group 2 the time, when there is one.
 */
const PRESERVED_MANIFEST_NAME = new RegExp(
  `^(\\.passthrough-reaper-.+\\.quarantine)\\.json\\.(?:(\\d{1,16})\\.)?${UUID_SOURCE}\\.preserved$`,
);

/** A transcript as the runtime names one: `<uuid>.jsonl`, the UUID its generation. */
const ORPHAN_TRANSCRIPT_NAME = new RegExp(`^(${UUID_SOURCE})\\.jsonl$`);

/** A quarantine manifest under any name it is written by: live, preserved, or a write in progress. */
function isManifestFamilyName(name: string): boolean {
  return (
    name.startsWith(QUARANTINE_FILE_PREFIX) &&
    (name.endsWith(QUARANTINE_MANIFEST_SUFFIX) ||
      name.endsWith(".preserved") ||
      (name.endsWith(".tmp") && name.includes(`${QUARANTINE_MANIFEST_SUFFIX}.`)))
  );
}

/**
 * Names keyed by the first two characters of the part that varies, so a walk
 * can go through them in order and sort only the few hundred it reaches, not
 * a directory of 77,000. A key is a prefix of the same length for every name,
 * so key order and then name order is name order.
 */
type NameBuckets = Map<string, string[]>;

function preservedBucket(name: string): string {
  return name.slice(QUARANTINE_FILE_PREFIX.length, QUARANTINE_FILE_PREFIX.length + 2);
}

function orphanBucket(name: string): string {
  return name.slice(0, 2);
}

function addToBucket(buckets: NameBuckets, key: string, name: string): void {
  const names = buckets.get(key);
  if (names) {
    names.push(name);
  } else {
    buckets.set(key, [name]);
  }
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The names in `buckets` in order from the first after `after`, wrapping round to the start. */
function* namesAfter(
  buckets: NameBuckets,
  bucketOf: (name: string) => string,
  after: string | undefined,
): Generator<string> {
  const keys = [...buckets.keys()].toSorted(compareCodeUnits);
  const sorted = (key: string): string[] => buckets.get(key)!.sort(compareCodeUnits);
  if (after === undefined) {
    for (const key of keys) {
      yield* sorted(key);
    }
    return;
  }
  const startKey = bucketOf(after);
  const start = buckets.has(startKey) ? sorted(startKey) : [];
  for (const name of start) {
    if (name > after) {
      yield name;
    }
  }
  for (const key of keys) {
    if (key > startKey) {
      yield* sorted(key);
    }
  }
  for (const key of keys) {
    if (key < startKey) {
      yield* sorted(key);
    }
  }
  for (const name of start) {
    if (name <= after) {
      yield name;
    }
  }
}

/** What one listing of the store directory found for the sweep. */
type LeftoverListing = {
  preserved: NameBuckets;
  orphans: NameBuckets;
  /** `<uuid>.jsonl.deleted.<ts>` and `.reset.<ts>` names, by generation. */
  archives: Map<string, string[]>;
  /** Every manifest-family name, for the generations they name. */
  manifestFamily: string[];
};

/**
 * List the store directory for the sweep without one long synchronous
 * stretch: `fs.opendir` reads it off the main thread, and the loop takes
 * LEFTOVER_LISTING_YIELD_EVERY entries between two turns of the event loop and
 * looks at the clock as often. A directory that is not there has nothing in
 * it. Only files and links are listed, as the proof listing lists them.
 */
async function listLeftovers(
  directory: string,
  deps: PassthroughReaperDependencies,
  outOfTime: () => boolean,
): Promise<
  | { status: "listed"; listing: LeftoverListing; youngDueAtMs?: Map<string, number> }
  | { status: "absent" }
  | { status: "partial" }
  | { status: "failed"; error: unknown }
> {
  const useCache =
    deps.openDirectory === DEFAULT_DEPENDENCIES.openDirectory && deps.lstat === DEFAULT_DEPENDENCIES.lstat;
  const resolvedDir = useCache ? path.resolve(directory) : "";
  let dirStamp: LeftoverDirStamp | null = null;
  let readStartedAtMs = 0;
  if (useCache) {
    readStartedAtMs = Date.now();
    try {
      const dirStat = await deps.lstat(directory);
      if (dirStat.isDirectory()) {
        dirStamp = readLeftoverDirStamp(dirStat);
        if (dirStamp) {
          const cached = leftoverListingCacheStore.byDir.get(resolvedDir);
          if (cached && sameLeftoverDirStamp(cached.stamp, dirStamp)) {
            leftoverListingCacheStore.byDir.delete(resolvedDir);
            leftoverListingCacheStore.byDir.set(resolvedDir, cached);
            leftoverListingCacheStore.counters.dirCacheHits += 1;
            return { status: "listed", listing: cached.listing, youngDueAtMs: cached.youngDueAtMs };
          }
        }
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        leftoverListingCacheStore.byDir.delete(resolvedDir);
        return { status: "absent" };
      }
      return { status: "failed", error };
    }
  }
  const listing: LeftoverListing = {
    preserved: new Map(),
    orphans: new Map(),
    archives: new Map(),
    manifestFamily: [],
  };
  leftoverListingCacheStore.counters.dirListings += 1;
  try {
    const entries = await deps.openDirectory(directory);
    let listed = 0;
    // The iterator closes the directory when the loop ends, returns or throws.
    for await (const entry of entries) {
      listed += 1;
      if (listed % LEFTOVER_LISTING_YIELD_EVERY === 0) {
        await yieldToEventLoop();
        if (outOfTime()) {
          return { status: "partial" };
        }
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      const name = entry.name;
      if (name.startsWith(QUARANTINE_FILE_PREFIX)) {
        if (isManifestFamilyName(name)) {
          listing.manifestFamily.push(name);
        }
        if (PRESERVED_MANIFEST_NAME.test(name)) {
          addToBucket(listing.preserved, preservedBucket(name), name);
        }
        continue;
      }
      if (ORPHAN_TRANSCRIPT_NAME.test(name)) {
        addToBucket(listing.orphans, orphanBucket(name), name);
        continue;
      }
      const sessionId = parseUsageCountedSessionIdFromFileName(name);
      if (sessionId && UUID_EXACT.test(sessionId) && name !== `${sessionId}.jsonl`) {
        const archives = listing.archives.get(sessionId);
        if (archives) {
          archives.push(name);
        } else {
          listing.archives.set(sessionId, [name]);
        }
      }
    }
  } catch (error) {
    if (useCache && errorCode(error) === "ENOENT") {
      leftoverListingCacheStore.byDir.delete(resolvedDir);
    }
    return errorCode(error) === "ENOENT" ? { status: "absent" } : { status: "failed", error };
  }
  if (useCache) {
    if (dirStamp && readStartedAtMs - dirStamp.mtimeMs >= LEFTOVER_DIR_RACY_WINDOW_MS) {
      const youngDueAtMs = new Map<string, number>();
      leftoverListingCacheStore.byDir.delete(resolvedDir);
      leftoverListingCacheStore.byDir.set(resolvedDir, {
        stamp: dirStamp,
        listing,
        youngDueAtMs,
      });
      if (leftoverListingCacheStore.byDir.size > LEFTOVER_LISTING_CACHE_MAX_DIRS) {
        const oldestKey = leftoverListingCacheStore.byDir.keys().next().value;
        if (oldestKey !== undefined) {
          leftoverListingCacheStore.byDir.delete(oldestKey);
        }
      }
      return { status: "listed", listing, youngDueAtMs };
    }
    leftoverListingCacheStore.byDir.delete(resolvedDir);
  }
  return { status: "listed", listing };
}

/**
 * When a file last changed in place: the later of its mtime and its ctime. A
 * rename keeps the mtime, so a transcript restored from quarantine or copied
 * back keeps an old one; the ctime moves with it. NaN when either cannot be
 * read.
 */
function lastChangedAt(stat: Stats): number {
  const mtime = Number(stat.mtimeMs);
  const ctime = Number(stat.ctimeMs);
  return Number.isFinite(mtime) && Number.isFinite(ctime) ? Math.max(mtime, ctime) : Number.NaN;
}

/**
 * When a preserved manifest was preserved: the later of the time in its name
 * and its ctime. The rename that preserved it set its ctime (checked on ext4),
 * and no later change moves a ctime back, so it is never earlier than the
 * preservation. A manifest a build before #10 preserved has only the ctime; on
 * a filesystem whose rename left the ctime alone it would look as old as its
 * last write, which is why this build writes the time into the name. NaN when
 * the ctime cannot be read.
 */
function preservationTime(stampMs: number, stat: Stats): number {
  const ctime = Number(stat.ctimeMs);
  if (!Number.isFinite(ctime)) {
    return Number.NaN;
  }
  return Number.isFinite(stampMs) ? Math.max(stampMs, ctime) : ctime;
}

/** Whether `at` is `ms` or more before `now`. A positive test: a NaN anywhere keeps the file. */
function atLeastAgo(now: number, at: number, ms: number): boolean {
  return Number.isFinite(now) && Number.isFinite(at) && Number.isFinite(ms) && ms > 0 && now - at >= ms;
}

/**
 * The file at `filePath` by lstat alone: a regular file and not a link. Null
 * when it is not there; "unsafe" when it is anything else or cannot be read.
 * The walk dates a file by this before it asks anything more of it.
 */
async function lstatRegularFile(
  filePath: string,
  deps: PassthroughReaperDependencies,
): Promise<Stats | null | "unsafe"> {
  let stat: Stats;
  try {
    stat = await deps.lstat(filePath);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? null : "unsafe";
  }
  return stat.isFile() && !stat.isSymbolicLink() ? stat : "unsafe";
}

/** Whether `filePath` is its own realpath, so no link on its way leads elsewhere. */
async function isOwnRealpath(filePath: string, deps: PassthroughReaperDependencies): Promise<boolean> {
  try {
    return (await deps.realpath(filePath)) === filePath;
  } catch {
    return false;
  }
}

/**
 * The file at `filePath`, when the sweep may delete it: a regular file, not a
 * link, whose realpath is the path itself. Null when it is not there;
 * "unsafe" when it is anything else or cannot be read.
 */
async function regularFileAt(filePath: string, deps: PassthroughReaperDependencies): Promise<Stats | null | "unsafe"> {
  const stat = await lstatRegularFile(filePath, deps);
  if (stat === null || stat === "unsafe") {
    return stat;
  }
  return (await isOwnRealpath(filePath, deps)) ? stat : "unsafe";
}

/** Whether nothing is at `filePath`. Anything but ENOENT says something may be. */
async function isAbsent(filePath: string, deps: PassthroughReaperDependencies): Promise<boolean> {
  try {
    await deps.lstat(filePath);
    return false;
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
}

/**
 * Whether the Store or the catalogue still names `sessionKey`, as the drain
 * asks before it unlinks a quarantine (hasAnyMetadataReference): a Store row
 * in any state but missing, a catalogue row or a Trash entry. A read that
 * fails answers yes.
 */
function sessionKeyReferenced(sessionKey: string, storePath: string, deps: PassthroughReaperDependencies): boolean {
  try {
    const storeEntry = deps.readStoreEntry(storePath, sessionKey);
    if (storeEntry.state !== "missing") {
      return true;
    }
    return hasAnyMetadataReference(storeEntry, deps.captureMetadataIdentity(sessionKey));
  } catch {
    return true;
  }
}

/** A preserved quarantine past its seven days, as the walk found it. */
type PreservedCandidate = {
  kind: "preserved";
  preservedPath: string;
  preserved: QuarantineObservation;
  quarantinePath: string;
  /** The quarantined transcript as the walk found it, or null when it was already gone. */
  quarantine: QuarantineObservation | null;
  liveManifestPath: string;
  manifest: QuarantineManifestV1;
  /** Where the quarantined transcript came from, under every spelling the sweep can name. */
  originalPaths: string[];
  generation: LeftoverGeneration;
  bytes: number;
};

/** An orphan transcript seven days unchanged, as the walk found it. */
type OrphanCandidate = {
  kind: "orphan";
  /** Its archives first and the transcript last, the order they are deleted in. */
  files: Array<{ path: string; observation: QuarantineObservation }>;
  generation: LeftoverGeneration;
  bytes: number;
};

type LeftoverCandidate = PreservedCandidate | OrphanCandidate;

/**
 * What one look at a name found. `skipped`: not one to judge yet, or not one
 * at all (too young, gone, not a regular file). `kept`: past its seven days
 * and kept, by a check the walk can make itself. `candidate`: past its seven
 * days, and every check so far says it may go.
 */
type LeftoverExamination<T> = { outcome: "skipped" } | { outcome: "kept" } | { outcome: "candidate"; candidate: T };

// The preserved manifests already warned about as unreadable, so each is named
// once a process (examinePreserved).
const unreadablePreservedWarned = new Set<string>();

async function examinePreserved(params: {
  name: string;
  directory: string;
  storeDirectory: string;
  now: number;
  deps: PassthroughReaperDependencies;
  log: Logger;
  youngDueAtMs?: Map<string, number>;
}): Promise<LeftoverExamination<PreservedCandidate>> {
  const { name, directory, storeDirectory, now, deps, youngDueAtMs } = params;
  const match = PRESERVED_MANIFEST_NAME.exec(name);
  if (!match) {
    return { outcome: "skipped" };
  }
  const cachedDueAt = youngDueAtMs?.get(name);
  if (cachedDueAt !== undefined) {
    if (Number.isFinite(now) && now < cachedDueAt) {
      leftoverListingCacheStore.counters.youngSkips += 1;
      return { outcome: "skipped" };
    }
    youngDueAtMs?.delete(name);
  }
  const preservedPath = path.join(directory, name);
  const quarantinePath = path.join(directory, match[1]);
  const stampMs = match[2] === undefined ? Number.NaN : Number(match[2]);
  const preserved = await lstatRegularFile(preservedPath, deps);
  if (preserved === null || preserved === "unsafe") {
    return { outcome: "skipped" };
  }
  const preservedAt = preservationTime(stampMs, preserved);
  if (!atLeastAgo(now, preservedAt, LEFTOVER_RECLAIM_AFTER_MS)) {
    if (youngDueAtMs && Number.isFinite(preservedAt)) {
      youngDueAtMs.set(name, preservedAt + LEFTOVER_RECLAIM_AFTER_MS);
    }
    return { outcome: "skipped" };
  }
  // Past its seven days: from here on, anything that stops it keeps it.
  if (!(await isOwnRealpath(preservedPath, deps))) {
    return { outcome: "kept" };
  }
  let manifest: QuarantineManifestV1 | null;
  try {
    manifest = parseQuarantineManifest(await deps.readTextFile(preservedPath));
  } catch {
    manifest = null;
  }
  // A manifest that cannot be read names no session to check, so it stays,
  // with its transcript, for good. Said once a process, since no run line
  // counts a keep on its own.
  if (!manifest) {
    if (!unreadablePreservedWarned.has(preservedPath)) {
      unreadablePreservedWarned.add(preservedPath);
      params.log.warn(
        `[passthrough-reaper] preserved quarantine manifest cannot be parsed, so it and its transcript are kept: ${preservedPath}`,
      );
    }
    return { outcome: "kept" };
  }
  // A live manifest beside it is the drain's to judge.
  const liveManifestPath = `${quarantinePath}.json`;
  if (!(await isAbsent(liveManifestPath, deps))) {
    return { outcome: "kept" };
  }
  const quarantine = await regularFileAt(quarantinePath, deps);
  if (quarantine === "unsafe") {
    return { outcome: "kept" };
  }
  if (
    quarantine &&
    (!atLeastAgo(now, lastChangedAt(quarantine), LEFTOVER_RECLAIM_AFTER_MS) ||
      (await readTranscriptHeaderId(quarantinePath)) !== manifest.generationId)
  ) {
    return { outcome: "kept" };
  }
  // The transcript the quarantine was taken from: back at its own path, under
  // the manifest's spelling, the store directory's or the one the walk
  // lists, it is in use again (#10, the alias rule of c74ebb6b24).
  const originalName = path.basename(manifest.originalPath);
  const spelling = manifestPathSpelling(directory, manifest.originalPath);
  const originalPaths = [
    ...new Set(
      [
        spelling.originalPath,
        path.join(directory, originalName),
        path.join(storeDirectory, originalName),
        manifest.originalPath,
      ].filter((value): value is string => typeof value === "string"),
    ),
  ];
  for (const originalPath of originalPaths) {
    if (!(await isAbsent(originalPath, deps))) {
      return { outcome: "kept" };
    }
  }
  return {
    outcome: "candidate",
    candidate: {
      kind: "preserved",
      preservedPath,
      preserved: quarantineObservation(preserved),
      quarantinePath,
      quarantine: quarantine ? quarantineObservation(quarantine) : null,
      liveManifestPath,
      manifest,
      originalPaths,
      generation: {
        id: manifest.generationId,
        fileNames: [...new Set([`${manifest.generationId}.jsonl`, originalName])],
        filePaths: originalPaths,
        sessionKeys: [manifest.sessionKey],
      },
      bytes: Number(preserved.size) + (quarantine ? Number(quarantine.size) : 0),
    },
  };
}

async function examineOrphan(params: {
  name: string;
  directory: string;
  storeDirectory: string;
  archives: ReadonlyMap<string, readonly string[]>;
  now: number;
  deps: PassthroughReaperDependencies;
  youngDueAtMs?: Map<string, number>;
}): Promise<LeftoverExamination<OrphanCandidate>> {
  const { name, directory, storeDirectory, archives, now, deps, youngDueAtMs } = params;
  const match = ORPHAN_TRANSCRIPT_NAME.exec(name);
  if (!match) {
    return { outcome: "skipped" };
  }
  const cachedDueAt = youngDueAtMs?.get(name);
  if (cachedDueAt !== undefined) {
    if (Number.isFinite(now) && now < cachedDueAt) {
      leftoverListingCacheStore.counters.youngSkips += 1;
      return { outcome: "skipped" };
    }
    youngDueAtMs?.delete(name);
  }
  const generationId = match[1];
  const transcriptPath = path.join(directory, name);
  const transcript = await lstatRegularFile(transcriptPath, deps);
  if (transcript === null || transcript === "unsafe") {
    return { outcome: "skipped" };
  }
  const changedAt = lastChangedAt(transcript);
  if (!atLeastAgo(now, changedAt, LEFTOVER_RECLAIM_AFTER_MS)) {
    if (youngDueAtMs && Number.isFinite(changedAt)) {
      youngDueAtMs.set(name, changedAt + LEFTOVER_RECLAIM_AFTER_MS);
    }
    return { outcome: "skipped" };
  }
  // Seven days unchanged: from here on, anything that stops it keeps it. A
  // passthrough transcript says what it is in its header: a session whose id
  // is its name.
  if (!(await isOwnRealpath(transcriptPath, deps)) || (await readTranscriptHeaderId(transcriptPath)) !== generationId) {
    return { outcome: "kept" };
  }
  // The generation's deleted and reset archives go with it, as they go with a
  // reaped session's transcript, each under the same checks. One that fails
  // them keeps the whole generation, as a fresh variant keeps a proof.
  const files: OrphanCandidate["files"] = [];
  let bytes = 0;
  for (const archiveName of archives.get(generationId) ?? []) {
    const archivePath = path.join(directory, archiveName);
    const archive = await regularFileAt(archivePath, deps);
    if (archive === null) {
      continue;
    }
    if (
      archive === "unsafe" ||
      !atLeastAgo(now, lastChangedAt(archive), LEFTOVER_RECLAIM_AFTER_MS) ||
      (await readTranscriptHeaderId(archivePath)) !== generationId
    ) {
      return { outcome: "kept" };
    }
    files.push({ path: archivePath, observation: quarantineObservation(archive) });
    bytes += Number(archive.size);
  }
  files.push({ path: transcriptPath, observation: quarantineObservation(transcript) });
  bytes += Number(transcript.size);
  const fileNames = files.map((file) => path.basename(file.path));
  return {
    outcome: "candidate",
    candidate: {
      kind: "orphan",
      files,
      generation: {
        id: generationId,
        fileNames,
        filePaths: [
          ...new Set(files.flatMap((file) => [file.path, path.join(storeDirectory, path.basename(file.path))])),
        ],
      },
      bytes,
    },
  };
}

// Per store directory, the generation ids each quarantine manifest names, by
// file name, so a run reads only the manifests it has not read before. A
// manifest's generation never changes under one name: a rewrite keeps it, and
// preserving one gives it a new name, which is read once.
const manifestGenerationsByDirectory = new Map<string, Map<string, ReadonlySet<string>>>();

/**
 * Every generation a quarantine manifest in the directory names, live,
 * preserved or mid-write, or null when this run could not read them all.
 * Each manifest's whole text is searched for UUIDs, so its cleanup proof's
 * generations count as well as its own.
 */
async function manifestGenerations(
  directory: string,
  names: readonly string[],
  deps: PassthroughReaperDependencies,
  outOfTime: () => boolean,
): Promise<Set<string> | null> {
  let cache = manifestGenerationsByDirectory.get(directory);
  if (!cache) {
    cache = new Map();
    manifestGenerationsByDirectory.set(directory, cache);
  }
  const listed = new Set(names);
  for (const name of cache.keys()) {
    if (!listed.has(name)) {
      cache.delete(name);
    }
  }
  let reads = 0;
  for (const name of names) {
    if (cache.has(name)) {
      continue;
    }
    if (reads >= LEFTOVER_MANIFEST_READS_PER_RUN || outOfTime()) {
      return null;
    }
    if (reads > 0) {
      await yieldToEventLoop();
    }
    reads += 1;
    try {
      cache.set(name, uuidsIn(await deps.readTextFile(path.join(directory, name))));
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return null;
      }
      // Drained or renamed since the listing: it names nothing now.
      cache.set(name, new Set());
    }
  }
  const generations = new Set<string>();
  for (const name of names) {
    for (const id of cache.get(name) ?? []) {
      generations.add(id);
    }
  }
  return generations;
}

/**
 * Delete a preserved quarantine and its transcript, after checking again that
 * both are as the walk found them and that nothing names the session or the
 * generation, as the drain checks before its own unlink.
 */
async function reclaimPreserved(
  candidate: PreservedCandidate,
  storePath: string,
  deps: PassthroughReaperDependencies,
): Promise<boolean> {
  const preserved = await regularFileAt(candidate.preservedPath, deps);
  if (!preserved || preserved === "unsafe" || !sameQuarantineObservation(preserved, candidate.preserved)) {
    return false;
  }
  if (candidate.quarantine) {
    const quarantine = await regularFileAt(candidate.quarantinePath, deps);
    if (
      !quarantine ||
      quarantine === "unsafe" ||
      !sameQuarantineObservation(quarantine, candidate.quarantine) ||
      (await readTranscriptHeaderId(candidate.quarantinePath)) !== candidate.manifest.generationId
    ) {
      return false;
    }
  } else if (!(await isAbsent(candidate.quarantinePath, deps))) {
    return false;
  }
  if (!(await isAbsent(candidate.liveManifestPath, deps))) {
    return false;
  }
  for (const originalPath of candidate.originalPaths) {
    if (!(await isAbsent(originalPath, deps))) {
      return false;
    }
  }
  if (sessionKeyReferenced(candidate.manifest.sessionKey, storePath, deps)) {
    return false;
  }
  try {
    if (deps.findGenerationReferences([candidate.generation]).size > 0) {
      return false;
    }
  } catch {
    return false;
  }
  // The transcript first: a manifest left on its own is reclaimed by the next
  // sweep, a transcript left on its own by nothing.
  if (candidate.quarantine) {
    try {
      await deps.unlink(candidate.quarantinePath);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return false;
      }
    }
  }
  await removeFileBestEffort(candidate.preservedPath, deps);
  return true;
}

/**
 * Delete an orphan transcript and its archives, after checking again that
 * each is as the walk found it and that nothing names the generation.
 */
async function removeOrphan(candidate: OrphanCandidate, deps: PassthroughReaperDependencies): Promise<boolean> {
  for (const file of candidate.files) {
    const stat = await regularFileAt(file.path, deps);
    if (
      !stat ||
      stat === "unsafe" ||
      !sameQuarantineObservation(stat, file.observation) ||
      (await readTranscriptHeaderId(file.path)) !== candidate.generation.id
    ) {
      return false;
    }
  }
  try {
    if (deps.findGenerationReferences([candidate.generation]).size > 0) {
      return false;
    }
  } catch {
    return false;
  }
  // The transcript last: an archive left on its own is never found again, a
  // transcript left on its own is retried by the next sweep.
  for (const file of candidate.files) {
    try {
      await deps.unlink(file.path);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        return false;
      }
    }
  }
  return true;
}

/** One kind's walk this run: the names looked at, in order, and the candidates among them. */
type LeftoverWalk<T> = {
  start: string | undefined;
  names: string[];
  candidates: Array<{ index: number; candidate: T }>;
};

/**
 * Look at up to `limit` names after `start`, a turn of the event loop and a
 * look at the clock before each, and sort them into kept and candidates.
 */
async function walkLeftovers<T>(params: {
  buckets: NameBuckets;
  bucketOf: (name: string) => string;
  start: string | undefined;
  limit: number;
  outOfTime: () => boolean;
  examine: (name: string) => Promise<LeftoverExamination<T>>;
  onKept: () => void;
}): Promise<{ walk: LeftoverWalk<T>; stoppedOnTime: boolean }> {
  const walk: LeftoverWalk<T> = { start: params.start, names: [], candidates: [] };
  for (const name of namesAfter(params.buckets, params.bucketOf, params.start)) {
    if (walk.names.length >= params.limit) {
      break;
    }
    await yieldToEventLoop();
    if (params.outOfTime()) {
      return { walk, stoppedOnTime: true };
    }
    walk.names.push(name);
    const examined = await params.examine(name);
    if (examined.outcome === "kept") {
      params.onKept();
    } else if (examined.outcome === "candidate") {
      walk.candidates.push({ index: walk.names.length - 1, candidate: examined.candidate });
    }
  }
  return { walk, stoppedOnTime: false };
}

/**
 * Where a kind's next walk starts: after the last name this one looked at, or,
 * when a candidate was left undecided, after the name before the first such
 * one, so that it is looked at again next run.
 */
function nextWalkStart<T extends LeftoverCandidate>(
  walk: LeftoverWalk<T>,
  decided: ReadonlySet<LeftoverCandidate>,
): string | undefined {
  const firstUndecided = walk.candidates.find(({ candidate }) => !decided.has(candidate));
  if (!firstUndecided) {
    return walk.names.at(-1) ?? walk.start;
  }
  return firstUndecided.index > 0 ? walk.names[firstUndecided.index - 1] : walk.start;
}

// Per store directory, where each kind's next walk starts.
const leftoverWalkStarts = new Map<string, { preserved?: string; orphans?: string }>();

type LeftoverSweepTotals = {
  status: PassthroughLeftoverSweepStatus;
  preservedReclaimed: number;
  preservedKept: number;
  orphansRemoved: number;
  orphansKept: number;
  bytes: number;
};

/**
 * The run's leftover sweep, in what is left of its budget once the batches
 * have ended. It lists the store directory once, asynchronously; looks at up
 * to LEFTOVER_PRESERVED_VISITS_PER_RUN preserved manifests and
 * LEFTOVER_ORPHAN_VISITS_PER_RUN transcripts after where the last run
 * stopped; asks the stores about every candidate together, by index and then
 * in one paged scan; and deletes each candidate after its own final check.
 * Every step looks at the clock first and yields between items; what the
 * budget leaves undecided is looked at again by the next run.
 */
async function sweepLeftovers(params: {
  now: number;
  storePath: string;
  canonicalStoreDirectory: string;
  deps: PassthroughReaperDependencies;
  log: Logger;
  outOfTime: () => boolean;
}): Promise<LeftoverSweepTotals> {
  const { now, storePath, canonicalStoreDirectory: directory, deps, log, outOfTime } = params;
  const totals: LeftoverSweepTotals = {
    status: "complete",
    preservedReclaimed: 0,
    preservedKept: 0,
    orphansRemoved: 0,
    orphansKept: 0,
    bytes: 0,
  };
  if (outOfTime()) {
    totals.status = "skipped";
    return totals;
  }
  const listed = await listLeftovers(directory, deps, outOfTime);
  if (listed.status === "absent") {
    return totals;
  }
  if (listed.status === "partial") {
    totals.status = "partial";
    return totals;
  }
  if (listed.status === "failed") {
    log.warn(`[passthrough-reaper] leftover listing failed: ${errorMessage(listed.error)}`);
    totals.status = "failed";
    return totals;
  }
  const { listing, youngDueAtMs } = listed;
  // The directory as the store path spells it, which a stored sessionFile may use.
  const storeDirectory = path.dirname(path.resolve(storePath));
  const starts = leftoverWalkStarts.get(directory) ?? {};
  leftoverWalkStarts.set(directory, starts);

  const preservedWalk = await walkLeftovers<PreservedCandidate>({
    buckets: listing.preserved,
    bucketOf: preservedBucket,
    start: starts.preserved,
    limit: LEFTOVER_PRESERVED_VISITS_PER_RUN,
    outOfTime,
    examine: (name) => examinePreserved({ name, directory, storeDirectory, now, deps, log, youngDueAtMs }),
    onKept: () => {
      totals.preservedKept += 1;
    },
  });
  const orphanWalk: { walk: LeftoverWalk<OrphanCandidate>; stoppedOnTime: boolean } = preservedWalk.stoppedOnTime
    ? { walk: { start: starts.orphans, names: [], candidates: [] }, stoppedOnTime: true }
    : await walkLeftovers<OrphanCandidate>({
        buckets: listing.orphans,
        bucketOf: orphanBucket,
        start: starts.orphans,
        limit: LEFTOVER_ORPHAN_VISITS_PER_RUN,
        outOfTime,
        examine: (name) =>
          examineOrphan({
            name,
            directory,
            storeDirectory,
            archives: listing.archives,
            now,
            deps,
            youngDueAtMs,
          }),
        onKept: () => {
          totals.orphansKept += 1;
        },
      });
  let stoppedOnTime = preservedWalk.stoppedOnTime || orphanWalk.stoppedOnTime;

  // Every candidate is decided once: kept, or deleted. One left undecided,
  // because the budget ran out or because it has to wait, is looked at again
  // by the next run.
  const decided = new Set<LeftoverCandidate>();
  const waiting = new Set<LeftoverCandidate>();
  const keep = (candidate: LeftoverCandidate): void => {
    decided.add(candidate);
    if (candidate.kind === "preserved") {
      totals.preservedKept += 1;
    } else {
      totals.orphansKept += 1;
    }
  };
  // A preserved quarantine something names is a leftover kept, and counted. A
  // transcript something names is no orphan: an operator's chat untouched for
  // a week is one, on every pass of the walk, and counting it would only be
  // noise on the run line.
  const keepNamed = (candidate: LeftoverCandidate): void => {
    if (candidate.kind === "preserved") {
      keep(candidate);
    } else {
      decided.add(candidate);
    }
  };
  const all: LeftoverCandidate[] = [
    ...preservedWalk.walk.candidates.map(({ candidate }) => candidate),
    ...orphanWalk.walk.candidates.map(({ candidate }) => candidate),
  ];
  const pending = (): LeftoverCandidate[] =>
    all.filter((candidate) => !decided.has(candidate) && !waiting.has(candidate));

  // Returns false when the budget ran out first.
  const decide = async (): Promise<boolean> => {
    // The session a preserved quarantine came from, as the drain checks it.
    for (const candidate of pending()) {
      if (candidate.kind !== "preserved") {
        continue;
      }
      await yieldToEventLoop();
      if (outOfTime()) {
        return false;
      }
      if (sessionKeyReferenced(candidate.manifest.sessionKey, storePath, deps)) {
        keepNamed(candidate);
      }
    }
    // An orphan must have no quarantine manifest naming its generation. The
    // manifests are not asked about a preserved one: its siblings name its
    // generation in their cleanup proof, and preserved siblings would keep
    // each other for ever.
    const orphans = pending().filter((candidate) => candidate.kind === "orphan");
    if (orphans.length > 0) {
      const named = await manifestGenerations(directory, listing.manifestFamily, deps, outOfTime);
      for (const orphan of orphans) {
        if (!named) {
          // Not every manifest could be read this run, so the orphans wait.
          waiting.add(orphan);
        } else if (named.has(orphan.generation.id)) {
          keepNamed(orphan);
        }
      }
    }
    // Every reference an index can find, a chunk at a time.
    const indexed = pending();
    for (let offset = 0; offset < indexed.length; offset += LEFTOVER_REFERENCE_CHUNK) {
      await yieldToEventLoop();
      if (outOfTime()) {
        return false;
      }
      const chunk = indexed.slice(offset, offset + LEFTOVER_REFERENCE_CHUNK);
      let referenced: Set<string>;
      try {
        referenced = deps.findGenerationReferences(chunk.map((candidate) => candidate.generation));
      } catch (error) {
        log.warn(`[passthrough-reaper] leftover reference lookup failed: ${errorMessage(error)}`);
        chunk.forEach(keep);
        continue;
      }
      for (const candidate of chunk) {
        if (referenced.has(candidate.generation.id)) {
          keepNamed(candidate);
        }
      }
    }
    // And what no index answers, in one paged scan for all of them.
    const scanned = pending();
    if (scanned.length === 0) {
      return true;
    }
    if (outOfTime()) {
      return false;
    }
    let referenced: Set<string> | null;
    try {
      referenced = await deps.scanGenerationReferences(
        scanned.map((candidate) => candidate.generation),
        outOfTime,
      );
    } catch (error) {
      log.warn(`[passthrough-reaper] leftover reference scan failed: ${errorMessage(error)}`);
      scanned.forEach(keep);
      return true;
    }
    if (!referenced) {
      return false;
    }
    for (const candidate of scanned) {
      if (referenced.has(candidate.generation.id)) {
        keepNamed(candidate);
      }
    }
    return true;
  };

  if (all.length > 0 && !stoppedOnTime) {
    stoppedOnTime = !(await decide());
  }
  if (!stoppedOnTime) {
    for (const candidate of pending()) {
      await yieldToEventLoop();
      if (outOfTime()) {
        stoppedOnTime = true;
        break;
      }
      const deleted =
        candidate.kind === "preserved"
          ? await reclaimPreserved(candidate, storePath, deps)
          : await removeOrphan(candidate, deps);
      if (!deleted) {
        keep(candidate);
        continue;
      }
      invalidateLeftoverListingCache(directory);
      decided.add(candidate);
      totals.bytes += candidate.bytes;
      if (candidate.kind === "preserved") {
        totals.preservedReclaimed += 1;
      } else {
        totals.orphansRemoved += 1;
      }
    }
  }

  starts.preserved = nextWalkStart(preservedWalk.walk, decided);
  starts.orphans = nextWalkStart(orphanWalk.walk, decided);
  if (stoppedOnTime || waiting.size > 0) {
    totals.status = "partial";
  }
  return totals;
}

/**
 * Run the passthrough retention reaper once. A run works in batches until both
 * candidate sources have been scanned to their end and every quarantine
 * manifest has been visited, or until one of its bounds stops it: the work
 * budget, the manifest visit cap or the batch cap. Its manifest walk and its
 * candidates are both cut short by the budget, the walk at half of it while
 * candidates are left, and it yields between batches, between two candidates
 * and between two manifest visits. Then the leftover sweep (sweepLeftovers)
 * has what is left of the budget. Exported for focused tests.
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
  const cutoffs = retentionCutoffs(now);
  const cutoffIso = new Date(cutoffs.scan).toISOString();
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
    removedOneOff: 0,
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
      cutoffs,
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

  // The leftovers last, in whatever the batches left of the budget (#10). It
  // returns rather than throws; the catch is for what it did not foresee.
  let leftovers: LeftoverSweepTotals;
  try {
    leftovers = await sweepLeftovers({
      now,
      storePath,
      canonicalStoreDirectory,
      deps,
      log,
      outOfTime,
    });
  } catch (error) {
    log.warn(`[passthrough-reaper] leftover sweep failed: ${errorMessage(error)}`);
    leftovers = {
      status: "failed",
      preservedReclaimed: 0,
      preservedKept: 0,
      orphansRemoved: 0,
      orphansKept: 0,
      bytes: 0,
    };
  }
  // Keeps alone are not news: a leftover kept for good (a manifest that does
  // not parse, a header that is not its own, a pair whose session is still
  // named) is looked at again on every pass of the walk, which on a small
  // directory is every run. Its count rides on any line written anyway.
  const leftoversFoundWork =
    leftovers.preservedReclaimed + leftovers.orphansRemoved > 0 ||
    leftovers.status === "partial" ||
    leftovers.status === "failed";

  // One line per run that found work or left some, so the journal shows
  // whether the reaper keeps up: any stop but backlog_empty had more than it
  // could do, or could not tell. A run that found nothing and left nothing
  // stays quiet; the scheduler's hourly summary counts it. The fields after
  // elapsedMs came with #10's retention rules: the one-off removals among
  // `removed`, and what the leftover sweep did.
  const elapsedMs = deps.now() - now;
  const undrainedQuarantines = drain.handled - drain.drained;
  if (totals.expiredCandidates > 0 || drain.handled > 0 || stopReason !== "backlog_empty" || leftoversFoundWork) {
    log.info(
      `[passthrough-reaper] evt=passthrough_reaper_run batches=${batches} ` +
        `candidates=${totals.expiredCandidates} removed=${totals.removed} ` +
        `drainedQuarantines=${drain.drained} undrainedQuarantines=${undrainedQuarantines} ` +
        `deferred=${totals.deferred} stopped=${stopReason} ` +
        `elapsedMs=${Number.isFinite(elapsedMs) ? Math.round(elapsedMs) : "unknown"} ` +
        `removedOneOff=${totals.removedOneOff} leftovers=${leftovers.status} ` +
        `preservedReclaimed=${leftovers.preservedReclaimed} preservedKept=${leftovers.preservedKept} ` +
        `orphansRemoved=${leftovers.orphansRemoved} orphansKept=${leftovers.orphansKept} ` +
        `leftoverBytes=${leftovers.bytes}`,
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
    removedOneOff: totals.removedOneOff,
    deferred: totals.deferred,
    batches,
    drainedQuarantines: drain.drained,
    undrainedQuarantines,
    stopReason,
    leftovers: leftovers.status,
    preservedReclaimed: leftovers.preservedReclaimed,
    preservedKept: leftovers.preservedKept,
    orphansRemoved: leftovers.orphansRemoved,
    orphansKept: leftovers.orphansKept,
    leftoverBytes: leftovers.bytes,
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
      `one-off retention ${ONE_OFF_RETENTION_MS / 3_600_000}h, ` +
      `leftover reclaim ${LEFTOVER_RECLAIM_AFTER_MS / 86_400_000}d, ` +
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
  // The leftover sweep comes after those checks and keeps to the budget on its
  // own terms: it looks at the clock before each name, each step and each page
  // of its reference scan, so it passes the budget by one of those at most.
  try {
    reaperState.unregister = registerMaintenanceJob({
      name: "passthrough-reaper",
      label: "Internal session cleanup",
      description:
        "Deletes the runtime's own model-call sessions after six hours without activity for one-off API calls such as Fold's file summaries that nobody has written in or filed, and after three days for the rest, clears leftover transcripts nothing refers to after seven days, and keeps chats people started.",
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
  resetPassthroughReaperQuarantineCacheForTests();
}
