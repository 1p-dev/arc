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
 * Tail-loaded SessionManager state, pre-compaction metadata cache, and full-disk
 * rehydration before any `_rewriteFile()` call.
 *
 * WHY THIS EXISTS. Compacted transcripts on long-lived chats grow to 80–110 MB,
 * while the active tail `[firstKeptEntryId..EOF]` is 2–5% of the file. Opening
 * only `[header] + [firstKeptEntryId..EOF]` cuts per-turn memory by ~95%, but
 * six turn-time callers read pre-compaction facts or invoke `_rewriteFile()`.
 * This module owns:
 *   1. The bounded LRU cache of pre-compaction metadata populated during the
 *      single off-loop repair/open scan and advanced incrementally on appends.
 *   2. The `WeakMap` marking tail-loaded `SessionManager` instances.
 *   3. Full-disk rehydration before `_rewriteFile()` (never truncating in place
 *      at a byte offset).
 */

export type TailModelSnapshot = {
  timestamp: number;
  provider?: string;
  modelApi?: string | null;
  modelId?: string;
  credentialType?: string;
  initiatedBy?: string;
};

export type CompactionGenerationPreTailSeed = {
  latestWarning?: { generation: string; model: string };
  lastAssistantModel?: string;
  requestSourceByOperationId: Record<string, string>;
  previousGenHighestMarkByModel: Record<string, number>;
};

export type TranscriptPreCompactionMetadata = {
  hasThinkingLevelChange: boolean;
  lastModelSnapshot?: TailModelSnapshot;
  lastThinkingSnapshotLevel?: string;
  hasGoogleTurnOrderingMarker: boolean;
  compactionGeneration: CompactionGenerationPreTailSeed;
  currentGenHighestMarkByModel: Record<string, number>;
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
  leafId?: string | null;
  _buildIndex?: () => void;
  _rewriteFile?: () => void;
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

const MAX_PRE_COMPACTION_METADATA = 1024;
const MAX_TRACKED_COMPACTION_REQUESTS = 16;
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

export function createEmptyPreCompactionMetadata(): TranscriptPreCompactionMetadata {
  return {
    hasThinkingLevelChange: false,
    hasGoogleTurnOrderingMarker: false,
    compactionGeneration: {
      requestSourceByOperationId: {},
      previousGenHighestMarkByModel: {},
    },
    currentGenHighestMarkByModel: {},
    nonLinearBranchCount: 0,
    lastObservedEntryId: null,
  };
}

export function clonePreCompactionMetadata(source: TranscriptPreCompactionMetadata): TranscriptPreCompactionMetadata {
  return {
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
    nonLinearBranchCount: source.nonLinearBranchCount,
    lastObservedEntryId: source.lastObservedEntryId,
  };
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

/**
 * Advance pre-compaction metadata for one parsed transcript entry in file order.
 * Shared by cold full scans, incremental watermark appends, and fallback loads.
 */
export function observeEntryForPreCompactionMetadata(meta: TranscriptPreCompactionMetadata, rawEntry: unknown): void {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
    return;
  }
  const entry = rawEntry as PiFileEntryLike;
  if (entry.type === "session") {
    return;
  }
  if (typeof entry.id === "string" && entry.id.length > 0) {
    const parentId = typeof entry.parentId === "string" ? entry.parentId : null;
    if (meta.lastObservedEntryId !== null && parentId !== meta.lastObservedEntryId) {
      meta.nonLinearBranchCount += 1;
    }
    meta.lastObservedEntryId = entry.id;
  }

  if (entry.type === "thinking_level_change") {
    meta.hasThinkingLevelChange = true;
    if (typeof entry.thinkingLevel === "string") {
      meta.lastThinkingSnapshotLevel = entry.thinkingLevel;
    }
    return;
  }
  if (entry.type === "model_change") {
    meta.lastModelSnapshot = {
      timestamp: 0,
      provider: typeof entry.provider === "string" ? entry.provider : undefined,
      modelId: typeof entry.modelId === "string" ? entry.modelId : undefined,
    };
    return;
  }
  if (entry.type === "custom") {
    if (entry.customType === MODEL_SNAPSHOT_CUSTOM_TYPE && entry.data && typeof entry.data === "object") {
      meta.lastModelSnapshot = { ...(entry.data as TailModelSnapshot) };
    } else if (entry.customType === THINKING_SNAPSHOT_CUSTOM_TYPE && entry.data && typeof entry.data === "object") {
      const level = (entry.data as { thinkingLevel?: unknown }).thinkingLevel;
      if (typeof level === "string") {
        meta.lastThinkingSnapshotLevel = level;
      }
    } else if (entry.customType === GOOGLE_TURN_ORDERING_CUSTOM_TYPE) {
      meta.hasGoogleTurnOrderingMarker = true;
    }
    return;
  }
  if (entry.type !== "message" || !entry.message || typeof entry.message !== "object" || Array.isArray(entry.message)) {
    return;
  }

  const message = entry.message as Record<string, unknown>;
  if (message.role === "assistant") {
    const provider = trimmedText(message.provider);
    const model = trimmedText(message.model);
    if (provider && model) {
      meta.compactionGeneration.lastAssistantModel = `${provider}/${model}`;
    }
  }

  const typed = normalizeSystemEntryMeta(message.playerOneSystem);
  if (typed?.data) {
    if (typed.type === "compaction-warning") {
      const generation = trimmedText(typed.data.generation);
      const model = trimmedText(typed.data.model);
      meta.compactionGeneration.latestWarning = generation && model ? { generation, model } : undefined;
    } else if (typed.type === "context-notice" && typeof typed.data.mark === "number") {
      const model = trimmedText(typed.data.model);
      if (model) {
        meta.currentGenHighestMarkByModel[model] = Math.max(
          meta.currentGenHighestMarkByModel[model] ?? 0,
          typed.data.mark,
        );
      }
    } else if (typed.type === "compaction" && typed.data.state === "requested") {
      const operationId = trimmedText(typed.data.operationId);
      const requestSource = trimmedText(typed.data.requestSource);
      if (operationId && requestSource) {
        recordCompactionRequestSource(meta.compactionGeneration.requestSourceByOperationId, operationId, requestSource);
      }
    }
  }

  if (readCompletedCompactionOpId(message)) {
    meta.compactionGeneration.previousGenHighestMarkByModel = { ...meta.currentGenHighestMarkByModel };
    meta.currentGenHighestMarkByModel = {};
  }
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
  // history is reloaded from disk before Pi's `_rewriteFile()` overwrites the file.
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

  const state: TailLoadedSessionState = {
    sessionFile: path.resolve(sessionFile),
    tailStartEntryId,
    compactionEntryId,
    preCompactionMeta: clonePreCompactionMetadata(preCompactionMeta),
    originalRewriteFile: originalRewriteFile as () => void,
  };
  TAIL_LOADED_MANAGERS.set(manager, state);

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
