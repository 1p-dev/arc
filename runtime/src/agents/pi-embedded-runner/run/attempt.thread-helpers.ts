import { Buffer } from "node:buffer";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { recordLoopHolder } from "../../../infra/loop-holders.js";
import { rehydrateTailSessionManagerFromDisk } from "../../../sessions/session-manager-tail.js";
import { emitSessionTranscriptUpdate } from "../../../sessions/transcript-events.js";
import { openTranscriptReadWriteSync } from "../../../sessions/transcript-file.js";
import {
  invalidateSessionTranscriptMutation,
  type TranscriptFileSnapshot,
} from "../../../sessions/transcript-mutations.js";
import { markSessionTranscriptSeqFullRewrite } from "../../../sessions/transcript-seq.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import {
  PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE,
  type PlayerOneCompactionRequest,
} from "../../compaction-scheduler.js";
import {
  captureRepairWatermarkForRebase,
  restoreRebasedRepairWatermarkAfterTruncate,
} from "../../session-file-repair.js";

type PlayerOneCompactionSafeSeamSession = {
  agent: {
    state: {
      messages: AgentMessage[];
      errorMessage?: string;
    };
  };
};

type PlayerOneCompactionSafeSeamFileEntry = {
  type: string;
  id?: string;
  parentId?: string | null;
  message?: AgentMessage;
};

type PlayerOneCompactionSafeSeamSessionManager = Pick<SessionManager, "getLeafEntry" | "getLeafId" | "getSessionFile">;

type PlayerOneCompactionSafeSeamSessionManagerInternals = PlayerOneCompactionSafeSeamSessionManager & {
  fileEntries?: PlayerOneCompactionSafeSeamFileEntry[];
  byId?: Map<string, PlayerOneCompactionSafeSeamFileEntry>;
  leafId?: string | null;
  flushed?: boolean;
  _rewriteFile?: () => void;
};

export type PlayerOneCompactionSafeSeamSnapshot = {
  messagesBefore: AgentMessage[];
  leafBeforeId: string;
  fileEntryCountBefore: number;
  fileSnapshotBefore?: TranscriptFileSnapshot;
};

const SAFE_SEAM_MAX_TAIL_BYTES = 256 * 1024;
const NEWLINE_BYTE = 0x0a;

function statToTranscriptSnapshot(stat: fs.BigIntStats): TranscriptFileSnapshot | undefined {
  if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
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

function snapshotPathSync(filePath: string): TranscriptFileSnapshot | undefined {
  try {
    return statToTranscriptSnapshot(fs.statSync(filePath, { bigint: true }));
  } catch {
    return undefined;
  }
}

function snapshotFdSync(fd: number): TranscriptFileSnapshot | undefined {
  try {
    return statToTranscriptSnapshot(fs.fstatSync(fd, { bigint: true }));
  } catch {
    return undefined;
  }
}

function sameFileIdentity(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sameFileSnapshot(a: TranscriptFileSnapshot, b: TranscriptFileSnapshot): boolean {
  return sameFileIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readExactSync(fd: number, buffer: Buffer, position: number): boolean {
  let offset = 0;
  while (offset < buffer.length) {
    const bytesRead = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (bytesRead <= 0) {
      return false;
    }
    offset += bytesRead;
  }
  return true;
}

/**
 * Remove a just-appended synthetic safe-seam pause line via bounded tail
 * `ftruncateSync` instead of rehydrating and rewriting a multi-100 MB
 * transcript. Only truncates after proving on one `O_NOFOLLOW` descriptor that:
 *   1. The file identity matches the pre-pause snapshot (`dev`, `ino`, `birthtimeNs`).
 *   2. The file grew by the exact serialized byte length of `leaf` + `\n`.
 *   3. The byte immediately before the synthetic line is `\n`.
 *   4. The bytes `[before.size .. EOF)` equal `JSON.stringify(leaf) + "\n"`,
 *      contain no interior newline, and parse to the exact synthetic pause entry.
 *   5. Both `fstat` and path `stat` remain identical immediately before `ftruncateSync`.
 *
 * Any mismatch (torn last line, concurrent append, replaced inode, or mid-read
 * modification) aborts without truncating so the caller falls back to full
 * rehydration + `_rewriteFile()`. Symlink refusal (`ELOOP`) is rethrown.
 *
 * Known narrow limits (all far tighter than the full-rewrite base path):
 *   - A microsecond window remains between the final stat check and
 *     `ftruncateSync` if an external un-locked process appends via `O_APPEND` in
 *     that instant; Arc's own turn/system writers serialize under `sessionLock`.
 *   - Verification checks file identity, exact size growth, and the tail line
 *     bytes; an out-of-band same-inode in-place edit strictly inside the prefix
 *     between `capturePlayerOneCompactionSafeSeamSnapshot` and removal is not
 *     re-scanned here.
 */
function tryBoundedTailTruncateSafeSeamSyntheticEntry(params: {
  sessionFile: string | undefined;
  flushed: boolean | undefined;
  snapshot: PlayerOneCompactionSafeSeamSnapshot;
  leaf: PlayerOneCompactionSafeSeamFileEntry;
  pauseMessage: string;
  api: string;
  provider: string;
  model: string;
}): { ok: true; postTruncateSnapshot: TranscriptFileSnapshot } | { ok: false } {
  const { sessionFile, flushed, snapshot, leaf } = params;
  const before = snapshot.fileSnapshotBefore;
  if (!sessionFile || flushed !== true || !before || before.size <= 0) {
    return { ok: false };
  }
  const expectedLine = JSON.stringify(leaf);
  const expectedBytes = Buffer.from(`${expectedLine}\n`, "utf8");
  if (expectedBytes.length <= 1 || expectedBytes.length > SAFE_SEAM_MAX_TAIL_BYTES) {
    return { ok: false };
  }

  const startedAt = performance.now();
  let fd: number | undefined;
  try {
    fd = openTranscriptReadWriteSync(sessionFile);
    const openedStat = snapshotFdSync(fd);
    if (
      !openedStat ||
      !sameFileIdentity(before, openedStat) ||
      openedStat.size !== before.size + expectedBytes.length
    ) {
      return { ok: false };
    }

    const boundary = Buffer.allocUnsafe(1);
    if (!readExactSync(fd, boundary, before.size - 1) || boundary[0] !== NEWLINE_BYTE) {
      return { ok: false };
    }

    const actualBytes = Buffer.allocUnsafe(expectedBytes.length);
    if (!readExactSync(fd, actualBytes, before.size)) {
      return { ok: false };
    }
    if (
      actualBytes[actualBytes.length - 1] !== NEWLINE_BYTE ||
      actualBytes.indexOf(NEWLINE_BYTE) !== actualBytes.length - 1 ||
      !actualBytes.equals(expectedBytes)
    ) {
      return { ok: false };
    }

    const parsedLine = JSON.parse(actualBytes.toString("utf8", 0, actualBytes.length - 1)) as Record<string, unknown>;
    if (
      !parsedLine ||
      typeof parsedLine !== "object" ||
      Array.isArray(parsedLine) ||
      parsedLine.type !== "message" ||
      parsedLine.id !== leaf.id ||
      parsedLine.parentId !== snapshot.leafBeforeId ||
      !isPiPlayerOneCompactionSafeSeamAssistant({
        message: parsedLine.message,
        pauseMessage: params.pauseMessage,
        api: params.api,
        provider: params.provider,
        model: params.model,
      })
    ) {
      return { ok: false };
    }

    // Re-verify descriptor and path immediately before truncating to catch any
    // concurrent append, truncate, or rename that raced with the verification read.
    const preTruncFdStat = snapshotFdSync(fd);
    const preTruncPathStat = snapshotPathSync(sessionFile);
    if (
      !preTruncFdStat ||
      !preTruncPathStat ||
      !sameFileSnapshot(openedStat, preTruncFdStat) ||
      !sameFileSnapshot(openedStat, preTruncPathStat)
    ) {
      return { ok: false };
    }

    fs.ftruncateSync(fd, before.size);
    const postTruncateSnapshot = snapshotFdSync(fd);
    if (
      !postTruncateSnapshot ||
      !sameFileIdentity(before, postTruncateSnapshot) ||
      postTruncateSnapshot.size !== before.size
    ) {
      return { ok: false };
    }

    const elapsedMs = performance.now() - startedAt;
    if (elapsedMs >= 1) {
      recordLoopHolder("transcript:safe-seam-truncate", Math.round(elapsedMs));
    }
    return { ok: true, postTruncateSnapshot };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
      throw error;
    }
    return { ok: false };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close on already-completed descriptor.
      }
    }
  }
}

function isZero(value: unknown): boolean {
  return value === 0;
}

function isAbsentOrZero(value: unknown): boolean {
  return value === undefined || isZero(value);
}

function isPiPlayerOneCompactionSafeSeamAssistant(params: {
  message: unknown;
  pauseMessage: string;
  api: string;
  provider: string;
  model: string;
}): boolean {
  if (!params.message || typeof params.message !== "object") {
    return false;
  }
  const message = params.message as Record<string, unknown>;
  const content = message.content;
  const usage = message.usage;
  if (!Array.isArray(content) || !usage || typeof usage !== "object") {
    return false;
  }
  const textBlock = content[0] as Record<string, unknown> | undefined;
  const hasExpectedContent =
    content.length === 0 || (content.length === 1 && textBlock?.type === "text" && textBlock.text === "");
  const usageRecord = usage as Record<string, unknown>;
  const cost = usageRecord.cost;
  if (!cost || typeof cost !== "object") {
    return false;
  }
  const costRecord = cost as Record<string, unknown>;
  return (
    message.role === "assistant" &&
    message.stopReason === "error" &&
    message.errorMessage === params.pauseMessage &&
    message.api === params.api &&
    message.provider === params.provider &&
    message.model === params.model &&
    typeof message.timestamp === "number" &&
    hasExpectedContent &&
    isZero(usageRecord.input) &&
    isZero(usageRecord.output) &&
    isZero(usageRecord.cacheRead) &&
    isZero(usageRecord.cacheWrite) &&
    isZero(usageRecord.totalTokens) &&
    isAbsentOrZero(costRecord.input) &&
    isAbsentOrZero(costRecord.output) &&
    isAbsentOrZero(costRecord.cacheRead) &&
    isAbsentOrZero(costRecord.cacheWrite) &&
    isZero(costRecord.total)
  );
}

export function capturePlayerOneCompactionSafeSeamSnapshot(params: {
  session: PlayerOneCompactionSafeSeamSession;
  sessionManager: PlayerOneCompactionSafeSeamSessionManager;
}): PlayerOneCompactionSafeSeamSnapshot | undefined {
  const internals = params.sessionManager as PlayerOneCompactionSafeSeamSessionManagerInternals;
  const fileEntries = internals.fileEntries;
  const leaf = params.sessionManager.getLeafEntry();
  const leafId = params.sessionManager.getLeafId();
  if (!fileEntries || !leaf?.id || leafId !== leaf.id || fileEntries.at(-1)?.id !== leaf.id) {
    return undefined;
  }
  const sessionFile = params.sessionManager.getSessionFile();
  const fileSnapshotBefore = sessionFile && internals.flushed === true ? snapshotPathSync(sessionFile) : undefined;
  return {
    messagesBefore: params.session.agent.state.messages.slice(),
    leafBeforeId: leaf.id,
    fileEntryCountBefore: fileEntries.length,
    ...(fileSnapshotBefore && fileSnapshotBefore.size > 0 ? { fileSnapshotBefore } : {}),
  };
}

export function removePlayerOneCompactionSafeSeamSyntheticTail(params: {
  request: PlayerOneCompactionRequest | undefined;
  /**
   * The text the pause threw, which pi recorded on the tail. Compaction's by
   * default; a mid-turn model switch pauses at the same seam with its own
   * (`run/model-switch-seam.ts`) and says it paused with `paused`.
   */
  pauseMessage?: string;
  paused?: boolean;
  snapshot: PlayerOneCompactionSafeSeamSnapshot | undefined;
  session: PlayerOneCompactionSafeSeamSession;
  sessionManager: PlayerOneCompactionSafeSeamSessionManager;
  api: string;
  provider: string;
  model: string;
  sessionKey?: string;
}): boolean {
  if (!(params.paused ?? params.request) || !params.snapshot) {
    return false;
  }
  const pauseMessage = params.pauseMessage ?? PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE;
  const internals = params.sessionManager as PlayerOneCompactionSafeSeamSessionManagerInternals;
  const fileEntries = internals.fileEntries;
  const byId = internals.byId;
  const rewriteFile = internals._rewriteFile;
  const leaf = params.sessionManager.getLeafEntry();
  const stateMessages = params.session.agent.state.messages;
  const stateTail = stateMessages.at(-1);
  const finalFileEntry = fileEntries?.at(-1);
  const unchangedStatePrefix = params.snapshot.messagesBefore.every(
    (message, index) => stateMessages[index] === message,
  );
  if (
    !fileEntries ||
    !byId ||
    typeof rewriteFile !== "function" ||
    leaf?.type !== "message" ||
    !leaf.id ||
    leaf.parentId !== params.snapshot.leafBeforeId ||
    params.sessionManager.getLeafId() !== leaf.id ||
    internals.leafId !== leaf.id ||
    finalFileEntry !== leaf ||
    byId.get(leaf.id) !== leaf ||
    fileEntries.length !== params.snapshot.fileEntryCountBefore + 1 ||
    stateMessages.length !== params.snapshot.messagesBefore.length + 1 ||
    !unchangedStatePrefix ||
    !stateTail ||
    !isPiPlayerOneCompactionSafeSeamAssistant({
      message: leaf.message,
      pauseMessage,
      api: params.api,
      provider: params.provider,
      model: params.model,
    }) ||
    !isPiPlayerOneCompactionSafeSeamAssistant({
      message: stateTail,
      pauseMessage,
      api: params.api,
      provider: params.provider,
      model: params.model,
    }) ||
    leaf.message.timestamp !== stateTail.timestamp
  ) {
    return false;
  }

  const sessionFile = params.sessionManager.getSessionFile();
  const watermarkBefore =
    sessionFile && params.snapshot.fileSnapshotBefore
      ? captureRepairWatermarkForRebase(sessionFile, params.snapshot.fileSnapshotBefore)
      : undefined;

  const removedEntry = fileEntries.pop();
  if (removedEntry !== leaf) {
    if (removedEntry) {
      fileEntries.push(removedEntry);
    }
    return false;
  }
  byId.delete(leaf.id);
  internals.leafId = params.snapshot.leafBeforeId;
  let truncatedInPlace: { ok: true; postTruncateSnapshot: TranscriptFileSnapshot } | { ok: false } = { ok: false };
  try {
    truncatedInPlace = tryBoundedTailTruncateSafeSeamSyntheticEntry({
      sessionFile,
      flushed: internals.flushed,
      snapshot: params.snapshot,
      leaf,
      pauseMessage,
      api: params.api,
      provider: params.provider,
      model: params.model,
    });
    if (!truncatedInPlace.ok) {
      const rewriteStartedAt = performance.now();
      rehydrateTailSessionManagerFromDisk(params.sessionManager);
      const activeRewriteFile = internals._rewriteFile ?? rewriteFile;
      Reflect.apply(activeRewriteFile, internals, []);
      const rewriteElapsedMs = performance.now() - rewriteStartedAt;
      if (rewriteElapsedMs >= 1) {
        recordLoopHolder("transcript:safe-seam-rewrite", Math.round(rewriteElapsedMs));
      }
    }
  } catch (error) {
    fileEntries.push(leaf);
    byId.set(leaf.id, leaf);
    internals.leafId = leaf.id;
    throw error;
  }
  markSessionTranscriptSeqFullRewrite(params.sessionManager as SessionManager);
  params.session.agent.state.messages = params.snapshot.messagesBefore;
  if (params.session.agent.state.errorMessage === pauseMessage) {
    params.session.agent.state.errorMessage = undefined;
  }
  if (sessionFile) {
    invalidateSessionTranscriptMutation({
      path: sessionFile,
      reason: truncatedInPlace.ok ? "truncate" : "rewrite",
      undoesOwnAppend: truncatedInPlace.ok,
    });
    if (truncatedInPlace.ok && watermarkBefore) {
      restoreRebasedRepairWatermarkAfterTruncate({
        sessionFile,
        watermark: watermarkBefore,
        postTruncateSnapshot: truncatedInPlace.postTruncateSnapshot,
      });
    }
    emitSessionTranscriptUpdate({ sessionFile, sessionKey: params.sessionKey });
  }
  return true;
}

export function composeSystemPromptWithHookContext(params: {
  baseSystemPrompt?: string;
  prependSystemContext?: string;
  appendSystemContext?: string;
}): string | undefined {
  const prependSystem = params.prependSystemContext?.trim();
  const appendSystem = params.appendSystemContext?.trim();
  if (!prependSystem && !appendSystem) {
    return undefined;
  }
  return joinPresentTextSegments([params.prependSystemContext, params.baseSystemPrompt, params.appendSystemContext], {
    trim: true,
  });
}

export function composeSystemPromptTerminalContext(params: {
  baseSystemPrompt?: string;
  standingSystemContext?: string;
  finalSystemContext?: string;
}): string {
  return (
    joinPresentTextSegments([params.baseSystemPrompt, params.standingSystemContext, params.finalSystemContext], {
      trim: true,
    }) ?? ""
  );
}

export function resolveAttemptSpawnWorkspaceDir(params: {
  sandbox?: {
    enabled?: boolean;
    workspaceAccess?: string;
  } | null;
  resolvedWorkspace: string;
}): string | undefined {
  return params.sandbox?.enabled && params.sandbox.workspaceAccess !== "rw" ? params.resolvedWorkspace : undefined;
}
