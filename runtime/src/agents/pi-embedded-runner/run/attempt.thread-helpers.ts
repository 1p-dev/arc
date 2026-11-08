import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import type { PlayerOneConfig } from "../../../config/config.js";
import { emitSessionTranscriptUpdate } from "../../../sessions/transcript-events.js";
import { invalidateSessionTranscriptMutation } from "../../../sessions/transcript-mutations.js";
import { markSessionTranscriptSeqFullRewrite } from "../../../sessions/transcript-seq.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import {
  PLAYER_ONE_COMPACTION_SAFE_SEAM_PAUSE_MESSAGE,
  type PlayerOneCompactionRequest,
} from "../../compaction-scheduler.js";

export const ATTEMPT_CACHE_TTL_CUSTOM_TYPE = "player-one.cache-ttl";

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
  _rewriteFile?: () => void;
};

export type PlayerOneCompactionSafeSeamSnapshot = {
  messagesBefore: AgentMessage[];
  leafBeforeId: string;
  fileEntryCountBefore: number;
};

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
  return {
    messagesBefore: params.session.agent.state.messages.slice(),
    leafBeforeId: leaf.id,
    fileEntryCountBefore: fileEntries.length,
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

  const removedEntry = fileEntries.pop();
  if (removedEntry !== leaf) {
    if (removedEntry) {
      fileEntries.push(removedEntry);
    }
    return false;
  }
  byId.delete(leaf.id);
  internals.leafId = params.snapshot.leafBeforeId;
  try {
    Reflect.apply(rewriteFile, internals, []);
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
  const sessionFile = params.sessionManager.getSessionFile();
  if (sessionFile) {
    invalidateSessionTranscriptMutation({ path: sessionFile, reason: "rewrite" });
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

export function shouldAppendAttemptCacheTtl(params: {
  timedOutDuringCompaction: boolean;
  compactionOccurredThisAttempt: boolean;
  config?: PlayerOneConfig;
  provider: string;
  modelId: string;
  isCacheTtlEligibleProvider: (provider: string, modelId: string) => boolean;
}): boolean {
  if (params.timedOutDuringCompaction || params.compactionOccurredThisAttempt) {
    return false;
  }
  return (
    params.config?.agents?.defaults?.contextPruning?.mode === "cache-ttl" &&
    params.isCacheTtlEligibleProvider(params.provider, params.modelId)
  );
}

export function appendAttemptCacheTtlIfNeeded(params: {
  sessionManager: {
    appendCustomEntry?: (customType: string, data: unknown) => void;
  };
  timedOutDuringCompaction: boolean;
  compactionOccurredThisAttempt: boolean;
  config?: PlayerOneConfig;
  provider: string;
  modelId: string;
  isCacheTtlEligibleProvider: (provider: string, modelId: string) => boolean;
  now?: number;
}): boolean {
  if (!shouldAppendAttemptCacheTtl(params)) {
    return false;
  }
  params.sessionManager.appendCustomEntry?.(ATTEMPT_CACHE_TTL_CUSTOM_TYPE, {
    timestamp: params.now ?? Date.now(),
    provider: params.provider,
    modelId: params.modelId,
  });
  return true;
}
