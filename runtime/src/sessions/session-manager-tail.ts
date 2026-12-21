import crypto from "node:crypto";
import path from "node:path";
import { loadEntriesFromFile, type SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { normalizeSystemEntryMeta } from "./system-entry.js";
import { refuseTranscriptLink } from "./transcript-file.js";
import {
  invalidateSessionTranscriptMutation,
  onSessionTranscriptMutation,
  type TranscriptFileSnapshot,
} from "./transcript-mutations.js";
import { MODEL_SNAPSHOT_CUSTOM_TYPE, THINKING_SNAPSHOT_CUSTOM_TYPE } from "./transcript-records.js";

/**
 * Tail-loaded SessionManager state, pre-compaction metadata cache, pre-tail ID
 * collision guard, and full-disk rehydration before any `_rewriteFile()` call.
 *
 * WHY THIS EXISTS. Compacted transcripts on long-lived chats grow to 80–110 MB,
 * while the active tail `[firstKeptEntryId..EOF]` is 2–5% of the file. Opening
 * only `[header] + [firstKeptEntryId..EOF]` cuts per-turn memory by ~95%, but
 * turn-time callers read pre-compaction facts, mint new 8-hex entry IDs against
 * `byId`, or invoke `_rewriteFile()`. This module owns:
 *   1. The bounded LRU cache of active-branch pre-compaction metadata and
 *      compact pre-tail ID sets populated during the single off-loop scan and
 *      advanced incrementally on linear appends.
 *   2. The `WeakMap` marking tail-loaded `SessionManager` instances.
 *   3. `_appendEntry` ID collision guarding so a tail manager never mints an ID
 *      that already exists before the tail (which would create a parentId cycle
 *      on a subsequent full open).
 *   4. Full-disk rehydration before `_rewriteFile()` (never truncating in place
 *      at a byte offset).
 */

export type TailModelSnapshot = {
  timestamp: number;
  provider?: string;
  modelApi?: string | null;
  modelId?: string;
  credentialType?: string;
  accountKind?: string;
  initiatedBy?: string;
};

export type CompactionGenerationPreTailSeed = {
  latestWarning?: { generation: string; model: string };
  lastAssistantModel?: string;
  requestSourceByOperationId: Record<string, string>;
  previousGenHighestMarkByModel: Record<string, number>;
};

export type PreTailIdSet = {
  /** Sorted 32-bit unsigned integers for all 8-hex-char entry IDs seen on disk. */
  sortedHexIds: Uint32Array;
  /** Unsorted append buffer for incremental turns; merged when > 256. */
  extraHexIds: number[];
  /** Non-8-hex entry IDs (e.g. legacy, custom, or full-UUID IDs). */
  otherIds: Set<string>;
};

export type SerializedPreTailIdSet = {
  sortedHexIdsBase64: string;
  otherIds: string[];
};

export type SerializedTranscriptPreCompactionMetadata = {
  hasCompaction: boolean;
  hasThinkingLevelChange: boolean;
  lastModelSnapshot?: TailModelSnapshot;
  lastThinkingSnapshotLevel?: string;
  hasGoogleTurnOrderingMarker: boolean;
  compactionGeneration: CompactionGenerationPreTailSeed;
  currentGenHighestMarkByModel: Record<string, number>;
  knownEntryIds: SerializedPreTailIdSet;
  nonLinearBranchCount: number;
  lastObservedEntryId: string | null;
};

export type TranscriptPreCompactionMetadata = {
  /** True when at least one `compaction` entry sits on the active branch. */
  hasCompaction: boolean;
  /** True when a `thinking_level_change` entry sits on the active branch. */
  hasThinkingLevelChange: boolean;
  /** Latest file-order `model_change` or `custom:model-snapshot` (matches `google.ts`). */
  lastModelSnapshot?: TailModelSnapshot;
  /** Latest file-order `thinking_level_change` or `custom:thinking-snapshot` (matches `google.ts`). */
  lastThinkingSnapshotLevel?: string;
  /** True when any `custom:google-turn-ordering-bootstrap` entry exists in the file. */
  hasGoogleTurnOrderingMarker: boolean;
  /** Active-branch compaction-generation seed (never polluted by abandoned branches). */
  compactionGeneration: CompactionGenerationPreTailSeed;
  /** Active-branch context-notice highest marks in the current generation; shifted on completed compaction. */
  currentGenHighestMarkByModel: Record<string, number>;
  /** Compact set of every entry ID on disk, so tail appends never collide with pre-tail IDs. */
  knownEntryIds: PreTailIdSet;
  nonLinearBranchCount: number;
  lastObservedEntryId: string | null;
};

type CachedMetadataEntry = {
  snapshot: TranscriptFileSnapshot;
  metadata: TranscriptPreCompactionMetadata;
};

type PiFileEntryLike = {
  type?: string;
  id?: string;
  parentId?: string | null;
  thinkingLevel?: unknown;
  provider?: unknown;
  modelId?: unknown;
  customType?: unknown;
  data?: unknown;
  message?: unknown;
};

type SessionManagerTailInternals = {
  fileEntries?: PiFileEntryLike[];
  byId?: Map<string, PiFileEntryLike>;
  leafId?: string | null;
  _buildIndex?: () => void;
  _rewriteFile?: () => void;
  _appendEntry?: (entry: PiFileEntryLike) => void;
  appendThinkingLevelChange?: (thinkingLevel: string) => string;
};

type TailLoadedSessionState = {
  sessionFile: string;
  tailStartEntryId: string;
  compactionEntryId: string;
  preCompactionMeta: TranscriptPreCompactionMetadata;
  originalRewriteFile: () => void;
  originalAppendThinkingLevelChange?: (thinkingLevel: string) => string;
  suppressedAppendThinkingLevelChange?: (thinkingLevel: string) => string;
};

type BranchMetaEvent = {
  isCompaction?: boolean;
  isThinkingLevelChange?: boolean;
  assistantModel?: string;
  warning?: { generation: string; model: string };
  contextNotice?: { model: string; mark: number };
  requestedCompaction?: { operationId: string; requestSource: string };
  completedCompactionOpId?: string;
};

const MAX_PRE_COMPACTION_METADATA = 1024;
const MAX_TRACKED_COMPACTION_REQUESTS = 16;
const MAX_UNSORTED_EXTRA_HEX_IDS = 256;
const MAX_ID_MINT_ATTEMPTS = 100;
const HEX_8_RE = /^[0-9a-f]{8}$/i;
const GOOGLE_TURN_ORDERING_CUSTOM_TYPE = "google-turn-ordering-bootstrap";

const PRE_COMPACTION_META_CACHE = new Map<string, CachedMetadataEntry>();
const TAIL_LOADED_MANAGERS = new WeakMap<object, TailLoadedSessionState>();

onSessionTranscriptMutation((mutation) => {
  if (mutation.kind !== "append") {
    PRE_COMPACTION_META_CACHE.delete(mutation.path);
  }
});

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

function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseHex8(id: string): number | undefined {
  if (id.length !== 8 || !HEX_8_RE.test(id)) {
    return undefined;
  }
  return Number.parseInt(id, 16) >>> 0;
}

function sortedUint32Contains(sorted: Uint32Array, target: number): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const value = sorted[mid];
    if (value === target) {
      return true;
    }
    if (value < target) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return false;
}

function buildSortedUniqueUint32(values: ArrayLike<number>): Uint32Array {
  if (values.length === 0) {
    return new Uint32Array(0);
  }
  const arr = Uint32Array.from(values);
  arr.sort();
  let write = 1;
  for (let read = 1; read < arr.length; read++) {
    if (arr[read] !== arr[write - 1]) {
      arr[write] = arr[read];
      write += 1;
    }
  }
  return write === arr.length ? arr : arr.slice(0, write);
}

function hasPreTailId(set: PreTailIdSet, id: string): boolean {
  const hex = parseHex8(id);
  if (hex !== undefined) {
    return sortedUint32Contains(set.sortedHexIds, hex) || set.extraHexIds.includes(hex);
  }
  return set.otherIds.has(id);
}

function addPreTailId(set: PreTailIdSet, id: string): void {
  const hex = parseHex8(id);
  if (hex !== undefined) {
    if (sortedUint32Contains(set.sortedHexIds, hex) || set.extraHexIds.includes(hex)) {
      return;
    }
    set.extraHexIds.push(hex);
    if (set.extraHexIds.length > MAX_UNSORTED_EXTRA_HEX_IDS) {
      const merged = new Uint32Array(set.sortedHexIds.length + set.extraHexIds.length);
      merged.set(set.sortedHexIds, 0);
      merged.set(set.extraHexIds, set.sortedHexIds.length);
      set.sortedHexIds = buildSortedUniqueUint32(merged);
      set.extraHexIds = [];
    }
    return;
  }
  set.otherIds.add(id);
}

function clonePreTailIdSet(source: PreTailIdSet): PreTailIdSet {
  return {
    // Structural sharing: `sortedHexIds` is never mutated in place.
    sortedHexIds: source.sortedHexIds,
    extraHexIds: source.extraHexIds.slice(),
    otherIds: new Set(source.otherIds),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deserializeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      return undefined;
    }
    out[key] = value;
  }
  return out;
}

function deserializeNumberRecord(raw: unknown): Record<string, number> | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return undefined;
    }
    out[key] = value;
  }
  return out;
}

function deserializeTailModelSnapshot(raw: unknown): TailModelSnapshot | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  if (typeof raw.timestamp !== "number" || !Number.isFinite(raw.timestamp)) {
    return undefined;
  }
  if (raw.provider !== undefined && typeof raw.provider !== "string") {
    return undefined;
  }
  if (raw.modelApi !== undefined && raw.modelApi !== null && typeof raw.modelApi !== "string") {
    return undefined;
  }
  if (raw.modelId !== undefined && typeof raw.modelId !== "string") {
    return undefined;
  }
  if (raw.credentialType !== undefined && typeof raw.credentialType !== "string") {
    return undefined;
  }
  if (raw.accountKind !== undefined && typeof raw.accountKind !== "string") {
    return undefined;
  }
  if (raw.initiatedBy !== undefined && typeof raw.initiatedBy !== "string") {
    return undefined;
  }
  return {
    timestamp: raw.timestamp,
    ...(raw.provider !== undefined ? { provider: raw.provider } : {}),
    ...(raw.modelApi !== undefined ? { modelApi: raw.modelApi } : {}),
    ...(raw.modelId !== undefined ? { modelId: raw.modelId } : {}),
    ...(raw.credentialType !== undefined ? { credentialType: raw.credentialType } : {}),
    ...(raw.accountKind !== undefined ? { accountKind: raw.accountKind } : {}),
    ...(raw.initiatedBy !== undefined ? { initiatedBy: raw.initiatedBy } : {}),
  };
}

export function serializeTranscriptPreCompactionMetadata(
  meta: TranscriptPreCompactionMetadata,
): SerializedTranscriptPreCompactionMetadata {
  let sorted = meta.knownEntryIds.sortedHexIds;
  if (meta.knownEntryIds.extraHexIds.length > 0) {
    const merged = new Uint32Array(sorted.length + meta.knownEntryIds.extraHexIds.length);
    merged.set(sorted, 0);
    merged.set(meta.knownEntryIds.extraHexIds, sorted.length);
    sorted = buildSortedUniqueUint32(merged);
  }
  const bytes = Buffer.allocUnsafe(sorted.length * 4);
  for (let i = 0; i < sorted.length; i += 1) {
    bytes.writeUInt32LE(sorted[i], i * 4);
  }
  return {
    hasCompaction: meta.hasCompaction,
    hasThinkingLevelChange: meta.hasThinkingLevelChange,
    ...(meta.lastModelSnapshot ? { lastModelSnapshot: { ...meta.lastModelSnapshot } } : {}),
    ...(meta.lastThinkingSnapshotLevel !== undefined
      ? { lastThinkingSnapshotLevel: meta.lastThinkingSnapshotLevel }
      : {}),
    hasGoogleTurnOrderingMarker: meta.hasGoogleTurnOrderingMarker,
    compactionGeneration: {
      ...(meta.compactionGeneration.latestWarning
        ? { latestWarning: { ...meta.compactionGeneration.latestWarning } }
        : {}),
      ...(meta.compactionGeneration.lastAssistantModel !== undefined
        ? { lastAssistantModel: meta.compactionGeneration.lastAssistantModel }
        : {}),
      requestSourceByOperationId: { ...meta.compactionGeneration.requestSourceByOperationId },
      previousGenHighestMarkByModel: { ...meta.compactionGeneration.previousGenHighestMarkByModel },
    },
    currentGenHighestMarkByModel: { ...meta.currentGenHighestMarkByModel },
    knownEntryIds: {
      sortedHexIdsBase64: bytes.toString("base64"),
      otherIds: Array.from(meta.knownEntryIds.otherIds),
    },
    nonLinearBranchCount: meta.nonLinearBranchCount,
    lastObservedEntryId: meta.lastObservedEntryId,
  };
}

export function deserializeTranscriptPreCompactionMetadata(raw: unknown): TranscriptPreCompactionMetadata | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  if (
    typeof raw.hasCompaction !== "boolean" ||
    typeof raw.hasThinkingLevelChange !== "boolean" ||
    typeof raw.hasGoogleTurnOrderingMarker !== "boolean" ||
    typeof raw.nonLinearBranchCount !== "number" ||
    !Number.isInteger(raw.nonLinearBranchCount) ||
    raw.nonLinearBranchCount < 0 ||
    (raw.lastObservedEntryId !== null && typeof raw.lastObservedEntryId !== "string")
  ) {
    return undefined;
  }
  if (raw.lastThinkingSnapshotLevel !== undefined && typeof raw.lastThinkingSnapshotLevel !== "string") {
    return undefined;
  }
  let lastModelSnapshot: TailModelSnapshot | undefined;
  if (raw.lastModelSnapshot !== undefined) {
    lastModelSnapshot = deserializeTailModelSnapshot(raw.lastModelSnapshot);
    if (!lastModelSnapshot) {
      return undefined;
    }
  }
  if (!isPlainRecord(raw.compactionGeneration)) {
    return undefined;
  }
  const cg = raw.compactionGeneration;
  let latestWarning: { generation: string; model: string } | undefined;
  if (cg.latestWarning !== undefined) {
    if (
      !isPlainRecord(cg.latestWarning) ||
      typeof cg.latestWarning.generation !== "string" ||
      typeof cg.latestWarning.model !== "string"
    ) {
      return undefined;
    }
    latestWarning = { generation: cg.latestWarning.generation, model: cg.latestWarning.model };
  }
  if (cg.lastAssistantModel !== undefined && typeof cg.lastAssistantModel !== "string") {
    return undefined;
  }
  const requestSourceByOperationId = deserializeStringRecord(cg.requestSourceByOperationId);
  const previousGenHighestMarkByModel = deserializeNumberRecord(cg.previousGenHighestMarkByModel);
  const currentGenHighestMarkByModel = deserializeNumberRecord(raw.currentGenHighestMarkByModel);
  if (!requestSourceByOperationId || !previousGenHighestMarkByModel || !currentGenHighestMarkByModel) {
    return undefined;
  }
  if (!isPlainRecord(raw.knownEntryIds)) {
    return undefined;
  }
  const rawKnown = raw.knownEntryIds;
  if (typeof rawKnown.sortedHexIdsBase64 !== "string" || !Array.isArray(rawKnown.otherIds)) {
    return undefined;
  }
  const otherIds = new Set<string>();
  for (const id of rawKnown.otherIds) {
    if (typeof id !== "string") {
      return undefined;
    }
    otherIds.add(id);
  }
  const decoded = Buffer.from(rawKnown.sortedHexIdsBase64, "base64");
  if (decoded.length % 4 !== 0 || decoded.toString("base64") !== rawKnown.sortedHexIdsBase64) {
    return undefined;
  }
  const count = decoded.length / 4;
  const sortedHexIds = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) {
    const value = decoded.readUInt32LE(i * 4);
    if (i > 0 && value <= sortedHexIds[i - 1]) {
      return undefined;
    }
    sortedHexIds[i] = value;
  }
  return {
    hasCompaction: raw.hasCompaction,
    hasThinkingLevelChange: raw.hasThinkingLevelChange,
    ...(lastModelSnapshot ? { lastModelSnapshot } : {}),
    ...(raw.lastThinkingSnapshotLevel !== undefined
      ? { lastThinkingSnapshotLevel: raw.lastThinkingSnapshotLevel }
      : {}),
    hasGoogleTurnOrderingMarker: raw.hasGoogleTurnOrderingMarker,
    compactionGeneration: {
      ...(latestWarning ? { latestWarning } : {}),
      ...(cg.lastAssistantModel !== undefined ? { lastAssistantModel: cg.lastAssistantModel } : {}),
      requestSourceByOperationId,
      previousGenHighestMarkByModel,
    },
    currentGenHighestMarkByModel,
    knownEntryIds: {
      sortedHexIds,
      extraHexIds: [],
      otherIds,
    },
    nonLinearBranchCount: raw.nonLinearBranchCount,
    lastObservedEntryId: raw.lastObservedEntryId,
  };
}

function mintNonCollidingEntryId(knownEntryIds: PreTailIdSet, byId: Map<string, PiFileEntryLike> | undefined): string {
  for (let i = 0; i < MAX_ID_MINT_ATTEMPTS; i++) {
    const candidate = crypto.randomUUID().slice(0, 8);
    if (!byId?.has(candidate) && !hasPreTailId(knownEntryIds, candidate)) {
      return candidate;
    }
  }
  return crypto.randomUUID();
}

function readCompletedCompactionOpId(message: unknown): string | undefined {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return undefined;
  }
  const meta = (message as { playerOneSystem?: unknown }).playerOneSystem;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return undefined;
  }
  const typed = meta as { type?: unknown; data?: unknown };
  if (typed.type !== "compaction" || !typed.data || typeof typed.data !== "object") {
    return undefined;
  }
  const data = typed.data as Record<string, unknown>;
  const operationId = trimmedText(data.operationId);
  return data.source === "compaction" && data.event === "status" && data.state === "completed" && operationId
    ? operationId
    : undefined;
}

function extractBranchMetaEvent(entry: PiFileEntryLike): BranchMetaEvent | undefined {
  if (entry.type === "compaction") {
    return { isCompaction: true };
  }
  if (entry.type === "thinking_level_change") {
    return { isThinkingLevelChange: true };
  }
  if (entry.type !== "message" || !entry.message || typeof entry.message !== "object" || Array.isArray(entry.message)) {
    return undefined;
  }
  const message = entry.message as Record<string, unknown>;
  let event: BranchMetaEvent | undefined;
  const ensure = (): BranchMetaEvent => {
    event ??= {};
    return event;
  };
  if (message.role === "assistant") {
    const provider = trimmedText(message.provider);
    const model = trimmedText(message.model);
    if (provider && model) {
      ensure().assistantModel = `${provider}/${model}`;
    }
  }
  const typed = normalizeSystemEntryMeta(message.playerOneSystem);
  if (typed?.data) {
    if (typed.type === "compaction-warning") {
      const generation = trimmedText(typed.data.generation);
      const model = trimmedText(typed.data.model);
      if (generation && model) {
        ensure().warning = { generation, model };
      }
    } else if (typed.type === "context-notice" && typeof typed.data.mark === "number") {
      const model = trimmedText(typed.data.model);
      if (model) {
        ensure().contextNotice = { model, mark: typed.data.mark };
      }
    } else if (typed.type === "compaction" && typed.data.state === "requested") {
      const operationId = trimmedText(typed.data.operationId);
      const requestSource = trimmedText(typed.data.requestSource);
      if (operationId && requestSource) {
        ensure().requestedCompaction = { operationId, requestSource };
      }
    }
  }
  const completedOpId = readCompletedCompactionOpId(message);
  if (completedOpId) {
    ensure().completedCompactionOpId = completedOpId;
  }
  return event;
}

function observeFileOrderSnapshots(
  target: {
    lastModelSnapshot?: TailModelSnapshot;
    lastThinkingSnapshotLevel?: string;
    hasGoogleTurnOrderingMarker: boolean;
  },
  entry: PiFileEntryLike,
): void {
  if (entry.type === "thinking_level_change") {
    if (typeof entry.thinkingLevel === "string") {
      target.lastThinkingSnapshotLevel = entry.thinkingLevel;
    }
    return;
  }
  if (entry.type === "model_change") {
    target.lastModelSnapshot = {
      timestamp: 0,
      provider: typeof entry.provider === "string" ? entry.provider : undefined,
      modelId: typeof entry.modelId === "string" ? entry.modelId : undefined,
    };
    return;
  }
  if (entry.type === "custom") {
    if (entry.customType === MODEL_SNAPSHOT_CUSTOM_TYPE && entry.data && typeof entry.data === "object") {
      target.lastModelSnapshot = { ...(entry.data as TailModelSnapshot) };
    } else if (entry.customType === THINKING_SNAPSHOT_CUSTOM_TYPE && entry.data && typeof entry.data === "object") {
      const level = (entry.data as { thinkingLevel?: unknown }).thinkingLevel;
      if (typeof level === "string") {
        target.lastThinkingSnapshotLevel = level;
      }
    } else if (entry.customType === GOOGLE_TURN_ORDERING_CUSTOM_TYPE) {
      target.hasGoogleTurnOrderingMarker = true;
    }
  }
}

function recordCompactionRequestSource(map: Record<string, string>, operationId: string, requestSource: string): void {
  delete map[operationId];
  const keys = Object.keys(map);
  while (keys.length >= MAX_TRACKED_COMPACTION_REQUESTS) {
    const oldest = keys.shift();
    if (oldest !== undefined) {
      delete map[oldest];
    }
  }
  map[operationId] = requestSource;
}

export type PreCompactionMetadataScanBuilder = {
  observe: (rawEntry: unknown) => void;
  finalize: () => TranscriptPreCompactionMetadata;
};

/**
 * Semantics version for `createPreCompactionMetadataScanBuilder` and the fields
 * derived into `TranscriptPreCompactionMetadata`. Bump whenever the scan builder
 * or metadata derivation changes so persisted repair watermarks
 * (`session-file-repair.ts`) re-scan after a roll instead of reusing an older
 * build's metadata.
 */
export const PRE_COMPACTION_META_SEMANTICS_VERSION = 1;

/**
 * Build exact active-branch pre-compaction metadata and compact pre-tail ID set
 * during a single full streaming scan. Temporary tree indices (`indexById`,
 * `parentIndex`, sparse `branchEvents`) are discarded on `finalize()`, leaving
 * only the sorted `Uint32Array` of 8-hex IDs (~180 KB for 45k entries) plus
 * small summary metadata in the watermark cache.
 *
 * Bump `PRE_COMPACTION_META_SEMANTICS_VERSION` above when changing this builder.
 */
export function createPreCompactionMetadataScanBuilder(): PreCompactionMetadataScanBuilder {
  const fileOrderSnapshots: {
    lastModelSnapshot?: TailModelSnapshot;
    lastThinkingSnapshotLevel?: string;
    hasGoogleTurnOrderingMarker: boolean;
  } = { hasGoogleTurnOrderingMarker: false };
  const hexIds: number[] = [];
  const otherIds = new Set<string>();
  const indexById = new Map<string, number>();
  const parentIndex: number[] = [];
  const branchEvents = new Map<number, BranchMetaEvent>();
  let lastEntryIdx = -1;
  let lastObservedEntryId: string | null = null;
  let nonLinearBranchCount = 0;

  return {
    observe(rawEntry: unknown) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        return;
      }
      const entry = rawEntry as PiFileEntryLike;
      if (entry.type === "session") {
        return;
      }

      observeFileOrderSnapshots(fileOrderSnapshots, entry);

      const entryIdx = parentIndex.length;
      const id = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined;
      const parentId = typeof entry.parentId === "string" && entry.parentId.length > 0 ? entry.parentId : null;
      if (id) {
        const hex = parseHex8(id);
        if (hex !== undefined) {
          hexIds.push(hex);
        } else {
          otherIds.add(id);
        }
        if (lastObservedEntryId !== null && parentId !== lastObservedEntryId) {
          nonLinearBranchCount += 1;
        }
        const resolvedParentIdx = parentId ? (indexById.get(parentId) ?? -1) : -1;
        parentIndex.push(resolvedParentIdx);
        // Match Pi `_buildIndex`: later entry wins if an ID ever appeared twice.
        indexById.set(id, entryIdx);
        lastObservedEntryId = id;
      } else {
        parentIndex.push(lastEntryIdx);
      }
      lastEntryIdx = entryIdx;

      const event = extractBranchMetaEvent(entry);
      if (event) {
        branchEvents.set(entryIdx, event);
      }
    },

    finalize(): TranscriptPreCompactionMetadata {
      let hasCompaction = false;
      let hasThinkingLevelChange = false;
      let latestWarning: { generation: string; model: string } | undefined;
      let lastAssistantModel: string | undefined;
      const requestSourceByOperationId: Record<string, string> = {};
      const currentGenHighestMarkByModel: Record<string, number> = {};
      const previousGenHighestMarkByModel: Record<string, number> = {};
      let trackedRequests = 0;
      let completedSeen = 0;

      // Walk the exact active branch newest-first so abandoned pre-compaction
      // branches never pollute `hasCompaction`, `hasThinkingLevelChange`, or
      // `compactionGeneration` (review finding 14).
      const visited = new Set<number>();
      let cursor = lastEntryIdx;
      while (cursor >= 0 && !visited.has(cursor)) {
        visited.add(cursor);
        const event = branchEvents.get(cursor);
        if (event) {
          if (event.isCompaction) {
            hasCompaction = true;
          }
          if (event.isThinkingLevelChange) {
            hasThinkingLevelChange = true;
          }
          if (lastAssistantModel === undefined && event.assistantModel !== undefined) {
            lastAssistantModel = event.assistantModel;
          }
          if (!latestWarning && event.warning) {
            latestWarning = { ...event.warning };
          }
          if (
            event.requestedCompaction &&
            trackedRequests < MAX_TRACKED_COMPACTION_REQUESTS &&
            requestSourceByOperationId[event.requestedCompaction.operationId] === undefined
          ) {
            requestSourceByOperationId[event.requestedCompaction.operationId] = event.requestedCompaction.requestSource;
            trackedRequests += 1;
          }
          if (event.contextNotice && completedSeen < 2) {
            const target = completedSeen === 0 ? currentGenHighestMarkByModel : previousGenHighestMarkByModel;
            target[event.contextNotice.model] = Math.max(
              target[event.contextNotice.model] ?? 0,
              event.contextNotice.mark,
            );
          }
          if (event.completedCompactionOpId) {
            completedSeen += 1;
          }
        }
        cursor = parentIndex[cursor] ?? -1;
      }

      return {
        hasCompaction,
        hasThinkingLevelChange,
        ...(fileOrderSnapshots.lastModelSnapshot
          ? { lastModelSnapshot: { ...fileOrderSnapshots.lastModelSnapshot } }
          : {}),
        ...(fileOrderSnapshots.lastThinkingSnapshotLevel !== undefined
          ? { lastThinkingSnapshotLevel: fileOrderSnapshots.lastThinkingSnapshotLevel }
          : {}),
        hasGoogleTurnOrderingMarker: fileOrderSnapshots.hasGoogleTurnOrderingMarker,
        compactionGeneration: {
          ...(latestWarning ? { latestWarning } : {}),
          ...(lastAssistantModel !== undefined ? { lastAssistantModel } : {}),
          requestSourceByOperationId,
          previousGenHighestMarkByModel,
        },
        currentGenHighestMarkByModel,
        knownEntryIds: {
          sortedHexIds: buildSortedUniqueUint32(hexIds),
          extraHexIds: [],
          otherIds,
        },
        nonLinearBranchCount,
        lastObservedEntryId,
      };
    },
  };
}

export function clonePreCompactionMetadata(source: TranscriptPreCompactionMetadata): TranscriptPreCompactionMetadata {
  return {
    hasCompaction: source.hasCompaction,
    hasThinkingLevelChange: source.hasThinkingLevelChange,
    ...(source.lastModelSnapshot ? { lastModelSnapshot: { ...source.lastModelSnapshot } } : {}),
    ...(source.lastThinkingSnapshotLevel !== undefined
      ? { lastThinkingSnapshotLevel: source.lastThinkingSnapshotLevel }
      : {}),
    hasGoogleTurnOrderingMarker: source.hasGoogleTurnOrderingMarker,
    compactionGeneration: {
      ...(source.compactionGeneration.latestWarning
        ? { latestWarning: { ...source.compactionGeneration.latestWarning } }
        : {}),
      ...(source.compactionGeneration.lastAssistantModel !== undefined
        ? { lastAssistantModel: source.compactionGeneration.lastAssistantModel }
        : {}),
      requestSourceByOperationId: { ...source.compactionGeneration.requestSourceByOperationId },
      previousGenHighestMarkByModel: { ...source.compactionGeneration.previousGenHighestMarkByModel },
    },
    currentGenHighestMarkByModel: { ...source.currentGenHighestMarkByModel },
    knownEntryIds: clonePreTailIdSet(source.knownEntryIds),
    nonLinearBranchCount: source.nonLinearBranchCount,
    lastObservedEntryId: source.lastObservedEntryId,
  };
}

/**
 * Advance cached pre-compaction metadata for one newly appended entry.
 * Returns `false` if the append is a non-linear rewind/branch (`parentId !== lastObservedEntryId`),
 * signalling the caller to fall back to a cold full scan so active-branch
 * invariants stay exact.
 */
export function advancePreCompactionMetadataForLinearAppend(
  meta: TranscriptPreCompactionMetadata,
  rawEntry: unknown,
): boolean {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    return true;
  }
  const entry = rawEntry as PiFileEntryLike;
  if (entry.type === "session") {
    return true;
  }
  const id = typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined;
  const parentId = typeof entry.parentId === "string" && entry.parentId.length > 0 ? entry.parentId : null;
  if (!id || meta.lastObservedEntryId === null || parentId !== meta.lastObservedEntryId) {
    return false;
  }

  addPreTailId(meta.knownEntryIds, id);
  meta.lastObservedEntryId = id;
  observeFileOrderSnapshots(meta, entry);

  const event = extractBranchMetaEvent(entry);
  if (!event) {
    return true;
  }
  if (event.isCompaction) {
    meta.hasCompaction = true;
  }
  if (event.isThinkingLevelChange) {
    meta.hasThinkingLevelChange = true;
  }
  if (event.assistantModel !== undefined) {
    meta.compactionGeneration.lastAssistantModel = event.assistantModel;
  }
  if (event.warning) {
    meta.compactionGeneration.latestWarning = { ...event.warning };
  }
  if (event.contextNotice) {
    meta.currentGenHighestMarkByModel[event.contextNotice.model] = Math.max(
      meta.currentGenHighestMarkByModel[event.contextNotice.model] ?? 0,
      event.contextNotice.mark,
    );
  }
  if (event.requestedCompaction) {
    recordCompactionRequestSource(
      meta.compactionGeneration.requestSourceByOperationId,
      event.requestedCompaction.operationId,
      event.requestedCompaction.requestSource,
    );
  }
  if (event.completedCompactionOpId) {
    meta.compactionGeneration.previousGenHighestMarkByModel = { ...meta.currentGenHighestMarkByModel };
    meta.currentGenHighestMarkByModel = {};
  }
  return true;
}

export function setTranscriptPreCompactionMetadata(
  transcriptPath: string,
  snapshot: TranscriptFileSnapshot,
  metadata: TranscriptPreCompactionMetadata,
): void {
  const resolved = path.resolve(transcriptPath);
  PRE_COMPACTION_META_CACHE.delete(resolved);
  while (PRE_COMPACTION_META_CACHE.size >= MAX_PRE_COMPACTION_METADATA) {
    const oldest = PRE_COMPACTION_META_CACHE.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    PRE_COMPACTION_META_CACHE.delete(oldest);
  }
  PRE_COMPACTION_META_CACHE.set(resolved, {
    snapshot,
    metadata: clonePreCompactionMetadata(metadata),
  });
}

export function getTranscriptPreCompactionMetadata(
  transcriptPath: string,
  snapshot: TranscriptFileSnapshot,
): TranscriptPreCompactionMetadata | undefined {
  const resolved = path.resolve(transcriptPath);
  const cached = PRE_COMPACTION_META_CACHE.get(resolved);
  if (!cached || !snapshotsEqual(cached.snapshot, snapshot)) {
    return undefined;
  }
  PRE_COMPACTION_META_CACHE.delete(resolved);
  PRE_COMPACTION_META_CACHE.set(resolved, cached);
  return clonePreCompactionMetadata(cached.metadata);
}

export function resetTranscriptPreCompactionMetadataForTests(): void {
  PRE_COMPACTION_META_CACHE.clear();
}

export function isTailLoadedSessionManager(sessionManager: unknown): boolean {
  return Boolean(sessionManager && typeof sessionManager === "object" && TAIL_LOADED_MANAGERS.has(sessionManager));
}

export function getTailPreCompactionMetadata(sessionManager: unknown): TranscriptPreCompactionMetadata | undefined {
  if (!sessionManager || typeof sessionManager !== "object") {
    return undefined;
  }
  return TAIL_LOADED_MANAGERS.get(sessionManager)?.preCompactionMeta;
}

function restoreAppendThinkingLevelChange(sessionManager: object, state: TailLoadedSessionState): void {
  if (!state.originalAppendThinkingLevelChange || !state.suppressedAppendThinkingLevelChange) {
    return;
  }
  const current = Reflect.get(sessionManager, "appendThinkingLevelChange");
  if (current === state.suppressedAppendThinkingLevelChange) {
    Reflect.deleteProperty(sessionManager, "appendThinkingLevelChange");
    if (Reflect.get(sessionManager, "appendThinkingLevelChange") !== state.originalAppendThinkingLevelChange) {
      Reflect.set(sessionManager, "appendThinkingLevelChange", state.originalAppendThinkingLevelChange);
    }
  }
  state.originalAppendThinkingLevelChange = undefined;
  state.suppressedAppendThinkingLevelChange = undefined;
}

/**
 * Reopen full disk entries onto a tail-loaded `SessionManager` before any
 * rewrite caller reaches `_rewriteFile()`. Never truncates in place at a byte
 * offset: loads the complete on-disk prefix, splices it ahead of the current
 * in-memory tail, rebuilds indexes while preserving `leafId`, and restores Pi's
 * original `_rewriteFile`.
 */
export function rehydrateTailSessionManagerFromDisk(sessionManager: unknown): boolean {
  if (!sessionManager || typeof sessionManager !== "object") {
    return false;
  }
  const state = TAIL_LOADED_MANAGERS.get(sessionManager);
  if (!state) {
    return false;
  }
  const internals = sessionManager as SessionManagerTailInternals;
  const memEntries = internals.fileEntries;
  if (!Array.isArray(memEntries) || memEntries.length < 2) {
    throw new Error(`Tail-loaded SessionManager cannot rehydrate: invalid in-memory entries (${state.sessionFile})`);
  }
  if (memEntries[0]?.type !== "session" || memEntries[1]?.id !== state.tailStartEntryId) {
    throw new Error(
      `Tail-loaded SessionManager cannot rehydrate: tail boundary entry ${state.tailStartEntryId} shifted (${state.sessionFile})`,
    );
  }

  refuseTranscriptLink(state.sessionFile);
  // turn-path: whole-read allowed because rehydration runs only on rare
  // destructive rewrite paths (never per turn), guaranteeing pre-compaction
  // history is reloaded from disk before Pi's `_rewriteFile()` overwrites the
  // file. Synchronous `loadEntriesFromFile` on the loop is acceptable here
  // because the base rewrite path already synchronously rewrites the whole
  // file via Pi's `_rewriteFile()`.
  const diskEntries = loadEntriesFromFile(state.sessionFile) as unknown as PiFileEntryLike[];
  if (diskEntries.length < 2 || diskEntries[0]?.type !== "session") {
    throw new Error(`Tail-loaded SessionManager cannot rehydrate: invalid on-disk transcript (${state.sessionFile})`);
  }

  let compactionIdx = -1;
  for (let i = diskEntries.length - 1; i >= 1; i--) {
    if (diskEntries[i]?.type === "compaction" && diskEntries[i]?.id === state.compactionEntryId) {
      compactionIdx = i;
      break;
    }
  }
  if (compactionIdx < 1) {
    throw new Error(
      `Tail-loaded SessionManager cannot rehydrate: compaction ${state.compactionEntryId} missing on disk (${state.sessionFile})`,
    );
  }

  let tailStartIdx = -1;
  for (let i = compactionIdx - 1; i >= 1; i--) {
    if (diskEntries[i]?.id === state.tailStartEntryId) {
      tailStartIdx = i;
      break;
    }
  }
  if (tailStartIdx < 1) {
    throw new Error(
      `Tail-loaded SessionManager cannot rehydrate: firstKeptEntryId ${state.tailStartEntryId} missing before compaction (${state.sessionFile})`,
    );
  }

  const preservedLeafId = internals.leafId;
  const diskPrefix = diskEntries.slice(1, tailStartIdx);
  const fullEntries = [memEntries[0], ...diskPrefix, ...memEntries.slice(1)];
  memEntries.splice(0, memEntries.length, ...fullEntries);
  if (typeof internals._buildIndex === "function") {
    internals._buildIndex();
  }
  internals.leafId = preservedLeafId;

  restoreAppendThinkingLevelChange(sessionManager, state);
  Reflect.deleteProperty(sessionManager, "_rewriteFile");
  if (Reflect.get(sessionManager, "_rewriteFile") !== state.originalRewriteFile) {
    Reflect.set(sessionManager, "_rewriteFile", state.originalRewriteFile);
  }
  TAIL_LOADED_MANAGERS.delete(sessionManager);
  invalidateSessionTranscriptMutation({ path: state.sessionFile, reason: "rewrite" });
  return true;
}

export function attachTailLoadedSessionManager(params: {
  manager: SessionManager;
  sessionFile: string;
  tailStartEntryId: string;
  compactionEntryId: string;
  preCompactionMeta: TranscriptPreCompactionMetadata;
  tailHasThinkingLevelChange: boolean;
}): void {
  const { manager, sessionFile, tailStartEntryId, compactionEntryId, preCompactionMeta, tailHasThinkingLevelChange } =
    params;
  const originalRewriteFile = Reflect.get(manager, "_rewriteFile");
  if (typeof originalRewriteFile !== "function") {
    throw new Error("SessionManager._rewriteFile is unavailable for tail-open safety guard");
  }
  const originalAppendEntry = Reflect.get(manager, "_appendEntry");
  if (typeof originalAppendEntry !== "function") {
    throw new Error("SessionManager._appendEntry is unavailable for tail-open ID collision guard");
  }

  const state: TailLoadedSessionState = {
    sessionFile: path.resolve(sessionFile),
    tailStartEntryId,
    compactionEntryId,
    preCompactionMeta: clonePreCompactionMetadata(preCompactionMeta),
    originalRewriteFile: originalRewriteFile as () => void,
  };
  TAIL_LOADED_MANAGERS.set(manager, state);

  // Installed BEFORE `installSessionTranscriptSeqTracker` wraps `_appendEntry`:
  // when an outer tracker invokes this inner wrapper, any colliding 8-hex ID is
  // reminted in place on `entry` before Pi persists it, so disk bytes, `byId`,
  // `leafId`, the tracker's `entry.id` / sha256 verification, and the caller's
  // returned entry ID all see the same non-colliding ID. After rehydration,
  // `TAIL_LOADED_MANAGERS.has(this)` is false and this wrapper becomes a pass-through
  // without breaking outer wrapper chains.
  Reflect.set(manager, "_appendEntry", function guardedTailAppendEntry(this: SessionManager, entry: PiFileEntryLike) {
    if (TAIL_LOADED_MANAGERS.has(this) && entry && typeof entry.id === "string" && entry.id.length > 0) {
      const byId = (this as unknown as SessionManagerTailInternals).byId;
      if (hasPreTailId(state.preCompactionMeta.knownEntryIds, entry.id)) {
        entry.id = mintNonCollidingEntryId(state.preCompactionMeta.knownEntryIds, byId);
      }
      addPreTailId(state.preCompactionMeta.knownEntryIds, entry.id);
    }
    return Reflect.apply(originalAppendEntry, this, [entry]);
  });

  Reflect.set(manager, "_rewriteFile", function guardedTailRewriteFile(this: SessionManager) {
    rehydrateTailSessionManagerFromDisk(this);
    const result = Reflect.apply(state.originalRewriteFile, this, []);
    invalidateSessionTranscriptMutation({ path: state.sessionFile, reason: "rewrite" });
    return result;
  });

  if (preCompactionMeta.hasThinkingLevelChange && !tailHasThinkingLevelChange) {
    const originalAppendThinking = Reflect.get(manager, "appendThinkingLevelChange");
    if (typeof originalAppendThinking === "function") {
      const suppressed: SessionManager["appendThinkingLevelChange"] = function suppressedInitialThinkingLevelChange(
        this: SessionManager,
      ) {
        restoreAppendThinkingLevelChange(this, state);
        return this.getLeafId() ?? "";
      };
      state.originalAppendThinkingLevelChange = originalAppendThinking as (thinkingLevel: string) => string;
      state.suppressedAppendThinkingLevelChange = suppressed;
      Reflect.set(manager, "appendThinkingLevelChange", suppressed);
    }
  }
}
