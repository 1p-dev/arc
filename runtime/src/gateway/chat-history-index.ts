/**
 * Chat history byte-offset index — fast backward pagination over session
 * transcripts, stored in the runtime-owned 1p.db.
 *
 * Why this exists: `chat.history` (and the runtime's `readSessionMessages`)
 * read and parse the ENTIRE JSONL transcript on every call, regardless of
 * `limit`. This index maps each emitted item's positional `seq` to the byte
 * range of its JSONL line, so a page can be served with bounded per-row reads
 * instead of loading the whole transcript. Work is O(page), not O(file), and
 * steady-state memory is bounded independently of transcript size.
 *
 * Design contract ("its own world"):
 *  - The FILE is the only source of truth. The index is derived and disposable.
 *  - Change detection uses an exact descriptor snapshot: size, nanosecond
 *    mtime/ctime/birthtime, device, and inode. Page reads validate the same
 *    descriptor and path identity before and after reading.
 *  - Growth preserves lineage only after either a trusted runtime certificate
 *    chain extends an exact cached prefix state while its suffix bytes are
 *    verified, or the cold fallback verifies the persisted `sample-v1` bounded
 *    prefix fingerprint (file identity `dev`/`ino`/`birthtimeNs`, trailing `\n`
 *    at the indexed boundary, head 4 KiB and boundary-tail 4 KiB SHA-256, and
 *    stored `tailChecksum` SHA-1 of the last indexed line). Legacy 64-hex
 *    full-file SHA-256 rows verify once with the full prefix scan and upgrade
 *    to `sample-v1` on commit. Shrink, rewrite, replacement, incomplete-line
 *    growth, or any ambiguous snapshot rotates lineage through a full rebuild.
 *  - Missing / stale / corrupt / schema-bumped index → rebuild on next access.
 *
 * What counts as a seq item is decided by the shared classifier in
 * sessions/transcript-records.ts (skip blank/unparseable lines; message, compaction, and
 * model/effort switch markers each take one seq, incrementing per emitted
 * item). The mutation resolvers (transcript-tree.ts: fork/rewind/delete)
 * number with the SAME classifier, so the seqs this index hands the UI stay
 * resolvable when the UI hands them back. Fixture tests pin this equivalence.
 */

import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, readSync, statSync } from "node:fs";
import { stat as statAsync, type FileHandle } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { performance } from "node:perf_hooks";
import type { SQLInputValue } from "node:sqlite";
import { normalizeUsage, type UsageLike } from "../agents/usage.js";
import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import { recordLoopHolder } from "../infra/loop-holders.js";
import { runPeriodicTask } from "../infra/periodic-tasks.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { redactRunNoticeMessage } from "../run-notice/redact.js";
import { readClientMessageId } from "../sessions/client-message-id.js";
import { readStampedTurnNo } from "../sessions/external-user-input.js";
import { readHarnessTurnUsage } from "../sessions/harness-turn-usage.js";
import { modelSwitchActorSuffix, readModelInitiatedBy } from "../sessions/model-initiated-by.js";
import { readReplyToMessageFlag } from "../sessions/reply-to-message.js";
import { isTypedSystemEntry, readSystemEntryType } from "../sessions/system-entry-reader.js";
import type { SystemEntryType } from "../sessions/system-entry.js";
import { openTranscript, openTranscriptSync } from "../sessions/transcript-file.js";
import type {
  SessionTranscriptAppendCertificate,
  SessionTranscriptEntryRemap,
  SessionTranscriptMutation,
  SessionTranscriptTruncationDetails,
  TranscriptFileSnapshot,
} from "../sessions/transcript-mutations.js";
import { onSessionTranscriptMutation } from "../sessions/transcript-mutations.js";
import {
  classifyTranscriptSeqEntry,
  readDisplayedMidTurnText,
  readMidTurnClientMessageId,
  readMidTurnInputProvenance,
  readMidTurnReplyToMessageFlag,
  readMidTurnUiResponse,
  readMidTurnTeamChatRecord,
  type TranscriptSeqEntryKind,
} from "../sessions/transcript-records.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { readUiResponseStamp } from "../ui-cards/stamp.js";
import {
  CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
  buildOversizedChatHistoryPlaceholder,
  getMaxChatHistoryMessagesBytes,
  sanitizeChatHistoryMessages,
} from "./chat-history-policy.js";
import {
  getCoveredRangeForEntry,
  repairSessionReports,
  runSessionCompactionReportPruneSlice,
  runSessionCompactionReportRepairSlice,
  upsertCompactionReportFromEntry,
} from "./compaction-reports-store.js";
import { ORPHAN_INDEX_SWEEP_INTERVAL_MS } from "./server-constants.js";

function sqlParams(...values: unknown[]): SQLInputValue[] {
  return values.map((value) => (value === undefined ? null : value)) as SQLInputValue[];
}

// v2 (2026-07-05): model/thinking switch markers are indexed as first-class
// items so the paged reader surfaces the wavy dividers exactly like the core
// chat.history reader — bumping the version forces a full rebuild, which is
// what makes existing sessions' markers appear retroactively.
// v4 (2026-07-13): persist an append-lineage UUID plus a digest and exact file
// snapshot. Existing indexes rebuild once so every live cursor has an
// unambiguous, cryptographically verified transcript identity.
// v5 (2026-07-15): derive a compaction-scoped usage ledger for Player One session
// version 1 transcripts. Legacy transcripts remain deliberately unannotated.
// v6 (2026-07-16): retain tool-result identity in the offset cache so an
// oversized body can still render inside its original tool-call panel.
// v7 (2026-08-02): retain Pi entry ids and Player One turn stamps so durable
// locators resolve without reading unrelated transcript bytes.
const SCHEMA_VERSION = 7;
const USAGE_LEDGER_VERSION = 1;
const SNAPSHOT_RETRIES = 3;
const DIGEST_ALGORITHM = "sha256";
const PREFIX_SAMPLE_BYTES = 4096;
const PREFIX_DIGEST_SAMPLE_V1_PREFIX = "sample-v1:";
const SAMPLE_V1_PREFIX_DIGEST_RE = /^sample-v1:([0-9a-f]{64}):([0-9a-f]{64})$/u;
const LEGACY_SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const MAX_CERTIFICATES_PER_PATH = 256;
const MAX_MUTATION_PATHS = 128;
const MAX_HASH_STATES = 512;
const MAX_HISTORY_PAGE_LIMIT = 1000;
const MAX_TRUNCATION_RANGES_PER_PATH = 16;
const MAX_LOCATOR_ALIAS_DEPTH = 16;
const MAX_LOCATOR_FALLBACK_ROWS = 64;
const MAX_INDEX_HEADER_PAGE_LIMIT = 1000;
const MAX_INDEX_HEADER_ID_LOOKUP = 4096;
const INDEX_HEADER_ID_QUERY_CHUNK = 256;
const ORPHAN_SWEEP_BATCH_SIZE = 16;
/** Enough ids to recognise what went, without turning one line into a list. */
const ORPHAN_SWEEP_LOG_SAMPLE = 5;
// Where the last slice stopped. In `player_one_meta` rather than in memory: the walk
// takes ~304 passes to cross a tenant-sized table, which at one pass a minute is
// hours, and a cursor that lives only in the process starts again from the
// lowest sessionId on every boot. A box that restarts more often than a full
// cycle then sweeps the head of the table repeatedly and the tail never (#554).
// `sessionId` order has nothing to do with age, so that is not "old rows wait
// longer", it is an arbitrary slice getting all the attention.
//
// No migration: `player_one_meta` is the existing key-value table, and the compaction
// report repair sweep next door already persists its own cursor there the same
// way. Two sweeps in one package should not disagree about whether a position
// is worth keeping.
const ORPHAN_SWEEP_CURSOR_META_KEY = "chat_history_orphan_sweep_cursor";
const ORPHAN_OFFSET_SWEEP_CURSOR_META_KEY = "chat_history_orphan_offset_sweep_cursor";

const log = createSubsystemLogger("gateway/chat-history-index");
const LOCATOR_CATCHUP_BATCH_SIZE = 16;
/**
 * Transcript bytes one catch-up slice reads and parses, on top of the row cap.
 * Sixteen rows bound the count, not the size: one transcript line can hold a
 * whole tool result or an inline image, and the slice reads and `JSON.parse`s
 * each row synchronously on the gateway's loop. The row that crosses the budget
 * is left for the next slice, except the first, so a single line larger than
 * the budget is still read, alone, and the walk always moves.
 */
export const LOCATOR_CATCHUP_SLICE_MAX_BYTES = 1024 * 1024;
/** The catch-up timer's name in the event-loop monitor's blocked lines. */
export const SESSION_LOCATOR_CATCHUP_TASK = "session-locator-catchup";
const LOCATOR_CATCHUP_INTERVAL_MS = 1_000;
// The 1s cadence is for catching up fast when there is something to catch up.
// When both lanes report idle there is nothing to be quick about, and the tick
// is not free: picking a candidate scans `session_locator_state` (no index on
// the ordering) and joins it to `session_index` and `chat_history_index`, then
// sorts in a temp b-tree. Measured on a 7.4k-session tenant that is ~10ms of
// synchronous SQLite per pick, and the two lanes together were 68% of the whole
// gateway's non-idle CPU on a tenant with no traffic at all (#679). The catch-up
// the pickers look for is a one-time v6 -> v7 header promotion, so on a tenant
// whose rows are all current the answer is permanently empty and the scan is
// permanent waste. Back off to a slow poll while idle and wake on a hint.
const LOCATOR_CATCHUP_IDLE_MAX_INTERVAL_MS = 60_000;
const LOCATOR_CATCHUP_FAILED_RETRY_MS = 5 * 60 * 1000;
const MAX_LOCATOR_PRIORITY_HINTS = 256;
// #684. Reclaiming orphaned locator rows, sized like the orphan index sweep
// above it: small enough that a slice is never felt, large enough that mai's
// 8787 rows drain in about nine minutes at the base cadence and the loop then
// goes idle for good. The grace period is insurance against a locator row
// written just before its `session_index` row; every orphan measured on mai and
// on tenant 1a2b3c4e was days to a month old, so it costs nothing.
const LOCATOR_ORPHAN_RECLAIM_BATCH_SIZE = 16;
const LOCATOR_ORPHAN_RECLAIM_MIN_AGE_MS = 60 * 60 * 1000;
// The reclaim's query walks every locator row in key order until it finds a
// batch, so a pass that finds few or none reads the whole table: 10k rows on
// mai, ~1.2% of a core when it ran on every idle pick. The permanent-delete
// prune already drops a deleted chat's row (#784), so orphans now come only
// from older deletions and paths that skip the prune. The sweep keeps draining
// while it finds full batches and otherwise runs once per rest.
const LOCATOR_ORPHAN_RECLAIM_REST_MS = 10 * 60 * 1000;
export const LOCATOR_ORPHAN_RECLAIM_REST_MS_FOR_TESTS = LOCATOR_ORPHAN_RECLAIM_REST_MS;
// Session keys are `agent:<id>:...`. Matching the shape is what keeps the sweep
// off the synthetic keys other subsystems park in this table.
const LOCATOR_SESSION_KEY_LIKE = "agent:%";

const NL = 0x0a; // \n
const CR = 0x0d; // \r

export type OffsetItemKind = TranscriptSeqEntryKind;

interface IndexHeader {
  sessionId: string;
  transcriptPath: string;
  schemaVersion: number;
  lineage: string | null;
  fileSize: number;
  mtimeMs: number;
  mtimeNs: string | null;
  ctimeNs: string | null;
  birthtimeNs: string | null;
  fileDev: string | null;
  fileIno: string | null;
  prefixDigest: string | null;
  tailChecksum: string | null;
  itemCount: number;
  playerOneSessionVersion: number | null;
  usageEpoch: number;
  usageInput: number;
  usageOutput: number;
  usageCacheRead: number;
  usageCacheWrite: number;
}

type UsageBuckets = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

type UsageLedgerState = UsageBuckets & {
  epoch: number;
};

type UsageLedger = {
  version: typeof USAGE_LEDGER_VERSION;
  epoch: number;
  sinceCompaction: UsageBuckets;
};

interface FileSnapshot {
  size: number;
  mtimeMs: number;
  mtimeNs: string;
  ctimeNs: string;
  birthtimeNs: string;
  dev: string;
  ino: string;
}

interface TranscriptMutationRing {
  epoch: string;
  certificates: SessionTranscriptAppendCertificate[];
}

type ParsedSampleV1PrefixDigest = {
  headSha256: string;
  tailSha256: string;
};

function parseSampleV1PrefixDigest(digest: string | null): ParsedSampleV1PrefixDigest | null {
  if (!digest) {
    return null;
  }
  const match = SAMPLE_V1_PREFIX_DIGEST_RE.exec(digest);
  if (!match) {
    return null;
  }
  return { headSha256: match[1], tailSha256: match[2] };
}

function formatSampleV1PrefixDigest(head: Buffer, tail: Buffer): string {
  const headSha256 = createHash(DIGEST_ALGORITHM).update(head).digest("hex");
  const tailSha256 = head === tail ? headSha256 : createHash(DIGEST_ALGORITHM).update(tail).digest("hex");
  return `${PREFIX_DIGEST_SAMPLE_V1_PREFIX}${headSha256}:${tailSha256}`;
}

/**
 * Tracks the head 4 KiB and boundary-tail 4 KiB byte windows of a transcript
 * prefix in O(1) memory (at most 8 KiB) so `buildFull` and `appendExtend`
 * compute `sample-v1:<head4kSha256>:<tail4kSha256>` without extra reads.
 */
class SampleWindowTracker {
  private head: Buffer;
  private tail: Buffer;

  private constructor(head: Buffer, tail: Buffer) {
    this.head = head;
    this.tail = tail;
  }

  static empty(): SampleWindowTracker {
    return new SampleWindowTracker(Buffer.alloc(0), Buffer.alloc(0));
  }

  static fromBoundarySamples(head: Buffer, tail: Buffer): SampleWindowTracker {
    return new SampleWindowTracker(Buffer.from(head), Buffer.from(tail));
  }

  copy(): SampleWindowTracker {
    return new SampleWindowTracker(Buffer.from(this.head), Buffer.from(this.tail));
  }

  update(slice: Buffer): void {
    if (slice.length === 0) {
      return;
    }
    if (this.head.length < PREFIX_SAMPLE_BYTES) {
      const need = Math.min(PREFIX_SAMPLE_BYTES - this.head.length, slice.length);
      const piece = slice.subarray(0, need);
      this.head = this.head.length === 0 ? Buffer.from(piece) : Buffer.concat([this.head, piece]);
    }
    if (slice.length >= PREFIX_SAMPLE_BYTES) {
      this.tail = Buffer.from(slice.subarray(slice.length - PREFIX_SAMPLE_BYTES));
    } else if (this.tail.length + slice.length <= PREFIX_SAMPLE_BYTES) {
      this.tail = this.tail.length === 0 ? Buffer.from(slice) : Buffer.concat([this.tail, slice]);
    } else {
      const keepFromTail = PREFIX_SAMPLE_BYTES - slice.length;
      this.tail = Buffer.concat([this.tail.subarray(this.tail.length - keepFromTail), slice]);
    }
  }

  digest(): string {
    return formatSampleV1PrefixDigest(this.head, this.tail);
  }
}

interface CachedHashState {
  key: string;
  sessionId: string;
  path: string;
  state: SampleWindowTracker;
}

interface MessageOffsetRuntimeCache {
  version: 3;
  epoch?: string;
  mutationRings: Map<string, TranscriptMutationRing>;
  hashStates: Map<string, CachedHashState>;
  invalidatedPaths: Map<string, true>;
  truncationRanges: Map<string, SessionTranscriptTruncationDetails[]>;
  certifiedAppendHits: number;
  fallbackPrefixBytesHashed: number;
  /**
   * Before this, a history read does not start an orphan sweep pass. Every pass,
   * whichever trigger made it, sets it ORPHAN_INDEX_SWEEP_INTERVAL_MS (the
   * maintenance job's own period, one minute) ahead, so while the job keeps its
   * cadence a read adds a pass only when the job has fallen behind. The job's
   * runs never wait for it: the scheduler owns their cadence
   * (`runOrphanIndexSweep`). The gap was lowered from 5 min when the timer
   * landed: the batch stays at 16 (a bigger one is a main-thread block waiting
   * to happen), so throughput comes from firing more often, not harder.
   */
  nextOrphanSweepAt?: number;
  /**
   * The pass still walking, if any. A history read that finds one skips its
   * turn; the maintenance job's runs and the test entry wait for it instead.
   */
  orphanSweepInFlight?: Promise<void>;
  /**
   * Coalesces concurrent async `ensureFreshAsync` calls per sessionId so two
   * readers opening a cold 150 MB transcript share one yielding scan instead
   * of racing SQLite writes. Optional for the same dual-evaluation reason as
   * `orphanSweepInFlight`.
   */
  ensureFreshInFlight?: Map<
    string,
    {
      normalizedPath: string;
      authoritativePlayerOneSessionVersion: number | undefined;
      invalidationGen: number;
      promise: Promise<IndexHeader>;
    }
  >;
  /**
   * Active async rebuild/extend token per sessionId. Any synchronous writer,
   * drop, or invalidation deletes the entry so a yielding async writer aborts
   * before its next SQLite transaction rather than overwriting newer state.
   * Keeping `transcriptPath` alongside the token also lets `entry_remap`
   * persist aliases while a rebuild has temporarily removed `chat_history_index`.
   */
  activeAsyncBuildTokens?: Map<string, { token: string; transcriptPath: string }>;
  /** Monotonic invalidation counter per normalized transcript path. */
  invalidationGenerationByPath?: Map<string, number>;
}

export type SessionLocatorState = "unindexed" | "indexing" | "ready" | "stale" | "failed";

export type SessionLocatorPriorityReason = "watched" | "surface" | "resolver";

export type SessionLocatorCatchupStats = {
  slices: number;
  rows: number;
  ready: number;
  stale: number;
  failed: number;
  skippedForeground: number;
  reportSlices: number;
  reportBytes: number;
  reportsRepaired: number;
  reportFailed: number;
  /**
   * Orphaned locator rows removed (#684). Optional for the same reason as
   * `idleStreak` below: the loader evaluates this module twice, and a runtime
   * already published by the earlier evaluation must keep working rather than
   * be discarded by a version bump.
   */
  orphansReclaimed?: number;
};

interface SessionLocatorCatchupRuntime {
  version: 2;
  started: boolean;
  timer?: ReturnType<typeof setTimeout>;
  nextLane: "locator" | "report";
  watchedHints: Map<string, true>;
  resolverHints: Map<string, true>;
  foregroundReads: Map<string, number>;
  stats: SessionLocatorCatchupStats;
  /**
   * Consecutive ticks that found no work, driving the idle backoff. Optional so
   * a runtime already published on `globalThis` by an earlier evaluation of this
   * module keeps working without a version bump (the loader evaluates the graph
   * twice; a bump would discard the live scheduler's state).
   */
  idleStreak?: number;
  /**
   * Epoch ms before which an idle pick skips the orphan reclaim. Optional for
   * the same reason as `idleStreak`.
   */
  orphanReclaimDueAt?: number;
}

const runtimeCacheGlobal = globalThis as typeof globalThis & {
  __playerOneGatewayMessageOffsetRuntimeCache?: MessageOffsetRuntimeCache;
  __playerOneGatewaySessionLocatorCatchupRuntime?: SessionLocatorCatchupRuntime;
};

function runtimeCache(): MessageOffsetRuntimeCache {
  const existing = runtimeCacheGlobal.__playerOneGatewayMessageOffsetRuntimeCache;
  if (existing?.version === 3) {
    return existing;
  }
  const created: MessageOffsetRuntimeCache = {
    version: 3,
    mutationRings: new Map(),
    hashStates: new Map(),
    invalidatedPaths: new Map(),
    truncationRanges: new Map(),
    certifiedAppendHits: 0,
    fallbackPrefixBytesHashed: 0,
  };
  runtimeCacheGlobal.__playerOneGatewayMessageOffsetRuntimeCache = created;
  return created;
}

function locatorCatchupRuntime(): SessionLocatorCatchupRuntime {
  const existing = runtimeCacheGlobal.__playerOneGatewaySessionLocatorCatchupRuntime;
  if (existing?.version === 2) {
    return existing;
  }
  const created: SessionLocatorCatchupRuntime = {
    version: 2,
    started: false,
    nextLane: "locator",
    watchedHints: new Map(),
    resolverHints: new Map(),
    foregroundReads: new Map(),
    stats: {
      slices: 0,
      rows: 0,
      ready: 0,
      stale: 0,
      failed: 0,
      skippedForeground: 0,
      reportSlices: 0,
      reportBytes: 0,
      reportsRepaired: 0,
      reportFailed: 0,
      orphansReclaimed: 0,
    },
  };
  runtimeCacheGlobal.__playerOneGatewaySessionLocatorCatchupRuntime = created;
  return created;
}

class TranscriptChangedError extends Error {
  constructor(message = "Transcript changed while it was being read") {
    super(message);
    this.name = "TranscriptChangedError";
  }
}

export interface HistoryPage {
  /** Gateway-shaped messages (same shape `readSessionMessages` produces),
   * oldest-first. Reads and response bytes are bounded before leaving here. */
  messages: unknown[];
  /** True when there are older items before the first returned one. */
  hasMore: boolean;
  /** seq of the oldest returned item (the cursor for the next older page). */
  oldestSeq: number | null;
  /** Total emitted items in the transcript. */
  totalCount: number;
  /** Player One-owned session metadata version. Absent on legacy transcripts. */
  playerOneSessionVersion?: number;
  /** Highest seq in the transcript (the forward cursor / `after` value). Equals
   *  totalCount since seqs are 1..itemCount, but named for the client's intent. */
  latestSeq: number;
  /** Opaque identity for the current append-only history lineage. It remains
   *  stable across proven appends and rotates whenever the index must rebuild. */
  lineage: string | null;
  /** Highest raw seq inspected for this response. Forward callers advance this
   *  cursor even when every inspected record is suppressed from rendering. */
  throughSeq: number;
  /** True when a forward cursor no longer belongs to this transcript lineage. */
  resetRequired: boolean;
  resetReason?: "history_rewritten" | "cursor_ahead";
  /** Invalidation token derived from the exact file snapshot. Client passes its
   *  known rev as a heartbeat; an unchanged rev means the descriptor identity
   *  and high-resolution timestamps are unchanged. */
  rev: string;
  /** Typed locator miss. Successful window reads omit this field. */
  resolution?: HistoryResolution;
  /** Current transcript id for a successful around-entry lookup after alias resolution. */
  resolvedEntryId?: string;
}

export type HistoryResolution =
  | {
      state: "summarised";
      compaction: { operationId: string; compactionEntryId: string };
    }
  | { state: "gone"; reason?: string }
  | { state: "unindexed"; reason?: string };

export type StoredIndexHeader = {
  sessionId: string;
  rev: string;
  lineage: string | null;
};

export type StoredIndexHeaderPage = {
  headers: StoredIndexHeader[];
  nextCursor?: string;
};

export type ResolvedStoredIndexHeader = {
  sessionId: string;
  rev: string;
  /**
   * Null when the stored header has no lineage yet. Such a header is still a
   * valid source of `rev`, and the catalog used to discard it -- which sent the
   * session down a second revision implementation that could never agree with
   * this one. See #522.
   */
  lineage: string | null;
};

/**
 * The revision of a session whose transcript does not exist.
 *
 * Both session-reader endpoints have to answer for a session with no transcript,
 * and they are compared for equality by the search indexer. When they spelled it
 * differently -- one `"missing"`, the other `missing:<sessionId>` -- every such
 * session re-read its history on every pass, forever, with nothing erroring and
 * nothing upserted (#522). One owner, so the two cannot drift apart again.
 */
export function missingHistoryRev(sessionId: string): string {
  return `missing:${sessionId}`;
}

type StoredIndexHeaderRow = {
  sessionId: string;
  lineage: string | null;
  fileSize: number;
  mtimeMs: number;
  mtimeNs: string | null;
  ctimeNs: string | null;
  birthtimeNs: string | null;
  fileDev: string | null;
  fileIno: string | null;
  prefixDigest: string | null;
};

type CoveredCompaction = { operationId: string; compactionEntryId: string };

// ---------------------------------------------------------------------------
// Scan — mirror of readSessionMessages, with byte offsets
// ---------------------------------------------------------------------------

function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    return v;
  }
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function messageTimestampMs(message: unknown): number | null {
  if (!message || typeof message !== "object") {
    return null;
  }
  const m = message as Record<string, unknown>;
  return toMs(m.timestamp) ?? toMs(m.createdAt) ?? toMs(m.created_at);
}

function messageRole(message: unknown): string | null {
  if (!message || typeof message !== "object") {
    return null;
  }
  const r = (message as Record<string, unknown>).role;
  return typeof r === "string" ? r : null;
}

type ClassifiedLine = {
  kind: OffsetItemKind;
  role: string | null;
  timestampMs: number | null;
  entryId: string | null;
  turnNo: number | null;
  toolCallId?: string;
  toolName?: string;
  toolResultIsError?: boolean;
  assistantUsage?: UsageBuckets;
};

function toTokenCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function readAssistantUsage(
  parsed: Record<string, unknown>,
  message: Record<string, unknown>,
): UsageBuckets | undefined {
  // A coding harness's turn writes what its calls added up to on its last reply row, in a field of its own, since the
  // row's `usage` is one call's (`sessions/harness-turn-usage.ts`); the ledger the footer reads counts the turn.
  const turnUsage = readHarnessTurnUsage(message);
  if (turnUsage) {
    return {
      input: toTokenCount(turnUsage.input),
      output: toTokenCount(turnUsage.output),
      cacheRead: toTokenCount(turnUsage.cacheRead),
      cacheWrite: toTokenCount(turnUsage.cacheWrite),
    };
  }
  const raw =
    message.usage && typeof message.usage === "object" && !Array.isArray(message.usage)
      ? message.usage
      : parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
        ? parsed.usage
        : undefined;
  const usage = normalizeUsage(raw as UsageLike | undefined);
  if (!usage) {
    return undefined;
  }
  return {
    input: toTokenCount(usage.input),
    output: toTokenCount(usage.output),
    cacheRead: toTokenCount(usage.cacheRead),
    cacheWrite: toTokenCount(usage.cacheWrite),
  };
}

function readPlayerOneSessionVersion(text: string): { found: boolean; version: number | null } {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.type !== "session") {
      return { found: false, version: null };
    }
    const raw = parsed.playerOneSessionVersion;
    const version = typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : null;
    return { found: true, version };
  } catch {
    return { found: false, version: null };
  }
}

function normalizePlayerOneSessionVersion(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function emptyUsageLedgerState(epoch = 0): UsageLedgerState {
  return { epoch, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function addTokenCount(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

function advanceUsageLedger(state: UsageLedgerState, info: ClassifiedLine): void {
  if (info.kind === "compaction") {
    state.epoch = addTokenCount(state.epoch, 1);
    state.input = 0;
    state.output = 0;
    state.cacheRead = 0;
    state.cacheWrite = 0;
    return;
  }
  if (info.role !== "assistant" || !info.assistantUsage) {
    return;
  }
  state.input = addTokenCount(state.input, info.assistantUsage.input);
  state.output = addTokenCount(state.output, info.assistantUsage.output);
  state.cacheRead = addTokenCount(state.cacheRead, info.assistantUsage.cacheRead);
  state.cacheWrite = addTokenCount(state.cacheWrite, info.assistantUsage.cacheWrite);
}

function usageLedgerColumns(
  playerOneSessionVersion: number | null,
  info: ClassifiedLine,
  state: UsageLedgerState,
): [number | null, number | null, number | null, number | null, number | null] {
  if (playerOneSessionVersion !== 1 || info.kind !== "message" || info.role !== "assistant") {
    return [null, null, null, null, null];
  }
  return [state.epoch, state.input, state.output, state.cacheRead, state.cacheWrite];
}

/**
 * Classify one JSONL line into its indexed item: kind from the shared seq
 * classifier (sessions/transcript-records.ts -- the one place that decides what occupies a
 * seq slot), plus the role/timestamp this index stores per row. Returns null
 * for non-items. Shared by the full scan and the streaming rebuild so the two
 * can never disagree about what counts as an item.
 */
function classifyLine(text: string): ClassifiedLine | null {
  if (!text.trim()) {
    return null;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const kind = classifyTranscriptSeqEntry(parsed);
  if (kind === null) {
    return null;
  }
  const entryId = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : null;
  if (kind === "message") {
    const projectedMidTurnText = parsed.type === "custom_message" ? readDisplayedMidTurnText(parsed) : null;
    if (projectedMidTurnText) {
      const turnNo = readStampedTurnNo(parsed) ?? null;
      return { kind, role: "user", timestampMs: toMs(parsed.timestamp), entryId, turnNo };
    }
    const message =
      parsed.message && typeof parsed.message === "object" && !Array.isArray(parsed.message)
        ? (parsed.message as Record<string, unknown>)
        : undefined;
    const role = messageRole(message);
    const rawTurnNo = message?.playerOneTurn ?? message?.[LEGACY_TRANSCRIPT_KEYS.turn];
    const turnNo = typeof rawTurnNo === "number" && Number.isSafeInteger(rawTurnNo) && rawTurnNo > 0 ? rawTurnNo : null;
    return {
      kind,
      role,
      timestampMs: toMs(parsed.timestamp) ?? messageTimestampMs(message),
      entryId,
      turnNo,
      ...(role === "toolResult" && message
        ? {
            ...(typeof message.toolCallId === "string" && message.toolCallId.length > 0
              ? { toolCallId: message.toolCallId }
              : {}),
            ...(typeof message.toolName === "string" && message.toolName.length > 0
              ? { toolName: message.toolName }
              : {}),
            ...(typeof message.isError === "boolean" ? { toolResultIsError: message.isError } : {}),
          }
        : {}),
      ...(role === "assistant" && message ? { assistantUsage: readAssistantUsage(parsed, message) } : {}),
    };
  }
  // compaction + model/effort switch markers all render as system items.
  return {
    kind,
    role: "system",
    timestampMs: toMs(parsed.timestamp),
    entryId,
    turnNo: null,
  };
}

/** Write-through: keep the disposable compaction_reports cache current as
 *  compaction lines are parsed, instead of waiting for a later repair pass.
 *  Re-parses the line only for the rare "compaction" kind. Fail-open, no
 *  events -- a missed write here is caught by the next rebuild, append, or
 *  background sweep slice. */
function writeThroughCompactionReportBestEffort(sessionKey: string | undefined, text: string): void {
  if (!sessionKey) {
    return;
  }
  try {
    upsertCompactionReportFromEntry(sessionKey, JSON.parse(text) as unknown);
  } catch {
    // Fail open; the row is re-derived from the offsets index later.
  }
}

interface BigIntStatLike {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  dev: bigint;
  ino: bigint;
}

function toFileSnapshot(stat: BigIntStatLike): FileSnapshot {
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Transcript is too large to index safely");
  }
  return {
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1_000_000,
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    birthtimeNs: stat.birthtimeNs.toString(),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
}

function snapshotFd(fd: number): FileSnapshot {
  return toFileSnapshot(fstatSync(fd, { bigint: true }));
}

function snapshotPath(transcriptPath: string): FileSnapshot {
  return toFileSnapshot(statSync(transcriptPath, { bigint: true }));
}

function snapshotsEqual(a: FileSnapshot, b: FileSnapshot): boolean {
  return (
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function certificateSnapshotsEqual(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return (
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function fileMatchesCertificateSnapshot(file: FileSnapshot, certificate: TranscriptFileSnapshot): boolean {
  return (
    file.size === certificate.size &&
    file.mtimeNs === certificate.mtimeNs &&
    file.ctimeNs === certificate.ctimeNs &&
    file.birthtimeNs === certificate.birthtimeNs &&
    file.dev === certificate.dev &&
    file.ino === certificate.ino
  );
}

function headerCertificateSnapshot(header: IndexHeader): TranscriptFileSnapshot | null {
  if (
    header.mtimeNs === null ||
    header.ctimeNs === null ||
    header.birthtimeNs === null ||
    header.fileDev === null ||
    header.fileIno === null
  ) {
    return null;
  }
  return {
    size: header.fileSize,
    mtimeNs: header.mtimeNs,
    ctimeNs: header.ctimeNs,
    birthtimeNs: header.birthtimeNs,
    dev: header.fileDev,
    ino: header.fileIno,
  };
}

function isValidCertificateSnapshot(
  snapshot: TranscriptFileSnapshot | null | undefined,
): snapshot is TranscriptFileSnapshot {
  return (
    snapshot !== null &&
    snapshot !== undefined &&
    typeof snapshot === "object" &&
    Number.isSafeInteger(snapshot.size) &&
    snapshot.size >= 0 &&
    [snapshot.mtimeNs, snapshot.ctimeNs, snapshot.birthtimeNs, snapshot.dev, snapshot.ino].every(
      (value) => typeof value === "string" && /^\d+$/.test(value),
    )
  );
}

function isStrictAppendCertificate(certificate: SessionTranscriptAppendCertificate): boolean {
  return (
    certificate.kind === "append" &&
    typeof certificate.path === "string" &&
    certificate.path.length > 0 &&
    typeof certificate.epoch === "string" &&
    certificate.epoch.length > 0 &&
    Number.isSafeInteger(certificate.generation) &&
    certificate.generation > 0 &&
    isValidCertificateSnapshot(certificate.from) &&
    isValidCertificateSnapshot(certificate.to) &&
    certificate.byteStart === certificate.from.size &&
    certificate.byteEnd === certificate.to.size &&
    certificate.byteEnd > certificate.byteStart &&
    certificate.from.dev === certificate.to.dev &&
    certificate.from.ino === certificate.to.ino &&
    certificate.from.birthtimeNs === certificate.to.birthtimeNs &&
    /^[a-f0-9]{64}$/.test(certificate.appendSha256) &&
    typeof certificate.entryId === "string" &&
    certificate.entryId.length > 0 &&
    typeof certificate.entryType === "string" &&
    certificate.entryType.length > 0
  );
}

function cloneCertificate(
  certificate: SessionTranscriptAppendCertificate,
  transcriptPath: string,
): SessionTranscriptAppendCertificate {
  return {
    ...certificate,
    path: transcriptPath,
    from: { ...certificate.from },
    to: { ...certificate.to },
  };
}

function certificatesEqual(
  left: SessionTranscriptAppendCertificate,
  right: SessionTranscriptAppendCertificate,
): boolean {
  return (
    left.path === right.path &&
    left.epoch === right.epoch &&
    left.generation === right.generation &&
    certificateSnapshotsEqual(left.from, right.from) &&
    certificateSnapshotsEqual(left.to, right.to) &&
    left.byteStart === right.byteStart &&
    left.byteEnd === right.byteEnd &&
    left.appendSha256 === right.appendSha256 &&
    left.entryId === right.entryId &&
    left.entryType === right.entryType
  );
}

function evictHashStatesForPath(state: MessageOffsetRuntimeCache, transcriptPath: string): void {
  for (const [key, entry] of state.hashStates) {
    if (entry.path === transcriptPath) {
      state.hashStates.delete(key);
    }
  }
}

function clearTrustedPath(state: MessageOffsetRuntimeCache, transcriptPath: string): void {
  state.mutationRings.delete(transcriptPath);
  evictHashStatesForPath(state, transcriptPath);
}

function isValidTruncationDetails(
  mutation: SessionTranscriptMutation,
): mutation is SessionTranscriptMutation & SessionTranscriptTruncationDetails {
  if (mutation.kind !== "invalidate" || mutation.reason !== "truncate") {
    return false;
  }
  const range = mutation.removedRange;
  return Boolean(
    range &&
    (mutation.firstKeptEntryId === null ||
      (typeof mutation.firstKeptEntryId === "string" && mutation.firstKeptEntryId.length > 0)) &&
    typeof range.firstEntryId === "string" &&
    range.firstEntryId.length > 0 &&
    typeof range.lastEntryId === "string" &&
    range.lastEntryId.length > 0 &&
    Number.isSafeInteger(range.fromTs) &&
    Number.isSafeInteger(range.toTs) &&
    range.fromTs <= range.toTs,
  );
}

function recordTruncationRange(
  state: MessageOffsetRuntimeCache,
  transcriptPath: string,
  details: SessionTranscriptTruncationDetails,
): void {
  const ranges = state.truncationRanges.get(transcriptPath) ?? [];
  ranges.push({
    firstKeptEntryId: details.firstKeptEntryId,
    removedRange: { ...details.removedRange },
  });
  if (ranges.length > MAX_TRUNCATION_RANGES_PER_PATH) {
    ranges.splice(0, ranges.length - MAX_TRUNCATION_RANGES_PER_PATH);
  }
  state.truncationRanges.delete(transcriptPath);
  state.truncationRanges.set(transcriptPath, ranges);
  while (state.truncationRanges.size > MAX_MUTATION_PATHS) {
    const oldestPath = state.truncationRanges.keys().next().value;
    if (oldestPath === undefined) {
      break;
    }
    state.truncationRanges.delete(oldestPath);
  }
}

export function findRecordedTranscriptTruncation(params: {
  transcriptPath: string;
  entryId: string;
  timestampMs?: number;
}): SessionTranscriptTruncationDetails | null {
  const ranges = runtimeCache().truncationRanges.get(resolvePath(params.transcriptPath));
  if (!ranges) {
    return null;
  }
  for (let index = ranges.length - 1; index >= 0; index -= 1) {
    const details = ranges[index];
    if (!details) {
      continue;
    }
    const range = details.removedRange;
    const boundaryMatch = params.entryId === range.firstEntryId || params.entryId === range.lastEntryId;
    const timestampMatch =
      Number.isSafeInteger(params.timestampMs) &&
      params.timestampMs! >= range.fromTs &&
      params.timestampMs! <= range.toTs;
    if (boundaryMatch || timestampMatch) {
      return {
        firstKeptEntryId: details.firstKeptEntryId,
        removedRange: { ...range },
      };
    }
  }
  return null;
}

function applyEntryRemapBestEffort(transcriptPath: string, mutation: SessionTranscriptEntryRemap): void {
  const remaps = mutation.remaps.filter(
    (remap) =>
      typeof remap.oldEntryId === "string" &&
      remap.oldEntryId.length > 0 &&
      typeof remap.newEntryId === "string" &&
      remap.newEntryId.length > 0 &&
      remap.oldEntryId !== remap.newEntryId,
  );
  if (remaps.length === 0) {
    return;
  }

  try {
    const db = getPlayerOneDb();
    const sessions = db
      .prepare(`SELECT sessionId FROM chat_history_index WHERE transcriptPath = ?`)
      .all(transcriptPath) as Array<{ sessionId: string }>;
    const sessionIds = new Set(sessions.map((row) => row.sessionId));
    const activeBuilds = runtimeCache().activeAsyncBuildTokens;
    if (activeBuilds) {
      for (const [sessionId, active] of activeBuilds) {
        if (active.transcriptPath === transcriptPath) {
          sessionIds.add(sessionId);
        }
      }
    }
    if (sessionIds.size === 0) {
      return;
    }
    inTransaction(() => {
      const findTimestamp = db.prepare(
        `SELECT timestampMs FROM chat_history_offsets
          WHERE sessionId = ? AND entryId = ? ORDER BY seq DESC LIMIT 1`,
      );
      const updateOffset = db.prepare(
        `UPDATE chat_history_offsets SET entryId = ?
          WHERE sessionId = ? AND entryId = ?`,
      );
      const upsertAlias = db.prepare(
        `INSERT INTO entry_aliases (sessionId, oldEntryId, newEntryId, ts)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(sessionId, oldEntryId) DO UPDATE SET
           newEntryId = excluded.newEntryId,
           ts = COALESCE(entry_aliases.ts, excluded.ts)`,
      );
      for (const sessionId of sessionIds) {
        for (const remap of remaps) {
          const timestamp = findTimestamp.get(sessionId, remap.oldEntryId) as
            | { timestampMs: number | null }
            | undefined;
          updateOffset.run(remap.newEntryId, sessionId, remap.oldEntryId);
          upsertAlias.run(sessionId, remap.oldEntryId, remap.newEntryId, timestamp?.timestampMs ?? null);
        }
      }
    });
  } catch {
    // Aliases accelerate honest resolution. Snapshot validation remains authoritative.
  }
}

function getInvalidationGeneration(state: MessageOffsetRuntimeCache, normalizedPath: string): number {
  return state.invalidationGenerationByPath?.get(normalizedPath) ?? 0;
}

function bumpInvalidationGeneration(state: MessageOffsetRuntimeCache, normalizedPath: string): void {
  state.invalidationGenerationByPath ??= new Map();
  const next = (state.invalidationGenerationByPath.get(normalizedPath) ?? 0) + 1;
  state.invalidationGenerationByPath.delete(normalizedPath);
  state.invalidationGenerationByPath.set(normalizedPath, next);
  const maxEntries = MAX_MUTATION_PATHS * 4;
  while (state.invalidationGenerationByPath.size > maxEntries) {
    const oldest = state.invalidationGenerationByPath.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    state.invalidationGenerationByPath.delete(oldest);
  }
}

function cancelAsyncBuildForSession(sessionId: string): void {
  runtimeCache().activeAsyncBuildTokens?.delete(sessionId);
}

function cancelAsyncBuildsForSessions(sessionIds: Iterable<string>): void {
  const active = runtimeCache().activeAsyncBuildTokens;
  if (!active || active.size === 0) {
    return;
  }
  for (const sessionId of sessionIds) {
    active.delete(sessionId);
  }
}

function clearAllAsyncBuildTokens(): void {
  runtimeCache().activeAsyncBuildTokens?.clear();
}

function invalidatePersistedIndexesForPath(transcriptPath: string): boolean {
  try {
    const db = getPlayerOneDb();
    const rows = db
      .prepare(
        `SELECT hi.sessionId, si.sessionKey
           FROM chat_history_index hi
           LEFT JOIN session_index si
             ON si.sessionId = hi.sessionId AND si.deletedAt IS NULL
          WHERE hi.transcriptPath = ?`,
      )
      .all(transcriptPath) as Array<{ sessionId: string; sessionKey: string | null }>;
    const sessionIds = [...new Set(rows.map((row) => row.sessionId))];
    if (sessionIds.length === 0) {
      return true;
    }
    cancelAsyncBuildsForSessions(sessionIds);
    inTransaction(() => {
      const deleteOffsets = db.prepare(`DELETE FROM chat_history_offsets WHERE sessionId = ?`);
      const deleteHeader = db.prepare(`DELETE FROM chat_history_index WHERE sessionId = ?`);
      for (const sessionId of sessionIds) {
        deleteOffsets.run(sessionId);
        deleteHeader.run(sessionId);
      }
    });
    for (const sessionKey of new Set(rows.flatMap((row) => (row.sessionKey ? [row.sessionKey] : [])))) {
      markLocatorStaleBestEffort(sessionKey);
    }
    return true;
  } catch {
    return false;
  }
}

function markPathInvalidated(state: MessageOffsetRuntimeCache, transcriptPath: string): void {
  bumpInvalidationGeneration(state, transcriptPath);
  clearTrustedPath(state, transcriptPath);
  if (invalidatePersistedIndexesForPath(transcriptPath)) {
    state.invalidatedPaths.delete(transcriptPath);
    return;
  }

  // A transient DB failure cannot be allowed to turn the exact-snapshot check
  // back into authority. Keep a runtime rebuild marker. If failures accumulate,
  // an all-index drop is the bounded fail-safe; a failed all-drop retains every
  // marker rather than sacrificing correctness for the memory cap.
  state.invalidatedPaths.delete(transcriptPath);
  state.invalidatedPaths.set(transcriptPath, true);
  if (state.invalidatedPaths.size <= MAX_MUTATION_PATHS) {
    return;
  }
  try {
    clearAllAsyncBuildTokens();
    inTransaction(() => {
      const db = getPlayerOneDb();
      db.prepare(`DELETE FROM chat_history_offsets`).run();
      db.prepare(`DELETE FROM chat_history_index`).run();
    });
    state.invalidatedPaths.clear();
    state.mutationRings.clear();
    state.hashStates.clear();
  } catch {
    // Retain the markers and retry persistence on later invalidations.
  }
}

function observeMutationEpoch(state: MessageOffsetRuntimeCache, epoch: string): void {
  if (state.epoch === undefined) {
    state.epoch = epoch;
    return;
  }
  if (state.epoch === epoch) {
    return;
  }
  // The runtime creates a fresh epoch at process start. Cached prefix states and
  // certificates never bridge that trust boundary; the next growth therefore
  // runs the persisted `sample-v1` prefix check (or legacy 64-hex proof once)
  // before it can seed a new state.
  state.epoch = epoch;
  state.mutationRings.clear();
  state.hashStates.clear();
  state.truncationRanges.clear();
}

function trimMutationPaths(state: MessageOffsetRuntimeCache): void {
  while (state.mutationRings.size > MAX_MUTATION_PATHS) {
    const oldestPath = state.mutationRings.keys().next().value;
    if (oldestPath === undefined) {
      return;
    }
    state.mutationRings.delete(oldestPath);
    evictHashStatesForPath(state, oldestPath);
  }
}

/**
 * Record the runtime's trusted mutation stream. This is only an optimisation:
 * malformed, missing, duplicated, restarted, invalidated, or discontinuous
 * streams discard their trust state and fall back to the persisted `sample-v1`
 * prefix check (or legacy 64-hex full SHA-256 proof once on older rows).
 */
export function recordSessionTranscriptMutation(mutation: SessionTranscriptMutation): void {
  if (
    !mutation ||
    typeof mutation.path !== "string" ||
    mutation.path.length === 0 ||
    typeof mutation.epoch !== "string" ||
    mutation.epoch.length === 0
  ) {
    return;
  }

  const transcriptPath = resolvePath(mutation.path);
  const state = runtimeCache();
  observeMutationEpoch(state, mutation.epoch);

  if (mutation.kind === "invalidate") {
    if (mutation.reason === "unseeded_append") {
      // An unseeded tail append only added bytes at EOF without a sequence
      // certificate (e.g. a system notice written after a restart before any
      // run seeded the tracker). Drop in-memory trust so `ensureFresh` checks
      // the persisted `sample-v1` prefix fingerprint (or legacy 64-hex prefix
      // once) and extends incrementally (falling back to `buildFull` on any
      // mismatch), rather than wiping the persisted SQLite index and marking
      // the locator stale.
      clearTrustedPath(state, transcriptPath);
      return;
    }
    if (isValidTruncationDetails(mutation)) {
      recordTruncationRange(state, transcriptPath, mutation);
    } else if (mutation.reason !== "truncate") {
      state.truncationRanges.delete(transcriptPath);
    }
    markPathInvalidated(state, transcriptPath);
    return;
  }
  if (mutation.kind === "entry_remap") {
    clearTrustedPath(state, transcriptPath);
    applyEntryRemapBestEffort(transcriptPath, mutation);
    return;
  }
  if (mutation.kind !== "append") {
    clearTrustedPath(state, transcriptPath);
    return;
  }
  if (!isStrictAppendCertificate(mutation)) {
    clearTrustedPath(state, transcriptPath);
    return;
  }

  const certificate = cloneCertificate(mutation, transcriptPath);
  const ring = state.mutationRings.get(transcriptPath);
  if (!ring) {
    state.mutationRings.set(transcriptPath, {
      epoch: certificate.epoch,
      certificates: [certificate],
    });
    trimMutationPaths(state);
    return;
  }

  const last = ring.certificates.at(-1);
  if (last && certificate.generation === last.generation && certificatesEqual(last, certificate)) {
    // Exact duplicate delivery is harmless and must not create a gap.
    state.mutationRings.delete(transcriptPath);
    state.mutationRings.set(transcriptPath, ring);
    return;
  }

  if (
    ring.epoch !== certificate.epoch ||
    !last ||
    certificate.generation !== last.generation + 1 ||
    !certificateSnapshotsEqual(last.to, certificate.from)
  ) {
    // A gap/conflict means the stored Hash state cannot certify continuity.
    // Keep the newest certificate as a possible successor to the full proof
    // performed on the next read, but discard every old trust anchor now.
    clearTrustedPath(state, transcriptPath);
    state.mutationRings.set(transcriptPath, {
      epoch: certificate.epoch,
      certificates: [certificate],
    });
    trimMutationPaths(state);
    return;
  }

  ring.certificates.push(certificate);
  if (ring.certificates.length > MAX_CERTIFICATES_PER_PATH) {
    ring.certificates.splice(0, ring.certificates.length - MAX_CERTIFICATES_PER_PATH);
  }
  state.mutationRings.delete(transcriptPath);
  state.mutationRings.set(transcriptPath, ring);
  trimMutationPaths(state);
}

/** Narrow diagnostics used by adversarial unit tests; no transcript content or
 *  paths leave this module. */
export function getMessageOffsetIndexCacheStatsForTests(): {
  mutationPaths: number;
  certificates: number;
  hashStates: number;
  certifiedAppendHits: number;
  fallbackPrefixBytesHashed: number;
} {
  const state = runtimeCache();
  let certificates = 0;
  for (const ring of state.mutationRings.values()) {
    certificates += ring.certificates.length;
  }
  return {
    mutationPaths: state.mutationRings.size,
    certificates,
    hashStates: state.hashStates.size,
    certifiedAppendHits: state.certifiedAppendHits,
    fallbackPrefixBytesHashed: state.fallbackPrefixBytesHashed,
  };
}

function snapshotFields(
  snapshot: FileSnapshot,
): Pick<IndexHeader, "fileSize" | "mtimeMs" | "mtimeNs" | "ctimeNs" | "birthtimeNs" | "fileDev" | "fileIno"> {
  return {
    fileSize: snapshot.size,
    mtimeMs: snapshot.mtimeMs,
    mtimeNs: snapshot.mtimeNs,
    ctimeNs: snapshot.ctimeNs,
    birthtimeNs: snapshot.birthtimeNs,
    fileDev: snapshot.dev,
    fileIno: snapshot.ino,
  };
}

function headerHasSnapshotIdentity(header: IndexHeader): boolean {
  return (
    header.lineage !== null &&
    header.prefixDigest !== null &&
    header.mtimeNs !== null &&
    header.ctimeNs !== null &&
    header.birthtimeNs !== null &&
    header.fileDev !== null &&
    header.fileIno !== null
  );
}

function headerHasStableIdentity(header: IndexHeader): boolean {
  return header.schemaVersion === SCHEMA_VERSION && headerHasSnapshotIdentity(header);
}

function headerSnapshotMatches(header: IndexHeader, snapshot: FileSnapshot): boolean {
  return (
    headerHasSnapshotIdentity(header) &&
    header.fileSize === snapshot.size &&
    header.mtimeNs === snapshot.mtimeNs &&
    header.ctimeNs === snapshot.ctimeNs &&
    header.birthtimeNs === snapshot.birthtimeNs &&
    header.fileDev === snapshot.dev &&
    header.fileIno === snapshot.ino
  );
}

function headerMatchesSnapshot(header: IndexHeader, snapshot: FileSnapshot): boolean {
  return header.schemaVersion === SCHEMA_VERSION && headerSnapshotMatches(header, snapshot);
}

function hashStateKey(header: IndexHeader): string | null {
  const snapshot = headerCertificateSnapshot(header);
  if (!snapshot || header.lineage === null || header.prefixDigest === null) {
    return null;
  }
  return JSON.stringify([
    header.sessionId,
    resolvePath(header.transcriptPath),
    header.lineage,
    header.prefixDigest,
    snapshot.size,
    snapshot.mtimeNs,
    snapshot.ctimeNs,
    snapshot.birthtimeNs,
    snapshot.dev,
    snapshot.ino,
  ]);
}

function rememberHashState(header: IndexHeader, tracker: SampleWindowTracker): void {
  if (parseSampleV1PrefixDigest(header.prefixDigest) === null) {
    return;
  }
  const key = hashStateKey(header);
  if (key === null) {
    return;
  }
  const state = runtimeCache();
  const transcriptPath = resolvePath(header.transcriptPath);
  for (const [existingKey, entry] of state.hashStates) {
    if (existingKey !== key && entry.sessionId === header.sessionId) {
      state.hashStates.delete(existingKey);
    }
  }
  state.hashStates.delete(key);
  state.hashStates.set(key, {
    key,
    sessionId: header.sessionId,
    path: transcriptPath,
    state: tracker.copy(),
  });
  while (state.hashStates.size > MAX_HASH_STATES) {
    const oldestKey = state.hashStates.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    state.hashStates.delete(oldestKey);
  }
}

function cachedHashState(header: IndexHeader): SampleWindowTracker | null {
  const key = hashStateKey(header);
  if (key === null) {
    return null;
  }
  const state = runtimeCache();
  const entry = state.hashStates.get(key);
  if (!entry) {
    return null;
  }
  const tracker = entry.state.copy();
  if (tracker.digest() !== header.prefixDigest) {
    state.hashStates.delete(key);
    return null;
  }
  state.hashStates.delete(key);
  state.hashStates.set(key, entry);
  return tracker;
}

function certifiedAppendChain(
  header: IndexHeader,
  snapshot: FileSnapshot,
): SessionTranscriptAppendCertificate[] | null {
  const anchor = headerCertificateSnapshot(header);
  if (!anchor) {
    return null;
  }
  const transcriptPath = resolvePath(header.transcriptPath);
  const state = runtimeCache();
  const ring = state.mutationRings.get(transcriptPath);
  if (!ring || ring.epoch !== state.epoch) {
    return null;
  }

  const start = ring.certificates.findIndex((certificate) => certificateSnapshotsEqual(certificate.from, anchor));
  if (start < 0) {
    return null;
  }

  const chain: SessionTranscriptAppendCertificate[] = [];
  let expected = anchor;
  let previousGeneration: number | null = null;
  for (let index = start; index < ring.certificates.length; index += 1) {
    const certificate = ring.certificates[index];
    if (
      !isStrictAppendCertificate(certificate) ||
      certificate.path !== transcriptPath ||
      certificate.epoch !== ring.epoch ||
      (previousGeneration !== null && certificate.generation !== previousGeneration + 1) ||
      !certificateSnapshotsEqual(certificate.from, expected)
    ) {
      return null;
    }
    chain.push(certificate);
    expected = certificate.to;
    previousGeneration = certificate.generation;
    if (fileMatchesCertificateSnapshot(snapshot, expected)) {
      return chain;
    }
    if (expected.size >= snapshot.size) {
      return null;
    }
  }
  return null;
}

function tryCertifiedGrowthHash(
  header: IndexHeader,
  fd: number,
  snapshot: FileSnapshot,
  chunk: Buffer,
): SampleWindowTracker | null {
  const cumulativeState = cachedHashState(header);
  if (!cumulativeState) {
    return null;
  }
  const chain = certifiedAppendChain(header, snapshot);
  if (!chain) {
    return null;
  }

  for (const certificate of chain) {
    const appendHash = createHash(DIGEST_ALGORITHM);
    let position = certificate.byteStart;
    while (position < certificate.byteEnd) {
      const length = Math.min(chunk.length, certificate.byteEnd - position);
      readExact(fd, chunk, 0, length, position);
      const slice = chunk.subarray(0, length);
      appendHash.update(slice);
      cumulativeState.update(slice);
      position += length;
    }
    if (appendHash.digest("hex") !== certificate.appendSha256) {
      clearTrustedPath(runtimeCache(), resolvePath(header.transcriptPath));
      return null;
    }
  }

  return cumulativeState;
}

function assertStableSnapshot(fd: number, transcriptPath: string, expected: FileSnapshot): void {
  let fdSnapshot: FileSnapshot;
  let pathSnapshot: FileSnapshot;
  try {
    fdSnapshot = snapshotFd(fd);
    pathSnapshot = snapshotPath(transcriptPath);
  } catch {
    throw new TranscriptChangedError();
  }
  if (!snapshotsEqual(fdSnapshot, expected) || !snapshotsEqual(pathSnapshot, expected)) {
    throw new TranscriptChangedError();
  }
}

function readExact(fd: number, out: Buffer, outOffset: number, length: number, position: number): void {
  let consumed = 0;
  while (consumed < length) {
    const bytesRead = readSync(fd, out, outOffset + consumed, length - consumed, position + consumed);
    if (bytesRead <= 0) {
      throw new TranscriptChangedError("Transcript ended during a stable read");
    }
    consumed += bytesRead;
  }
}

function isRetryableSnapshotError(error: unknown): boolean {
  if (error instanceof TranscriptChangedError) {
    return true;
  }
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ESTALE";
}

function withStableFile<T>(transcriptPath: string, read: (fd: number, snapshot: FileSnapshot) => T): T {
  let lastError: unknown;
  for (let attempt = 0; attempt < SNAPSHOT_RETRIES; attempt += 1) {
    let fd: number | null = null;
    try {
      fd = openTranscriptSync(transcriptPath);
      const snapshot = snapshotFd(fd);
      const result = read(fd, snapshot);
      assertStableSnapshot(fd, transcriptPath, snapshot);
      return result;
    } catch (error) {
      if (!isRetryableSnapshotError(error)) {
        throw error;
      }
      lastError = error;
    } finally {
      if (fd !== null) {
        closeSync(fd);
      }
    }
  }
  throw lastError instanceof TranscriptChangedError
    ? lastError
    : new TranscriptChangedError("Transcript did not remain stable after repeated reads");
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function snapshotHandleAsync(handle: FileHandle): Promise<FileSnapshot> {
  return toFileSnapshot(await handle.stat({ bigint: true }));
}

async function readExactAsync(
  handle: FileHandle,
  out: Buffer,
  outOffset: number,
  length: number,
  position: number,
): Promise<void> {
  let consumed = 0;
  while (consumed < length) {
    const { bytesRead } = await handle.read(out, outOffset + consumed, length - consumed, position + consumed);
    if (bytesRead <= 0) {
      throw new TranscriptChangedError("Transcript ended during a stable read");
    }
    consumed += bytesRead;
  }
}

async function tryCertifiedGrowthHashAsync(
  header: IndexHeader,
  handle: FileHandle,
  snapshot: FileSnapshot,
  chunk: Buffer,
): Promise<SampleWindowTracker | null> {
  const cumulativeState = cachedHashState(header);
  if (!cumulativeState) {
    return null;
  }
  const chain = certifiedAppendChain(header, snapshot);
  if (!chain) {
    return null;
  }

  let syncAccumMs = 0;
  for (const certificate of chain) {
    const appendHash = createHash(DIGEST_ALGORITHM);
    let position = certificate.byteStart;
    while (position < certificate.byteEnd) {
      const length = Math.min(chunk.length, certificate.byteEnd - position);
      await readExactAsync(handle, chunk, 0, length, position);
      const workStart = performance.now();
      const slice = chunk.subarray(0, length);
      appendHash.update(slice);
      cumulativeState.update(slice);
      position += length;
      syncAccumMs += performance.now() - workStart;
      if (syncAccumMs >= ASYNC_INDEX_SLICE_BUDGET_MS) {
        recordLoopHolder("chat-history-index:append-extend:certified-slice", Math.round(syncAccumMs));
        await yieldToEventLoop();
        syncAccumMs = 0;
      }
    }
    if (appendHash.digest("hex") !== certificate.appendSha256) {
      if (syncAccumMs > 0) {
        recordLoopHolder("chat-history-index:append-extend:certified-slice", Math.round(syncAccumMs));
      }
      clearTrustedPath(runtimeCache(), resolvePath(header.transcriptPath));
      return null;
    }
  }
  if (syncAccumMs > 0) {
    recordLoopHolder("chat-history-index:append-extend:certified-slice", Math.round(syncAccumMs));
  }

  return cumulativeState;
}

function getLastIndexedLineRange(sessionId: string, itemCount: number): { byteStart: number; byteLen: number } | null {
  const row = getPlayerOneDb()
    .prepare(`SELECT byteStart, byteLen FROM chat_history_offsets WHERE sessionId = ? AND seq = ?`)
    .get(sessionId, itemCount) as { byteStart?: unknown; byteLen?: unknown } | undefined;
  if (!row || typeof row.byteStart !== "number" || typeof row.byteLen !== "number") {
    return null;
  }
  if (
    !Number.isSafeInteger(row.byteStart) ||
    !Number.isSafeInteger(row.byteLen) ||
    row.byteStart < 0 ||
    row.byteLen < 0
  ) {
    return null;
  }
  return { byteStart: row.byteStart, byteLen: row.byteLen };
}

function verifySampleV1PrefixSync(
  header: IndexHeader,
  fd: number,
  snapshot: FileSnapshot,
  expected: ParsedSampleV1PrefixDigest,
): SampleWindowTracker | null {
  if (
    header.fileDev !== snapshot.dev ||
    header.fileIno !== snapshot.ino ||
    header.birthtimeNs !== snapshot.birthtimeNs
  ) {
    return null;
  }

  const sampleBytes = Math.min(PREFIX_SAMPLE_BYTES, header.fileSize);
  let head: Buffer;
  let tail: Buffer;
  if (sampleBytes === 0) {
    head = Buffer.alloc(0);
    tail = head;
  } else {
    head = Buffer.allocUnsafe(sampleBytes);
    readExact(fd, head, 0, sampleBytes, 0);
    runtimeCache().fallbackPrefixBytesHashed += sampleBytes;
    if (sampleBytes === header.fileSize) {
      tail = head;
    } else {
      tail = Buffer.allocUnsafe(sampleBytes);
      readExact(fd, tail, 0, sampleBytes, header.fileSize - sampleBytes);
      runtimeCache().fallbackPrefixBytesHashed += sampleBytes;
    }
    if (tail[tail.length - 1] !== NL) {
      return null;
    }
  }

  const headSha256 = createHash(DIGEST_ALGORITHM).update(head).digest("hex");
  if (headSha256 !== expected.headSha256) {
    return null;
  }
  const tailSha256 = tail === head ? headSha256 : createHash(DIGEST_ALGORITHM).update(tail).digest("hex");
  if (tailSha256 !== expected.tailSha256) {
    return null;
  }

  if (header.itemCount === 0) {
    if (header.tailChecksum !== null) {
      return null;
    }
  } else {
    if (header.tailChecksum === null) {
      return null;
    }
    const lastRange = getLastIndexedLineRange(header.sessionId, header.itemCount);
    if (!lastRange || lastRange.byteStart + lastRange.byteLen > header.fileSize) {
      return null;
    }
    const tailStart = header.fileSize - sampleBytes;
    let lastLineBytes: Buffer;
    if (lastRange.byteLen === 0) {
      lastLineBytes = Buffer.alloc(0);
    } else if (lastRange.byteStart >= tailStart) {
      const localStart = lastRange.byteStart - tailStart;
      lastLineBytes = tail.subarray(localStart, localStart + lastRange.byteLen);
    } else {
      lastLineBytes = Buffer.allocUnsafe(lastRange.byteLen);
      readExact(fd, lastLineBytes, 0, lastRange.byteLen, lastRange.byteStart);
      runtimeCache().fallbackPrefixBytesHashed += lastRange.byteLen;
    }
    if (createHash("sha1").update(lastLineBytes).digest("hex") !== header.tailChecksum) {
      return null;
    }
  }

  return SampleWindowTracker.fromBoundarySamples(head, tail);
}

async function verifySampleV1PrefixAsync(
  header: IndexHeader,
  handle: FileHandle,
  snapshot: FileSnapshot,
  expected: ParsedSampleV1PrefixDigest,
): Promise<SampleWindowTracker | null> {
  if (
    header.fileDev !== snapshot.dev ||
    header.fileIno !== snapshot.ino ||
    header.birthtimeNs !== snapshot.birthtimeNs
  ) {
    return null;
  }

  const sampleBytes = Math.min(PREFIX_SAMPLE_BYTES, header.fileSize);
  let head: Buffer;
  let tail: Buffer;
  if (sampleBytes === 0) {
    head = Buffer.alloc(0);
    tail = head;
  } else {
    head = Buffer.allocUnsafe(sampleBytes);
    await readExactAsync(handle, head, 0, sampleBytes, 0);
    runtimeCache().fallbackPrefixBytesHashed += sampleBytes;
    if (sampleBytes === header.fileSize) {
      tail = head;
    } else {
      tail = Buffer.allocUnsafe(sampleBytes);
      await readExactAsync(handle, tail, 0, sampleBytes, header.fileSize - sampleBytes);
      runtimeCache().fallbackPrefixBytesHashed += sampleBytes;
    }
    if (tail[tail.length - 1] !== NL) {
      return null;
    }
  }

  const hashStart = performance.now();
  const headSha256 = createHash(DIGEST_ALGORITHM).update(head).digest("hex");
  if (headSha256 !== expected.headSha256) {
    recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(performance.now() - hashStart));
    return null;
  }
  const tailSha256 = tail === head ? headSha256 : createHash(DIGEST_ALGORITHM).update(tail).digest("hex");
  if (tailSha256 !== expected.tailSha256) {
    recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(performance.now() - hashStart));
    return null;
  }
  let syncAccumMs = performance.now() - hashStart;

  if (header.itemCount === 0) {
    if (header.tailChecksum !== null) {
      recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(syncAccumMs));
      return null;
    }
  } else {
    if (header.tailChecksum === null) {
      recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(syncAccumMs));
      return null;
    }
    const dbStart = performance.now();
    const lastRange = getLastIndexedLineRange(header.sessionId, header.itemCount);
    syncAccumMs += performance.now() - dbStart;
    if (!lastRange || lastRange.byteStart + lastRange.byteLen > header.fileSize) {
      recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(syncAccumMs));
      return null;
    }
    const tailStart = header.fileSize - sampleBytes;
    let lastLineBytes: Buffer;
    if (lastRange.byteLen === 0) {
      lastLineBytes = Buffer.alloc(0);
    } else if (lastRange.byteStart >= tailStart) {
      const localStart = lastRange.byteStart - tailStart;
      lastLineBytes = tail.subarray(localStart, localStart + lastRange.byteLen);
    } else {
      lastLineBytes = Buffer.allocUnsafe(lastRange.byteLen);
      await readExactAsync(handle, lastLineBytes, 0, lastRange.byteLen, lastRange.byteStart);
      runtimeCache().fallbackPrefixBytesHashed += lastRange.byteLen;
    }
    const checksumStart = performance.now();
    const checksumMatches = createHash("sha1").update(lastLineBytes).digest("hex") === header.tailChecksum;
    syncAccumMs += performance.now() - checksumStart;
    if (!checksumMatches) {
      recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(syncAccumMs));
      return null;
    }
  }

  recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(syncAccumMs));
  return SampleWindowTracker.fromBoundarySamples(head, tail);
}

async function withStableFileAsync<T>(
  transcriptPath: string,
  read: (handle: FileHandle, snapshot: FileSnapshot) => Promise<{ value: T; snapshot: FileSnapshot }>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < SNAPSHOT_RETRIES; attempt += 1) {
    let handle: FileHandle | null = null;
    try {
      handle = await openTranscript(transcriptPath);
      const snapshot = await snapshotHandleAsync(handle);
      const { value, snapshot: finalSnapshot } = await read(handle, snapshot);
      assertStableSnapshot(handle.fd, transcriptPath, finalSnapshot);
      return value;
    } catch (error) {
      if (!isRetryableSnapshotError(error)) {
        throw error;
      }
      lastError = error;
    } finally {
      if (handle !== null) {
        try {
          await handle.close();
        } catch {
          // Descriptor close failure must not mask the primary read outcome.
        }
      }
    }
  }
  throw lastError instanceof TranscriptChangedError
    ? lastError
    : new TranscriptChangedError("Transcript did not remain stable after repeated reads");
}

// ---------------------------------------------------------------------------
// Header persistence
// ---------------------------------------------------------------------------

function getHeader(sessionId: string): IndexHeader | null {
  const row = getPlayerOneDb()
    .prepare(
      `SELECT sessionId, transcriptPath, schemaVersion, lineage, fileSize, mtimeMs,
              mtimeNs, ctimeNs, birthtimeNs, fileDev, fileIno, prefixDigest,
              tailChecksum, itemCount, playerOneSessionVersion, usageEpoch, usageInput,
              usageOutput, usageCacheRead, usageCacheWrite
         FROM chat_history_index WHERE sessionId = ?`,
    )
    .get(sessionId) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    sessionId: row.sessionId as string,
    transcriptPath: row.transcriptPath as string,
    schemaVersion: Number(row.schemaVersion),
    lineage: typeof row.lineage === "string" && row.lineage ? row.lineage : null,
    fileSize: Number(row.fileSize),
    mtimeMs: Number(row.mtimeMs),
    mtimeNs: typeof row.mtimeNs === "string" ? row.mtimeNs : null,
    ctimeNs: typeof row.ctimeNs === "string" ? row.ctimeNs : null,
    birthtimeNs: typeof row.birthtimeNs === "string" ? row.birthtimeNs : null,
    fileDev: typeof row.fileDev === "string" ? row.fileDev : null,
    fileIno: typeof row.fileIno === "string" ? row.fileIno : null,
    prefixDigest: typeof row.prefixDigest === "string" && row.prefixDigest ? row.prefixDigest : null,
    tailChecksum: (row.tailChecksum as string) ?? null,
    itemCount: Number(row.itemCount),
    playerOneSessionVersion:
      typeof row.playerOneSessionVersion === "number" &&
      Number.isSafeInteger(row.playerOneSessionVersion) &&
      row.playerOneSessionVersion > 0
        ? row.playerOneSessionVersion
        : null,
    usageEpoch: toTokenCount(Number(row.usageEpoch)),
    usageInput: toTokenCount(Number(row.usageInput)),
    usageOutput: toTokenCount(Number(row.usageOutput)),
    usageCacheRead: toTokenCount(Number(row.usageCacheRead)),
    usageCacheWrite: toTokenCount(Number(row.usageCacheWrite)),
  };
}

function historyRev(
  header: Pick<
    IndexHeader,
    "fileSize" | "mtimeMs" | "mtimeNs" | "ctimeNs" | "birthtimeNs" | "fileDev" | "fileIno" | "prefixDigest"
  >,
): string {
  return [
    header.fileSize,
    header.mtimeNs ?? header.mtimeMs,
    header.ctimeNs ?? "",
    header.birthtimeNs ?? "",
    header.fileDev ?? "",
    header.fileIno ?? "",
    header.prefixDigest ?? "",
  ].join(":");
}

/** Page stored headers only. This never stats transcripts or calls ensureFresh. */
export function listIndexHeaders(cursor: string | undefined, limit: number): StoredIndexHeaderPage {
  const requestedLimit = Number.isFinite(limit) ? Math.floor(limit) : 1;
  const boundedLimit = Math.min(MAX_INDEX_HEADER_PAGE_LIMIT, Math.max(1, requestedLimit));
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT sessionId, lineage, fileSize, mtimeMs, mtimeNs, ctimeNs,
              birthtimeNs, fileDev, fileIno, prefixDigest
         FROM chat_history_index
        WHERE sessionId > ?
        ORDER BY sessionId ASC
        LIMIT ?`,
    )
    .all(...sqlParams(cursor ?? "", boundedLimit + 1)) as StoredIndexHeaderRow[];
  const hasMore = rows.length > boundedLimit;
  const pageRows = hasMore ? rows.slice(0, boundedLimit) : rows;
  return {
    headers: pageRows.map((row) => ({
      sessionId: row.sessionId,
      lineage: row.lineage,
      rev: historyRev(row),
    })),
    ...(hasMore && pageRows.length > 0 ? { nextCursor: pageRows[pageRows.length - 1].sessionId } : {}),
  };
}

/** Resolve stored headers for one catalog page without touching transcripts. */
export function getIndexHeadersBySessionIds(sessionIds: readonly string[]): ResolvedStoredIndexHeader[] {
  const deduplicated: string[] = [];
  const seen = new Set<string>();
  for (const value of sessionIds) {
    const sessionId = value.trim();
    if (!sessionId || seen.has(sessionId)) {
      continue;
    }
    seen.add(sessionId);
    deduplicated.push(sessionId);
    if (deduplicated.length >= MAX_INDEX_HEADER_ID_LOOKUP) {
      break;
    }
  }
  if (deduplicated.length === 0) {
    return [];
  }

  const found = new Map<string, ResolvedStoredIndexHeader>();
  const db = getPlayerOneDb();
  for (let offset = 0; offset < deduplicated.length; offset += INDEX_HEADER_ID_QUERY_CHUNK) {
    const chunk = deduplicated.slice(offset, offset + INDEX_HEADER_ID_QUERY_CHUNK);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT sessionId, lineage, fileSize, mtimeMs, mtimeNs, ctimeNs,
                birthtimeNs, fileDev, fileIno, prefixDigest
           FROM chat_history_index
          WHERE sessionId IN (${placeholders})`,
      )
      .all(...sqlParams(...chunk)) as StoredIndexHeaderRow[];
    for (const row of rows) {
      // A null lineage used to disqualify the whole header. It never disqualified
      // the revision: dropping the header sent the caller to a SECOND revision
      // implementation whose value could not agree with this one, so those
      // sessions never matched and re-read forever (#522). Lineage is reported
      // as null; the revision still comes from the one owner.
      found.set(row.sessionId, {
        sessionId: row.sessionId,
        rev: historyRev(row),
        lineage: row.lineage ?? null,
      });
    }
  }

  return deduplicated.flatMap((sessionId) => {
    const header = found.get(sessionId);
    return header ? [header] : [];
  });
}

function writeHeader(h: IndexHeader): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO chat_history_index
         (sessionId, transcriptPath, schemaVersion, lineage, fileSize, mtimeMs,
          mtimeNs, ctimeNs, birthtimeNs, fileDev, fileIno, prefixDigest,
          tailChecksum, itemCount, playerOneSessionVersion, usageEpoch, usageInput,
          usageOutput, usageCacheRead, usageCacheWrite, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sessionId) DO UPDATE SET
         transcriptPath = excluded.transcriptPath,
         schemaVersion  = excluded.schemaVersion,
         lineage        = excluded.lineage,
         fileSize       = excluded.fileSize,
         mtimeMs        = excluded.mtimeMs,
         mtimeNs        = excluded.mtimeNs,
         ctimeNs        = excluded.ctimeNs,
         birthtimeNs    = excluded.birthtimeNs,
         fileDev        = excluded.fileDev,
         fileIno        = excluded.fileIno,
         prefixDigest   = excluded.prefixDigest,
         tailChecksum   = excluded.tailChecksum,
         itemCount      = excluded.itemCount,
         playerOneSessionVersion = excluded.playerOneSessionVersion,
         usageEpoch     = excluded.usageEpoch,
         usageInput     = excluded.usageInput,
         usageOutput    = excluded.usageOutput,
         usageCacheRead = excluded.usageCacheRead,
         usageCacheWrite = excluded.usageCacheWrite,
         updatedAt      = excluded.updatedAt`,
    )
    .run(
      ...sqlParams(
        h.sessionId,
        h.transcriptPath,
        h.schemaVersion,
        h.lineage,
        h.fileSize,
        h.mtimeMs,
        h.mtimeNs,
        h.ctimeNs,
        h.birthtimeNs,
        h.fileDev,
        h.fileIno,
        h.prefixDigest,
        h.tailChecksum,
        h.itemCount,
        h.playerOneSessionVersion,
        h.usageEpoch,
        h.usageInput,
        h.usageOutput,
        h.usageCacheRead,
        h.usageCacheWrite,
        new Date().toISOString(),
      ),
    );
}

/** Drop a session's derived history index entirely. */
export function dropIndex(sessionId: string): void {
  cancelAsyncBuildForSession(sessionId);
  const db = getPlayerOneDb();
  inTransaction(() => {
    db.prepare(`DELETE FROM chat_history_offsets WHERE sessionId = ?`).run(sessionId);
    db.prepare(`DELETE FROM chat_history_index WHERE sessionId = ?`).run(sessionId);
  });
  const state = runtimeCache();
  for (const [key, entry] of state.hashStates) {
    if (entry.sessionId === sessionId) {
      state.hashStates.delete(key);
    }
  }
}

/** Cache cleanup must never make a session lifecycle operation fail. */
export function dropIndexBestEffort(sessionId: string | undefined): void {
  if (!sessionId) {
    return;
  }
  try {
    dropIndex(sessionId);
  } catch {
    // The transcript remains authoritative; a later read can rebuild or retry.
  }
}

/**
 * Bound cleanup for indexes whose authoritative transcript disappeared outside
 * a runtime lifecycle method. Existing transcript paths are deliberately kept:
 * a retained file may still be reachable through another session store.
 */
function readOrphanSweepCursor(metaKey = ORPHAN_SWEEP_CURSOR_META_KEY): string {
  try {
    const row = getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(metaKey) as
      | { value?: unknown }
      | undefined;
    return typeof row?.value === "string" ? row.value : "";
  } catch {
    return "";
  }
}

function writeOrphanSweepCursor(cursor: string, metaKey = ORPHAN_SWEEP_CURSOR_META_KEY): void {
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(metaKey, cursor);
  } catch {
    // Losing the position repeats one 16-row slice. It is not correctness, and
    // it must not take the sweep down with it.
  }
}

/**
 * One bounded pass. Without `force` (a history read) it is skipped inside the
 * minute after any pass; `force` (the maintenance job, the test entry) makes it
 * regardless. Either way it is skipped while another pass is walking, so a
 * forced caller waits for that pass first. `throwOnFailure` hands a failure to
 * the caller, as the maintenance job wants (Background Tasks counts it), where a
 * history read swallows it.
 */
function pruneOrphanOffsetRowsBestEffort(
  db: ReturnType<typeof getPlayerOneDb>,
  state: MessageOffsetRuntimeCache,
): void {
  // Walk at most ORPHAN_SWEEP_BATCH_SIZE distinct sessionIds per pass using a
  // recursive CTE loose skip-scan over PRIMARY KEY (sessionId, seq) so steady-state
  // sweeps with zero orphans stay O(batch * log N) instead of scanning every offset row.
  const selectDistinctSessionBatch = (afterSessionId: string) =>
    db
      .prepare(
        `WITH RECURSIVE distinct_sessions(sid, n) AS (
           SELECT (SELECT MIN(sessionId) FROM chat_history_offsets WHERE sessionId > ?), 1
           UNION ALL
           SELECT (SELECT MIN(sessionId) FROM chat_history_offsets WHERE sessionId > sid), n + 1
             FROM distinct_sessions
            WHERE sid IS NOT NULL AND n < ?
         )
         SELECT sid AS sessionId FROM distinct_sessions WHERE sid IS NOT NULL`,
      )
      .all(...sqlParams(afterSessionId, ORPHAN_SWEEP_BATCH_SIZE)) as Array<{ sessionId: string }>;

  const cursor = readOrphanSweepCursor(ORPHAN_OFFSET_SWEEP_CURSOR_META_KEY);
  let candidates = selectDistinctSessionBatch(cursor);
  if (candidates.length === 0 && cursor) {
    writeOrphanSweepCursor("", ORPHAN_OFFSET_SWEEP_CURSOR_META_KEY);
    candidates = selectDistinctSessionBatch("");
  }
  if (candidates.length === 0) {
    return;
  }
  const last = candidates.at(-1);
  writeOrphanSweepCursor(
    candidates.length < ORPHAN_SWEEP_BATCH_SIZE ? "" : (last?.sessionId ?? ""),
    ORPHAN_OFFSET_SWEEP_CURSOR_META_KEY,
  );

  const active = state.activeAsyncBuildTokens;
  let deletedRows = 0;
  const prunedSessions: string[] = [];
  for (const { sessionId } of candidates) {
    if (active?.has(sessionId)) {
      continue;
    }
    const headerExistsOutsideTx = db
      .prepare(`SELECT 1 FROM chat_history_index WHERE sessionId = ? LIMIT 1`)
      .get(...sqlParams(sessionId));
    if (headerExistsOutsideTx) {
      continue;
    }
    const deleted = inTransaction(() => {
      const headerExists = db
        .prepare(`SELECT 1 FROM chat_history_index WHERE sessionId = ? LIMIT 1`)
        .get(...sqlParams(sessionId));
      if (headerExists) {
        return 0;
      }
      const res = db
        .prepare(
          `DELETE FROM chat_history_offsets
            WHERE rowid IN (
              SELECT rowid FROM chat_history_offsets WHERE sessionId = ? LIMIT ?
            )`,
        )
        .run(...sqlParams(sessionId, ASYNC_INSERT_BATCH_ROWS));
      return Number(res.changes ?? 0);
    });
    if (deleted > 0) {
      deletedRows += deleted;
      prunedSessions.push(sessionId);
    }
  }
  if (deletedRows > 0) {
    log.info(
      `pruned ${deletedRows} headerless chat_history_offsets row(s) across ${prunedSessions.length} session(s) ` +
        `(sample: ${prunedSessions.slice(0, ORPHAN_SWEEP_LOG_SAMPLE).join(", ")})`,
      { deletedRows, sessions: prunedSessions.length },
    );
  }
}

async function pruneMissingIndexesBestEffort(force = false, throwOnFailure = false): Promise<void> {
  const state = runtimeCache();
  const now = Date.now();
  if (!force && (state.nextOrphanSweepAt ?? 0) > now) {
    return;
  }
  // A timer now fires this as well as history reads, and an async sweep can
  // outlive its own interval on slow storage. Without this, two firings walk
  // the same cursor and the second re-stats what the first is already dropping.
  if (state.orphanSweepInFlight) {
    return;
  }
  let passDone!: () => void;
  state.orphanSweepInFlight = new Promise<void>((resolve) => {
    passDone = resolve;
  });
  // Set by every pass, forced or not, so reads stay a minute behind whichever
  // trigger went last.
  state.nextOrphanSweepAt = now + ORPHAN_INDEX_SWEEP_INTERVAL_MS;

  try {
    const db = getPlayerOneDb();
    pruneOrphanOffsetRowsBestEffort(db, state);
    const cursor = readOrphanSweepCursor();
    const selectBatch = (afterSessionId: string) =>
      db
        .prepare(
          `SELECT sessionId, transcriptPath FROM chat_history_index
             WHERE sessionId > ? ORDER BY sessionId ASC LIMIT ?`,
        )
        .all(...sqlParams(afterSessionId, ORPHAN_SWEEP_BATCH_SIZE)) as Array<{
        sessionId: string;
        transcriptPath: string;
      }>;

    let rows = selectBatch(cursor);
    if (rows.length === 0 && cursor) {
      writeOrphanSweepCursor("");
      rows = selectBatch("");
    }
    if (rows.length === 0) {
      return;
    }

    const last = rows.at(-1);
    // A short batch is the end of the table, so the next slice starts over.
    writeOrphanSweepCursor(rows.length < ORPHAN_SWEEP_BATCH_SIZE ? "" : (last?.sessionId ?? ""));
    const dropped: string[] = [];
    let uncertain = 0;
    for (const row of rows) {
      // Awaited per row so the loop yields. This used to be `existsSync`, which
      // was fine when the only trigger was a history read on an active tenant;
      // a timer runs it on every tenant, so a batch of synchronous stats against
      // network-backed storage would now be a main-thread block somewhere that
      // never paid one. Yielding costs nothing here -- nothing waits on this.
      try {
        await statAsync(row.transcriptPath);
      } catch (error) {
        // ONLY absence justifies dropping the row. An unreadable mount, a
        // permission regression or any other probe failure is uncertainty, and
        // heal-chat-history states the rule plainly: "is uncertainty. Stop."
        // `existsSync` could not tell those apart and reported both as absent.
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          dropIndex(row.sessionId);
          dropped.push(row.sessionId);
        } else {
          uncertain += 1;
        }
      }
    }
    if (uncertain > 0) {
      log.warn(
        `left ${uncertain} index row(s) alone: the transcript could not be read, which is not the same as absent`,
        { uncertain, batch: rows.length },
      );
    }
    // Silent when it drops nothing, which is almost every pass -- this runs off
    // every history read, so an unconditional line would be pure noise. One line
    // per batch that actually removed something makes the sweep observable
    // without anyone having to reason about how many rows a batch touched.
    if (dropped.length > 0) {
      log.info(
        `pruned ${dropped.length} index row(s) whose transcript is missing ` +
          `(sample: ${dropped.slice(0, ORPHAN_SWEEP_LOG_SAMPLE).join(", ")}; batch of ${rows.length})`,
        { dropped: dropped.length, batch: rows.length },
      );
    }
  } catch (err) {
    // This is maintenance for disposable rows; history reads remain authoritative.
    if (throwOnFailure) {
      throw err;
    }
  } finally {
    state.orphanSweepInFlight = undefined;
    passDone();
  }
}

/**
 * Timer entry point. The sweep's only trigger used to be `readHistoryPage`, so
 * it ran exactly as often as somebody opened a chat -- and not at all on a
 * tenant where nobody did, while stale rows kept arriving. Tuning its batch or
 * interval could not fix that: they are dials on a machine that was switched
 * off. The read-driven trigger is kept as well, because it is free clearance
 * wherever the box is already active.
 */
export async function runOrphanIndexSweep(): Promise<void> {
  // Awaited, so the maintenance scheduler knows when the pass has finished: it
  // holds its queue for the pass (up to the job's ceiling) and never starts the
  // sweep over it. A pass that fails rejects, so Background Tasks shows it.
  //
  // Every run makes a pass of its own, a scheduled run as much as the operator's
  // Run now (#69). The scheduler owns this job's cadence (one run a minute), so
  // the minute between passes holds back only history reads. A scheduled run
  // that started a little under a minute after the last pass (queued behind a
  // slower job the minute before, or just after a history read made a pass)
  // used to find that gate shut and report a fresh OK for a pass it never made.
  // A pass still walking is waited for, never walked beside and never skipped:
  // a skip reports OK too, and a pass stuck on a stalled mount then shows on
  // Background Tasks as running long rather than as a run of no-ops every
  // minute. The loop and the call run in one turn, so no read-driven pass can
  // start between them.
  while (runtimeCache().orphanSweepInFlight) {
    await runtimeCache().orphanSweepInFlight;
  }
  return pruneMissingIndexesBestEffort(true, true);
}

/**
 * Test-only: wait for the pass still walking, if there is one. A read-triggered
 * pass parks on its `stat`, and nothing resumes it until the event loop next
 * polls for I/O, which a run of synchronous tests may not do for a long time.
 */
export async function settleOrphanIndexSweepForTests(): Promise<void> {
  const state = runtimeCache();
  while (state.orphanSweepInFlight) {
    await state.orphanSweepInFlight;
  }
}

/**
 * Test-only deterministic entry point for the bounded orphan sweep. It waits
 * for a pass already walking and then makes its own, as the maintenance job's
 * runs do, but swallows a failure as a history read does. Skipping made it a
 * silent no-op whenever the read-path trigger had fired first: once a test file
 * runs past `ORPHAN_INDEX_SWEEP_INTERVAL_MS`, which it does on a slow disk (the
 * battery's ZFS volume on mai, 2026-10-15), a history read starts a pass and
 * the forced one returned without looking.
 */
export async function pruneMissingChatHistoryIndexesForTests(): Promise<void> {
  await settleOrphanIndexSweepForTests();
  await pruneMissingIndexesBestEffort(true);
}

// ---------------------------------------------------------------------------
// Build / extend / validate
// ---------------------------------------------------------------------------

function inTransaction<T>(fn: () => T): T {
  const db = getPlayerOneDb();
  db.exec("BEGIN");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw err;
  }
}

const REBUILD_CHUNK_BYTES = 1 << 18; // 256 KB
/**
 * Target main-thread slice budget for yielding async index rebuilds and prefix
 * proofs. Keeps every single event-loop hold far below the 200 ms stall bar
 * even on 100+ MB transcripts.
 */
const ASYNC_INDEX_SLICE_BUDGET_MS = 12;
/** Rows deleted per short SQLite transaction during an async rebuild. */
const ASYNC_DELETE_BATCH_ROWS = 4_000;
/** Rows inserted per short SQLite transaction during an async rebuild/extend. */
const ASYNC_INSERT_BATCH_ROWS = 500;
/** Bounded catch-up passes when an active chat appends during an async rebuild. */
const ASYNC_BUILD_MAX_GROWTH_PASSES = 4;

const INSERT_OFFSET_ROW_SQL = `INSERT OR REPLACE INTO chat_history_offsets
  (sessionId, seq, byteStart, byteLen, kind, role, timestampMs, entryId, turnNo,
   toolCallId, toolName, toolResultIsError,
   usageEpoch, usageInput, usageOutput, usageCacheRead, usageCacheWrite)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function resolveSessionKeyBestEffort(sessionId: string, explicitSessionKey?: string): string | null {
  const explicit = explicitSessionKey?.trim();
  if (explicit) {
    return explicit;
  }
  try {
    const row = getPlayerOneDb()
      .prepare(
        `SELECT sessionKey FROM session_index
          WHERE sessionId = ? AND deletedAt IS NULL
          ORDER BY updatedAt DESC, sessionKey ASC LIMIT 1`,
      )
      .get(sessionId) as { sessionKey?: unknown } | undefined;
    return typeof row?.sessionKey === "string" && row.sessionKey.trim() ? row.sessionKey.trim() : null;
  } catch {
    return null;
  }
}

function repairSessionReportsAfterRebuildBestEffort(
  sessionId: string,
  transcriptPath: string,
  explicitSessionKey?: string,
): void {
  const sessionKey = resolveSessionKeyBestEffort(sessionId, explicitSessionKey);
  if (!sessionKey) {
    return;
  }
  try {
    repairSessionReports(sessionKey, transcriptPath);
  } catch {
    // Report rows are disposable and eventually consistent; history stays available.
  }
}

/**
 * Rebuild the whole index by STREAMING the file in fixed chunks — never
 * loading the whole transcript into memory. Peak JS memory is one chunk plus
 * the current line (bounded by the largest single message, not the file).
 * All DB writes happen inside one transaction, so the old index is swapped for
 * the new one atomically: readers see the old index until COMMIT, never a
 * half-built one.
 */
function buildFull(
  sessionId: string,
  transcriptPath: string,
  fd: number,
  snapshot: FileSnapshot,
  authoritativePlayerOneSessionVersion?: number,
  sessionKey?: string,
): IndexHeader {
  const startedAt = Date.now();
  cancelAsyncBuildForSession(sessionId);
  try {
    const db = getPlayerOneDb();
    const lineage = randomUUID();
    let itemCount = 0;
    let tailChecksum: string | null = null;
    let playerOneSessionVersion: number | null = authoritativePlayerOneSessionVersion ?? null;
    let sessionHeaderInspected = authoritativePlayerOneSessionVersion !== undefined;
    const usageState = emptyUsageLedgerState();
    const prefixSample = SampleWindowTracker.empty();

    const header = inTransaction(() => {
      db.prepare(`DELETE FROM chat_history_offsets WHERE sessionId = ?`).run(sessionId);
      const insertStmt = db.prepare(INSERT_OFFSET_ROW_SQL);

      const chunk = Buffer.alloc(REBUILD_CHUNK_BYTES);
      let carry: Buffer = Buffer.alloc(0);
      let carryStart = 0;
      let filePos = 0;
      let lastLine: Buffer | null = null;

      const emit = (lineView: Buffer, byteStart: number) => {
        let end = lineView.length;
        if (end > 0 && lineView[end - 1] === CR) {
          end -= 1;
        }
        if (end <= 0) {
          return;
        }
        const text = lineView.toString("utf8", 0, end);
        if (!sessionHeaderInspected) {
          const headerVersion = readPlayerOneSessionVersion(text);
          if (headerVersion.found) {
            sessionHeaderInspected = true;
            playerOneSessionVersion = headerVersion.version;
          }
        }
        const info = classifyLine(text);
        if (!info) {
          return;
        }
        if (info.kind === "compaction") {
          writeThroughCompactionReportBestEffort(sessionKey, text);
        }
        if (playerOneSessionVersion === 1) {
          advanceUsageLedger(usageState, info);
        }
        itemCount += 1;
        insertStmt.run(
          ...sqlParams(
            sessionId,
            itemCount,
            byteStart,
            end,
            info.kind,
            info.role,
            info.timestampMs,
            info.entryId,
            info.turnNo,
            info.toolCallId,
            info.toolName,
            info.toolResultIsError === undefined ? null : Number(info.toolResultIsError),
            ...usageLedgerColumns(playerOneSessionVersion, info, usageState),
          ),
        );
        lastLine = Buffer.from(lineView.subarray(0, end));
      };

      while (filePos < snapshot.size) {
        const length = Math.min(REBUILD_CHUNK_BYTES, snapshot.size - filePos);
        readExact(fd, chunk, 0, length, filePos);
        const slice = chunk.subarray(0, length);
        prefixSample.update(slice);
        const buf = carry.length ? Buffer.concat([carry, slice]) : slice;
        const bufStart = carry.length ? carryStart : filePos;

        let lineStart = 0;
        let nl: number;
        while ((nl = buf.indexOf(NL, lineStart)) !== -1) {
          emit(buf.subarray(lineStart, nl), bufStart + lineStart);
          lineStart = nl + 1;
        }
        carry = Buffer.from(buf.subarray(lineStart));
        carryStart = bufStart + lineStart;
        filePos += length;
      }
      if (carry.length) {
        emit(carry, carryStart);
      }

      assertStableSnapshot(fd, transcriptPath, snapshot);
      tailChecksum = lastLine ? createHash("sha1").update(lastLine).digest("hex") : null;
      const next: IndexHeader = {
        sessionId,
        transcriptPath,
        schemaVersion: SCHEMA_VERSION,
        lineage,
        ...snapshotFields(snapshot),
        prefixDigest: prefixSample.digest(),
        tailChecksum,
        itemCount,
        playerOneSessionVersion,
        usageEpoch: usageState.epoch,
        usageInput: usageState.input,
        usageOutput: usageState.output,
        usageCacheRead: usageState.cacheRead,
        usageCacheWrite: usageState.cacheWrite,
      };
      writeHeader(next);
      return next;
    });

    rememberHashState(header, prefixSample);
    repairSessionReportsAfterRebuildBestEffort(sessionId, transcriptPath, sessionKey);
    markLocatorReadyBestEffort(resolveSessionKeyBestEffort(sessionId, sessionKey) ?? undefined, header.itemCount);
    return header;
  } finally {
    recordLoopHolder("chat-history-index:build-full", Date.now() - startedAt);
  }
}

/**
 * Non-blocking counterpart to `buildFull` for async gateway callers.
 *
 * Crash-safety and concurrency contract:
 *  - Never holds a SQLite transaction open across an `await`.
 *  - Deletes `chat_history_index` first in one short transaction, so any crash
 *    or concurrent reader sees `!header` until the final commit publishes the
 *    complete header.
 *  - Deletes old `chat_history_offsets` rows in bounded rowid batches and
 *    inserts new rows in bounded batches, yielding between slices so no single
 *    event-loop hold crosses the stall threshold even on 100+ MB transcripts.
 *  - Tracks an active build token per sessionId so any concurrent sync writer,
 *    `dropIndex`, or path invalidation supersedes this rebuild before its next
 *    SQLite write.
 */
async function buildFullAsync(
  sessionId: string,
  transcriptPath: string,
  handle: FileHandle,
  initialSnapshot: FileSnapshot,
  startInvalidationGen: number,
  authoritativePlayerOneSessionVersion?: number,
  sessionKey?: string,
): Promise<{ value: IndexHeader; snapshot: FileSnapshot }> {
  const db = getPlayerOneDb();
  const normalizedPath = resolvePath(transcriptPath);
  const state = runtimeCache();
  state.activeAsyncBuildTokens ??= new Map();
  const activeTokens = state.activeAsyncBuildTokens;
  const lineage = randomUUID();
  activeTokens.set(sessionId, { token: lineage, transcriptPath: normalizedPath });

  const assertTokenActive = () => {
    if (
      activeTokens.get(sessionId)?.token !== lineage ||
      getInvalidationGeneration(state, normalizedPath) !== startInvalidationGen
    ) {
      throw new TranscriptChangedError("Index rebuild superseded");
    }
  };

  try {
    // 1. Remove the header first so no reader mistakes partial offset rows for
    //    a valid index while this rebuild yields across slices.
    {
      const txStart = Date.now();
      inTransaction(() => {
        assertTokenActive();
        db.prepare(`DELETE FROM chat_history_index WHERE sessionId = ?`).run(sessionId);
      });
      recordLoopHolder("chat-history-index:build-full-slice", Date.now() - txStart);
    }

    // 2. Delete old offset rows in bounded batches so removing 50k+ rows never
    //    stalls the event loop in one giant DELETE transaction.
    const deleteBatchStmt = db.prepare(
      `DELETE FROM chat_history_offsets
        WHERE rowid IN (
          SELECT rowid FROM chat_history_offsets WHERE sessionId = ? LIMIT ?
        )`,
    );
    while (true) {
      const batchStart = Date.now();
      const deleted = inTransaction(() => {
        assertTokenActive();
        return Number(deleteBatchStmt.run(sessionId, ASYNC_DELETE_BATCH_ROWS).changes);
      });
      recordLoopHolder("chat-history-index:build-full-slice", Date.now() - batchStart);
      if (deleted < ASYNC_DELETE_BATCH_ROWS) {
        break;
      }
      await yieldToEventLoop();
    }

    // 3. Stream the transcript asynchronously in fixed chunks, classifying rows
    //    and flushing bounded SQLite insert batches with yields in between.
    const insertStmt = db.prepare(INSERT_OFFSET_ROW_SQL);
    let itemCount = 0;
    let playerOneSessionVersion: number | null = authoritativePlayerOneSessionVersion ?? null;
    let sessionHeaderInspected = authoritativePlayerOneSessionVersion !== undefined;
    const usageState = emptyUsageLedgerState();
    const prefixSample = SampleWindowTracker.empty();

    const chunk = Buffer.alloc(REBUILD_CHUNK_BYTES);
    let carry: Buffer = Buffer.alloc(0);
    let carryStart = 0;
    let filePos = 0;
    let lastLine: Buffer | null = null;
    let pendingRows: SQLInputValue[][] = [];

    const flushPendingRows = () => {
      if (pendingRows.length === 0) {
        return;
      }
      const batch = pendingRows;
      pendingRows = [];
      const txStart = Date.now();
      inTransaction(() => {
        assertTokenActive();
        for (const params of batch) {
          insertStmt.run(...params);
        }
      });
      recordLoopHolder("chat-history-index:build-full-slice", Date.now() - txStart);
    };

    const emit = (lineView: Buffer, byteStart: number) => {
      let end = lineView.length;
      if (end > 0 && lineView[end - 1] === CR) {
        end -= 1;
      }
      if (end <= 0) {
        return;
      }
      const text = lineView.toString("utf8", 0, end);
      if (!sessionHeaderInspected) {
        const headerVersion = readPlayerOneSessionVersion(text);
        if (headerVersion.found) {
          sessionHeaderInspected = true;
          playerOneSessionVersion = headerVersion.version;
        }
      }
      const info = classifyLine(text);
      if (!info) {
        return;
      }
      if (info.kind === "compaction") {
        writeThroughCompactionReportBestEffort(sessionKey, text);
      }
      if (playerOneSessionVersion === 1) {
        advanceUsageLedger(usageState, info);
      }
      itemCount += 1;
      pendingRows.push(
        sqlParams(
          sessionId,
          itemCount,
          byteStart,
          end,
          info.kind,
          info.role,
          info.timestampMs,
          info.entryId,
          info.turnNo,
          info.toolCallId,
          info.toolName,
          info.toolResultIsError === undefined ? null : Number(info.toolResultIsError),
          ...usageLedgerColumns(playerOneSessionVersion, info, usageState),
        ),
      );
      lastLine = Buffer.from(lineView.subarray(0, end));
    };

    let currentSnapshot = initialSnapshot;
    let growthPasses = 0;
    let syncAccumMs = 0;

    while (true) {
      while (filePos < currentSnapshot.size) {
        assertTokenActive();
        const length = Math.min(REBUILD_CHUNK_BYTES, currentSnapshot.size - filePos);
        await readExactAsync(handle, chunk, 0, length, filePos);
        const workStart = performance.now();
        const slice = chunk.subarray(0, length);
        prefixSample.update(slice);
        const buf = carry.length ? Buffer.concat([carry, slice]) : slice;
        const bufStart = carry.length ? carryStart : filePos;

        let lineStart = 0;
        let nl: number;
        while ((nl = buf.indexOf(NL, lineStart)) !== -1) {
          emit(buf.subarray(lineStart, nl), bufStart + lineStart);
          lineStart = nl + 1;
        }
        carry = Buffer.from(buf.subarray(lineStart));
        carryStart = bufStart + lineStart;
        filePos += length;

        syncAccumMs += performance.now() - workStart;

        if (pendingRows.length >= ASYNC_INSERT_BATCH_ROWS || syncAccumMs >= ASYNC_INDEX_SLICE_BUDGET_MS) {
          if (syncAccumMs > 0) {
            recordLoopHolder("chat-history-index:build-full-slice", Math.round(syncAccumMs));
            syncAccumMs = 0;
          }
          // Yield before committing so scan CPU work and the SQLite transaction
          // never stack inside the same event-loop turn.
          await yieldToEventLoop();
          if (pendingRows.length > 0) {
            flushPendingRows();
            await yieldToEventLoop();
          }
        }
      }
      if (syncAccumMs > 0) {
        recordLoopHolder("chat-history-index:build-full-slice", Math.round(syncAccumMs));
        syncAccumMs = 0;
      }

      // Check synchronously whether the file grew append-only on the same inode
      // while we yielded; doing this without another `await` leaves zero
      // microtask gap before the final header commit when the snapshot matches.
      let fdSnapshot: FileSnapshot;
      let pathSnapshot: FileSnapshot;
      try {
        fdSnapshot = snapshotFd(handle.fd);
        pathSnapshot = snapshotPath(transcriptPath);
      } catch {
        throw new TranscriptChangedError();
      }
      if (!snapshotsEqual(fdSnapshot, currentSnapshot) || !snapshotsEqual(pathSnapshot, currentSnapshot)) {
        const canCatchUpAppend =
          growthPasses < ASYNC_BUILD_MAX_GROWTH_PASSES &&
          getInvalidationGeneration(state, normalizedPath) === startInvalidationGen &&
          fdSnapshot.dev === currentSnapshot.dev &&
          fdSnapshot.ino === currentSnapshot.ino &&
          fdSnapshot.birthtimeNs === currentSnapshot.birthtimeNs &&
          snapshotsEqual(fdSnapshot, pathSnapshot) &&
          fdSnapshot.size > currentSnapshot.size;
        if (canCatchUpAppend) {
          currentSnapshot = fdSnapshot;
          growthPasses += 1;
          continue;
        }
        throw new TranscriptChangedError();
      }
      break;
    }

    if (carry.length) {
      const workStart = performance.now();
      emit(carry, carryStart);
      recordLoopHolder("chat-history-index:build-full-slice", Math.round(performance.now() - workStart));
    }

    const finalTxStart = Date.now();
    const header = inTransaction(() => {
      assertTokenActive();
      assertStableSnapshot(handle.fd, transcriptPath, currentSnapshot);
      for (const params of pendingRows) {
        insertStmt.run(...params);
      }
      pendingRows = [];
      const tailChecksum = lastLine ? createHash("sha1").update(lastLine).digest("hex") : null;
      const next: IndexHeader = {
        sessionId,
        transcriptPath,
        schemaVersion: SCHEMA_VERSION,
        lineage,
        ...snapshotFields(currentSnapshot),
        prefixDigest: prefixSample.digest(),
        tailChecksum,
        itemCount,
        playerOneSessionVersion,
        usageEpoch: usageState.epoch,
        usageInput: usageState.input,
        usageOutput: usageState.output,
        usageCacheRead: usageState.cacheRead,
        usageCacheWrite: usageState.cacheWrite,
      };
      writeHeader(next);
      return next;
    });
    recordLoopHolder("chat-history-index:build-full-slice", Date.now() - finalTxStart);

    rememberHashState(header, prefixSample);
    repairSessionReportsAfterRebuildBestEffort(sessionId, transcriptPath, sessionKey);
    markLocatorReadyBestEffort(resolveSessionKeyBestEffort(sessionId, sessionKey) ?? undefined, header.itemCount);
    return { value: header, snapshot: currentSnapshot };
  } finally {
    if (activeTokens.get(sessionId)?.token === lineage) {
      activeTokens.delete(sessionId);
    }
  }
}

function appendExtend(
  header: IndexHeader,
  fd: number,
  snapshot: FileSnapshot,
  sessionKey?: string,
): IndexHeader | null {
  if (header.prefixDigest === null || snapshot.size <= header.fileSize) {
    return null;
  }

  // The normal writer path presents a strict snapshot/range/hash certificate
  // chain. When the exact old prefix state is still in the bounded LRU, verify
  // only those appended ranges and extend a copy of that state. Any cache miss,
  // stream gap, restart, invalidation, or certificate mismatch falls back to
  // the bounded `sample-v1` prefix check (or legacy full SHA-256 once on older
  // 64-hex rows, upgrading them to `sample-v1` on commit).
  const chunk = Buffer.alloc(REBUILD_CHUNK_BYTES);
  if (header.fileSize > 0) {
    const lastPrefixByte = Buffer.alloc(1);
    readExact(fd, lastPrefixByte, 0, 1, header.fileSize - 1);
    if (lastPrefixByte[0] !== NL) {
      return null;
    }
  }
  const lastGrowthByte = Buffer.alloc(1);
  readExact(fd, lastGrowthByte, 0, 1, snapshot.size - 1);
  if (lastGrowthByte[0] !== NL) {
    return null;
  }

  let prefixSample = tryCertifiedGrowthHash(header, fd, snapshot, chunk);
  const suffixAlreadyHashed = prefixSample !== null;
  if (!prefixSample) {
    const prefixStart = Date.now();
    try {
      const parsedSample = parseSampleV1PrefixDigest(header.prefixDigest);
      if (parsedSample) {
        prefixSample = verifySampleV1PrefixSync(header, fd, snapshot, parsedSample);
        if (!prefixSample) {
          return null;
        }
        rememberHashState(header, prefixSample);
      } else if (LEGACY_SHA256_HEX_RE.test(header.prefixDigest)) {
        const legacyPrefixHash = createHash(DIGEST_ALGORITHM);
        const legacySample = SampleWindowTracker.empty();
        let position = 0;
        while (position < header.fileSize) {
          const length = Math.min(REBUILD_CHUNK_BYTES, header.fileSize - position);
          readExact(fd, chunk, 0, length, position);
          const slice = chunk.subarray(0, length);
          legacyPrefixHash.update(slice);
          legacySample.update(slice);
          runtimeCache().fallbackPrefixBytesHashed += length;
          position += length;
        }
        if (legacyPrefixHash.digest("hex") !== header.prefixDigest) {
          return null;
        }
        prefixSample = legacySample;
      } else {
        return null;
      }
    } finally {
      recordLoopHolder("chat-history-index:append-extend:prefix-hash", Date.now() - prefixStart);
    }
  }

  cancelAsyncBuildForSession(header.sessionId);
  const suffixStart = Date.now();
  let next: IndexHeader | null = null;
  try {
    inTransaction(() => {
      const insertStmt = getPlayerOneDb().prepare(INSERT_OFFSET_ROW_SQL);
      let itemCount = header.itemCount;
      let playerOneSessionVersion = header.playerOneSessionVersion;
      let inspectSessionHeader = header.fileSize === 0;
      const usageState: UsageLedgerState = {
        epoch: header.usageEpoch,
        input: header.usageInput,
        output: header.usageOutput,
        cacheRead: header.usageCacheRead,
        cacheWrite: header.usageCacheWrite,
      };
      let carry: Buffer = Buffer.alloc(0);
      let carryStart = header.fileSize;
      let filePos = header.fileSize;
      let lastLine: Buffer | null = null;

      const emit = (lineView: Buffer, byteStart: number) => {
        let end = lineView.length;
        if (end > 0 && lineView[end - 1] === CR) {
          end -= 1;
        }
        if (end <= 0) {
          return;
        }
        const text = lineView.toString("utf8", 0, end);
        if (inspectSessionHeader) {
          const headerVersion = readPlayerOneSessionVersion(text);
          if (headerVersion.found) {
            inspectSessionHeader = false;
            playerOneSessionVersion = headerVersion.version;
          }
        }
        const info = classifyLine(text);
        if (!info) {
          return;
        }
        if (info.kind === "compaction") {
          writeThroughCompactionReportBestEffort(sessionKey, text);
        }
        if (playerOneSessionVersion === 1) {
          advanceUsageLedger(usageState, info);
        }
        itemCount += 1;
        insertStmt.run(
          ...sqlParams(
            header.sessionId,
            itemCount,
            byteStart,
            end,
            info.kind,
            info.role,
            info.timestampMs,
            info.entryId,
            info.turnNo,
            info.toolCallId,
            info.toolName,
            info.toolResultIsError === undefined ? null : Number(info.toolResultIsError),
            ...usageLedgerColumns(playerOneSessionVersion, info, usageState),
          ),
        );
        lastLine = Buffer.from(lineView.subarray(0, end));
      };

      while (filePos < snapshot.size) {
        const length = Math.min(REBUILD_CHUNK_BYTES, snapshot.size - filePos);
        readExact(fd, chunk, 0, length, filePos);
        const slice = chunk.subarray(0, length);
        if (!suffixAlreadyHashed) {
          prefixSample.update(slice);
        }
        const buf = carry.length ? Buffer.concat([carry, slice]) : slice;
        const bufStart = carry.length ? carryStart : filePos;

        let lineStart = 0;
        let nl: number;
        while ((nl = buf.indexOf(NL, lineStart)) !== -1) {
          emit(buf.subarray(lineStart, nl), bufStart + lineStart);
          lineStart = nl + 1;
        }
        carry = Buffer.from(buf.subarray(lineStart));
        carryStart = bufStart + lineStart;
        filePos += length;
      }
      if (carry.length) {
        emit(carry, carryStart);
      }

      assertStableSnapshot(fd, header.transcriptPath, snapshot);
      const tailChecksum = lastLine ? createHash("sha1").update(lastLine).digest("hex") : header.tailChecksum;
      next = {
        ...header,
        ...snapshotFields(snapshot),
        prefixDigest: prefixSample.digest(),
        tailChecksum,
        itemCount,
        playerOneSessionVersion,
        usageEpoch: usageState.epoch,
        usageInput: usageState.input,
        usageOutput: usageState.output,
        usageCacheRead: usageState.cacheRead,
        usageCacheWrite: usageState.cacheWrite,
      };
      writeHeader(next);
    });
  } finally {
    recordLoopHolder("chat-history-index:append-extend", Date.now() - suffixStart);
  }

  if (next === null) {
    throw new Error("Append index transaction did not produce a header");
  }
  rememberHashState(next, prefixSample);
  if (suffixAlreadyHashed) {
    runtimeCache().certifiedAppendHits += 1;
  }
  return next;
}

/**
 * Non-blocking counterpart to `appendExtend`. Verifies `sample-v1` rows with an
 * 8 KiB bounded read (and yields across the one-time legacy 64-hex full-prefix
 * SHA-256 proof on older rows) and chunks large suffix inserts without holding
 * a SQLite transaction open across any `await`.
 */
async function appendExtendAsync(
  header: IndexHeader,
  handle: FileHandle,
  initialSnapshot: FileSnapshot,
  startInvalidationGen: number,
  sessionKey?: string,
): Promise<{ value: IndexHeader; snapshot: FileSnapshot } | null> {
  if (header.prefixDigest === null || initialSnapshot.size <= header.fileSize) {
    return null;
  }

  const chunk = Buffer.alloc(REBUILD_CHUNK_BYTES);
  if (header.fileSize > 0) {
    const lastPrefixByte = Buffer.alloc(1);
    await readExactAsync(handle, lastPrefixByte, 0, 1, header.fileSize - 1);
    if (lastPrefixByte[0] !== NL) {
      return null;
    }
  }
  const lastGrowthByte = Buffer.alloc(1);
  await readExactAsync(handle, lastGrowthByte, 0, 1, initialSnapshot.size - 1);
  if (lastGrowthByte[0] !== NL) {
    return null;
  }

  let prefixSample = await tryCertifiedGrowthHashAsync(header, handle, initialSnapshot, chunk);
  const suffixAlreadyHashed = prefixSample !== null;
  const hashedThroughOffset = suffixAlreadyHashed ? initialSnapshot.size : header.fileSize;
  if (!prefixSample) {
    const parsedSample = parseSampleV1PrefixDigest(header.prefixDigest);
    if (parsedSample) {
      prefixSample = await verifySampleV1PrefixAsync(header, handle, initialSnapshot, parsedSample);
      if (!prefixSample) {
        return null;
      }
      rememberHashState(header, prefixSample);
    } else if (LEGACY_SHA256_HEX_RE.test(header.prefixDigest)) {
      const legacyPrefixHash = createHash(DIGEST_ALGORITHM);
      const legacySample = SampleWindowTracker.empty();
      let position = 0;
      let syncAccumMs = 0;
      while (position < header.fileSize) {
        const length = Math.min(REBUILD_CHUNK_BYTES, header.fileSize - position);
        await readExactAsync(handle, chunk, 0, length, position);
        const workStart = performance.now();
        const slice = chunk.subarray(0, length);
        legacyPrefixHash.update(slice);
        legacySample.update(slice);
        runtimeCache().fallbackPrefixBytesHashed += length;
        position += length;
        syncAccumMs += performance.now() - workStart;
        if (syncAccumMs >= ASYNC_INDEX_SLICE_BUDGET_MS) {
          recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(syncAccumMs));
          await yieldToEventLoop();
          syncAccumMs = 0;
        }
      }
      if (syncAccumMs > 0) {
        recordLoopHolder("chat-history-index:append-extend:prefix-hash-slice", Math.round(syncAccumMs));
      }
      if (legacyPrefixHash.digest("hex") !== header.prefixDigest) {
        return null;
      }
      prefixSample = legacySample;
    } else {
      return null;
    }
  }

  const db = getPlayerOneDb();
  const state = runtimeCache();
  const normalizedPath = resolvePath(header.transcriptPath);
  state.activeAsyncBuildTokens ??= new Map();
  const activeTokens = state.activeAsyncBuildTokens;
  const extendToken = randomUUID();
  activeTokens.set(header.sessionId, { token: extendToken, transcriptPath: normalizedPath });

  const assertHeaderUnchanged = () => {
    if (
      activeTokens.get(header.sessionId)?.token !== extendToken ||
      getInvalidationGeneration(state, normalizedPath) !== startInvalidationGen
    ) {
      throw new TranscriptChangedError("Index extend superseded");
    }
    const current = getHeader(header.sessionId);
    if (
      !current ||
      current.lineage !== header.lineage ||
      current.fileSize !== header.fileSize ||
      current.itemCount !== header.itemCount ||
      current.prefixDigest !== header.prefixDigest
    ) {
      throw new TranscriptChangedError("Index header changed during async append");
    }
  };

  let flushedMidSuffix = false;
  const cleanupMidSuffixRows = () => {
    if (!flushedMidSuffix) {
      return;
    }
    try {
      inTransaction(() => {
        const current = getHeader(header.sessionId);
        if (current && current.lineage === header.lineage && current.itemCount === header.itemCount) {
          db.prepare(`DELETE FROM chat_history_offsets WHERE sessionId = ? AND seq > ?`).run(
            header.sessionId,
            header.itemCount,
          );
        }
      });
    } catch {
      // Best-effort cleanup; next rebuild/append overwrites rows above header.itemCount.
    }
  };

  try {
    const insertStmt = db.prepare(INSERT_OFFSET_ROW_SQL);
    let itemCount = header.itemCount;
    let playerOneSessionVersion = header.playerOneSessionVersion;
    let inspectSessionHeader = header.fileSize === 0;
    const usageState: UsageLedgerState = {
      epoch: header.usageEpoch,
      input: header.usageInput,
      output: header.usageOutput,
      cacheRead: header.usageCacheRead,
      cacheWrite: header.usageCacheWrite,
    };
    let carry: Buffer = Buffer.alloc(0);
    let carryStart = header.fileSize;
    let filePos = header.fileSize;
    let lastLine: Buffer | null = null;
    let pendingRows: SQLInputValue[][] = [];

    const flushMidSuffixRows = () => {
      if (pendingRows.length === 0) {
        return;
      }
      const batch = pendingRows;
      pendingRows = [];
      const txStart = Date.now();
      inTransaction(() => {
        assertHeaderUnchanged();
        for (const params of batch) {
          insertStmt.run(...params);
        }
      });
      flushedMidSuffix = true;
      recordLoopHolder("chat-history-index:append-extend-slice", Date.now() - txStart);
    };

    const emit = (lineView: Buffer, byteStart: number) => {
      let end = lineView.length;
      if (end > 0 && lineView[end - 1] === CR) {
        end -= 1;
      }
      if (end <= 0) {
        return;
      }
      const text = lineView.toString("utf8", 0, end);
      if (inspectSessionHeader) {
        const headerVersion = readPlayerOneSessionVersion(text);
        if (headerVersion.found) {
          inspectSessionHeader = false;
          playerOneSessionVersion = headerVersion.version;
        }
      }
      const info = classifyLine(text);
      if (!info) {
        return;
      }
      if (info.kind === "compaction") {
        writeThroughCompactionReportBestEffort(sessionKey, text);
      }
      if (playerOneSessionVersion === 1) {
        advanceUsageLedger(usageState, info);
      }
      itemCount += 1;
      pendingRows.push(
        sqlParams(
          header.sessionId,
          itemCount,
          byteStart,
          end,
          info.kind,
          info.role,
          info.timestampMs,
          info.entryId,
          info.turnNo,
          info.toolCallId,
          info.toolName,
          info.toolResultIsError === undefined ? null : Number(info.toolResultIsError),
          ...usageLedgerColumns(playerOneSessionVersion, info, usageState),
        ),
      );
      lastLine = Buffer.from(lineView.subarray(0, end));
    };

    let currentSnapshot = initialSnapshot;
    let growthPasses = 0;
    let syncAccumMs = 0;

    while (true) {
      while (filePos < currentSnapshot.size) {
        const length = Math.min(REBUILD_CHUNK_BYTES, currentSnapshot.size - filePos);
        await readExactAsync(handle, chunk, 0, length, filePos);
        const workStart = performance.now();
        const slice = chunk.subarray(0, length);
        if (filePos + length > hashedThroughOffset) {
          const unhashedStart = Math.max(0, hashedThroughOffset - filePos);
          prefixSample.update(slice.subarray(unhashedStart));
        }
        const buf = carry.length ? Buffer.concat([carry, slice]) : slice;
        const bufStart = carry.length ? carryStart : filePos;

        let lineStart = 0;
        let nl: number;
        while ((nl = buf.indexOf(NL, lineStart)) !== -1) {
          emit(buf.subarray(lineStart, nl), bufStart + lineStart);
          lineStart = nl + 1;
        }
        carry = Buffer.from(buf.subarray(lineStart));
        carryStart = bufStart + lineStart;
        filePos += length;

        syncAccumMs += performance.now() - workStart;

        if (pendingRows.length >= ASYNC_INSERT_BATCH_ROWS) {
          if (syncAccumMs > 0) {
            recordLoopHolder("chat-history-index:append-extend-slice", Math.round(syncAccumMs));
            syncAccumMs = 0;
          }
          await yieldToEventLoop();
          flushMidSuffixRows();
          await yieldToEventLoop();
        } else if (syncAccumMs >= ASYNC_INDEX_SLICE_BUDGET_MS) {
          recordLoopHolder("chat-history-index:append-extend-slice", Math.round(syncAccumMs));
          await yieldToEventLoop();
          syncAccumMs = 0;
        }
      }
      if (syncAccumMs > 0) {
        recordLoopHolder("chat-history-index:append-extend-slice", Math.round(syncAccumMs));
        syncAccumMs = 0;
      }

      // If an active chat appended more newline-terminated lines to the same
      // inode while the prefix proof or suffix scan yielded, extend through the
      // new tail instead of throwing and re-hashing the whole prefix.
      let fdSnapshot: FileSnapshot;
      let pathSnapshot: FileSnapshot;
      try {
        fdSnapshot = snapshotFd(handle.fd);
        pathSnapshot = snapshotPath(header.transcriptPath);
      } catch {
        throw new TranscriptChangedError();
      }
      if (!snapshotsEqual(fdSnapshot, currentSnapshot) || !snapshotsEqual(pathSnapshot, currentSnapshot)) {
        const canCatchUpAppend =
          growthPasses < ASYNC_BUILD_MAX_GROWTH_PASSES &&
          getInvalidationGeneration(state, normalizedPath) === startInvalidationGen &&
          fdSnapshot.dev === currentSnapshot.dev &&
          fdSnapshot.ino === currentSnapshot.ino &&
          fdSnapshot.birthtimeNs === currentSnapshot.birthtimeNs &&
          snapshotsEqual(fdSnapshot, pathSnapshot) &&
          fdSnapshot.size > currentSnapshot.size;
        if (canCatchUpAppend) {
          const lastTailByte = Buffer.alloc(1);
          await readExactAsync(handle, lastTailByte, 0, 1, fdSnapshot.size - 1);
          if (lastTailByte[0] !== NL) {
            cleanupMidSuffixRows();
            return null;
          }
          currentSnapshot = fdSnapshot;
          growthPasses += 1;
          continue;
        }
        throw new TranscriptChangedError();
      }
      break;
    }
    if (carry.length) {
      const workStart = performance.now();
      emit(carry, carryStart);
      recordLoopHolder("chat-history-index:append-extend-slice", Math.round(performance.now() - workStart));
    }

    const finalTxStart = Date.now();
    const next = inTransaction(() => {
      assertHeaderUnchanged();
      assertStableSnapshot(handle.fd, header.transcriptPath, currentSnapshot);
      for (const params of pendingRows) {
        insertStmt.run(...params);
      }
      pendingRows = [];
      const tailChecksum = lastLine ? createHash("sha1").update(lastLine).digest("hex") : header.tailChecksum;
      const updated: IndexHeader = {
        ...header,
        ...snapshotFields(currentSnapshot),
        prefixDigest: prefixSample.digest(),
        tailChecksum,
        itemCount,
        playerOneSessionVersion,
        usageEpoch: usageState.epoch,
        usageInput: usageState.input,
        usageOutput: usageState.output,
        usageCacheRead: usageState.cacheRead,
        usageCacheWrite: usageState.cacheWrite,
      };
      writeHeader(updated);
      return updated;
    });
    recordLoopHolder("chat-history-index:append-extend-slice", Date.now() - finalTxStart);

    rememberHashState(next, prefixSample);
    if (suffixAlreadyHashed && growthPasses === 0) {
      runtimeCache().certifiedAppendHits += 1;
    }
    return { value: next, snapshot: currentSnapshot };
  } catch (error) {
    cleanupMidSuffixRows();
    throw error;
  } finally {
    if (activeTokens.get(header.sessionId)?.token === extendToken) {
      activeTokens.delete(header.sessionId);
    }
  }
}

function missingHeader(sessionId: string, transcriptPath: string): IndexHeader {
  return {
    sessionId,
    transcriptPath,
    schemaVersion: SCHEMA_VERSION,
    lineage: null,
    fileSize: 0,
    mtimeMs: 0,
    mtimeNs: null,
    ctimeNs: null,
    birthtimeNs: null,
    fileDev: null,
    fileIno: null,
    prefixDigest: null,
    tailChecksum: null,
    itemCount: 0,
    playerOneSessionVersion: null,
    usageEpoch: 0,
    usageInput: 0,
    usageOutput: 0,
    usageCacheRead: 0,
    usageCacheWrite: 0,
  };
}

/** Ensure the index for this session reflects the current file. Returns the
 *  validated header (itemCount 0 if the file is missing/empty). */
function ensureFresh(
  sessionId: string,
  transcriptPath: string,
  requestedPlayerOneSessionVersion?: number,
  sessionKey?: string,
): IndexHeader {
  const normalizedPath = resolvePath(transcriptPath);
  const authoritativePlayerOneSessionVersion = normalizePlayerOneSessionVersion(requestedPlayerOneSessionVersion);
  const locatorSessionKey = resolveSessionKeyBestEffort(sessionId, sessionKey) ?? undefined;
  if (!existsSync(transcriptPath)) {
    dropIndex(sessionId);
    runtimeCache().invalidatedPaths.delete(normalizedPath);
    return missingHeader(sessionId, transcriptPath);
  }

  try {
    return withStableFile(transcriptPath, (fd, snapshot) => {
      if (runtimeCache().invalidatedPaths.has(normalizedPath) || readLocatorState(locatorSessionKey) === "stale") {
        const rebuilt = buildFull(
          sessionId,
          transcriptPath,
          fd,
          snapshot,
          authoritativePlayerOneSessionVersion,
          locatorSessionKey,
        );
        runtimeCache().invalidatedPaths.delete(normalizedPath);
        return rebuilt;
      }
      const header = getHeader(sessionId);

      if (
        header &&
        header.transcriptPath === transcriptPath &&
        headerMatchesSnapshot(header, snapshot) &&
        (authoritativePlayerOneSessionVersion === undefined ||
          header.playerOneSessionVersion === authoritativePlayerOneSessionVersion)
      ) {
        markLocatorReadyBestEffort(locatorSessionKey, header.itemCount);
        return header;
      }

      if (
        header &&
        header.transcriptPath === transcriptPath &&
        headerHasStableIdentity(header) &&
        (authoritativePlayerOneSessionVersion === undefined ||
          header.playerOneSessionVersion === authoritativePlayerOneSessionVersion) &&
        snapshot.size > header.fileSize
      ) {
        const extended = appendExtend(header, fd, snapshot, locatorSessionKey);
        if (extended) {
          markLocatorReadyBestEffort(locatorSessionKey, extended.itemCount);
          return extended;
        }
      }

      // Shrink, replacement, same-size mutation, schema upgrade, incomplete
      // line growth, or failed prefix proof are all new lineages.
      return buildFull(
        sessionId,
        transcriptPath,
        fd,
        snapshot,
        authoritativePlayerOneSessionVersion,
        locatorSessionKey,
      );
    });
  } catch (error) {
    if (isRetryableSnapshotError(error) && !existsSync(transcriptPath)) {
      dropIndex(sessionId);
      return missingHeader(sessionId, transcriptPath);
    }
    throw error;
  }
}

async function ensureFreshAsyncUncoalesced(
  sessionId: string,
  transcriptPath: string,
  requestedPlayerOneSessionVersion?: number,
  sessionKey?: string,
): Promise<IndexHeader> {
  const normalizedPath = resolvePath(transcriptPath);
  const authoritativePlayerOneSessionVersion = normalizePlayerOneSessionVersion(requestedPlayerOneSessionVersion);
  const locatorSessionKey = resolveSessionKeyBestEffort(sessionId, sessionKey) ?? undefined;
  if (!existsSync(transcriptPath)) {
    dropIndex(sessionId);
    runtimeCache().invalidatedPaths.delete(normalizedPath);
    return missingHeader(sessionId, transcriptPath);
  }

  try {
    return await withStableFileAsync(transcriptPath, async (handle, snapshot) => {
      const state = runtimeCache();
      const startInvalidationGen = getInvalidationGeneration(state, normalizedPath);
      if (state.invalidatedPaths.has(normalizedPath) || readLocatorState(locatorSessionKey) === "stale") {
        const rebuilt = await buildFullAsync(
          sessionId,
          transcriptPath,
          handle,
          snapshot,
          startInvalidationGen,
          authoritativePlayerOneSessionVersion,
          locatorSessionKey,
        );
        if (getInvalidationGeneration(state, normalizedPath) === startInvalidationGen) {
          state.invalidatedPaths.delete(normalizedPath);
        }
        return rebuilt;
      }
      const header = getHeader(sessionId);

      if (
        header &&
        header.transcriptPath === transcriptPath &&
        headerMatchesSnapshot(header, snapshot) &&
        (authoritativePlayerOneSessionVersion === undefined ||
          header.playerOneSessionVersion === authoritativePlayerOneSessionVersion)
      ) {
        markLocatorReadyBestEffort(locatorSessionKey, header.itemCount);
        return { value: header, snapshot };
      }

      if (
        header &&
        header.transcriptPath === transcriptPath &&
        headerHasStableIdentity(header) &&
        (authoritativePlayerOneSessionVersion === undefined ||
          header.playerOneSessionVersion === authoritativePlayerOneSessionVersion) &&
        snapshot.size > header.fileSize
      ) {
        const extended = await appendExtendAsync(header, handle, snapshot, startInvalidationGen, locatorSessionKey);
        if (extended) {
          markLocatorReadyBestEffort(locatorSessionKey, extended.value.itemCount);
          return extended;
        }
      }

      return await buildFullAsync(
        sessionId,
        transcriptPath,
        handle,
        snapshot,
        startInvalidationGen,
        authoritativePlayerOneSessionVersion,
        locatorSessionKey,
      );
    });
  } catch (error) {
    if (isRetryableSnapshotError(error) && !existsSync(transcriptPath)) {
      dropIndex(sessionId);
      return missingHeader(sessionId, transcriptPath);
    }
    throw error;
  }
}

async function ensureFreshAsync(
  sessionId: string,
  transcriptPath: string,
  requestedPlayerOneSessionVersion?: number,
  sessionKey?: string,
): Promise<IndexHeader> {
  const normalizedPath = resolvePath(transcriptPath);
  const authoritativePlayerOneSessionVersion = normalizePlayerOneSessionVersion(requestedPlayerOneSessionVersion);
  const state = runtimeCache();
  state.ensureFreshInFlight ??= new Map();
  const inFlightMap = state.ensureFreshInFlight;

  while (true) {
    const existing = inFlightMap.get(sessionId);
    if (!existing) {
      break;
    }
    const currentGen = getInvalidationGeneration(state, normalizedPath);
    if (
      existing.normalizedPath === normalizedPath &&
      existing.authoritativePlayerOneSessionVersion === authoritativePlayerOneSessionVersion &&
      existing.invalidationGen === currentGen
    ) {
      return await existing.promise;
    }
    try {
      await existing.promise;
    } catch {
      // Wait for the conflicting in-flight scan to settle before starting ours.
    }
  }

  const invalidationGen = getInvalidationGeneration(state, normalizedPath);
  const entry = {
    normalizedPath,
    authoritativePlayerOneSessionVersion,
    invalidationGen,
    promise: ensureFreshAsyncUncoalesced(sessionId, transcriptPath, requestedPlayerOneSessionVersion, sessionKey),
  };
  inFlightMap.set(sessionId, entry);
  try {
    return await entry.promise;
  } finally {
    if (inFlightMap.get(sessionId) === entry) {
      inFlightMap.delete(sessionId);
    }
  }
}

export type SessionTranscriptStats = {
  /** Current transcript size from the validated locator snapshot. */
  transcriptBytes: number;
  /** Rows that occupy a chat-history sequence slot. */
  itemCount: number;
  messageCount: number;
  compactionCount: number;
};

function readSessionTranscriptStatsForHeader(sessionId: string, header: IndexHeader): SessionTranscriptStats {
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT kind, COUNT(*) AS count
         FROM chat_history_offsets
        WHERE sessionId = ? AND seq <= ?
        GROUP BY kind`,
    )
    .all(...sqlParams(sessionId, header.itemCount)) as Array<{ kind: unknown; count: unknown }>;
  const countByKind = new Map(
    rows.map((row) => [textFromUnknown(row.kind ?? ""), Math.max(0, Number(row.count ?? 0))]),
  );
  return {
    transcriptBytes: header.fileSize,
    itemCount: header.itemCount,
    messageCount: countByKind.get("message") ?? 0,
    compactionCount: countByKind.get("compaction") ?? 0,
  };
}

/**
 * Return current transcript statistics without materialising transcript content.
 * A current locator is an indexed point read. Missing or stale locators rebuild
 * through the yielding fixed-chunk streaming path before these counts return.
 */
export async function getSessionTranscriptStats(params: {
  sessionId: string;
  transcriptPath: string;
  sessionKey?: string;
  playerOneSessionVersion?: number;
}): Promise<SessionTranscriptStats> {
  const header = await ensureFreshAsync(
    params.sessionId,
    params.transcriptPath,
    params.playerOneSessionVersion,
    params.sessionKey,
  );
  return readSessionTranscriptStatsForHeader(params.sessionId, header);
}

// ---------------------------------------------------------------------------
// Reconstruct a stored line back into a gateway-shaped message
// ---------------------------------------------------------------------------

function attachPlayerOneMeta(message: unknown, meta: Record<string, unknown>): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return message;
  }
  const rec = message as Record<string, unknown>;
  const existing =
    rec.__playerOne && typeof rec.__playerOne === "object" && !Array.isArray(rec.__playerOne)
      ? (rec.__playerOne as Record<string, unknown>)
      : {};
  const clientMessageId = readClientMessageId(rec);
  const replyToMessage = readReplyToMessageFlag(rec);
  const uiResponse = readUiResponseStamp(rec);
  const projected = { ...rec };
  delete projected.clientMessageId;
  delete projected.replyToMessage;
  delete projected.uiResponse;
  return {
    ...projected,
    __playerOne: {
      ...existing,
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(replyToMessage ? { replyToMessage: true } : {}),
      ...(uiResponse ? { uiResponse } : {}),
      ...meta,
    },
  };
}

/** Extract the comparable value off a marker line — provider/modelId for
 *  model markers, thinkingLevel for thinking markers — from either record
 *  shape (pi-native or the runner's custom snapshot). */
function parseMarkerValue(
  text: string,
  kind: OffsetItemKind,
): {
  provider?: string;
  modelId?: string;
  credentialType?: string;
  accountKind?: string;
  level?: string;
} | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const data =
    parsed.type === "custom" && parsed.data && typeof parsed.data === "object"
      ? (parsed.data as Record<string, unknown>)
      : parsed;
  if (kind === "model_change") {
    return {
      provider: typeof data.provider === "string" ? data.provider : undefined,
      modelId: typeof data.modelId === "string" ? data.modelId : undefined,
      credentialType: typeof data.credentialType === "string" ? data.credentialType : undefined,
      accountKind: typeof data.accountKind === "string" ? data.accountKind : undefined,
    };
  }
  return { level: typeof data.thinkingLevel === "string" ? data.thinkingLevel : undefined };
}

function reconstruct(text: string, seq: number, kind: OffsetItemKind, opts?: { thinkingLevel?: string }): unknown {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }

  if (kind === "compaction" || parsed.type === "compaction") {
    const ts = typeof parsed.timestamp === "string" ? Date.parse(parsed.timestamp) : Number.NaN;
    return {
      role: "system",
      content: [{ type: "text", text: "Compaction" }],
      timestamp: Number.isFinite(ts) ? ts : null,
      __playerOne: {
        kind: "compaction",
        id: typeof parsed.id === "string" ? parsed.id : undefined,
        seq,
      },
    };
  }

  if (kind === "model_change") {
    const data =
      parsed.type === "custom" && parsed.data && typeof parsed.data === "object"
        ? (parsed.data as Record<string, unknown>)
        : parsed;
    const provider = typeof data.provider === "string" ? data.provider : undefined;
    const modelId = typeof data.modelId === "string" ? data.modelId : undefined;
    const credentialType = typeof data.credentialType === "string" ? data.credentialType : undefined;
    const accountKind =
      data.accountKind === "api" || data.accountKind === "subscription" || data.accountKind === "included"
        ? data.accountKind
        : undefined;
    // Only the runner's `model-snapshot` carries an actor; pi-native records
    // and pre-#331 snapshots do not.
    const initiatedBy = readModelInitiatedBy(data.initiatedBy);
    if (!provider && !modelId) {
      return null;
    }
    const ts = toMs(parsed.timestamp) ?? (typeof data.timestamp === "number" ? data.timestamp : null);
    // Text format mirrors the core reader's modelSwitchText (session-utils.fs.ts).
    const level = opts?.thinkingLevel;
    const label = modelId ?? provider;
    const withEffort = level ? `Switched to ${label} · effort ${level}` : `Switched to ${label}`;
    return {
      role: "system",
      content: [
        {
          type: "text",
          text: `${withEffort}${modelSwitchActorSuffix(initiatedBy)}`,
        },
      ],
      timestamp: ts ?? Date.now(),
      __playerOne: {
        kind: "model_change",
        id: typeof parsed.id === "string" ? parsed.id : undefined,
        seq,
        ...(provider ? { provider } : {}),
        ...(modelId ? { modelId } : {}),
        ...(credentialType ? { credentialType } : {}),
        ...(accountKind ? { accountKind } : {}),
        ...(initiatedBy ? { initiatedBy } : {}),
        ...(level ? { thinkingLevel: level } : {}),
      },
    };
  }

  if (kind === "thinking_change") {
    const data =
      parsed.type === "custom" && parsed.data && typeof parsed.data === "object"
        ? (parsed.data as Record<string, unknown>)
        : parsed;
    const level = typeof data.thinkingLevel === "string" ? data.thinkingLevel : undefined;
    if (!level) {
      return null;
    }
    const ts = toMs(parsed.timestamp) ?? (typeof data.timestamp === "number" ? data.timestamp : null);
    return {
      role: "system",
      content: [{ type: "text", text: `Effort → ${level}` }],
      timestamp: ts ?? Date.now(),
      __playerOne: {
        kind: "thinking_level_change",
        id: typeof parsed.id === "string" ? parsed.id : undefined,
        seq,
        thinkingLevel: level,
      },
    };
  }

  if (parsed.message) {
    return attachPlayerOneMeta(parsed.message, {
      ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
      seq,
    });
  }

  const projectedMidTurnText = parsed.type === "custom_message" ? readDisplayedMidTurnText(parsed) : null;
  if (projectedMidTurnText) {
    const clientMessageId = readMidTurnClientMessageId(parsed);
    const replyToMessage = readMidTurnReplyToMessageFlag(parsed);
    const inputProvenance = readMidTurnInputProvenance(parsed);
    const uiResponse = readMidTurnUiResponse(parsed);
    const teamChat = readMidTurnTeamChatRecord(parsed);
    return {
      role: "user",
      content: projectedMidTurnText,
      timestamp: toMs(parsed.timestamp) ?? Date.now(),
      ...(inputProvenance ? { provenance: inputProvenance } : {}),
      ...(teamChat ? { teamChat } : {}),
      __playerOne: {
        ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
        seq,
        ...(clientMessageId ? { clientMessageId } : {}),
        ...(replyToMessage ? { replyToMessage: true } : {}),
        ...(uiResponse ? { uiResponse } : {}),
      },
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Public read API
// ---------------------------------------------------------------------------

type OffsetRow = {
  seq: number;
  byteStart: number;
  byteLen: number;
  kind: OffsetItemKind;
  role: string | null;
  timestampMs: number | null;
  entryId?: string | null;
  turnNo?: number | null;
  toolCallId?: string | null;
  toolName?: string | null;
  toolResultIsError?: number | null;
  usageEpoch?: number | null;
  usageInput?: number | null;
  usageOutput?: number | null;
  usageCacheRead?: number | null;
  usageCacheWrite?: number | null;
};

/** The offset columns a row is rendered from. */
const OFFSET_ROW_COLUMNS = `seq, byteStart, byteLen, kind, role, timestampMs, entryId, turnNo,
              toolCallId, toolName, toolResultIsError,
              usageEpoch, usageInput, usageOutput, usageCacheRead, usageCacheWrite`;

type ReadSeqRangeResult = {
  messages: unknown[];
  firstSeq: number | null;
  lastSeq: number | null;
  budgetLimited: boolean;
  /** A backward read checked every row below `firstSeq` and none of them
   * renders. False whenever it did not check: forward reads, empty reads, a
   * window that starts at seq 1, or a check that hit its allowance. */
  nothingRendersBelow: boolean;
};

function isOffsetItemKind(value: unknown): value is OffsetItemKind {
  return value === "message" || value === "compaction" || value === "model_change" || value === "thinking_change";
}

function isValidOffsetRow(row: OffsetRow, fileSize: number, expectedSeq?: number): boolean {
  const seq = row.seq;
  const byteStart = row.byteStart;
  const byteLen = row.byteLen;
  return (
    Number.isSafeInteger(seq) &&
    seq >= 1 &&
    (expectedSeq === undefined || seq === expectedSeq) &&
    Number.isSafeInteger(byteStart) &&
    byteStart >= 0 &&
    Number.isSafeInteger(byteLen) &&
    byteLen > 0 &&
    byteStart <= fileSize &&
    byteLen <= fileSize - byteStart &&
    isOffsetItemKind(row.kind)
  );
}

function rejectCorruptOffsets(sessionId: string): never {
  dropIndex(sessionId);
  throw new TranscriptChangedError("Chat history offset index was incomplete or corrupt");
}

function usageLedgerForRow(header: IndexHeader, row: OffsetRow): UsageLedger | undefined {
  if (header.playerOneSessionVersion !== 1 || row.kind !== "message" || row.role !== "assistant") {
    return undefined;
  }
  const values = [row.usageEpoch, row.usageInput, row.usageOutput, row.usageCacheRead, row.usageCacheWrite];
  if (values.some((value) => typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
    rejectCorruptOffsets(header.sessionId);
  }
  return {
    version: USAGE_LEDGER_VERSION,
    epoch: row.usageEpoch as number,
    sinceCompaction: {
      input: row.usageInput as number,
      output: row.usageOutput as number,
      cacheRead: row.usageCacheRead as number,
      cacheWrite: row.usageCacheWrite as number,
    },
  };
}

function historyJsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function oversizedHistoryPlaceholder(row: OffsetRow): Record<string, unknown> {
  return buildOversizedChatHistoryPlaceholder({
    message: {
      role: row.role,
      ...(row.timestampMs !== null ? { timestamp: row.timestampMs } : {}),
      ...(row.toolCallId ? { toolCallId: row.toolCallId } : {}),
      ...(row.toolName ? { toolName: row.toolName } : {}),
      ...(row.toolResultIsError === 0 || row.toolResultIsError === 1 ? { isError: row.toolResultIsError === 1 } : {}),
    },
    seq: row.seq,
    bytes: row.byteLen,
  });
}

/** How far a backward window may read past its byte budget to keep the prompt
 * of the turn the budget cut: at most this many extra rows, and at most this
 * many extra bytes (or half the caller's budget, whichever is smaller). A turn
 * whose start lies further back keeps the plain cut and its prompt arrives
 * through load-older, as before. */
const TURN_START_MAX_EXTRA_ROWS = 8;
const TURN_START_MAX_OVERSHOOT_BYTES = 64 * 1024;

/** How far a backward window looks below itself before it reports that no
 * older history is left: at most this many rows, and at most this many bytes
 * of their stored lines. A session opens with switch markers that render
 * nothing, so a window whose oldest row is the first prompt would otherwise
 * report `hasMore` and send the client for an empty page. Past either
 * allowance the window keeps `hasMore`, as it did before the check existed. */
export const NOTHING_BELOW_MAX_ROWS = 64;
export const NOTHING_BELOW_MAX_BYTES = 32 * 1024;

/** The typed system entries that open a turn of their own: the callbacks the
 * runtime delivers as a turn's input (`InputSystemEntry`), which the chat draws
 * as the card the agent's reply answers (a finished job, a timer, an answered
 * operator request) or which start a hidden worker or recovery turn. A
 * coordinator chat is mostly made of these turns, so without them its replies
 * would never align.
 *
 * Left out, so the walk passes over them as it does over any other typed
 * entry: rows written inside a turn or beside its input (`agent-turn-context`,
 * `inbound-media`, `system-events`, `panel-event`, Sidekick lines, notices, tool
 * guards), and the entries that resume the reply already under way rather than
 * start a new one (`exec-event`, which the UI folds into that reply, operator
 * ruling 2026-09-06; `tool-call-recovery`; `cli-watchdog`; the
 * `compaction-warning` that joins a running turn). A type here that also has a
 * passive phase written mid-turn (an approval `requested`, an operator request
 * `sent`) stops the walk on that visible card, which still heads what follows. */
const TURN_OPENING_SYSTEM_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "share-wake",
  "timer-callback",
  "lock",
  "run-result",
  "harness-work-lost",
  "open-wait",
  "wait-ended",
  "job-completion",
  "job-cancelled",
  "job-cancelled-stop",
  "backup-job",
  "memory-copy",
  "scheduled-task-alert",
  "operator-request",
  "exec-approval",
  "vault-approval",
  "permission-request",
  "browser-handback",
  "browser-control-request",
  "audio-transcript-ready",
  "onboarding-kickoff",
  "storage-cleanup-requested",
  "connection-status",
  "connection-setup",
  "gateway-restart",
  "gateway-restart-released",
  "notification-event",
  "place-event",
  "acp-progress",
  "session-end",
  "team-chat-undelivered",
  "prepared-agent-task",
  "prepared-agent-result",
  "engram-session-context",
] satisfies readonly SystemEntryType[]);

/** Does this row open a turn in the chat? Words somebody sent (the operator, a
 * teammate, a flow, a steer sent mid-turn) do, and so does a typed callback
 * from `TURN_OPENING_SYSTEM_ENTRY_TYPES`. Every other typed system entry is
 * stored as a user row too but sits inside a turn, so it never counts as the
 * start. Assistant, tool-result, compaction and switch-marker rows are always
 * inside a turn. */
function opensTurn(row: OffsetRow, message: unknown): boolean {
  if (row.kind !== "message" || row.role !== "user") {
    return false;
  }
  if (!isTypedSystemEntry(message)) {
    return true;
  }
  const type = readSystemEntryType(message);
  return type !== undefined && TURN_OPENING_SYSTEM_ENTRY_TYPES.has(type);
}

/** Read + reconstruct a contiguous seq range without allocating the byte span
 * between its first and last rows. Backward pages retain the newest suffix;
 * forward pages retain the oldest prefix. A backward page cut by its byte
 * budget mid-turn runs on to that turn's prompt (see `opensTurn` and the
 * allowance above), so it never begins with a reply whose prompt is missing.
 * A backward page also says when nothing below it renders (see
 * `NOTHING_BELOW_MAX_ROWS`), so the session-open prefix is not more history. */
function readSeqRange(
  header: IndexHeader,
  startSeq: number,
  endSeq: number,
  direction: "forward" | "backward",
  requestedMaxBytes?: number,
): ReadSeqRangeResult {
  const { sessionId, transcriptPath } = header;
  const rows = getPlayerOneDb()
    .prepare(
      `SELECT ${OFFSET_ROW_COLUMNS}
         FROM chat_history_offsets
         WHERE sessionId = ? AND seq BETWEEN ? AND ? ORDER BY seq ASC`,
    )
    .all(...sqlParams(sessionId, startSeq, endSeq)) as OffsetRow[];

  return withStableFile(transcriptPath, (fd, snapshot) => {
    if (!headerMatchesSnapshot(header, snapshot)) {
      throw new TranscriptChangedError();
    }
    const expectedRowCount = endSeq - startSeq + 1;
    if (
      rows.length !== expectedRowCount ||
      rows.some((row, index) => !isValidOffsetRow(row, snapshot.size, startSeq + index))
    ) {
      rejectCorruptOffsets(sessionId);
    }

    const db = getPlayerOneDb();
    const configuredMaxBytes = getMaxChatHistoryMessagesBytes();
    const maxPageBytes =
      requestedMaxBytes === undefined
        ? configuredMaxBytes
        : Math.min(configuredMaxBytes, Math.max(2, Math.floor(requestedMaxBytes)));
    const maxMessageBytes = Math.min(CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES, maxPageBytes);
    const readRowText = (row: OffsetRow): string | null => {
      if (!isValidOffsetRow(row, snapshot.size)) {
        rejectCorruptOffsets(sessionId);
      }
      if (row.byteLen > maxMessageBytes) {
        return null;
      }
      const buf = Buffer.alloc(row.byteLen);
      readExact(fd, buf, 0, buf.length, row.byteStart);
      return buf.toString("utf8");
    };
    const rowAt = (seq: number): OffsetRow | undefined => {
      const row = db
        .prepare(
          `SELECT seq, kind, byteStart, byteLen, role, timestampMs FROM chat_history_offsets
             WHERE sessionId = ? AND seq = ?`,
        )
        .get(...sqlParams(sessionId, seq)) as OffsetRow | undefined;
      if (row && !isValidOffsetRow(row, snapshot.size, seq)) {
        rejectCorruptOffsets(sessionId);
      }
      return row;
    };
    const prevMarkerRow = (kind: OffsetItemKind, beforeSeq: number): OffsetRow | undefined => {
      const row = db
        .prepare(
          `SELECT seq, kind, byteStart, byteLen, role, timestampMs FROM chat_history_offsets
             WHERE sessionId = ? AND kind = ? AND seq < ? ORDER BY seq DESC LIMIT 1`,
        )
        .get(...sqlParams(sessionId, kind, beforeSeq)) as OffsetRow | undefined;
      if (row && !isValidOffsetRow(row, snapshot.size)) {
        rejectCorruptOffsets(sessionId);
      }
      return row;
    };
    const hasMessageBefore = (seq: number): boolean =>
      Boolean(
        db
          .prepare(
            `SELECT 1 AS hit FROM chat_history_offsets
               WHERE sessionId = ? AND kind = 'message' AND seq < ? LIMIT 1`,
          )
          .get(...sqlParams(sessionId, seq)),
      );
    const markerValueAt = (row: OffsetRow) => {
      const text = readRowText(row);
      return text === null ? null : parseMarkerValue(text, row.kind);
    };

    const renderMemo = new Map<number, boolean>();
    const markerRenders = (row: OffsetRow): boolean => {
      const seq = row.seq;
      const cached = renderMemo.get(seq);
      if (cached !== undefined) {
        return cached;
      }
      let renders = false;
      const prev = prevMarkerRow(row.kind, seq);
      if (prev && hasMessageBefore(seq)) {
        const prevVal = markerValueAt(prev);
        const curVal = markerValueAt(row);
        if (row.kind === "model_change") {
          renders =
            Boolean(curVal && (curVal.provider || curVal.modelId)) &&
            (!prevVal || prevVal.provider !== curVal?.provider || prevVal.modelId !== curVal?.modelId);
        } else {
          renders = Boolean(curVal?.level) && (!prevVal || prevVal.level !== curVal?.level);
        }
      }
      renderMemo.set(seq, renders);
      return renders;
    };

    /** The message one row renders as, or null when it renders nothing (a
     * suppressed switch marker, an unparseable line, a hidden or silent reply). */
    const renderRow = (row: OffsetRow): unknown => {
      let stampLevel: string | undefined;
      if (row.kind === "model_change" || row.kind === "thinking_change") {
        if (!markerRenders(row)) {
          return null;
        }
        if (row.kind === "thinking_change") {
          const before = rowAt(row.seq - 1);
          const after = rowAt(row.seq + 1);
          if (
            (before?.kind === "model_change" && markerRenders(before)) ||
            (after?.kind === "model_change" && markerRenders(after))
          ) {
            return null;
          }
        } else {
          const next = rowAt(row.seq + 1);
          if (next?.kind === "thinking_change") {
            stampLevel = markerValueAt(next)?.level;
          }
          if (!stampLevel) {
            const prevThink = prevMarkerRow("thinking_change", row.seq);
            if (prevThink) {
              stampLevel = markerValueAt(prevThink)?.level;
            }
          }
        }
      }

      const text = readRowText(row);
      const usageLedger = usageLedgerForRow(header, row);
      let message =
        text === null
          ? oversizedHistoryPlaceholder(row)
          : reconstruct(text, row.seq, row.kind, stampLevel ? { thinkingLevel: stampLevel } : undefined);
      if (message != null && usageLedger) {
        message = attachPlayerOneMeta(message, { usageLedger });
      }
      if (message != null && row.kind === "message") {
        message = attachPlayerOneMeta(message, {
          ...(typeof row.entryId === "string" && row.entryId.length > 0 ? { id: row.entryId } : {}),
          seq: row.seq,
          ...(typeof row.timestampMs === "number" && Number.isSafeInteger(row.timestampMs)
            ? { ts: row.timestampMs }
            : {}),
          ...(typeof row.turnNo === "number" && Number.isSafeInteger(row.turnNo) && row.turnNo > 0
            ? { turnNo: row.turnNo }
            : {}),
        });
      }
      if (message != null) {
        message = sanitizeChatHistoryMessages([message])[0] ?? null;
      }
      if (message != null && historyJsonBytes(message) > maxMessageBytes) {
        message = oversizedHistoryPlaceholder(row);
      }
      return message;
    };

    /** Might a row below `seq` render? Reads those rows newest first, through
     * `renderRow`, and answers false only when every one of them renders
     * nothing. More rows than `NOTHING_BELOW_MAX_ROWS`, or more stored bytes
     * than `NOTHING_BELOW_MAX_BYTES`, and it answers true without finishing. */
    const mayRenderBelow = (seq: number): boolean => {
      const count = seq - 1;
      if (count > NOTHING_BELOW_MAX_ROWS) {
        return true;
      }
      const below = db
        .prepare(
          `SELECT ${OFFSET_ROW_COLUMNS}
             FROM chat_history_offsets
             WHERE sessionId = ? AND seq BETWEEN 1 AND ? ORDER BY seq DESC`,
        )
        .all(...sqlParams(sessionId, count)) as OffsetRow[];
      if (below.length !== count || below.some((row, index) => !isValidOffsetRow(row, snapshot.size, count - index))) {
        rejectCorruptOffsets(sessionId);
      }
      let bytes = 0;
      for (const row of below) {
        bytes += row.byteLen;
        if (bytes > NOTHING_BELOW_MAX_BYTES || renderRow(row) != null) {
          return true;
        }
      }
      return false;
    };

    const selectedRows = direction === "forward" ? rows : [...rows].toReversed();
    const selectedMessages: Array<{ row: OffsetRow; message: unknown }> = [];
    let outputBytes = 2;
    let firstProcessedSeq: number | null = null;
    let lastProcessedSeq: number | null = null;
    let budgetLimited = false;
    let cutIndex = -1;
    const markProcessed = (seq: number) => {
      firstProcessedSeq = firstProcessedSeq === null ? seq : Math.min(firstProcessedSeq, seq);
      lastProcessedSeq = lastProcessedSeq === null ? seq : Math.max(lastProcessedSeq, seq);
    };

    for (let index = 0; index < selectedRows.length; index += 1) {
      const row = selectedRows[index];
      const message = renderRow(row);
      if (message != null) {
        const messageBytes = historyJsonBytes(message) + (selectedMessages.length > 0 ? 1 : 0);
        if (outputBytes + messageBytes > maxPageBytes) {
          budgetLimited = true;
          cutIndex = index;
          break;
        }
        outputBytes += messageBytes;
        selectedMessages.push({ row, message });
      }
      markProcessed(row.seq);
    }
    // The row the byte budget stopped at renders, and it stays below the
    // window unless the turn alignment takes it in.
    let renderedRowBelow = budgetLimited;

    // Turn alignment. A backward window that the byte budget cut inside a turn
    // would begin with a reply whose prompt is missing: the chat paints the
    // reply alone and the prompt pops in when load-older pages it a moment
    // later. Read on past the cut to the row that opened the turn, all or
    // nothing, within a small row and byte allowance. Only the byte budget is
    // overridden: the walk stays inside the requested seq range, so `limit`
    // still bounds the count, and never passes the server's frame ceiling.
    // Every row it adds is contiguous with the window, so the window's oldest
    // seq stays the exact cursor load-older continues from.
    const oldest = selectedMessages.at(-1);
    if (direction === "backward" && budgetLimited && oldest && !opensTurn(oldest.row, oldest.message)) {
      const ceiling = Math.min(
        configuredMaxBytes,
        maxPageBytes + Math.min(TURN_START_MAX_OVERSHOOT_BYTES, Math.floor(maxPageBytes / 2)),
      );
      const run: Array<{ row: OffsetRow; message: unknown }> = [];
      let runBytes = outputBytes;
      let reachedTurnStart = false;
      for (let index = cutIndex; index < selectedRows.length && run.length < TURN_START_MAX_EXTRA_ROWS; index += 1) {
        const row = selectedRows[index];
        const message = renderRow(row);
        if (message != null) {
          runBytes += historyJsonBytes(message) + 1;
          if (runBytes > ceiling) {
            break;
          }
        }
        run.push({ row, message });
        if (message != null && opensTurn(row, message)) {
          reachedTurnStart = true;
          break;
        }
      }
      if (reachedTurnStart) {
        for (const entry of run) {
          if (entry.message != null) {
            selectedMessages.push(entry);
          }
          markProcessed(entry.row.seq);
        }
        // Rows below the turn start are still unread only if it was not the
        // first row of the range.
        budgetLimited = (run.at(-1)?.row.seq ?? startSeq) > startSeq;
        renderedRowBelow = false;
      }
    }

    if (selectedMessages.length > 0 && direction === "backward") {
      selectedMessages.reverse();
    }
    const result: ReadSeqRangeResult = {
      messages: selectedMessages.map((entry) => entry.message),
      firstSeq: firstProcessedSeq,
      lastSeq: lastProcessedSeq,
      budgetLimited,
      nothingRendersBelow: false,
    };

    // Nothing below. A session opens with rows that render nothing (the
    // model and effort markers of the session-open prefix), so a backward
    // window whose oldest row is the session's first prompt still has rows
    // under it. Reporting `hasMore` for them sends the client for a page that
    // comes back empty, and the chat holds its reveal until it does. Read the
    // rows below the window through the same renderer and report when none of
    // them shows anything; load-older from this window would walk the same
    // rows to an empty page, so the two agree. An empty read skips the check:
    // the caller walks older past it anyway.
    if (
      direction === "backward" &&
      result.messages.length > 0 &&
      !renderedRowBelow &&
      result.firstSeq !== null &&
      result.firstSeq > 1
    ) {
      result.nothingRendersBelow = !mayRenderBelow(result.firstSeq);
    }
    return result;
  });
}

type LocatorOffsetRow = {
  seq: number;
  byteStart: number;
  byteLen: number;
  kind: OffsetItemKind;
  role: string | null;
  timestampMs: number | null;
  entryId: string | null;
  turnNo: number | null;
};

type EntryLocatorResult = { row: LocatorOffsetRow } | { resolution: HistoryResolution };

type SessionLocatorProgress = {
  state: SessionLocatorState;
  cursorSeq: number;
  attempts: number;
};

type SessionLocatorCatchupCandidate = {
  sessionKey: string;
  sessionId: string;
  transcriptPath: string;
};

export type SessionLocatorCatchupSliceResult =
  | { status: "idle" }
  | { status: "reclaimed"; rows: number }
  | { status: "skipped_foreground"; sessionKey: string }
  | { status: "indexing"; sessionKey: string; cursorSeq: number; rows: number }
  | { status: "ready"; sessionKey: string; cursorSeq: number; rows: number }
  | { status: "stale"; sessionKey: string }
  | { status: "failed"; sessionKey: string; reason: string };

class SessionLocatorStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionLocatorStaleError";
  }
}

function isSessionLocatorState(value: unknown): value is SessionLocatorState {
  return value === "unindexed" || value === "indexing" || value === "ready" || value === "stale" || value === "failed";
}

function readLocatorProgress(sessionKey: string | undefined): SessionLocatorProgress | null {
  if (!sessionKey) {
    return null;
  }
  try {
    const row = getPlayerOneDb()
      .prepare(`SELECT state, cursorSeq, attempts FROM session_locator_state WHERE sessionKey = ?`)
      .get(sessionKey) as { state?: unknown; cursorSeq?: unknown; attempts?: unknown } | undefined;
    if (!row || !isSessionLocatorState(row.state)) {
      return null;
    }
    const cursorSeq = Number(row.cursorSeq);
    const attempts = Number(row.attempts);
    return {
      state: row.state,
      cursorSeq: Number.isSafeInteger(cursorSeq) && cursorSeq >= 0 ? cursorSeq : 0,
      attempts: Number.isSafeInteger(attempts) && attempts >= 0 ? attempts : 0,
    };
  } catch {
    return { state: "failed", cursorSeq: 0, attempts: 0 };
  }
}

function readLocatorState(sessionKey: string | undefined): SessionLocatorState | null {
  return readLocatorProgress(sessionKey)?.state ?? null;
}

function trimLocatorPriorityHints(hints: Map<string, true>): void {
  while (hints.size > MAX_LOCATOR_PRIORITY_HINTS) {
    const oldest = hints.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    hints.delete(oldest);
  }
}

function queueLocatorPriorityHint(sessionKey: string, reason: SessionLocatorPriorityReason): void {
  const hints = reason === "resolver" ? locatorCatchupRuntime().resolverHints : locatorCatchupRuntime().watchedHints;
  hints.delete(sessionKey);
  hints.set(sessionKey, true);
  trimLocatorPriorityHints(hints);
  wakeSessionLocatorCatchup();
}

function writeLocatorReady(sessionKey: string, cursorSeq: number): void {
  const boundedCursor = Math.max(0, Math.floor(cursorSeq));
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_locator_state
         (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
       VALUES (?, 'ready', ?, ?, 0, NULL)
       ON CONFLICT(sessionKey) DO UPDATE SET
         state = 'ready',
         cursorSeq = excluded.cursorSeq,
         updatedAt = excluded.updatedAt,
         attempts = 0,
         lastError = NULL`,
    )
    .run(...sqlParams(sessionKey, boundedCursor, new Date().toISOString()));
}

function markLocatorReadyBestEffort(sessionKey: string | undefined, cursorSeq: number): void {
  if (!sessionKey) {
    return;
  }
  const boundedCursor = Math.max(0, Math.floor(cursorSeq));
  const current = readLocatorProgress(sessionKey);
  if (current?.state === "ready" && current.cursorSeq === boundedCursor) {
    return;
  }
  try {
    writeLocatorReady(sessionKey, boundedCursor);
  } catch {
    // Locator state is derived and must never affect a foreground read.
  }
}

function markLocatorIndexing(sessionKey: string, cursorSeq: number): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_locator_state
         (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
       VALUES (?, 'indexing', ?, ?, 0, NULL)
       ON CONFLICT(sessionKey) DO UPDATE SET
         state = 'indexing',
         cursorSeq = MAX(COALESCE(session_locator_state.cursorSeq, 0), excluded.cursorSeq),
         updatedAt = excluded.updatedAt,
         lastError = NULL`,
    )
    .run(...sqlParams(sessionKey, Math.max(0, cursorSeq), new Date().toISOString()));
}

function markLocatorStaleBestEffort(sessionKey: string | undefined): void {
  if (!sessionKey) {
    return;
  }
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_locator_state
           (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
         VALUES (?, 'stale', 0, ?, 0, NULL)
         ON CONFLICT(sessionKey) DO UPDATE SET
           state = 'stale',
           cursorSeq = 0,
           updatedAt = excluded.updatedAt,
           lastError = NULL`,
      )
      .run(...sqlParams(sessionKey, new Date().toISOString()));
  } catch {
    // The next foreground snapshot check remains authoritative.
  }
}

function normalizeLocatorFailure(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message.slice(0, 240);
  }
  return "locator_catchup_failed";
}

function markLocatorFailedBestEffort(sessionKey: string, cursorSeq: number, error: unknown): string {
  const reason = normalizeLocatorFailure(error);
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_locator_state
           (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
         VALUES (?, 'failed', ?, ?, 1, ?)
         ON CONFLICT(sessionKey) DO UPDATE SET
           state = 'failed',
           cursorSeq = MAX(COALESCE(session_locator_state.cursorSeq, 0), excluded.cursorSeq),
           updatedAt = excluded.updatedAt,
           attempts = COALESCE(session_locator_state.attempts, 0) + 1,
           lastError = excluded.lastError`,
      )
      .run(...sqlParams(sessionKey, Math.max(0, cursorSeq), new Date().toISOString(), reason));
  } catch {
    // Metrics still record the failure when the state database is unavailable.
  }
  return reason;
}

/**
 * Raise a session in the low-priority catch-up order. Watched and surface
 * hints share the same priority tier; resolver misses are the next tier.
 */
export function prioritizeSessionLocator(sessionKey: string, reason: SessionLocatorPriorityReason): void {
  const normalized = sessionKey.trim();
  if (!normalized) {
    return;
  }
  queueLocatorPriorityHint(normalized, reason);
  if (reason === "resolver") {
    markLocatorUnindexedBestEffort(normalized, 0);
    return;
  }
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_locator_state
           (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
         VALUES (?, 'unindexed', 0, ?, 0, NULL)
         ON CONFLICT(sessionKey) DO UPDATE SET updatedAt = excluded.updatedAt`,
      )
      .run(...sqlParams(normalized, new Date().toISOString()));
  } catch {
    // An in-memory hint is enough for this process; persistence is best effort.
  }
}

function markLocatorUnindexedBestEffort(sessionKey: string | undefined, cursorSeq: number): void {
  if (!sessionKey) {
    return;
  }
  queueLocatorPriorityHint(sessionKey, "resolver");
  try {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_locator_state
           (sessionKey, state, cursorSeq, updatedAt, attempts, lastError)
         VALUES (?, 'unindexed', ?, ?, 0, NULL)
         ON CONFLICT(sessionKey) DO UPDATE SET
           state = CASE
             WHEN session_locator_state.state = 'ready' THEN 'stale'
             WHEN session_locator_state.state = 'failed' THEN 'unindexed'
             ELSE session_locator_state.state
           END,
           cursorSeq = CASE
             WHEN session_locator_state.state = 'ready'
               THEN MIN(COALESCE(session_locator_state.cursorSeq, excluded.cursorSeq), excluded.cursorSeq)
             ELSE COALESCE(session_locator_state.cursorSeq, excluded.cursorSeq)
           END,
           updatedAt = excluded.updatedAt,
           attempts = CASE
             WHEN session_locator_state.state = 'failed' THEN 0
             ELSE session_locator_state.attempts
           END,
           lastError = CASE
             WHEN session_locator_state.state = 'failed' THEN NULL
             ELSE session_locator_state.lastError
           END`,
      )
      .run(...sqlParams(sessionKey, Math.max(0, cursorSeq), new Date().toISOString()));
  } catch {
    // A priority hint must never affect history resolution.
  }
}

function candidateForSessionKey(sessionKey: string): SessionLocatorCatchupCandidate | null {
  try {
    return (
      (getPlayerOneDb()
        .prepare(
          `SELECT si.sessionKey, si.sessionId, hi.transcriptPath
             FROM session_index si
             JOIN chat_history_index hi ON hi.sessionId = si.sessionId
            WHERE si.sessionKey = ? AND si.deletedAt IS NULL
            LIMIT 1`,
        )
        .get(sessionKey) as SessionLocatorCatchupCandidate | undefined) ?? null
    );
  } catch {
    return null;
  }
}

function takeHintedCatchupCandidate(hints: Map<string, true>): SessionLocatorCatchupCandidate | null {
  for (const sessionKey of hints.keys()) {
    hints.delete(sessionKey);
    const candidate = candidateForSessionKey(sessionKey);
    if (candidate) {
      return candidate;
    }
  }
  return null;
}

/**
 * #684. This picker used to demand `hi.schemaVersion = SCHEMA_VERSION - 1`, the
 * one version the v6 -> v7 promotion below can walk. That promotion is complete
 * on every install measured (mai and tenant 1a2b3c4e, 2026-09-04: not one row
 * below v7), so the predicate selected nothing and a row left at 'unindexed' or
 * 'indexing' could never be drained.
 *
 * It was never load-bearing. `runCatchupForCandidate` terminates every version
 * it meets in a single slice: the current one marks ready, the previous one
 * promotes, anything older marks stale for the foreground rebuild. Bounding the
 * pick by version could therefore only strand rows, so the bound is now just
 * "not from the future", which a downgraded install could still produce.
 */
function selectPersistedCatchupCandidate(): SessionLocatorCatchupCandidate | null {
  try {
    const retryBefore = new Date(Date.now() - LOCATOR_CATCHUP_FAILED_RETRY_MS).toISOString();
    // One query per state, in the pick's order (indexing, then unindexed, then
    // failed past its retry), each walking idx_session_locator_state_pick in
    // (updatedAt, sessionKey) order. A single query with an OR over the states
    // made the planner scan the whole table and sort it, on every idle pick.
    const pick = getPlayerOneDb().prepare(
      `SELECT sl.sessionKey, si.sessionId, hi.transcriptPath
         FROM session_locator_state sl
         JOIN session_index si ON si.sessionKey = sl.sessionKey
         JOIN chat_history_index hi ON hi.sessionId = si.sessionId
        WHERE sl.state = ?
          AND sl.updatedAt <= ?
          AND si.deletedAt IS NULL
          AND hi.schemaVersion <= ?
        ORDER BY sl.updatedAt ASC, sl.sessionKey ASC
        LIMIT 1`,
    );
    const pickAny = getPlayerOneDb().prepare(
      `SELECT sl.sessionKey, si.sessionId, hi.transcriptPath
         FROM session_locator_state sl
         JOIN session_index si ON si.sessionKey = sl.sessionKey
         JOIN chat_history_index hi ON hi.sessionId = si.sessionId
        WHERE sl.state = ?
          AND si.deletedAt IS NULL
          AND hi.schemaVersion <= ?
        ORDER BY sl.updatedAt ASC, sl.sessionKey ASC
        LIMIT 1`,
    );
    return (
      ((pickAny.get(...sqlParams("indexing", SCHEMA_VERSION)) ??
        pickAny.get(...sqlParams("unindexed", SCHEMA_VERSION)) ??
        pick.get(...sqlParams("failed", retryBefore, SCHEMA_VERSION))) as SessionLocatorCatchupCandidate | undefined) ??
      null
    );
  } catch {
    return null;
  }
}

/**
 * The cold lane picks sessions with no locator row at all, so it is deliberately
 * NOT widened to the current version the way the persisted lane above is. Every
 * session that has ever been read has a row, and a current index needs nothing
 * doing, so admitting the current version here would enqueue a tenant's whole
 * catalogue to write rows that say nothing -- the unbounded sweep #679 removed.
 * Below the current version there is real work, and stranding it was the same
 * defect: `< SCHEMA_VERSION` promotes the previous version and hands anything
 * older to the foreground rebuild.
 */
function selectColdCatchupCandidate(): SessionLocatorCatchupCandidate | null {
  try {
    // The planner drives the pick below from session_index whatever the
    // indexes say, so on a converged install (no header below the current
    // version, the common case) the pick was a scan of every session: 1.8 to
    // 2.1 s of cold reads at boot on a 6,900 session tenant, the block the
    // profiler named as a bare SQLite get. Ask the cheap question first, on
    // the covering index: is there any header to catch up at all?
    const pending = getPlayerOneDb()
      .prepare(`SELECT 1 FROM chat_history_index WHERE schemaVersion < ? LIMIT 1`)
      .get(SCHEMA_VERSION);
    if (!pending) {
      return null;
    }
    return (
      (getPlayerOneDb()
        .prepare(
          `SELECT si.sessionKey, si.sessionId, hi.transcriptPath
             FROM chat_history_index hi
             JOIN session_index si ON si.sessionId = hi.sessionId
             LEFT JOIN session_locator_state sl ON sl.sessionKey = si.sessionKey
            WHERE si.deletedAt IS NULL
              AND hi.schemaVersion < ?
              AND (sl.state IS NULL OR sl.state NOT IN ('ready', 'stale', 'failed'))
            ORDER BY CASE WHEN si.lastTextAt IS NULL THEN 1 ELSE 0 END,
                     si.lastTextAt DESC,
                     si.sessionKey ASC
            LIMIT 1`,
        )
        .get(SCHEMA_VERSION) as SessionLocatorCatchupCandidate | undefined) ?? null
    );
  } catch {
    return null;
  }
}

/**
 * #684. Nothing has ever removed a `session_locator_state` row when its session
 * went, and the pickers above, the compaction-report repair sweep next door and
 * the resolver all reach this table through `session_index`. An orphaned row is
 * therefore invisible to every lane and sits for ever at whatever state it was
 * last left in. Measured 2026-09-04: 8787 rows on mai, 62% of the table, of
 * which 1046 carry the `unindexed` state that issue #684 counted; 2107 and 290
 * on tenant 1a2b3c4e. Not one of them reaches a `chat_history_index` row, which
 * is why no version predicate could ever have drained them.
 *
 * Three kinds of row read as orphans through that join and are not, and each is
 * a way this sweep could do real damage:
 *
 *  - `__title_mirror__:<agentId>`. `chat-catalog/title-cache.ts` keeps every
 *    agent's title reconcile cursor in this table under a synthetic key that
 *    cannot have a session row: 116 live rows on mai, 33 on the tenant. Only
 *    keys shaped like a session key are taken.
 *  - a row a permanent deletion seeded at `reportState = 'pruning'`, which
 *    exists precisely BECAUSE the session is going, and which
 *    `compaction-reports-store` reads to suppress that chat's reports.
 *  - a row younger than the grace period, in case a locator row is ever written
 *    just ahead of its `session_index` row.
 *
 * The locator lane loses nothing durable to the delete. `cursorSeq` matters only
 * mid-promotion, and a session mid-promotion has both a `session_index` and a
 * `chat_history_index` row by construction, so it is never an orphan. Every
 * writer of this table is an upsert that starts from a fresh row. The locked
 * placement table in private-repo/1p/plans/session-locator/ agrees: `session_locator_state` is
 * classed "Operational", backfill and checkpoint state, while the protective
 * latch a rebuild must never touch is `session_turn_state`, which this does not
 * go near.
 */
export function reclaimOrphanLocatorRows(): number {
  try {
    const reclaimBefore = new Date(Date.now() - LOCATOR_ORPHAN_RECLAIM_MIN_AGE_MS).toISOString();
    const result = getPlayerOneDb()
      .prepare(
        `DELETE FROM session_locator_state
           WHERE sessionKey IN (
             SELECT sl.sessionKey
               FROM session_locator_state sl
               LEFT JOIN session_index si ON si.sessionKey = sl.sessionKey
              WHERE si.sessionKey IS NULL
                AND sl.sessionKey LIKE ?
                AND (sl.reportState IS NULL OR sl.reportState <> 'pruning')
                AND MAX(COALESCE(sl.updatedAt, ''), COALESCE(sl.reportUpdatedAt, '')) <= ?
              ORDER BY sl.sessionKey ASC
              LIMIT ?
           )`,
      )
      .run(...sqlParams(LOCATOR_SESSION_KEY_LIKE, reclaimBefore, LOCATOR_ORPHAN_RECLAIM_BATCH_SIZE));
    const changes = Number(result.changes);
    return Number.isSafeInteger(changes) && changes > 0 ? changes : 0;
  } catch {
    // Reclaiming is housekeeping. A database that cannot serve it has larger
    // problems than a stale row, and the next slice tries again.
    return 0;
  }
}

/** The reclaim, gated so an idle pick pays for it only once per rest. */
function reclaimOrphanLocatorRowsWhenDue(): number {
  const runtime = locatorCatchupRuntime();
  if (Date.now() < (runtime.orphanReclaimDueAt ?? 0)) {
    return 0;
  }
  const reclaimed = reclaimOrphanLocatorRows();
  // A full batch says more may be waiting: keep draining at the base cadence.
  runtime.orphanReclaimDueAt =
    reclaimed >= LOCATOR_ORPHAN_RECLAIM_BATCH_SIZE ? 0 : Date.now() + LOCATOR_ORPHAN_RECLAIM_REST_MS;
  return reclaimed;
}

function selectNextCatchupCandidate(): SessionLocatorCatchupCandidate | null {
  const runtime = locatorCatchupRuntime();
  return (
    takeHintedCatchupCandidate(runtime.watchedHints) ??
    takeHintedCatchupCandidate(runtime.resolverHints) ??
    selectPersistedCatchupCandidate() ??
    selectColdCatchupCandidate()
  );
}

function catchupHeadersEqual(expected: IndexHeader, actual: IndexHeader): boolean {
  return (
    expected.sessionId === actual.sessionId &&
    expected.transcriptPath === actual.transcriptPath &&
    expected.schemaVersion === actual.schemaVersion &&
    expected.lineage === actual.lineage &&
    expected.fileSize === actual.fileSize &&
    expected.mtimeNs === actual.mtimeNs &&
    expected.ctimeNs === actual.ctimeNs &&
    expected.birthtimeNs === actual.birthtimeNs &&
    expected.fileDev === actual.fileDev &&
    expected.fileIno === actual.fileIno &&
    expected.prefixDigest === actual.prefixDigest &&
    expected.itemCount === actual.itemCount
  );
}

type LocatorCatchupOffset = {
  seq: number;
  byteStart: number;
  byteLen: number;
  kind: OffsetItemKind;
};

type LocatorCatchupUpdate = {
  seq: number;
  entryId: string | null;
  turnNo: number | null;
};

function isValidCatchupOffset(row: LocatorCatchupOffset, expectedSeq: number, fileSize: number): boolean {
  return (
    Number.isSafeInteger(row.seq) &&
    row.seq === expectedSeq &&
    Number.isSafeInteger(row.byteStart) &&
    row.byteStart >= 0 &&
    Number.isSafeInteger(row.byteLen) &&
    row.byteLen >= 0 &&
    row.byteStart + row.byteLen <= fileSize
  );
}

function readCatchupOffsets(sessionId: string, cursorSeq: number): LocatorCatchupOffset[] {
  return getPlayerOneDb()
    .prepare(
      `SELECT seq, byteStart, byteLen, kind
         FROM chat_history_offsets
        WHERE sessionId = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
    )
    .all(...sqlParams(sessionId, cursorSeq, LOCATOR_CATCHUP_BATCH_SIZE)) as LocatorCatchupOffset[];
}

/** The rows of `offsets` one slice reads: a prefix within the byte budget, never empty. */
function takeCatchupSliceWithinBudget(offsets: LocatorCatchupOffset[]): LocatorCatchupOffset[] {
  let bytes = 0;
  let count = 0;
  for (const row of offsets) {
    if (count > 0 && bytes + row.byteLen > LOCATOR_CATCHUP_SLICE_MAX_BYTES) {
      break;
    }
    bytes += row.byteLen;
    count += 1;
  }
  return offsets.slice(0, count);
}

function runCatchupForCandidate(candidate: SessionLocatorCatchupCandidate): SessionLocatorCatchupSliceResult {
  const runtime = locatorCatchupRuntime();
  if ((runtime.foregroundReads.get(candidate.sessionId) ?? 0) > 0) {
    runtime.stats.skippedForeground += 1;
    return { status: "skipped_foreground", sessionKey: candidate.sessionKey };
  }

  const header = getHeader(candidate.sessionId);
  if (!header) {
    return { status: "idle" };
  }
  // A current index needs no walk: `buildFull` captures entryId and turnNo for
  // every line it writes, so the offsets already hold everything `classifyLine`
  // could extract. Settling the row is the whole of the work, and since #684
  // widened the pickers this is the branch that drains a row the resolver or a
  // watch left behind on a session that was never read again.
  if (header.schemaVersion === SCHEMA_VERSION) {
    markLocatorReadyBestEffort(candidate.sessionKey, header.itemCount);
    return {
      status: "ready",
      sessionKey: candidate.sessionKey,
      cursorSeq: header.itemCount,
      rows: 0,
    };
  }
  if (header.schemaVersion !== SCHEMA_VERSION - 1) {
    markLocatorStaleBestEffort(candidate.sessionKey);
    runtime.stats.stale += 1;
    return { status: "stale", sessionKey: candidate.sessionKey };
  }

  const progress = readLocatorProgress(candidate.sessionKey);
  if (progress?.state === "stale") {
    return { status: "stale", sessionKey: candidate.sessionKey };
  }
  const cursorSeq = progress?.cursorSeq ?? 0;
  if (cursorSeq > header.itemCount) {
    markLocatorStaleBestEffort(candidate.sessionKey);
    runtime.stats.stale += 1;
    return { status: "stale", sessionKey: candidate.sessionKey };
  }

  try {
    const offsets = readCatchupOffsets(candidate.sessionId, cursorSeq);
    if (offsets.length === 0 && cursorSeq < header.itemCount) {
      throw new SessionLocatorStaleError("locator_offset_gap");
    }

    const outcome = withStableFile(candidate.transcriptPath, (fd, snapshot) => {
      if (!headerSnapshotMatches(header, snapshot)) {
        throw new SessionLocatorStaleError("locator_transcript_changed");
      }

      const updates: LocatorCatchupUpdate[] = [];
      let expectedSeq = cursorSeq + 1;
      for (const row of takeCatchupSliceWithinBudget(offsets)) {
        if (!isValidCatchupOffset(row, expectedSeq, snapshot.size)) {
          throw new SessionLocatorStaleError("locator_offset_mismatch");
        }
        const buffer = Buffer.alloc(row.byteLen);
        readExact(fd, buffer, 0, buffer.length, row.byteStart);
        const info = classifyLine(buffer.toString("utf8"));
        if (!info || info.kind !== row.kind) {
          throw new SessionLocatorStaleError("locator_record_mismatch");
        }
        updates.push({ seq: row.seq, entryId: info.entryId, turnNo: info.turnNo });
        expectedSeq += 1;
      }

      assertStableSnapshot(fd, candidate.transcriptPath, snapshot);
      const nextCursor = updates.at(-1)?.seq ?? cursorSeq;
      const complete = nextCursor === header.itemCount;
      inTransaction(() => {
        const currentHeader = getHeader(candidate.sessionId);
        if (!currentHeader || !catchupHeadersEqual(header, currentHeader)) {
          throw new SessionLocatorStaleError("locator_header_changed");
        }
        const updateOffset = getPlayerOneDb().prepare(
          `UPDATE chat_history_offsets
              SET entryId = COALESCE(entryId, ?), turnNo = COALESCE(turnNo, ?)
            WHERE sessionId = ? AND seq = ?`,
        );
        for (const update of updates) {
          updateOffset.run(...sqlParams(update.entryId, update.turnNo, candidate.sessionId, update.seq));
        }
        if (complete) {
          const promoted = getPlayerOneDb()
            .prepare(
              `UPDATE chat_history_index
                  SET schemaVersion = ?, updatedAt = ?
                WHERE sessionId = ? AND schemaVersion = ?`,
            )
            .run(...sqlParams(SCHEMA_VERSION, new Date().toISOString(), candidate.sessionId, header.schemaVersion));
          if (Number(promoted.changes) !== 1) {
            throw new SessionLocatorStaleError("locator_header_promotion_race");
          }
          writeLocatorReady(candidate.sessionKey, nextCursor);
        } else {
          markLocatorIndexing(candidate.sessionKey, nextCursor);
        }
      });
      return { nextCursor, complete, rows: updates.length };
    });

    runtime.stats.slices += 1;
    runtime.stats.rows += outcome.rows;
    if (outcome.complete) {
      runtime.stats.ready += 1;
      return {
        status: "ready",
        sessionKey: candidate.sessionKey,
        cursorSeq: outcome.nextCursor,
        rows: outcome.rows,
      };
    }
    return {
      status: "indexing",
      sessionKey: candidate.sessionKey,
      cursorSeq: outcome.nextCursor,
      rows: outcome.rows,
    };
  } catch (error) {
    if (error instanceof SessionLocatorStaleError || isRetryableSnapshotError(error)) {
      markLocatorStaleBestEffort(candidate.sessionKey);
      runtime.stats.stale += 1;
      return { status: "stale", sessionKey: candidate.sessionKey };
    }
    const reason = markLocatorFailedBestEffort(candidate.sessionKey, cursorSeq, error);
    runtime.stats.failed += 1;
    return { status: "failed", sessionKey: candidate.sessionKey, reason };
  }
}

/** Process one bounded catch-up slice. The timer calls this once, then yields. */
export function runSessionLocatorCatchupSlice(): SessionLocatorCatchupSliceResult {
  try {
    const candidate = selectNextCatchupCandidate();
    if (candidate) {
      return runCatchupForCandidate(candidate);
    }
    // Reclaiming sits BEHIND the pickers, so a session waiting to be indexed is
    // never starved for housekeeping, and it reports idle the moment it finds
    // nothing, so #679's backoff engages exactly as it did before. Between
    // passes it rests (LOCATOR_ORPHAN_RECLAIM_REST_MS) and costs nothing.
    const reclaimed = reclaimOrphanLocatorRowsWhenDue();
    if (reclaimed === 0) {
      return { status: "idle" };
    }
    const stats = locatorCatchupRuntime().stats;
    stats.orphansReclaimed = (stats.orphansReclaimed ?? 0) + reclaimed;
    return { status: "reclaimed", rows: reclaimed };
  } catch {
    locatorCatchupRuntime().stats.failed += 1;
    return { status: "idle" };
  }
}

function runReportRepairWorkerSlice(): boolean {
  // Reclaim first. A seeded prune is the tail of a permanent deletion, and it
  // both frees rows and releases the session back to the repair sweep, so
  // draining it keeps repair from queueing behind removed chats.
  const prune = runSessionCompactionReportPruneSlice();
  if (prune.status !== "idle") {
    const pruneStats = locatorCatchupRuntime().stats;
    if (prune.status === "failed") {
      pruneStats.reportFailed += 1;
    } else {
      pruneStats.reportSlices += 1;
    }
    return true;
  }
  const result = runSessionCompactionReportRepairSlice();
  if (result.status === "idle") {
    return false;
  }
  if (result.status === "scanned") {
    // A page with nothing to repair is still progress through the lap: keep
    // the base cadence until the lap ends, then back off on idle as before.
    return true;
  }
  const stats = locatorCatchupRuntime().stats;
  if (result.status === "failed") {
    stats.reportFailed += 1;
    return true;
  }
  stats.reportSlices += 1;
  stats.reportBytes += result.bytesRead;
  stats.reportsRepaired += result.reports;
  return true;
}

/**
 * Alternate the two cheap derived-index lanes; fall through when one is idle.
 * Returns whether this slice found anything to do, which is what the scheduler
 * backs off on.
 */
export function runSessionLocatorBackgroundSlice(): boolean {
  const runtime = locatorCatchupRuntime();
  const lane = runtime.nextLane;
  runtime.nextLane = lane === "locator" ? "report" : "locator";
  if (lane === "report") {
    if (runReportRepairWorkerSlice()) {
      return true;
    }
    return runSessionLocatorCatchupSlice().status !== "idle";
  }
  const locator = runSessionLocatorCatchupSlice();
  if (locator.status !== "idle") {
    return true;
  }
  return runReportRepairWorkerSlice();
}

/** Doubling backoff from the base cadence to the idle ceiling. */
export function locatorCatchupDelayMs(idleStreak: number): number {
  const streak = Number.isFinite(idleStreak) ? Math.max(0, Math.floor(idleStreak)) : 0;
  const steps = Math.min(streak, 30);
  const delay = LOCATOR_CATCHUP_INTERVAL_MS * 2 ** steps;
  return Math.min(delay, LOCATOR_CATCHUP_IDLE_MAX_INTERVAL_MS);
}

function scheduleSessionLocatorCatchupSlice(): void {
  const runtime = locatorCatchupRuntime();
  if (!runtime.started || runtime.timer) {
    return;
  }
  runtime.timer = setTimeout(
    () => {
      runtime.timer = undefined;
      if (!runtime.started) {
        return;
      }
      try {
        // Its own backing-off chain rather than the fixed-interval maintenance
        // scheduler, but each slice still goes through the periodic seam so a
        // slice that holds the loop is named on the event-loop monitor's line.
        const worked = runPeriodicTask(SESSION_LOCATOR_CATCHUP_TASK, runSessionLocatorBackgroundSlice);
        runtime.idleStreak = worked ? 0 : (runtime.idleStreak ?? 0) + 1;
      } finally {
        scheduleSessionLocatorCatchupSlice();
      }
    },
    locatorCatchupDelayMs(runtime.idleStreak ?? 0),
  );
  runtime.timer.unref?.();
}

/**
 * A hint is new work arriving while the loop may be asleep, so it returns the
 * scheduler to the base cadence rather than waiting out a backed-off delay. The
 * re-arm keeps the base interval instead of firing now: a hint must not turn
 * into synchronous SQLite work on the caller's own tick.
 */
function wakeSessionLocatorCatchup(): void {
  const runtime = locatorCatchupRuntime();
  const wasIdle = (runtime.idleStreak ?? 0) > 0;
  runtime.idleStreak = 0;
  if (!runtime.started || !wasIdle) {
    return;
  }
  if (runtime.timer) {
    clearTimeout(runtime.timer);
    runtime.timer = undefined;
  }
  scheduleSessionLocatorCatchupSlice();
}

/** Start the single low-priority in-process locator catch-up loop. */
export function startSessionLocatorCatchupWorker(): void {
  const runtime = locatorCatchupRuntime();
  if (runtime.started) {
    return;
  }
  runtime.started = true;
  scheduleSessionLocatorCatchupSlice();
}

/** Stop the locator catch-up loop during runtime shutdown. */
export function stopSessionLocatorCatchupWorker(): void {
  const runtime = locatorCatchupRuntime();
  runtime.started = false;
  if (runtime.timer) {
    clearTimeout(runtime.timer);
  }
  runtime.timer = undefined;
}

export function getSessionLocatorCatchupStats(): Readonly<SessionLocatorCatchupStats> {
  return { ...locatorCatchupRuntime().stats };
}

/** Reset only process-local scheduler state; durable cursors stay in 1p.db. */
export function resetSessionLocatorCatchupRuntimeForTests(): void {
  stopSessionLocatorCatchupWorker();
  const runtime = locatorCatchupRuntime();
  runtime.watchedHints.clear();
  runtime.resolverHints.clear();
  runtime.foregroundReads.clear();
  runtime.nextLane = "locator";
  runtime.idleStreak = 0;
  runtime.orphanReclaimDueAt = 0;
  runtime.stats = {
    slices: 0,
    rows: 0,
    ready: 0,
    stale: 0,
    failed: 0,
    skippedForeground: 0,
    reportSlices: 0,
    reportBytes: 0,
    reportsRepaired: 0,
    reportFailed: 0,
    orphansReclaimed: 0,
  };
}

export function setSessionLocatorForegroundReadForTests(sessionId: string, active: boolean): void {
  const normalized = sessionId.trim();
  if (!normalized) {
    return;
  }
  const reads = locatorCatchupRuntime().foregroundReads;
  if (active) {
    reads.set(normalized, (reads.get(normalized) ?? 0) + 1);
  } else {
    reads.delete(normalized);
  }
}

function resolveCurrentEntryId(sessionId: string, requestedEntryId: string): { entryId: string; complete: boolean } {
  try {
    const findAlias = getPlayerOneDb().prepare(
      `SELECT newEntryId FROM entry_aliases
        WHERE sessionId = ? AND oldEntryId = ?`,
    );
    let entryId = requestedEntryId;
    const seen = new Set<string>([entryId]);
    for (let depth = 0; depth < MAX_LOCATOR_ALIAS_DEPTH; depth += 1) {
      const row = findAlias.get(...sqlParams(sessionId, entryId)) as { newEntryId?: unknown } | undefined;
      if (!row) {
        return { entryId, complete: true };
      }
      const next = typeof row.newEntryId === "string" ? row.newEntryId.trim() : "";
      if (!next || seen.has(next)) {
        return { entryId, complete: false };
      }
      entryId = next;
      seen.add(entryId);
    }
    const overflow = findAlias.get(...sqlParams(sessionId, entryId));
    return { entryId, complete: !overflow };
  } catch {
    return { entryId: requestedEntryId, complete: false };
  }
}

function findNewestLocatorRow(sessionId: string, entryId: string): LocatorOffsetRow | null {
  try {
    return (
      (getPlayerOneDb()
        .prepare(
          `SELECT seq, byteStart, byteLen, kind, role, timestampMs, entryId, turnNo
             FROM chat_history_offsets
            WHERE sessionId = ? AND entryId = ?
            ORDER BY seq DESC LIMIT 1`,
        )
        .get(...sqlParams(sessionId, entryId)) as LocatorOffsetRow | undefined) ?? null
    );
  } catch {
    return null;
  }
}

function scanUnresolvedLocatorRows(
  header: IndexHeader,
  entryId: string,
  entryTs?: number,
): { row: LocatorOffsetRow | null; incomplete: boolean } {
  let candidates: LocatorOffsetRow[];
  try {
    candidates = getPlayerOneDb()
      .prepare(
        `SELECT seq, byteStart, byteLen, kind, role, timestampMs, entryId, turnNo
           FROM chat_history_offsets
          WHERE sessionId = ? AND entryId IS NULL
          ORDER BY CASE WHEN ? IS NOT NULL AND timestampMs = ? THEN 0 ELSE 1 END,
                   seq DESC
          LIMIT ?`,
      )
      .all(
        ...sqlParams(header.sessionId, entryTs ?? null, entryTs ?? null, MAX_LOCATOR_FALLBACK_ROWS + 1),
      ) as LocatorOffsetRow[];
  } catch {
    return { row: null, incomplete: true };
  }

  const truncated = candidates.length > MAX_LOCATOR_FALLBACK_ROWS;
  candidates = candidates.slice(0, MAX_LOCATOR_FALLBACK_ROWS);
  let skippedOversized = false;
  const found = withStableFile(header.transcriptPath, (fd, snapshot) => {
    if (!headerMatchesSnapshot(header, snapshot)) {
      throw new TranscriptChangedError();
    }
    for (const row of candidates) {
      if (!isValidOffsetRow(row, snapshot.size)) {
        rejectCorruptOffsets(header.sessionId);
      }
      if (row.byteLen > CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES) {
        skippedOversized = true;
        continue;
      }
      const buffer = Buffer.alloc(row.byteLen);
      readExact(fd, buffer, 0, buffer.length, row.byteStart);
      const info = classifyLine(buffer.toString("utf8"));
      if (!info || info.entryId !== entryId) {
        continue;
      }
      const resolved: LocatorOffsetRow = {
        ...row,
        entryId: info.entryId,
        timestampMs: info.timestampMs,
        turnNo: info.turnNo,
      };
      try {
        getPlayerOneDb()
          .prepare(
            `UPDATE chat_history_offsets
                SET entryId = ?, timestampMs = COALESCE(timestampMs, ?),
                    turnNo = COALESCE(turnNo, ?)
              WHERE sessionId = ? AND seq = ? AND entryId IS NULL`,
          )
          .run(...sqlParams(info.entryId, info.timestampMs, info.turnNo, header.sessionId, row.seq));
      } catch {
        // The transcript proof found the record; cache enrichment is optional.
      }
      return resolved;
    }
    return null;
  });
  return { row: found, incomplete: truncated || skippedOversized };
}

function coveredCompactionBestEffort(
  sessionKey: string | undefined,
  entryId: string,
  entryTs?: number,
): CoveredCompaction | null {
  if (!sessionKey) {
    return null;
  }
  try {
    return getCoveredRangeForEntry(sessionKey, entryId, entryTs);
  } catch {
    return null;
  }
}

function classifyLocatorMiss(params: {
  sessionKey?: string;
  transcriptPath: string;
  entryId: string;
  entryTs?: number;
  unindexed: boolean;
  unindexedReason?: string;
  goneReason?: string;
  cursorSeq: number;
}): HistoryResolution {
  const covered = coveredCompactionBestEffort(params.sessionKey, params.entryId, params.entryTs);
  if (covered) {
    return { state: "summarised", compaction: covered };
  }

  const truncation = findRecordedTranscriptTruncation({
    transcriptPath: params.transcriptPath,
    entryId: params.entryId,
    ...(params.entryTs !== undefined ? { timestampMs: params.entryTs } : {}),
  });
  if (truncation) {
    return { state: "gone", reason: "truncated" };
  }

  if (params.unindexed) {
    markLocatorUnindexedBestEffort(params.sessionKey, params.cursorSeq);
    return {
      state: "unindexed",
      ...(params.unindexedReason ? { reason: params.unindexedReason } : {}),
    };
  }
  return { state: "gone", ...(params.goneReason ? { reason: params.goneReason } : {}) };
}

function resolveEntryLocator(
  header: IndexHeader,
  opts: { sessionKey?: string; entryId: string; entryTs?: number },
): EntryLocatorResult {
  // Alias-first is load-bearing. A later full rebuild can re-index abandoned
  // raw ids from an append-only suffix rewrite, so accepting the direct old-id
  // row before chasing would navigate to the wrong generation position.
  const current = resolveCurrentEntryId(header.sessionId, opts.entryId);
  if (!current.complete) {
    return {
      resolution: classifyLocatorMiss({
        sessionKey: opts.sessionKey,
        transcriptPath: header.transcriptPath,
        entryId: opts.entryId,
        entryTs: opts.entryTs,
        unindexed: true,
        unindexedReason: "alias_chain_incomplete",
        cursorSeq: 0,
      }),
    };
  }

  const indexed = findNewestLocatorRow(header.sessionId, current.entryId);
  const fallback = indexed
    ? { row: indexed, incomplete: false }
    : scanUnresolvedLocatorRows(header, current.entryId, opts.entryTs);
  if (!fallback.row) {
    const state = readLocatorState(opts.sessionKey);
    const stateIncomplete = state === "unindexed" || state === "indexing" || state === "stale" || state === "failed";
    return {
      resolution: classifyLocatorMiss({
        sessionKey: opts.sessionKey,
        transcriptPath: header.transcriptPath,
        entryId: opts.entryId,
        entryTs: opts.entryTs,
        unindexed: fallback.incomplete || stateIncomplete,
        unindexedReason: "locator_index_incomplete",
        cursorSeq: 0,
      }),
    };
  }

  if (opts.entryTs !== undefined && fallback.row.timestampMs !== opts.entryTs) {
    return {
      // A found id plus a mismatched fingerprint is proven gone. Do not let an
      // endpoint-id report lookup reclassify the supplied wrong tuple as summarised.
      resolution: { state: "gone", reason: "timestamp_mismatch" },
    };
  }
  return { row: fallback.row };
}

function resolveTurnSeqRange(
  sessionId: string,
  range: { from: number; to: number },
  total: number,
): { startSeq: number; endSeq: number } | null {
  try {
    const first = getPlayerOneDb()
      .prepare(
        `SELECT seq FROM chat_history_offsets
          WHERE sessionId = ? AND turnNo BETWEEN ? AND ?
          ORDER BY seq ASC LIMIT 1`,
      )
      .get(...sqlParams(sessionId, range.from, range.to)) as { seq?: unknown } | undefined;
    const startSeq = Number(first?.seq);
    if (!Number.isSafeInteger(startSeq) || startSeq < 1 || startSeq > total) {
      return null;
    }
    const after = getPlayerOneDb()
      .prepare(
        `SELECT seq FROM chat_history_offsets
          WHERE sessionId = ? AND turnNo > ? AND seq > ?
          ORDER BY seq ASC LIMIT 1`,
      )
      .get(...sqlParams(sessionId, range.to, startSeq)) as { seq?: unknown } | undefined;
    const nextSeq = Number(after?.seq);
    return {
      startSeq,
      endSeq: Number.isSafeInteger(nextSeq) && nextSeq > startSeq ? Math.min(total, nextSeq - 1) : total,
    };
  } catch {
    return null;
  }
}

function readOldestStampedTurnNo(sessionId: string): number | null {
  try {
    const row = getPlayerOneDb()
      .prepare(
        `SELECT MIN(turnNo) AS turnNo FROM chat_history_offsets
          WHERE sessionId = ? AND turnNo IS NOT NULL`,
      )
      .get(sessionId) as { turnNo?: unknown } | undefined;
    const turnNo = Number(row?.turnNo);
    return Number.isSafeInteger(turnNo) && turnNo > 0 ? turnNo : null;
  } catch {
    return null;
  }
}

function centredSeqWindow(
  total: number,
  anchorSeq: number,
  limit: number,
): {
  startSeq: number;
  endSeq: number;
} {
  const before = Math.floor((limit - 1) / 2);
  let startSeq = Math.max(1, anchorSeq - before);
  let endSeq = Math.min(total, startSeq + limit - 1);
  startSeq = Math.max(1, endSeq - limit + 1);
  return { startSeq, endSeq };
}

/**
 * Read history. Self-heals the index first, then either:
 *  - backward page (default / `before`): oldest-first page ending at `before-1`,
 *    for load-older;
 *  - forward delta (`after`): items with seq > after (the new tail since the
 *    client's last-known latestSeq), for the rev-cursor heartbeat.
 *
 * Always returns `rev` (the index's exact file-snapshot key) and
 * `latestSeq`, so a heartbeat can compare `rev` and skip the body when nothing
 * changed.
 */
export type HistoryPageOptions = {
  limit: number;
  before?: number;
  beforeLineage?: string;
  after?: number;
  afterLineage?: string;
  maxBytes?: number;
  aroundEntryId?: string;
  aroundTs?: number;
  /**
   * Page forward from the user row carrying this client message id (an inbox thread pointer's operator turn).
   * Only user rows stamped at or after `notBeforeTs` are tried, oldest first, at most
   * `CLIENT_MESSAGE_CANDIDATE_ROWS` of them; a pointer the window does not reach is a miss.
   */
  aroundClientMessageId?: string;
  notBeforeTs?: number;
  turnRange?: { from: number; to: number };
  /** Stable outer key used for report tombstones and catch-up priority. */
  sessionKey?: string;
  /** First-class SessionEntry metadata. When present it overrides the durable
   * transcript-header mirror; absent entries fall back to that mirror. */
  playerOneSessionVersion?: number;
};

/**
 * How many user rows at or after `notBeforeTs` an `aroundClientMessageId` read tries before it gives up. The client
 * message id is not an indexed column, so each candidate is one bounded row read; the cap keeps a pointer into a
 * very busy chat from turning into a walk of its history.
 */
export const CLIENT_MESSAGE_CANDIDATE_ROWS = 50;

/**
 * The page that starts at the user row whose client message id is `clientMessageId`, read forward under the same
 * row and byte limits as any page. A miss is `gone`: `client_message_window_full` when the candidate window was
 * full (the row may be further on), `client_message_not_found` when every user row since `notBeforeTs` was tried.
 */
function readPageFromClientMessage(
  header: IndexHeader,
  clientMessageId: string,
  notBeforeTs: number | undefined,
  limit: number,
  maxBytes: number | undefined,
  meta: Omit<HistoryPage, "messages" | "hasMore" | "oldestSeq">,
): HistoryPage {
  const wanted = clientMessageId.trim();
  const candidates = getPlayerOneDb()
    .prepare(
      `SELECT seq FROM chat_history_offsets
         WHERE sessionId = ? AND kind = 'message' AND role = 'user' AND timestampMs >= ?
         ORDER BY seq ASC LIMIT ?`,
    )
    .all(
      ...sqlParams(header.sessionId, Math.max(0, Math.floor(notBeforeTs ?? 0)), CLIENT_MESSAGE_CANDIDATE_ROWS),
    ) as Array<{ seq: number }>;
  for (const { seq } of candidates) {
    const probe = readSeqRange(header, seq, seq, "forward", maxBytes);
    if (!wanted || readClientMessageId(probe.messages[0]) !== wanted) {
      continue;
    }
    const endSeq = Math.min(header.itemCount, seq + limit - 1);
    const result = readSeqRange(header, seq, endSeq, "forward", maxBytes);
    return {
      messages: result.messages,
      hasMore: seq > 1,
      oldestSeq: result.messages.length > 0 ? result.firstSeq : null,
      ...meta,
      throughSeq: result.lastSeq ?? seq - 1,
    };
  }
  return {
    messages: [],
    hasMore: false,
    oldestSeq: null,
    ...meta,
    resolution: {
      state: "gone",
      reason:
        candidates.length >= CLIENT_MESSAGE_CANDIDATE_ROWS ? "client_message_window_full" : "client_message_not_found",
    },
  };
}

function readHistoryPageWithHeader(sessionId: string, header: IndexHeader, opts: HistoryPageOptions): HistoryPage {
  const requestedLimit = Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 1;
  const limit = Math.min(MAX_HISTORY_PAGE_LIMIT, Math.max(1, requestedLimit));
  const total = header.itemCount;
  // `rev` is opaque to clients and includes the exact snapshot identity.
  const meta = {
    totalCount: total,
    latestSeq: total,
    lineage: header.lineage,
    throughSeq: total,
    resetRequired: false,
    ...(header.playerOneSessionVersion !== null ? { playerOneSessionVersion: header.playerOneSessionVersion } : {}),
    rev: historyRev(header),
  };

  const missPage = (resolution: HistoryResolution): HistoryPage => ({
    messages: [],
    hasMore: false,
    oldestSeq: null,
    ...meta,
    resolution,
  });

  if (opts.aroundClientMessageId) {
    return readPageFromClientMessage(header, opts.aroundClientMessageId, opts.notBeforeTs, limit, opts.maxBytes, meta);
  }

  if (opts.aroundEntryId) {
    const locator = resolveEntryLocator(header, {
      sessionKey: opts.sessionKey,
      entryId: opts.aroundEntryId,
      ...(opts.aroundTs !== undefined ? { entryTs: opts.aroundTs } : {}),
    });
    if ("resolution" in locator) {
      return missPage(locator.resolution);
    }
    const window = centredSeqWindow(total, locator.row.seq, limit);
    let result = readSeqRange(header, window.startSeq, window.endSeq, "forward", opts.maxBytes);
    // A byte-heavy prefix must not push the requested anchor out of its own
    // bounded result. Retry from the anchor, still under the same page budget.
    if (result.budgetLimited && (result.lastSeq ?? 0) < locator.row.seq) {
      result = readSeqRange(header, locator.row.seq, window.endSeq, "forward", opts.maxBytes);
    }
    return {
      messages: result.messages,
      hasMore: result.budgetLimited || window.startSeq > 1,
      oldestSeq: result.messages.length > 0 ? result.firstSeq : null,
      ...meta,
      throughSeq: result.lastSeq ?? Math.max(0, window.startSeq - 1),
      ...(locator.row.entryId ? { resolvedEntryId: locator.row.entryId } : {}),
    };
  }

  if (opts.turnRange) {
    if (header.playerOneSessionVersion === null) {
      const oldestStampedTurnNo = readOldestStampedTurnNo(sessionId);
      if (oldestStampedTurnNo === null || opts.turnRange.from < oldestStampedTurnNo) {
        return missPage({ state: "unindexed", reason: "legacy_turns_unlabelled" });
      }
    }
    const resolved = resolveTurnSeqRange(sessionId, opts.turnRange, total);
    if (!resolved) {
      const state = readLocatorState(opts.sessionKey);
      const unindexed = state === "unindexed" || state === "indexing" || state === "stale" || state === "failed";
      if (unindexed) {
        markLocatorUnindexedBestEffort(opts.sessionKey, 0);
      }
      return missPage(
        unindexed
          ? { state: "unindexed", reason: "turn_index_incomplete" }
          : { state: "gone", reason: "turn_not_found" },
      );
    }
    const endSeq = Math.min(resolved.endSeq, resolved.startSeq + limit - 1);
    const result = readSeqRange(header, resolved.startSeq, endSeq, "forward", opts.maxBytes);
    return {
      messages: result.messages,
      hasMore: result.budgetLimited || resolved.startSeq > 1,
      oldestSeq: result.messages.length > 0 ? result.firstSeq : null,
      ...meta,
      throughSeq: result.lastSeq ?? Math.max(0, resolved.startSeq - 1),
    };
  }

  const cursorLineage = opts.after != null ? opts.afterLineage : opts.beforeLineage;
  if ((opts.after != null || opts.before != null) && cursorLineage != null) {
    if (cursorLineage !== header.lineage) {
      return {
        messages: [],
        hasMore: false,
        oldestSeq: null,
        ...meta,
        resetRequired: true,
        resetReason: "history_rewritten",
      };
    }
  }

  if (opts.after != null) {
    const after = Math.max(0, Math.floor(opts.after));
    if (after > total) {
      return {
        messages: [],
        hasMore: false,
        oldestSeq: null,
        ...meta,
        resetRequired: true,
        resetReason: "cursor_ahead",
      };
    }
  }

  if (total === 0) {
    return { messages: [], hasMore: false, oldestSeq: null, ...meta };
  }

  // Forward delta: new items since the client's `after` seq. Empty when the
  // client is current (an in-place edit with no new seq still bumps `rev`, so
  // the client reconciles off that, not off this empty delta).
  if (opts.after != null) {
    const after = Math.max(0, Math.floor(opts.after));
    if (after >= total) {
      return { messages: [], hasMore: false, oldestSeq: null, ...meta };
    }
    const startSeq = after + 1;
    const endSeq = Math.min(total, after + limit);
    const { messages, firstSeq, lastSeq, budgetLimited } = readSeqRange(
      header,
      startSeq,
      endSeq,
      "forward",
      opts.maxBytes,
    );
    return {
      messages,
      hasMore: budgetLimited || endSeq < total,
      oldestSeq: messages.length > 0 ? firstSeq : null,
      ...meta,
      throughSeq: lastSeq ?? after,
    };
  }

  // Backward page (load-older), ending at before-1.
  let endSeq = opts.before && opts.before > 0 ? Math.min(opts.before - 1, total) : total;
  if (endSeq < 1) {
    return { messages: [], hasMore: false, oldestSeq: null, ...meta };
  }
  let startSeq = Math.max(1, endSeq - limit + 1);
  let { messages, firstSeq, budgetLimited, nothingRendersBelow } = readSeqRange(
    header,
    startSeq,
    endSeq,
    "backward",
    opts.maxBytes,
  );
  // A window can render nothing while real older messages still exist below it:
  // switch markers occupy seqs but are suppressed unless they mark a change
  // (baseline/duplicate markers, and the whole session-open marker prefix,
  // render nothing). Keep walking older so we NEVER return a spuriously-empty
  // page — an empty page must mean "genuinely no renderable content below
  // `before`", which is the invariant the client's load-older floor relies on
  // to stop. Without this a session that opens with model/effort markers (i.e.
  // essentially every session) strands the top-of-chat spinner re-requesting
  // the all-suppressed [1..K] prefix forever.
  while (messages.length === 0 && !budgetLimited && startSeq > 1) {
    endSeq = startSeq - 1;
    startSeq = Math.max(1, endSeq - limit + 1);
    ({ messages, firstSeq, budgetLimited, nothingRendersBelow } = readSeqRange(
      header,
      startSeq,
      endSeq,
      "backward",
      opts.maxBytes,
    ));
  }
  if (messages.length === 0) {
    // Reached seq 1 with nothing renderable: the true start of history.
    return { messages: [], hasMore: false, oldestSeq: null, ...meta };
  }
  // Rows below the window that all render nothing (the session-open marker
  // prefix) are no more history: load-older from here would come back empty.
  return {
    messages,
    hasMore: !nothingRendersBelow && (budgetLimited || startSeq > 1),
    oldestSeq: firstSeq,
    ...meta,
    throughSeq: endSeq,
  };
}

export function readHistoryPage(sessionId: string, transcriptPath: string, opts: HistoryPageOptions): HistoryPage {
  const runtime = locatorCatchupRuntime();
  runtime.foregroundReads.set(sessionId, (runtime.foregroundReads.get(sessionId) ?? 0) + 1);
  try {
    void pruneMissingIndexesBestEffort();
    let lastError: unknown;
    for (let attempt = 0; attempt < SNAPSHOT_RETRIES; attempt += 1) {
      try {
        const header = ensureFresh(sessionId, transcriptPath, opts.playerOneSessionVersion, opts.sessionKey);
        const page = readHistoryPageWithHeader(sessionId, header, opts);
        return page.messages.length > 0 ? { ...page, messages: page.messages.map(redactRunNoticeMessage) } : page;
      } catch (error) {
        if (!isRetryableSnapshotError(error)) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new TranscriptChangedError("Transcript did not remain stable while reading history");
  } finally {
    const remaining = (runtime.foregroundReads.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      runtime.foregroundReads.set(sessionId, remaining);
    } else {
      runtime.foregroundReads.delete(sessionId);
    }
  }
}

/**
 * Non-blocking counterpart to `readHistoryPage` for async gateway handlers.
 * Yields between bounded file-read/hash/SQLite slices during cold rebuilds and
 * prefix proofs so large transcripts never stall the gateway event loop.
 */
export async function readHistoryPageAsync(
  sessionId: string,
  transcriptPath: string,
  opts: HistoryPageOptions,
): Promise<HistoryPage> {
  const runtime = locatorCatchupRuntime();
  runtime.foregroundReads.set(sessionId, (runtime.foregroundReads.get(sessionId) ?? 0) + 1);
  try {
    void pruneMissingIndexesBestEffort();
    let lastError: unknown;
    for (let attempt = 0; attempt < SNAPSHOT_RETRIES; attempt += 1) {
      try {
        const header = await ensureFreshAsync(sessionId, transcriptPath, opts.playerOneSessionVersion, opts.sessionKey);
        const page = readHistoryPageWithHeader(sessionId, header, opts);
        return page.messages.length > 0 ? { ...page, messages: page.messages.map(redactRunNoticeMessage) } : page;
      } catch (error) {
        if (!isRetryableSnapshotError(error)) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new TranscriptChangedError("Transcript did not remain stable while reading history");
  } finally {
    const remaining = (runtime.foregroundReads.get(sessionId) ?? 1) - 1;
    if (remaining > 0) {
      runtime.foregroundReads.set(sessionId, remaining);
    } else {
      runtime.foregroundReads.delete(sessionId);
    }
  }
}

// The runtime consumes its transcript mutation stream directly.
onSessionTranscriptMutation(recordSessionTranscriptMutation);
