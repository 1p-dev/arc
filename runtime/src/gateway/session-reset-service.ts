import { randomUUID } from "node:crypto";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { clearLiveHarnessSteps } from "../acp/harness-client/harness-steps.js";
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { clearBootstrapSnapshot } from "../agents/bootstrap-cache.js";
import { clearStoppedCliTurn } from "../agents/cli-active-runs.js";
import { abortEmbeddedPiRun, waitForEmbeddedPiRunEnd } from "../agents/pi-embedded.js";
import { accountPickedByPerson } from "../agents/routing/helper-picked-account.js";
import { bindPayingSessionRowKey, rowPoolInheritedFromOperator } from "../agents/routing/session-pool-rule.js";
import { acquireSessionWriteLock } from "../agents/session-write-lock.js";
import { stopSubagentsForRequester } from "../auto-reply/reply/abort.js";
import { clearSessionQueues } from "../auto-reply/reply/queue.js";
import { releaseCdpRelayEndpointsForSessions } from "../browser/cdp-relay/registry.js";
import { closeTrackedBrowserTabsForSessions } from "../browser/session-tab-registry.js";
import { releaseHeldOperatorRequestsForSession } from "../channels/operator/registry.js";
import { sessionIndexGetSessionId } from "../chat-catalog/session-index.js";
import {
  followChatSessionReset,
  preflightChatSessionIdentityTransition,
  transitionChatSessionIdentity,
  type PreflightChatSessionIdentityTransitionResult,
} from "../chat-catalog/store.js";
import { loadConfig } from "../config/config.js";
import {
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  snapshotSessionOrigin,
  type SessionEntry,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  updateSessionStoreKeys,
} from "../config/sessions.js";
import { fastModeAfterReset } from "../config/sessions/chat-fast-mode.js";
import { logVerbose } from "../globals.js";
import { createInternalHookEvent, triggerInternalHook } from "../hooks/internal-hooks.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { isSubagentSessionKey, normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { cancelSessionRunNotices } from "../run-notice/cancel.js";
import { leadKeyOf, storedPlaceOf } from "../sessions/session-lineage.js";
import { readSessionTarget } from "../sessions/session-target.js";
import { readTranscriptFile } from "../sessions/transcript-file.js";
import { CHAT_IN_TRASH_CODE, CHAT_IN_TRASH_RESET_MESSAGE, isChatGenerationInTrash } from "../trash/chat-in-trash.js";
import { dropIndexBestEffort } from "./chat-history-index.js";
import { damagedChatAliasKeys } from "./damaged-chat-refusal.js";
import { forgetSessionStickyAccounts } from "./harness-pool/session-pin.js";
import { ErrorCodes, errorShape } from "./protocol/index.js";
import {
  archiveSessionTranscripts,
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  purgeSessionTranscripts,
  resolveGatewaySessionStoreTarget,
  resolveSessionModelRef,
} from "./session-utils.js";

const ACP_RUNTIME_CLEANUP_TIMEOUT_MS = 15_000;
const PASSTHROUGH_SESSION_PREFIX = "agent:passthrough:";
const PASSTHROUGH_TRANSCRIPT_LOCK_TIMEOUT_MS = 15_000;
const log = createSubsystemLogger("gateway/session-reset");
let cachedChannelRuntime: ReturnType<typeof createPluginRuntime>["channel"] | undefined;

type PassthroughResetStoreSnapshot = {
  present: boolean;
  sessionId: string | null;
  updatedAt: number | null;
  sessionFile: string | null;
};

class PassthroughResetSafetyError extends Error {}

function capturePassthroughResetStoreSnapshot(entry: SessionEntry | undefined): PassthroughResetStoreSnapshot {
  return {
    present: entry !== undefined,
    sessionId: entry?.sessionId ?? null,
    updatedAt: entry?.updatedAt ?? null,
    sessionFile: entry?.sessionFile ?? null,
  };
}

function matchesPassthroughResetStoreSnapshot(
  entry: SessionEntry | undefined,
  snapshot: PassthroughResetStoreSnapshot,
): boolean {
  return (
    (entry !== undefined) === snapshot.present &&
    (entry?.sessionId ?? null) === snapshot.sessionId &&
    (entry?.updatedAt ?? null) === snapshot.updatedAt &&
    (entry?.sessionFile ?? null) === snapshot.sessionFile
  );
}

/** The chat was moved to the Trash while its reset ran: the store's write is refused under its lock. */
class ChatInTrashResetError extends Error {
  constructor() {
    super(CHAT_IN_TRASH_RESET_MESSAGE);
    this.name = "ChatInTrashResetError";
  }
}

function chatInTrashRefusal() {
  return {
    ok: false as const,
    error: errorShape(ErrorCodes.INVALID_REQUEST, CHAT_IN_TRASH_RESET_MESSAGE, {
      details: { code: CHAT_IN_TRASH_CODE },
    }),
  };
}

/** The chat has a corrupt or conflicting stored session target: refuse reset rather than clear and reopen a default route. */
class InvalidSessionTargetResetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSessionTargetResetError";
  }
}

function invalidSessionTargetResetRefusal(detail: string) {
  log.warn(`evt=session_reset_target_invalid error=${detail}`);
  return {
    ok: false as const,
    error: errorShape(ErrorCodes.INVALID_REQUEST, "This chat's recorded run place can't be read; open a new chat."),
  };
}

function passthroughResetUnavailable(message: string) {
  return {
    ok: false as const,
    error: errorShape(ErrorCodes.UNAVAILABLE, message),
  };
}

function getChannelRuntime() {
  cachedChannelRuntime ??= createPluginRuntime().channel;
  return cachedChannelRuntime;
}

function stripRuntimeModelState(entry?: SessionEntry): SessionEntry | undefined {
  if (!entry) {
    return entry;
  }
  return {
    ...entry,
    model: undefined,
    modelProvider: undefined,
    contextTokens: undefined,
    systemPromptReport: undefined,
  };
}

/**
 * What says who pays for the chat, which a reset keeps: a new conversation is no new choice, and dropping it would move
 * the next message to another payer. The pool stays whoever set it, with who that was, so the same rule judges it as
 * before. An account is kept when a person picked it, with the model they picked it with; one Arc placed the chat on is
 * chosen again.
 */
function payerOf(entry: SessionEntry | undefined): Partial<SessionEntry> {
  if (!entry) {
    return {};
  }
  return {
    ...(entry.poolId
      ? {
          poolId: entry.poolId,
          poolAssignedBy: entry.poolAssignedBy,
          poolCoversChildren: entry.poolCoversChildren,
          // The chat that started this one can prove an inherited pool was the operator's choice. The new row no longer
          // names it, so what it proves now is written down.
          ...(rowPoolInheritedFromOperator(entry) ? { poolInheritedFromOperator: true as const } : {}),
          // Without these the chat could read as made before that mark existed, which keeps a pool on other grounds.
          poolInheritedAt: entry.poolInheritedAt,
          importedAt: entry.importedAt,
        }
      : {}),
    ...(accountPickedByPerson(entry)
      ? {
          providerOverride: entry.providerOverride,
          modelOverride: entry.modelOverride,
          authProfileOverride: entry.authProfileOverride,
          authProfileOverrideSource: entry.authProfileOverrideSource,
        }
      : {}),
  };
}

export function archiveSessionTranscriptsForSession(params: {
  sessionId: string | undefined;
  storePath: string;
  sessionFile?: string;
  agentId?: string;
  reason: "reset" | "deleted";
}): string[] {
  if (!params.sessionId) {
    return [];
  }
  const archived = archiveSessionTranscripts({
    sessionId: params.sessionId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    agentId: params.agentId,
    reason: params.reason,
  });
  dropIndexBestEffort(params.sessionId);
  return archived;
}

export function purgeSessionTranscriptsForSession(params: {
  sessionId: string | undefined;
  storePath: string;
  sessionFile?: string;
  agentId?: string;
}): string[] {
  if (!params.sessionId) {
    return [];
  }
  const purged = purgeSessionTranscripts({
    sessionId: params.sessionId,
    storePath: params.storePath,
    sessionFile: params.sessionFile,
    agentId: params.agentId,
  });
  dropIndexBestEffort(params.sessionId);
  return purged;
}

export async function emitSessionUnboundLifecycleEvent(params: {
  targetSessionKey: string;
  reason: "session-reset" | "session-delete";
  emitHooks?: boolean;
}) {
  const targetKind = isSubagentSessionKey(params.targetSessionKey) ? "subagent" : "acp";
  const channelRuntime = getChannelRuntime();
  channelRuntime.discord.threadBindings.unbindBySessionKey({
    targetSessionKey: params.targetSessionKey,
    targetKind,
    reason: params.reason,
    sendFarewell: true,
  });

  if (params.emitHooks === false) {
    return;
  }

  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("subagent_ended")) {
    return;
  }
  await hookRunner.runSubagentEnded(
    {
      targetSessionKey: params.targetSessionKey,
      targetKind,
      reason: params.reason,
      sendFarewell: true,
      outcome: params.reason === "session-reset" ? "reset" : "deleted",
    },
    {
      childSessionKey: params.targetSessionKey,
    },
  );
}

async function ensureSessionRuntimeCleanup(params: {
  cfg: ReturnType<typeof loadConfig>;
  key: string;
  target: ReturnType<typeof resolveGatewaySessionStoreTarget>;
  sessionId?: string;
}) {
  const releaseSessionBrowserHolds = async () => {
    const closeKeys = new Set<string>([
      params.key,
      params.target.canonicalKey,
      ...params.target.storeKeys,
      params.sessionId ?? "",
    ]);
    // A CDP relay is this chat's hold on a person's own browser, with their
    // browser's debugging banner up for as long as it lasts. It ends with the
    // chat, beside the tabs: nobody is going to come back and use it, and the
    // banner is the person's sign that somebody still might.
    await releaseCdpRelayEndpointsForSessions({
      sessionKeys: [...closeKeys],
      reason: "the chat ended",
    }).catch((err) => logVerbose(`cdp relay release failed: ${String(err)}`));
    return await closeTrackedBrowserTabsForSessions({
      sessionKeys: [...closeKeys],
      onWarn: (message) => logVerbose(message),
    });
  };

  const queueKeys = new Set<string>(params.target.storeKeys);
  queueKeys.add(params.target.canonicalKey);
  if (params.sessionId) {
    queueKeys.add(params.sessionId);
  }
  clearSessionQueues([...queueKeys]);
  stopSubagentsForRequester({
    cfg: params.cfg,
    requesterSessionKey: params.target.canonicalKey,
  });
  const clearStoppedCliTurnNotes = () => {
    const noteKeys = new Set<string>([params.key, params.target.canonicalKey, ...params.target.storeKeys]);
    for (const noteKey of noteKeys) {
      clearStoppedCliTurn(noteKey);
    }
  };
  if (!params.sessionId) {
    clearBootstrapSnapshot(params.target.canonicalKey);
    clearStoppedCliTurnNotes();
    await releaseSessionBrowserHolds();
    return undefined;
  }
  abortEmbeddedPiRun(params.sessionId);
  const ended = await waitForEmbeddedPiRunEnd(params.sessionId, 15_000);
  clearBootstrapSnapshot(params.target.canonicalKey);
  clearStoppedCliTurnNotes();
  if (ended) {
    await releaseSessionBrowserHolds();
    return undefined;
  }
  return errorShape(ErrorCodes.UNAVAILABLE, `Session ${params.key} is still active; try again in a moment.`);
}

async function runAcpCleanupStep(params: {
  op: () => Promise<void>;
}): Promise<{ status: "ok" } | { status: "timeout" } | { status: "error"; error: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<{ status: "timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout" }), ACP_RUNTIME_CLEANUP_TIMEOUT_MS);
  });
  const opPromise = params
    .op()
    .then(() => ({ status: "ok" as const }))
    .catch((error: unknown) => ({ status: "error" as const, error }));
  const outcome = await Promise.race([opPromise, timeoutPromise]);
  if (timer) {
    clearTimeout(timer);
  }
  return outcome;
}

async function closeAcpRuntimeForSession(params: {
  cfg: ReturnType<typeof loadConfig>;
  sessionKey: string;
  entry?: SessionEntry;
  reason: "session-reset" | "session-delete";
}) {
  if (!params.entry?.acp) {
    return undefined;
  }
  const acpManager = getAcpSessionManager();
  const cancelOutcome = await runAcpCleanupStep({
    op: async () => {
      await acpManager.cancelSession({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        reason: params.reason,
      });
    },
  });
  if (cancelOutcome.status === "timeout") {
    return errorShape(ErrorCodes.UNAVAILABLE, `Session ${params.sessionKey} is still active; try again in a moment.`);
  }
  if (cancelOutcome.status === "error") {
    logVerbose(`sessions.${params.reason}: ACP cancel failed for ${params.sessionKey}: ${String(cancelOutcome.error)}`);
  }

  const closeOutcome = await runAcpCleanupStep({
    op: async () => {
      await acpManager.closeSession({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        reason: params.reason,
        requireAcpSession: false,
        allowBackendUnavailable: true,
      });
    },
  });
  if (closeOutcome.status === "timeout") {
    return errorShape(ErrorCodes.UNAVAILABLE, `Session ${params.sessionKey} is still active; try again in a moment.`);
  }
  if (closeOutcome.status === "error") {
    logVerbose(
      `sessions.${params.reason}: ACP runtime close failed for ${params.sessionKey}: ${String(closeOutcome.error)}`,
    );
  }
  return undefined;
}

export async function cleanupSessionBeforeMutation(params: {
  cfg: ReturnType<typeof loadConfig>;
  key: string;
  target: ReturnType<typeof resolveGatewaySessionStoreTarget>;
  entry: SessionEntry | undefined;
  legacyKey?: string;
  canonicalKey?: string;
  reason: "session-reset" | "session-delete";
}) {
  const cleanupError = await ensureSessionRuntimeCleanup({
    cfg: params.cfg,
    key: params.key,
    target: params.target,
    sessionId: params.entry?.sessionId,
  });
  if (cleanupError) {
    return cleanupError;
  }
  const acpError = await closeAcpRuntimeForSession({
    cfg: params.cfg,
    sessionKey: params.legacyKey ?? params.canonicalKey ?? params.target.canonicalKey ?? params.key,
    entry: params.entry,
    reason: params.reason,
  });
  if (!acpError) {
    clearLiveHarnessSteps(params.legacyKey ?? params.canonicalKey ?? params.target.canonicalKey ?? params.key);
  }
  return acpError;
}

/**
 * The plugin `before_reset` hook, for the one reset left: this service.
 *
 * It used to fire from the typed `/new` and `/reset` commands, which are gone
 * (operator ruling, 2026-09-24): a chat is reset only through `sessions.reset`,
 * so this is where a plugin learns a chat is about to lose its history. The
 * transcript is READ before the reset archives it, and only when a plugin
 * listens; the hook itself is fire-and-forget, as it always was.
 */
export async function fireBeforeResetHook(params: {
  entry: SessionEntry | undefined;
  sessionKey: string;
  agentId: string;
  storePath: string;
  reason: "new" | "reset";
}): Promise<void> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("before_reset")) {
    return;
  }
  const messages: unknown[] = [];
  let sessionFile: string | undefined;
  try {
    if (params.entry?.sessionId) {
      sessionFile = resolveSessionFilePath(
        params.entry.sessionId,
        params.entry,
        resolveSessionFilePathOptions({ agentId: params.agentId, storePath: params.storePath }),
      );
      const content = await readTranscriptFile(sessionFile);
      for (const line of content.split("\n")) {
        if (!line.trim()) {
          continue;
        }
        try {
          const row = JSON.parse(line) as { type?: unknown; message?: unknown };
          if (row.type === "message" && row.message) {
            messages.push(row.message);
          }
        } catch {
          // skip malformed lines
        }
      }
    }
  } catch (err) {
    logVerbose(`before_reset: transcript unreadable for ${params.sessionKey}: ${String(err)}`);
  }
  void hookRunner
    .runBeforeReset(
      { sessionFile, messages, reason: params.reason },
      { agentId: params.agentId, sessionKey: params.sessionKey, sessionId: params.entry?.sessionId },
    )
    .catch((err: unknown) => {
      logVerbose(`before_reset hook failed: ${String(err)}`);
    });
}

export async function performGatewaySessionReset(params: {
  key: string;
  reason: "new" | "reset";
  commandSource: string;
  /** The chat's stored row is damaged and the operator asked to replace it; the store keeps a copy first. */
  replaceDamagedRow?: boolean;
}): Promise<{ ok: true; key: string; entry: SessionEntry } | { ok: false; error: ReturnType<typeof errorShape> }> {
  const { cfg, target, storePath } = (() => {
    const cfg = loadConfig();
    const target = resolveGatewaySessionStoreTarget({ cfg, key: params.key });
    return { cfg, target, storePath: target.storePath };
  })();
  const { entry, legacyKey, canonicalKey } = loadSessionEntry(params.key);
  const hadExistingEntry = Boolean(entry);
  // The damaged row can't name its conversation; the catalogue still does.
  const damagedRowSessionId = params.replaceDamagedRow
    ? sessionIndexGetSessionId(target.canonicalKey) || undefined
    : undefined;
  const initialResetSessionKey = target.canonicalKey ?? canonicalKey ?? params.key;
  // A chat in the Trash is restored before it is reset: a reset gives its store a new generation and archives the one
  // the Trash holds, so it could never be restored. Refused before any hook or cleanup runs, and again under the
  // store's lock, for a chat moved to the Trash while they ran.
  const resetKeys = [initialResetSessionKey, params.key.trim(), legacyKey ?? ""];
  if (
    resetKeys.some(
      (key) =>
        isChatGenerationInTrash(key, entry?.sessionId) ||
        (damagedRowSessionId !== undefined && isChatGenerationInTrash(key, damagedRowSessionId)),
    )
  ) {
    return chatInTrashRefusal();
  }
  const initialTarget = params.replaceDamagedRow
    ? ({ status: "none" } as const)
    : readSessionTarget({ sessionKey: initialResetSessionKey, entry });
  if (initialTarget.status === "invalid") {
    return invalidSessionTargetResetRefusal(initialTarget.error);
  }
  const isPassthroughReset =
    target.agentId === "passthrough" && initialResetSessionKey.startsWith(PASSTHROUGH_SESSION_PREFIX);
  const passthroughStoreSnapshot = isPassthroughReset ? capturePassthroughResetStoreSnapshot(entry) : undefined;
  let passthroughTranscriptFile: string | undefined;
  let cataloguePreflight: PreflightChatSessionIdentityTransitionResult | undefined;
  if (isPassthroughReset) {
    try {
      if (entry?.sessionId) {
        passthroughTranscriptFile = resolveSessionFilePath(
          entry.sessionId,
          entry,
          resolveSessionFilePathOptions({
            agentId: target.agentId,
            storePath,
          }),
        );
      }
      cataloguePreflight = preflightChatSessionIdentityTransition({
        sessionKey: initialResetSessionKey,
        expectedSessionId: passthroughStoreSnapshot?.sessionId ?? null,
        agentId: "passthrough",
      });
    } catch (error) {
      logVerbose(
        `sessions.${params.reason}: passthrough catalogue preflight failed for ${initialResetSessionKey}: ${String(error)}`,
      );
      return passthroughResetUnavailable("Session reset could not safely verify chat identity; try again.");
    }
    if (cataloguePreflight === "conflict") {
      return passthroughResetUnavailable("Session reset could not safely verify chat identity; try again.");
    }
  }
  const hookEntry = params.replaceDamagedRow ? undefined : entry;
  const hookEvent = createInternalHookEvent("command", params.reason, target.canonicalKey ?? params.key, {
    sessionEntry: hookEntry,
    previousSessionEntry: hookEntry,
    commandSource: params.commandSource,
    cfg,
  });
  await triggerInternalHook(hookEvent);
  await fireBeforeResetHook({
    entry: hookEntry,
    sessionKey: target.canonicalKey ?? params.key,
    agentId: target.agentId,
    storePath,
    reason: params.reason,
  });
  const mutationCleanupError = await cleanupSessionBeforeMutation({
    cfg,
    key: params.key,
    target,
    entry:
      params.replaceDamagedRow && damagedRowSessionId
        ? ({ sessionId: damagedRowSessionId, updatedAt: Date.now() } as SessionEntry)
        : entry,
    legacyKey,
    canonicalKey,
    reason: "session-reset",
  });
  if (mutationCleanupError) {
    return { ok: false, error: mutationCleanupError };
  }

  let oldSessionId: string | undefined;
  let oldSessionFile: string | undefined;
  let resetSessionKey = target.canonicalKey ?? params.key;
  let resetAgentId = target.agentId;
  const mutateResetStore = (store: Record<string, SessionEntry>): SessionEntry => {
    const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
      cfg,
      key: params.key,
      store,
    });
    const currentEntry = store[primaryKey];
    if (
      [primaryKey, ...resetKeys].some(
        (key) =>
          isChatGenerationInTrash(key, currentEntry?.sessionId) ||
          (damagedRowSessionId !== undefined && isChatGenerationInTrash(key, damagedRowSessionId)),
      )
    ) {
      throw new ChatInTrashResetError();
    }
    // When replacing a damaged row, the pool, account, model and other settings copied below start from their defaults
    // rather than from an older healthy row that happened to live under a legacy spelling.
    const carriedEntry = params.replaceDamagedRow ? undefined : currentEntry;
    const lockedTarget = readSessionTarget({ sessionKey: primaryKey, entry: carriedEntry });
    if (lockedTarget.status === "invalid") {
      throw new InvalidSessionTargetResetError(lockedTarget.error);
    }
    if (passthroughStoreSnapshot && !matchesPassthroughResetStoreSnapshot(currentEntry, passthroughStoreSnapshot)) {
      throw new PassthroughResetSafetyError(`passthrough reset store snapshot changed for ${primaryKey}`);
    }
    resetSessionKey = primaryKey;
    const resetEntry = stripRuntimeModelState(carriedEntry);
    const parsed = parseAgentSessionKey(primaryKey);
    const sessionAgentId = normalizeAgentId(parsed?.agentId ?? resolveDefaultAgentId(cfg));
    resetAgentId = sessionAgentId;
    const resolvedModel = resolveSessionModelRef(cfg, resetEntry, sessionAgentId);
    oldSessionId = passthroughStoreSnapshot
      ? (passthroughStoreSnapshot.sessionId ?? undefined)
      : currentEntry?.sessionId;
    oldSessionFile = passthroughStoreSnapshot
      ? (passthroughStoreSnapshot.sessionFile ?? undefined)
      : currentEntry?.sessionFile;
    const now = Date.now();
    // What the starting chat proves is stored for good below, so it is read fresh: a row bound to its key never takes a
    // cached proof.
    if (carriedEntry) {
      bindPayingSessionRowKey(carriedEntry, primaryKey);
    }
    const nextEntry: SessionEntry = {
      sessionId: randomUUID(),
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      updatedAt: now,
      systemSent: false,
      abortedLastRun: false,
      thinkingLevel: carriedEntry?.thinkingLevel,
      ...fastModeAfterReset(carriedEntry),
      verboseLevel: carriedEntry?.verboseLevel,
      reasoningLevel: carriedEntry?.reasoningLevel,
      responseUsage: carriedEntry?.responseUsage,
      model: resolvedModel.model,
      modelProvider: resolvedModel.provider,
      contextTokens: resetEntry?.contextTokens,
      sendPolicy: carriedEntry?.sendPolicy,
      ...payerOf(carriedEntry),
      // The chat's own compaction settings stay with it, as its effort does.
      ...(carriedEntry?.compaction ? { compaction: carriedEntry.compaction } : {}),
      // And so does how it draws its messages between agents.
      ...(carriedEntry?.teamChatDisplay ? { teamChatDisplay: carriedEntry.teamChatDisplay } : {}),
      subagentRoutingScope: carriedEntry?.subagentRoutingScope,
      label: carriedEntry?.label,
      // Who the position reports to, and the depth and root that follow from
      // it: a reset gives the session a new conversation, not a new place.
      reportsTo: storedPlaceOf(carriedEntry),
      spawnDepth: leadKeyOf(carriedEntry) ? carriedEntry?.spawnDepth : undefined,
      rootSessionKey: leadKeyOf(carriedEntry) ? carriedEntry?.rootSessionKey : undefined,
      // The position's place in arc's teams and its role, as its label is (`sessions/arc-team.ts`).
      arcTeam: carriedEntry?.arcTeam,
      role: carriedEntry?.role,
      arcTeamsLed: carriedEntry?.arcTeamsLed,
      // The operator's go-ahead for the arc it heads (`sessions/arc-approval.ts`): the arc outlives a reset.
      arcApprovedAt: carriedEntry?.arcApprovedAt,
      // The keys a harness was started with: a reset starts its conversation again, with the same keys.
      harnessKeys: carriedEntry?.harnessKeys,
      // Same chat reset in place retains its verified execution target (coherent with preserved ACP metadata).
      ...(lockedTarget.status === "valid"
        ? { sessionTarget: lockedTarget.target, harnessChosenBy: carriedEntry?.harnessChosenBy }
        : {}),
      // The team it works in (`sessions/session-core-team.ts`): the chat stays in it.
      team: carriedEntry?.team,
      origin: snapshotSessionOrigin(carriedEntry),
      lastChannel: carriedEntry?.lastChannel,
      lastTo: carriedEntry?.lastTo,
      lastAccountId: carriedEntry?.lastAccountId,
      lastThreadId: carriedEntry?.lastThreadId,
      skillsSnapshot: carriedEntry?.skillsSnapshot,
      inputTokens: 0,
      outputTokens: 0,
      lastCallOutputTokens: 0,
      totalTokens: 0,
      totalTokensFresh: true,
    };
    store[primaryKey] = nextEntry;
    return nextEntry;
  };

  let catalogueTransitionAttempted = false;
  let next: SessionEntry;
  let passthroughTranscriptArchived = false;
  if (isPassthroughReset) {
    let transcriptLock: Awaited<ReturnType<typeof acquireSessionWriteLock>> | undefined;
    let passthroughTransitionCommitted = false;
    try {
      if (passthroughTranscriptFile) {
        try {
          transcriptLock = await acquireSessionWriteLock({
            sessionFile: passthroughTranscriptFile,
            timeoutMs: PASSTHROUGH_TRANSCRIPT_LOCK_TIMEOUT_MS,
            allowReentrant: false,
          });
        } catch (error) {
          throw new PassthroughResetSafetyError(`passthrough reset could not lock transcript: ${String(error)}`);
        }
      }
      // Bounded, not whole-map (#735). Multi-key because of the
      // migrate-and-prune; the commit/rollback now restores exactly the keys
      // this write could have touched, which is the only set that can change.
      next = await updateSessionStoreKeys({
        storePath,
        caller: "gateway:session-reset",
        sessionKeys: target.storeKeys,
        mutate: mutateResetStore,
        commit: (resetEntry) => {
          catalogueTransitionAttempted = true;
          if (resetAgentId !== "passthrough" || !resetSessionKey.startsWith(PASSTHROUGH_SESSION_PREFIX)) {
            throw new PassthroughResetSafetyError(`passthrough reset target changed namespace to ${resetSessionKey}`);
          }
          const transition = transitionChatSessionIdentity({
            sessionKey: resetSessionKey,
            expectedSessionId: oldSessionId ?? null,
            nextSessionId: resetEntry.sessionId,
            agentId: "passthrough",
          });
          if (transition === "conflict" || (transition === "missing" && cataloguePreflight !== "missing")) {
            throw new PassthroughResetSafetyError(`passthrough catalogue transition returned ${transition}`);
          }
        },
      });
      passthroughTransitionCommitted = true;
      archiveSessionTranscriptsForSession({
        sessionId: oldSessionId,
        storePath,
        sessionFile: oldSessionFile,
        agentId: target.agentId,
        reason: "reset",
      });
      passthroughTranscriptArchived = true;
    } catch (error) {
      if (error instanceof ChatInTrashResetError) {
        return chatInTrashRefusal();
      }
      if (error instanceof InvalidSessionTargetResetError) {
        return invalidSessionTargetResetRefusal(error.message);
      }
      if (passthroughTransitionCommitted) {
        throw error;
      }
      if (!(error instanceof PassthroughResetSafetyError) && !catalogueTransitionAttempted) {
        throw error;
      }
      logVerbose(
        `sessions.${params.reason}: passthrough catalogue transition failed for ${resetSessionKey}: ${String(error)}`,
      );
      return passthroughResetUnavailable("Session reset could not safely update chat identity; try again.");
    } finally {
      await transcriptLock?.release();
    }
  } else {
    // Bounded, not whole-map (#735). Same multi-key migrate-and-prune shape.
    // The catalogue row moves to the new generation in the same write, under
    // the store's lock: no later hook does it for a harness chat, and until it
    // moves Trash and the turn-failure record refuse the chat (roll 120). The
    // row is a copy of the store's id, so a catalogue that cannot be written
    // does not undo a reset whose cleanup has already run: it is logged, and
    // the chat's next reset mends the row.
    const replaceAliasKeys = params.replaceDamagedRow
      ? [
          ...new Set([
            ...target.storeKeys,
            ...damagedChatAliasKeys({ cfg, canonicalKey: target.canonicalKey, legacyKey }),
          ]),
        ]
      : undefined;
    try {
      next = await updateSessionStoreKeys({
        storePath,
        caller: "gateway:session-reset",
        sessionKeys: target.storeKeys,
        ...(params.replaceDamagedRow
          ? {
              replaceDamagedRowKey: target.canonicalKey,
              replaceDamagedRowAliasKeys: replaceAliasKeys,
            }
          : {}),
        mutate: mutateResetStore,
        commit: (resetEntry) => {
          try {
            const followed = followChatSessionReset({
              sessionKey: resetSessionKey,
              previousSessionId: (params.replaceDamagedRow ? damagedRowSessionId : undefined) ?? oldSessionId ?? null,
              nextSessionId: resetEntry.sessionId,
              agentId: resetAgentId,
            });
            if (followed === "conflict") {
              log.info(`evt=session-reset-catalogue-kept session=${resetSessionKey} reason=${params.reason}`);
            }
          } catch (error) {
            log.error(
              `evt=session-reset-catalogue-failed session=${resetSessionKey} reason=${params.reason} error=${String(error)}`,
            );
          }
        },
      });
    } catch (error) {
      if (error instanceof ChatInTrashResetError) {
        return chatInTrashRefusal();
      }
      if (error instanceof InvalidSessionTargetResetError) {
        return invalidSessionTargetResetRefusal(error.message);
      }
      throw error;
    }
  }

  if (!passthroughTranscriptArchived) {
    if (params.replaceDamagedRow && damagedRowSessionId) {
      archiveSessionTranscriptsForSession({
        sessionId: damagedRowSessionId,
        storePath,
        agentId: target.agentId,
        reason: "reset",
      });
      if (oldSessionId && oldSessionId !== damagedRowSessionId) {
        archiveSessionTranscriptsForSession({
          sessionId: oldSessionId,
          storePath,
          sessionFile: oldSessionFile,
          agentId: target.agentId,
          reason: "reset",
        });
      }
    } else {
      archiveSessionTranscriptsForSession({
        sessionId: oldSessionId ?? damagedRowSessionId,
        storePath,
        sessionFile: oldSessionFile,
        agentId: target.agentId,
        reason: "reset",
      });
    }
  }
  forgetSessionStickyAccounts(resetSessionKey);
  for (const sessionKey of new Set(
    [resetSessionKey, target.canonicalKey, params.key].filter((k): k is string => Boolean(k)),
  )) {
    clearLiveHarnessSteps(sessionKey);
    cancelSessionRunNotices(sessionKey, "run_terminated");
    await releaseHeldOperatorRequestsForSession(sessionKey, undefined, { onlyIfStoreOpen: true }).catch((error) => {
      logVerbose(
        `failed to release held operator requests on session reset for ${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  if (hadExistingEntry) {
    await emitSessionUnboundLifecycleEvent({
      targetSessionKey: target.canonicalKey ?? params.key,
      reason: "session-reset",
    });
  }
  return { ok: true, key: target.canonicalKey, entry: next };
}
