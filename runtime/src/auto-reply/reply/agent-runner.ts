import fs from "node:fs";
import { resolveRecommendationNotOffered } from "../../agents/agent-scope.js";
import { pinnedAccountExtensionNotConfirmedInstalled } from "../../agents/auth-profiles/extension-ready.js";
import { captureSessionSelectionSnapshot, promoteSessionFallbackModel } from "../../agents/command/session-store.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { resolveModelAuthMode } from "../../agents/model-auth.js";
import { isCliProvider } from "../../agents/model-selection.js";
import { stopTurnForOperatorMessage } from "../../agents/operator-stops-turn.js";
import { OUTSIDE_TURN_NO_ANSWER_MESSAGE } from "../../agents/outside-turn-text.js";
import { didAgentRunAnswerSuccessfully } from "../../agents/pi-embedded-helpers.js";
import { operatorTimeZoneForTurn } from "../../agents/prompt/operator-section.js";
import {
  namedUserAccountPinOf,
  pendingRouterDropSessionPin,
  pickedAccountBesideModelOf,
  removedDirectSessionPin,
} from "../../agents/routing/removed-account-refusal.js";
import { hasPickedSessionModelPin } from "../../agents/session-model-authority.js";
import {
  cancelArmedMidTurnSteer,
  isSessionTurnLaneBusy,
  type MidTurnSteerRejectReason,
  type SteerDropReason,
  steerInputIsOutside,
  steerIntoActiveRun,
} from "../../agents/steering.js";
import { hasNonzeroUsage } from "../../agents/usage.js";
import { followChatSessionReset } from "../../chat-catalog/store.js";
import {
  CURRENT_PLAYER_ONE_SESSION_VERSION,
  getSessionEntry,
  resolveAgentIdFromSessionKey,
  resolveSessionFilePath,
  resolveSessionFilePathOptions,
  resolveSessionTranscriptPath,
  resetSessionConversationAccounting,
  type SessionEntry,
  updateSessionStoreEntry,
  upsertSessionStoreEntry,
} from "../../config/sessions.js";
import type { TypingMode } from "../../config/types.js";
import { forgetSessionStickyAccounts } from "../../gateway/harness-pool/session-pin.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { emitDiagnosticEvent, isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { generateSecureUuid } from "../../infra/secure-random.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { diagnosticLogger as diag } from "../../logging/diagnostic.js";
import { defaultRuntime } from "../../runtime.js";
import { moveAutoModelPin, stillOnAutoPin } from "../../sessions/auto-model-pin.js";
import {
  applyModelOverrideToSessionEntry,
  dropThinkingLevelDisplacedByPromotion,
} from "../../sessions/model-overrides.js";
import { buildRepinNoticePayload } from "../../sessions/repin-notice-delivery.js";
import { CHAT_IN_TRASH_RESET_MESSAGE, isChatGenerationInTrash } from "../../trash/chat-in-trash.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { estimateUsageCost, resolveModelCostConfig } from "../../utils/usage-format.js";
import {
  buildFallbackClearedNotice,
  buildFallbackNotice,
  resolveFallbackTransition,
  shouldPromoteFallback,
  notOfferedAttempt,
  notOfferedNotice,
} from "../fallback-state.js";
import type { OriginatingChannelType, TemplateContext } from "../templating.js";
import { resolveResponseUsageMode, type VerboseLevel } from "../thinking.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import { runAgentTurnWithFallback } from "./agent-runner-execution.js";
import {
  createShouldEmitToolOutput,
  createShouldEmitToolResult,
  finalizeWithFollowup,
  isAudioPayload,
  signalTypingIfNeeded,
} from "./agent-runner-helpers.js";
import {
  recordMemoryReminderReply,
  runMemoryReminderIfNeeded,
  shouldTrackMemoryReminderReplies,
} from "./agent-runner-memory.js";
import { buildReplyPayloads } from "./agent-runner-payloads.js";
import {
  appendUnscheduledReminderNote,
  hasSessionRelatedCronJobs,
  hasUnbackedReminderCommitment,
} from "./agent-runner-reminder-guard.js";
import { appendUsageLine, formatResponseUsageLine } from "./agent-runner-usage-line.js";
import { resolveRunPriorTrace } from "./agent-runner-utils.js";
import { createAudioAsVoiceBuffer, createBlockReplyPipeline } from "./block-reply-pipeline.js";
import { resolveEffectiveBlockStreamingConfig } from "./block-streaming.js";
import { createFollowupRunner } from "./followup-runner.js";
import { resolveOriginMessageProvider, resolveOriginMessageTo } from "./origin-routing.js";
import { readPostCompactionContext } from "./post-compaction-context.js";
import { resolveActiveRunQueueAction } from "./queue-policy.js";
import {
  enqueueFollowupRun,
  QueuedFollowupCancelledError,
  refreshQueuedFollowupSession,
  type FollowupRun,
  type QueueSettings,
} from "./queue.js";
import { createReplyMediaPathNormalizer } from "./reply-media-paths.js";
import { createReplyToModeFilterForChannel, resolveReplyToMode } from "./reply-threading.js";
import {
  applyPersistedSessionUsage,
  incrementRunCompactionCount,
  persistRunSessionUsage,
} from "./session-run-accounting.js";
import { stampSteerProvenance } from "./steer-origin.js";
import { steerPreamble } from "./steer-preamble.js";
import { createTypingSignaler } from "./typing-mode.js";
import type { TypingController } from "./typing.js";

const BLOCK_REPLY_SEND_TIMEOUT_MS = 15_000;

function createDeferredDispatchFollowup(params: { followupRun: FollowupRun; opts: GetReplyOptions }): {
  completion: Promise<void>;
  followupRun: FollowupRun;
} {
  let settled = false;
  let resolveCompletion!: () => void;
  let rejectCompletion!: (error: unknown) => void;
  const completion = new Promise<void>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  return {
    completion,
    followupRun: {
      ...params.followupRun,
      deferredDispatch: {
        runId: params.opts.runId,
        abortSignal: params.opts.abortSignal,
        onAgentRunStart: params.opts.onAgentRunStart,
        onQueued: params.opts.onQueued,
        settle: (error) => {
          if (settled) {
            return;
          }
          settled = true;
          if (error === undefined) {
            resolveCompletion();
          } else {
            rejectCompletion(error);
          }
        },
      },
    },
  };
}

export async function runReplyAgent(params: {
  commandBody: string;
  followupRun: FollowupRun;
  queueKey: string;
  resolvedQueue: QueueSettings;
  shouldSteer: boolean;
  shouldFollowup: boolean;
  isActive: boolean;
  isRunActive?: () => boolean;
  isStreaming: boolean;
  opts?: GetReplyOptions;
  typing: TypingController;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  defaultModel: string;
  agentCfgContextTokens?: number;
  resolvedVerboseLevel: VerboseLevel;
  isNewSession: boolean;
  blockStreamingEnabled: boolean;
  blockReplyChunking?: {
    minChars: number;
    maxChars: number;
    breakPreference: "paragraph" | "newline" | "sentence";
    flushOnParagraph?: boolean;
  };
  resolvedBlockStreamingBreak: "text_end" | "message_end";
  sessionCtx: TemplateContext;
  shouldInjectGroupIntro: boolean;
  typingMode: TypingMode;
}): Promise<ReplyPayload | ReplyPayload[] | undefined> {
  const {
    commandBody,
    followupRun,
    queueKey,
    resolvedQueue,
    shouldSteer,
    shouldFollowup,
    isActive,
    isRunActive,
    isStreaming,
    opts,
    typing,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    defaultModel,
    agentCfgContextTokens,
    resolvedVerboseLevel,
    isNewSession,
    blockStreamingEnabled,
    blockReplyChunking,
    resolvedBlockStreamingBreak,
    sessionCtx,
    shouldInjectGroupIntro,
    typingMode,
  } = params;

  let activeSessionEntry = sessionEntry;
  const activeSessionStore = sessionStore;
  let activeIsNewSession = isNewSession;
  let runStartSelection = captureSessionSelectionSnapshot(
    activeSessionEntry ?? (sessionKey ? activeSessionStore?.[sessionKey] : undefined),
  );

  const isSentry = opts?.isSentry === true;
  const typingSignals = createTypingSignaler({
    typing,
    mode: typingMode,
    isSentry,
  });

  const shouldEmitToolResult = createShouldEmitToolResult({
    sessionKey,
    storePath,
    resolvedVerboseLevel,
  });
  const shouldEmitToolOutput = createShouldEmitToolOutput({
    sessionKey,
    storePath,
    resolvedVerboseLevel,
  });

  const pendingToolTasks = new Set<Promise<void>>();
  const blockReplyTimeoutMs = opts?.blockReplyTimeoutMs ?? BLOCK_REPLY_SEND_TIMEOUT_MS;

  const replyToChannel = resolveOriginMessageProvider({
    originatingChannel: sessionCtx.OriginatingChannel,
    provider: sessionCtx.Surface ?? sessionCtx.Provider,
  }) as OriginatingChannelType | undefined;
  const replyToMode = resolveReplyToMode(
    followupRun.run.config,
    replyToChannel,
    sessionCtx.AccountId,
    sessionCtx.ChatType,
  );
  const applyReplyToMode = createReplyToModeFilterForChannel(replyToMode, replyToChannel);
  const cfg = followupRun.run.config;
  const normalizeReplyMediaPaths = createReplyMediaPathNormalizer({
    cfg,
    sessionKey,
    workspaceDir: followupRun.run.workspaceDir,
  });
  const blockReplyCoalescing =
    blockStreamingEnabled && opts?.onBlockReply
      ? resolveEffectiveBlockStreamingConfig({
          cfg,
          provider: sessionCtx.Provider,
          accountId: sessionCtx.AccountId,
          chunking: blockReplyChunking,
        }).coalescing
      : undefined;
  const blockReplyPipeline =
    blockStreamingEnabled && opts?.onBlockReply
      ? createBlockReplyPipeline({
          onBlockReply: opts.onBlockReply,
          timeoutMs: blockReplyTimeoutMs,
          coalescing: blockReplyCoalescing,
          buffer: createAudioAsVoiceBuffer({ isAudioPayload }),
        })
      : null;
  const touchActiveSessionEntry = async () => {
    if (!activeSessionEntry || !activeSessionStore || !sessionKey) {
      return;
    }
    const updatedAt = Date.now();
    activeSessionEntry.updatedAt = updatedAt;
    activeSessionStore[sessionKey] = activeSessionEntry;
    if (storePath) {
      await updateSessionStoreEntry({
        storePath,
        sessionKey,
        update: async () => ({ updatedAt }),
      });
    }
  };

  const queuedRunFollowupTurn = createFollowupRunner({
    opts,
    typing,
    typingMode,
    sessionEntry: activeSessionEntry,
    sessionStore: activeSessionStore,
    sessionKey,
    storePath,
    defaultModel,
    agentCfgContextTokens,
  });

  // Images can't ride the steer (the injection is text-only) and steered sends
  // skip the inbound-turn persist, so an image would vanish from model input,
  // transcript and UI. Keep image messages on the normal queue path, where the
  // persist and the run's own image handling still run.
  //
  // A message from a sender the ingress could not verify never steers a run
  // in flight: the run may be acting with the owner's authority. Nor does an
  // Arc app's (`SenderIsApp`): it acts as the person, never inside their turn,
  // so it waits as a follow-up turn of its own, on its own non-owner context.
  //
  // A webchat message (`chat.send`, the hooks below) that lands while a turn is
  // starting -- dispatched or registered, not yet streaming -- or compacting is
  // armed for that turn and joins it as soon as it streams
  // (`steering-armed.ts`), rather than queuing as a run of its own behind it.
  // On mai at 23:01:43 on 26 Nov 2026 Frank's message landed 1.4 s after a
  // teammate's turn registered and before its model call: it waited out that
  // turn as its own run, and each later message of his was refused
  // `operator_waiting` to stay behind it (T-0133da574a66).
  const webchatSteerHooks = shouldSteer && !shouldFollowup ? opts?.midTurnSteer : undefined;
  const joinsStartingTurn =
    !isStreaming &&
    webchatSteerHooks !== undefined &&
    isSessionTurnLaneBusy(followupRun.run.sessionId, webchatSteerHooks.sessionKey ?? sessionKey);
  const isEmailInbound =
    sessionCtx.Provider?.trim().toLowerCase() === "email" || sessionCtx.Surface?.trim().toLowerCase() === "email";
  const steerEligible =
    shouldSteer &&
    (isStreaming || joinsStartingTurn) &&
    !opts?.images?.length &&
    !isEmailInbound &&
    sessionCtx.SenderIdentityUnverified !== true &&
    sessionCtx.SenderIsApp !== true &&
    sessionCtx.SenderIsSoftware !== true;
  if (steerEligible) {
    // Pure steer consumes the message mid-run; steer-backlog also enqueues a
    // followup below, so drain/lost tracking (which would double-requeue)
    // only applies to the pure path.
    const pureSteer = !shouldFollowup;
    const steerHooks = pureSteer ? opts?.midTurnSteer : undefined;
    const steerOrigin = steerHooks?.origin ?? {
      provider: replyToChannel,
      accountId: sessionCtx.AccountId,
      to: resolveOriginMessageTo({
        originatingTo: sessionCtx.OriginatingTo,
        to: sessionCtx.To,
      }),
      threadId: sessionCtx.MessageThreadId,
    };
    let resolveSteerSettlement: (() => void) | undefined;
    let rejectSteerSettlement: ((error: unknown) => void) | undefined;
    const steerSettlement = steerHooks
      ? new Promise<void>((resolve, reject) => {
          resolveSteerSettlement = resolve;
          rejectSteerSettlement = reject;
        })
      : undefined;
    const settleSteer = async (callback: () => void | Promise<void>) => {
      try {
        await callback();
        resolveSteerSettlement?.();
      } catch (error) {
        rejectSteerSettlement?.(error);
      }
    };
    // The person took the message back before the run read it (Remove on its
    // delivering row, `chat.deliveryCancel`). It ends this dispatch exactly as
    // a removed queued follow-up does, so chat.ts records it as cancelled and
    // tells the client, and writes no user row for it.
    const steerRunId = opts?.runId;
    const onWithdrawn =
      steerHooks && steerRunId
        ? () => rejectSteerSettlement?.(new QueuedFollowupCancelledError(steerRunId, "cancelled"))
        : undefined;
    // The origin its door gives the message, which the steer check reads: a contact's never joins an inside turn.
    const steerProvenance = stampSteerProvenance(followupRun.run);
    // The message as a turn of its own after all: the run ended before its seam, or no run took it while armed. It
    // keeps chat.send's dispatch (run id, abort signal, callbacks) and kicks the drain, since the ending run will not.
    const requeueAsOwnTurn = async () => {
      const deferred = steerHooks ? createDeferredDispatchFollowup({ followupRun, opts: opts! }) : undefined;
      const enqueued = enqueueFollowupRun(
        queueKey,
        deferred?.followupRun ?? followupRun,
        resolvedQueue,
        "message-id",
        queuedRunFollowupTurn,
        true,
      );
      return { enqueued, deferred };
    };
    // Queue cap on the steer path applies ONLY when explicitly configured (never
    // DEFAULT_QUEUE_CAP) and ONLY to outside sources: an inside operator steer
    // (owner or inside provenance) is never dropped or evicted. An evicted outside
    // steer is requeued as its own turn (like onExpired), never settled as
    // `cancelled`, and `requeueOnEvict: true` skips folding a "dropped" summary
    // into the newer steer so the model never reads it twice or out of order.
    const isInsideOperatorSteer =
      followupRun.run.senderIsOwner === true || !steerInputIsOutside("user", steerProvenance);
    const explicitSteerCap =
      !isInsideOperatorSteer && resolvedQueue.capExplicit === true ? resolvedQueue.cap : undefined;
    const onDropped = (reason: SteerDropReason) => {
      if (reason !== "evicted") {
        return;
      }
      if (steerHooks) {
        void settleSteer(async () => {
          steerHooks.onRejected?.("queue_cap");
          const { enqueued, deferred } = await requeueAsOwnTurn();
          if (enqueued && deferred) {
            await deferred.completion;
          }
        });
      } else {
        void requeueAsOwnTurn();
      }
    };
    const steerQueuePolicy = {
      ...(explicitSteerCap !== undefined ? { cap: explicitSteerCap } : {}),
      dropPolicy: resolvedQueue.dropPolicy,
      summaryLine: followupRun.summaryLine ?? followupRun.prompt,
      exemptFromCap: isInsideOperatorSteer,
      requeueOnEvict: true,
      onDropped,
    };
    // A refusal is the client's to hear only when the message does not join this turn after all: one armed for the
    // turn that is starting is on its way in, and "it will be sent next" would be wrong.
    let firstRefusal: MidTurnSteerRejectReason | undefined;
    let armed = false;
    const steered = steerIntoActiveRun(
      followupRun.run.sessionId,
      followupRun.prompt,
      pureSteer
        ? {
            source: "user",
            // The steered copy is hidden, so the system-provided request context
            // and the message's own typed entries go in with it. The whole steer
            // entry is display:false.
            preamble: steerPreamble(followupRun),
            steerId: opts?.runId,
            clientMessageId: followupRun.run.clientMessageId,
            uiResponse: followupRun.run.uiResponse,
            replyToMessage: followupRun.run.replyToMessage,
            displayText: followupRun.summaryLine,
            origin: steerOrigin,
            inputProvenance: steerProvenance,
            sessionKey: steerHooks?.sessionKey,
            onRejected: (reason) => {
              firstRefusal ??= reason;
            },
            ...(steerHooks
              ? {
                  nextRun: {
                    sessionKey: steerHooks.sessionKey ?? sessionKey,
                    onArmed: () => {
                      armed = true;
                    },
                    // No run took it before the lane went quiet (or the backstop): its own turn, as before.
                    onExpired: (lastRefusal) => {
                      armed = false;
                      void settleSteer(async () => {
                        steerHooks.onRejected?.(lastRefusal ?? firstRefusal ?? "no_active_run");
                        const { enqueued, deferred } = await requeueAsOwnTurn();
                        if (enqueued && deferred) {
                          await deferred.completion;
                        }
                      });
                    },
                  },
                }
              : {}),
            onDrained: steerHooks ? () => settleSteer(async () => await steerHooks.onDrained?.()) : undefined,
            ...(onWithdrawn ? { onWithdrawn } : {}),
            queuePolicy: steerQueuePolicy,
            // A steer the run never drained settles differently by reason:
            // - "ended" (natural end before a seam): the user still wants it
            //   addressed, so requeue it as a followup turn AND kick the drain
            //   (restartIfIdle=true) -- the ending run won't schedule one
            //   itself, and an agent-RPC run never touches the followup queue.
            // - "timed_out" (run timeout, e.g. during a fallback or retry): the
            //   user never pressed Stop, so requeue as a followup turn instead
            //   of pausing webchat.
            // - "aborted" (explicit Stop): Stop means stop. Do NOT requeue or
            //   restart for webchat -- the client holds the message in its
            //   paused queue and resumes it when the user chooses.
            onLost: async (reason) => {
              await settleSteer(async () => {
                // Webchat keeps an accepted-but-undrained send in its paused
                // client queue on explicit Stop ("aborted"). A natural end or
                // timeout requeues it; external channels have no client queue,
                // so an aborted channel steer is also requeued instead of dropped.
                if (reason === "ended" || reason === "timed_out" || !steerHooks) {
                  const { enqueued, deferred } = await requeueAsOwnTurn();
                  await steerHooks?.onLost?.(reason);
                  if (enqueued && deferred) {
                    await deferred.completion;
                  }
                  return;
                }
                await steerHooks?.onLost?.(reason);
              });
            },
          }
        : {
            source: "user",
            preamble: steerPreamble(followupRun),
            uiResponse: followupRun.run.uiResponse,
            replyToMessage: followupRun.run.replyToMessage,
            displayText: followupRun.summaryLine,
            origin: steerOrigin,
            inputProvenance: steerProvenance,
            queuePolicy: {
              ...(explicitSteerCap !== undefined ? { cap: explicitSteerCap } : {}),
              dropPolicy: resolvedQueue.dropPolicy,
              summaryLine: followupRun.summaryLine ?? followupRun.prompt,
              exemptFromCap: isInsideOperatorSteer,
              requeueOnEvict: true,
            },
          },
    );
    // The operator's own message never waits silently behind a turn it may not join (T-0133da574a66). Refused for
    // authority (a contact-held turn, A-1126-08; a scheduled task's run), it stops that turn and takes its own at
    // once below, never entering it. Held behind an earlier message of his own still waiting as a run
    // (`operator_waiting`), it stops the running turn so that run starts, and joins it.
    const stopped =
      steerHooks !== undefined &&
      followupRun.run.senderIsOwner === true &&
      ((!steered && firstRefusal === "origin_mismatch") || (steered && armed && firstRefusal === "operator_waiting")) &&
      stopTurnForOperatorMessage(followupRun.run.sessionId, steerHooks.sessionKey ?? sessionKey);
    if (stopped) {
      diag.debug(
        `operator message interrupted the running turn: sessionId=${followupRun.run.sessionId} sessionKey=${steerHooks?.sessionKey ?? sessionKey ?? ""} refusal=${firstRefusal}`,
      );
      steerHooks?.onInterrupted?.();
    } else if (!steered && firstRefusal) {
      steerHooks?.onRejected?.(firstRefusal);
    }
    if (steered && pureSteer && armed && steerHooks && steerRunId) {
      // Held for the starting turn. Remove takes it back (`withdrawMidTurnSteer` reaches an armed steer), and Stop
      // pauses it in the client's queue exactly as it does a steer the run had not read.
      const signal = opts?.abortSignal;
      const onAbort = () => {
        if (armed && cancelArmedMidTurnSteer(steerRunId)) {
          armed = false;
          void settleSteer(async () => await steerHooks.onLost?.("aborted"));
        }
      };
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
        void steerSettlement?.finally(() => signal?.removeEventListener("abort", onAbort)).catch(() => undefined);
      }
    }
    if (steered && pureSteer) {
      steerHooks?.onAccepted?.();
      await touchActiveSessionEntry();
      typing.cleanup();
      await steerSettlement;
      return undefined;
    }
  }

  const activeRunQueueAction = resolveActiveRunQueueAction({
    isActive,
    isSentry,
    shouldFollowup,
    queueMode: resolvedQueue.mode,
  });

  if (activeRunQueueAction === "drop") {
    typing.cleanup();
    return undefined;
  }

  if (activeRunQueueAction === "enqueue-followup") {
    // A rejected webchat steer still belongs to the chat.send RPC. Keep that
    // dispatch alive until its queued turn finishes, otherwise chat.ts mistakes
    // the early return for a command, appends a sibling user record, and closes
    // the client run before the followup can reply.
    const deferred = opts?.midTurnSteer ? createDeferredDispatchFollowup({ followupRun, opts }) : undefined;
    const enqueued = enqueueFollowupRun(
      queueKey,
      deferred?.followupRun ?? followupRun,
      resolvedQueue,
      "message-id",
      queuedRunFollowupTurn,
      Boolean(deferred),
    );
    // Re-check liveness after enqueue so a stale active snapshot cannot leave
    // the followup queue idle if the original run already finished.
    if (!isRunActive?.()) {
      finalizeWithFollowup(undefined, queueKey, queuedRunFollowupTurn);
    }
    await touchActiveSessionEntry();
    typing.cleanup();
    if (enqueued && deferred) {
      await deferred.completion;
    }
    return undefined;
  }

  await typingSignals.signalRunStart();

  activeSessionEntry = await runMemoryReminderIfNeeded({
    cfg,
    provider: followupRun.run.provider,
    sessionId: followupRun.run.sessionId,
    sessionFile: followupRun.run.sessionFile,
    sessionEntry: activeSessionEntry,
    sessionStore: activeSessionStore,
    sessionKey,
    storePath,
    isSentry,
  });

  const runFollowupTurn = createFollowupRunner({
    opts,
    typing,
    typingMode,
    sessionEntry: activeSessionEntry,
    sessionStore: activeSessionStore,
    sessionKey,
    storePath,
    defaultModel,
    agentCfgContextTokens,
  });

  let responseUsageLine: string | undefined;
  type SessionResetOptions = {
    failureLabel: string;
    buildLogMessage: (nextSessionId: string) => string;
    cleanupTranscripts?: boolean;
  };
  const resetSession = async ({
    failureLabel,
    buildLogMessage,
    cleanupTranscripts,
  }: SessionResetOptions): Promise<boolean> => {
    if (!sessionKey || !activeSessionStore || !storePath) {
      return false;
    }
    const prevEntry = activeSessionStore[sessionKey] ?? activeSessionEntry;
    if (!prevEntry) {
      return false;
    }
    // Never a chat in the Trash: the Trash holds the generation this would replace, and a restore needs it.
    if (isChatGenerationInTrash(sessionKey, prevEntry.sessionId)) {
      defaultRuntime.error(`Not resetting ${sessionKey} after ${failureLabel}: ${CHAT_IN_TRASH_RESET_MESSAGE}`);
      return false;
    }
    const prevSessionId = cleanupTranscripts ? prevEntry.sessionId : undefined;
    const nextSessionId = generateSecureUuid();
    const nextEntry: SessionEntry = {
      ...resetSessionConversationAccounting(prevEntry),
      sessionId: nextSessionId,
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      updatedAt: Date.now(),
      systemSent: false,
      abortedLastRun: false,
      modelProvider: undefined,
      model: undefined,
      systemPromptReport: undefined,
      fallbackNoticeSelectedModel: undefined,
      fallbackNoticeActiveModel: undefined,
      fallbackNoticeReason: undefined,
    };
    const agentId = resolveAgentIdFromSessionKey(sessionKey);
    const nextSessionFile = resolveSessionTranscriptPath(nextSessionId, agentId, sessionCtx.MessageThreadId);
    nextEntry.sessionFile = nextSessionFile;
    activeSessionStore[sessionKey] = nextEntry;
    try {
      // Failure-recovery session reset: a fresh sessionId is being adopted,
      // so loadedTools / loadedSkills SHOULD be cleared along with the rest
      // of the entry. Opt out of the round-4 auto-preserve default.
      await upsertSessionStoreEntry({
        storePath,
        sessionKey,
        entry: nextEntry,
        preserveLoadState: false,
      });
      forgetSessionStickyAccounts(sessionKey);
      try {
        // The catalogue row follows the store at once, as it does for
        // sessions.reset: the turn ends here, and until the chat's next model
        // call nothing else would move it, so Trash would refuse the chat.
        // Only while the store still names this generation, so a later reset
        // or run is never written over (the read and the move are one tick).
        if (getSessionEntry(storePath, sessionKey)?.sessionId === nextSessionId) {
          followChatSessionReset({ sessionKey, previousSessionId: prevEntry.sessionId, nextSessionId, agentId });
        }
      } catch (err) {
        defaultRuntime.error(`Failed to move the chat catalogue after ${failureLabel} (${sessionKey}): ${String(err)}`);
      }
    } catch (err) {
      defaultRuntime.error(`Failed to persist session reset after ${failureLabel} (${sessionKey}): ${String(err)}`);
    }
    followupRun.run.sessionId = nextSessionId;
    followupRun.run.sessionFile = nextSessionFile;
    refreshQueuedFollowupSession({
      key: queueKey,
      previousSessionId: prevEntry.sessionId,
      nextSessionId,
      nextSessionFile,
    });
    activeSessionEntry = nextEntry;
    runStartSelection = captureSessionSelectionSnapshot(nextEntry);
    activeIsNewSession = true;
    defaultRuntime.error(buildLogMessage(nextSessionId));
    if (cleanupTranscripts && prevSessionId) {
      const transcriptCandidates = new Set<string>();
      const resolved = resolveSessionFilePath(
        prevSessionId,
        prevEntry,
        resolveSessionFilePathOptions({ agentId, storePath }),
      );
      if (resolved) {
        transcriptCandidates.add(resolved);
      }
      transcriptCandidates.add(resolveSessionTranscriptPath(prevSessionId, agentId));
      for (const candidate of transcriptCandidates) {
        try {
          fs.unlinkSync(candidate);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
    return true;
  };
  const resetSessionAfterRoleOrderingConflict = async (reason: string): Promise<boolean> =>
    resetSession({
      failureLabel: "role ordering conflict",
      buildLogMessage: (nextSessionId) =>
        `Role ordering conflict (${reason}). Restarting session ${sessionKey} -> ${nextSessionId}.`,
      cleanupTranscripts: true,
    });
  try {
    const runStartedAt = Date.now();
    const runOutcome = await runAgentTurnWithFallback({
      commandBody,
      followupRun,
      sessionCtx,
      opts,
      typingSignals,
      blockReplyPipeline,
      blockStreamingEnabled,
      blockReplyChunking,
      resolvedBlockStreamingBreak,
      applyReplyToMode,
      shouldEmitToolResult,
      shouldEmitToolOutput,
      pendingToolTasks,
      resetSessionAfterRoleOrderingConflict,
      isSentry,
      sessionKey,
      getActiveSessionEntry: () => activeSessionEntry,
      activeSessionStore,
      storePath,
      resolvedVerboseLevel,
      isOpeningTurn: activeIsNewSession,
    });

    if (runOutcome.kind === "final") {
      return finalizeWithFollowup(runOutcome.payload, queueKey, runFollowupTurn);
    }

    const { runId, runResult, fallbackProvider, fallbackModel, directlySentBlockKeys, contact } = runOutcome;
    let { didLogSentryStrip, autoCompactionCount } = runOutcome;

    if (
      shouldInjectGroupIntro &&
      activeSessionEntry &&
      activeSessionStore &&
      sessionKey &&
      activeSessionEntry.groupActivationNeedsSystemIntro
    ) {
      const updatedAt = Date.now();
      activeSessionEntry.groupActivationNeedsSystemIntro = false;
      activeSessionEntry.updatedAt = updatedAt;
      activeSessionStore[sessionKey] = activeSessionEntry;
      if (storePath) {
        await updateSessionStoreEntry({
          storePath,
          sessionKey,
          update: async () => ({
            groupActivationNeedsSystemIntro: false,
            updatedAt,
          }),
        });
      }
    }

    const payloadArray = runResult.payloads ?? [];
    const runAnsweredSuccessfully = didAgentRunAnswerSuccessfully(runResult);

    if (blockReplyPipeline) {
      await blockReplyPipeline.flush({ force: true });
      blockReplyPipeline.stop();
    }
    if (pendingToolTasks.size > 0) {
      await Promise.allSettled(pendingToolTasks);
    }

    const usage = runResult.meta?.agentMeta?.usage;
    const promptTokens = runResult.meta?.agentMeta?.promptTokens;
    const modelUsed = runResult.meta?.agentMeta?.model ?? fallbackModel ?? defaultModel;
    const providerUsed = runResult.meta?.agentMeta?.provider ?? fallbackProvider ?? followupRun.run.provider;
    const trackMemoryReminderReply =
      runAnsweredSuccessfully && shouldTrackMemoryReminderReplies({ cfg, provider: providerUsed, isSentry });
    if (trackMemoryReminderReply) {
      activeSessionEntry = recordMemoryReminderReply({
        cfg,
        provider: providerUsed,
        sessionEntry: activeSessionEntry,
        sessionStore: activeSessionStore,
        sessionKey,
        isSentry,
      });
    }
    const verboseEnabled = resolvedVerboseLevel !== "off";
    // The model asked for: the recommended one when the turn started on its provider's next model because the
    // connection doesn't offer it. The chat says so once, as it does for a refusal during the turn.
    const configuredName = followupRun.run.configuredModel?.named;
    const notOffered =
      !followupRun.run.pickedModel && providerUsed === followupRun.run.provider && modelUsed === followupRun.run.model
        ? followupRun.run.configuredModel
          ? configuredName && configuredName.model !== modelUsed
            ? configuredName
            : undefined
          : resolveRecommendationNotOffered({
              cfg: followupRun.run.config,
              agentId: followupRun.run.agentId,
              sessionKey: followupRun.run.sessionKey,
              provider: providerUsed,
              model: modelUsed,
              ...(followupRun.run.routedAs ? { routedAs: followupRun.run.routedAs } : {}),
              ...(followupRun.run.resolvedPool
                ? { resolvedPool: followupRun.run.resolvedPool }
                : followupRun.run.poolId
                  ? { poolId: followupRun.run.poolId }
                  : {}),
            })
        : undefined;
    const selectedProvider = notOffered?.provider ?? followupRun.run.provider;
    const selectedModel = notOffered?.model ?? followupRun.run.model;
    const fallbackAttempts = notOffered ? [notOfferedAttempt(notOffered)] : runOutcome.fallbackAttempts;
    const priorTrace = resolveRunPriorTrace(followupRun.run);
    const fallbackStateEntry = activeSessionEntry ?? (sessionKey ? activeSessionStore?.[sessionKey] : undefined);
    const fallbackTransition = resolveFallbackTransition({
      selectedProvider,
      selectedModel,
      activeProvider: providerUsed,
      activeModel: modelUsed,
      attempts: fallbackAttempts,
      state: fallbackStateEntry,
      priorTrace,
    });
    // A heartbeat says nothing about the chat's model: it neither moves Auto's pin nor writes or clears what the chat was
    // told.
    const speaksForChat = runAnsweredSuccessfully && !isSentry;
    if (speaksForChat && fallbackTransition.stateChanged) {
      const soonestUntil = fallbackAttempts
        .map((attempt) => attempt.until)
        .filter((until): until is number => typeof until === "number" && Number.isFinite(until));
      const nextTemporaryFallback =
        fallbackTransition.fallbackActive &&
        // Not a passing trouble with a time to come back: the chat is on what its connection offers.
        !fallbackAttempts.some((attempt) => attempt.recommendationMoved) &&
        fallbackTransition.nextState.selectedModel &&
        fallbackTransition.nextState.activeModel
          ? {
              active: true,
              pinnedModel: fallbackTransition.nextState.selectedModel,
              fallbackModel: fallbackTransition.nextState.activeModel,
              reason: fallbackTransition.nextState.reason ?? "temporary_fallback",
              ...(soonestUntil.length > 0 ? { retryAt: Math.min(...soonestUntil) } : {}),
            }
          : undefined;
      const channelNotice =
        fallbackTransition.fallbackTransitioned &&
        fallbackAttempts.some((attempt) => attempt.recommendationMoved) &&
        !isInternalMessageChannel(sessionCtx.Surface ?? sessionCtx.Provider)
          ? notOfferedNotice({
              asked: { provider: selectedProvider, model: selectedModel },
              served: { provider: providerUsed, model: modelUsed },
            })
          : undefined;
      if (fallbackStateEntry && channelNotice) {
        fallbackStateEntry.repinNotice = channelNotice;
      }
      if (fallbackStateEntry) {
        fallbackStateEntry.fallbackNoticeSelectedModel = fallbackTransition.nextState.selectedModel;
        fallbackStateEntry.fallbackNoticeActiveModel = fallbackTransition.nextState.activeModel;
        fallbackStateEntry.fallbackNoticeReason = fallbackTransition.nextState.reason;
        fallbackStateEntry.temporaryFallback = nextTemporaryFallback;
        fallbackStateEntry.updatedAt = Date.now();
        activeSessionEntry = fallbackStateEntry;
      }
      if (sessionKey && fallbackStateEntry && activeSessionStore) {
        activeSessionStore[sessionKey] = fallbackStateEntry;
      }
      if (sessionKey && storePath) {
        await updateSessionStoreEntry({
          storePath,
          sessionKey,
          update: async (current) =>
            // Someone picked another model while the turn ran on Auto's: what Auto's did is no news for the chat now.
            followupRun.run.pickedByAuto &&
            !stillOnAutoPin(current, { provider: selectedProvider, model: selectedModel }, followupRun.run.pickedByAuto)
              ? null
              : {
                  fallbackNoticeSelectedModel: fallbackTransition.nextState.selectedModel,
                  fallbackNoticeActiveModel: fallbackTransition.nextState.activeModel,
                  fallbackNoticeReason: fallbackTransition.nextState.reason,
                  temporaryFallback: nextTemporaryFallback,
                  ...(channelNotice ? { repinNotice: channelNotice } : {}),
                },
        });
      }
    }
    // Auto's pin follows the model its provider answered with, so the next turn doesn't ask for the refused one again.
    if (
      speaksForChat &&
      followupRun.run.pickedByAuto &&
      fallbackStateEntry &&
      fallbackAttempts.some((attempt) => attempt.recommendationMoved)
    ) {
      const movePin = (entry: SessionEntry) =>
        moveAutoModelPin(
          entry,
          { provider: selectedProvider, model: selectedModel },
          { provider: providerUsed, model: modelUsed },
        );
      if (movePin(fallbackStateEntry)) {
        activeSessionEntry = fallbackStateEntry;
        if (sessionKey && activeSessionStore) {
          activeSessionStore[sessionKey] = fallbackStateEntry;
        }
      }
      if (sessionKey && storePath) {
        await updateSessionStoreEntry({
          storePath,
          sessionKey,
          // Read from the row: a model the person picked while the turn ran stays.
          update: async (current) => {
            const next = { ...current };
            return movePin(next)
              ? {
                  modelOverride: next.modelOverride,
                  autoModelChoice: next.autoModelChoice,
                  fallbackNoticeSelectedModel: undefined,
                  fallbackNoticeActiveModel: undefined,
                  fallbackNoticeReason: undefined,
                }
              : null;
          },
        });
      }
    }
    // ── Sticky fallback promotion ─────────────────────────────────────────
    // When an unpinned chat's route primary (or an already-promoted fallback)
    // fails durably (billing / auth / suspended / model_not_found) and a
    // fallback model answers, promote that model to the session's selection so
    // subsequent turns start on the model that works. A deliberate pick (on
    // the row, written mid-turn, or inherited from a parent chat) is never
    // overwritten by a fallback.
    let fallbackPromoted = false;
    const inheritedModelPin = Boolean(followupRun.run.inheritedPickedModel && !runStartSelection.modelOverride?.trim());
    if (
      !isSentry &&
      runAnsweredSuccessfully &&
      fallbackTransition.fallbackActive &&
      fallbackStateEntry &&
      shouldPromoteFallback(fallbackAttempts)
    ) {
      if (sessionKey && storePath) {
        const result = await promoteSessionFallbackModel({
          sessionKey,
          storePath,
          ...(activeSessionStore ? { sessionStore: activeSessionStore } : {}),
          agentDir: followupRun.run.agentDir,
          expectedSelection: runStartSelection,
          provider: providerUsed,
          model: modelUsed,
          ...(selectedProvider && selectedModel ? { failedModel: `${selectedProvider}/${selectedModel}` } : {}),
          ...(inheritedModelPin ? { inheritedModelPin: true } : {}),
          ...(followupRun.run.attemptThinking?.explicit
            ? { turnThinkingLevel: followupRun.run.attemptThinking.explicit }
            : {}),
        });
        fallbackPromoted = result.promoted;
        if (result.entry) {
          activeSessionEntry = result.entry;
        }
      } else {
        const hasPickedPin =
          hasPickedSessionModelPin(fallbackStateEntry) || pickedAccountBesideModelOf(fallbackStateEntry) !== undefined;
        let fallbackRowHasRemovedDirectPin = false;
        const fallbackPinnedAccountId = namedUserAccountPinOf(fallbackStateEntry);
        if (!hasPickedPin && !inheritedModelPin && fallbackPinnedAccountId) {
          try {
            const { ensureAuthProfileStore, getAuthStoreLoadError } =
              await import("../../agents/auth-profiles.runtime.js");
            const pinStore = ensureAuthProfileStore(followupRun.run.agentDir, {
              allowKeychainPrompt: false,
            });
            fallbackRowHasRemovedDirectPin = Boolean(
              removedDirectSessionPin(fallbackStateEntry, (id) => Boolean(pinStore.profiles[id])) ||
              pendingRouterDropSessionPin(fallbackStateEntry, (id) => Boolean(pinStore.profiles[id])) ||
              pinnedAccountExtensionNotConfirmedInstalled(fallbackStateEntry, pinStore) ||
              (!pinStore.profiles[fallbackPinnedAccountId] &&
                Boolean(getAuthStoreLoadError(followupRun.run.agentDir) || getAuthStoreLoadError(undefined))),
            );
          } catch {
            // Fail closed when the auth store cannot be read: never overwrite the session pin with a fallback.
            fallbackRowHasRemovedDirectPin = true;
          }
        }
        if (!hasPickedPin && !inheritedModelPin && !fallbackRowHasRemovedDirectPin) {
          const promoted = applyModelOverrideToSessionEntry({
            entry: fallbackStateEntry,
            selection: { provider: providerUsed, model: modelUsed },
            profileOverrideSource: "auto",
          });
          if (promoted.updated) {
            dropThinkingLevelDisplacedByPromotion(fallbackStateEntry, followupRun.run.attemptThinking?.explicit);
            if (selectedProvider && selectedModel) {
              fallbackStateEntry.modelPromotedFrom = `${selectedProvider}/${selectedModel}`;
            }
            fallbackPromoted = true;
            activeSessionEntry = fallbackStateEntry;
            if (sessionKey && activeSessionStore) {
              activeSessionStore[sessionKey] = fallbackStateEntry;
            }
          }
        }
      }
    }
    const cliSessionId =
      isCliProvider(providerUsed, cfg) &&
      !runResult.meta?.agentMeta?.cliSessionPersisted &&
      !(runResult.meta?.aborted && runResult.meta?.abortReason === "superseded")
        ? runResult.meta?.agentMeta?.sessionId?.trim()
        : undefined;
    const prevModelForContext = activeSessionEntry?.usageModel ?? activeSessionEntry?.model;
    const prevProviderForContext = activeSessionEntry?.usageModel
      ? activeSessionEntry?.usageModelProvider
      : activeSessionEntry?.modelProvider;
    const sameModelAsActiveSession =
      Boolean(modelUsed) &&
      prevModelForContext === modelUsed &&
      (prevProviderForContext ?? "").trim().toLowerCase() === (providerUsed ?? "").trim().toLowerCase();
    const resolvedModelContextTokens = /* secret-scan-ok -- token count */ resolveContextTokensForModel({
      cfg,
      provider: providerUsed,
      model: modelUsed,
    });
    const baseContextTokensUsed =
      resolvedModelContextTokens ??
      (sameModelAsActiveSession ? activeSessionEntry?.contextTokens : undefined) ??
      DEFAULT_CONTEXT_TOKENS;
    const contextTokensUsed =
      typeof agentCfgContextTokens === "number" && agentCfgContextTokens > 0
        ? Math.min(agentCfgContextTokens, baseContextTokensUsed)
        : baseContextTokensUsed;

    const persistedUsageEntry = await persistRunSessionUsage({
      storePath,
      sessionKey,
      cfg,
      usage,
      lastCallUsage: runResult.meta?.agentMeta?.lastCallUsage,
      promptTokens,
      modelUsed,
      providerUsed,
      accountPlan: runResult.meta?.agentMeta?.accountPlan === true,
      contextTokensUsed,
      systemPromptReport: runResult.meta?.systemPromptReport,
      cliSessionId,
      cliSessionStarted: runResult.meta?.agentMeta?.cliSessionStarted === true,
      incrementMemoryReminderReply: trackMemoryReminderReply,
    });
    activeSessionEntry =
      applyPersistedSessionUsage({
        persistedEntry: persistedUsageEntry,
        capturedEntry: sessionEntry,
        sessionStore: activeSessionStore,
        sessionKey,
      }) ?? activeSessionEntry;

    // Drain any late tool/block deliveries before deciding there's "nothing to send".
    // Otherwise, a late typing trigger (e.g. from a tool callback) can outlive the run and
    // keep the typing indicator stuck.
    if (payloadArray.length === 0) {
      return finalizeWithFollowup(undefined, queueKey, runFollowupTurn);
    }

    const payloadResult = await buildReplyPayloads({
      payloads: payloadArray,
      isSentry,
      didLogSentryStrip,
      blockStreamingEnabled,
      blockReplyPipeline,
      directlySentBlockKeys,
      replyToMode,
      replyToChannel,
      currentMessageId: sessionCtx.MessageSidFull ?? sessionCtx.MessageSid,
      messageProvider: followupRun.run.messageProvider,
      messagingToolSentTexts: runResult.messagingToolSentTexts,
      messagingToolSentMediaUrls: runResult.messagingToolSentMediaUrls,
      messagingToolSentTargets: runResult.messagingToolSentTargets,
      originatingChannel: sessionCtx.OriginatingChannel,
      originatingTo: resolveOriginMessageTo({
        originatingTo: sessionCtx.OriginatingTo,
        to: sessionCtx.To,
      }),
      accountId: sessionCtx.AccountId,
      normalizeMediaPaths: normalizeReplyMediaPaths,
    });
    const { replyPayloads } = payloadResult;
    didLogSentryStrip = payloadResult.didLogSentryStrip;

    if (replyPayloads.length === 0) {
      return finalizeWithFollowup(undefined, queueKey, runFollowupTurn);
    }

    const successfulCronAdds = runResult.successfulCronAdds ?? 0;
    const hasReminderCommitment = replyPayloads.some(
      (payload) => !payload.isError && typeof payload.text === "string" && hasUnbackedReminderCommitment(payload.text),
    );
    // Suppress the guard note when an existing cron job (created in a prior
    // turn) already covers the commitment — avoids false positives (#32228).
    const coveredByExistingCron =
      hasReminderCommitment && successfulCronAdds === 0
        ? await hasSessionRelatedCronJobs({
            cronStorePath: cfg.cron?.store,
            sessionKey,
          })
        : false;
    const guardedReplyPayloads =
      hasReminderCommitment && successfulCronAdds === 0 && !coveredByExistingCron
        ? appendUnscheduledReminderNote(replyPayloads)
        : replyPayloads;

    await signalTypingIfNeeded(guardedReplyPayloads, typingSignals);

    if (isDiagnosticsEnabled(cfg) && hasNonzeroUsage(usage)) {
      const input = usage.input ?? 0;
      const output = usage.output ?? 0;
      const cacheRead = usage.cacheRead ?? 0;
      const cacheWrite = usage.cacheWrite ?? 0;
      const promptTokens = input + cacheRead + cacheWrite;
      const totalTokens = usage.total ?? promptTokens + output;
      const costConfig = resolveModelCostConfig({
        provider: providerUsed,
        model: modelUsed,
        config: cfg,
        accountPlan: runResult.meta?.agentMeta?.accountPlan === true,
      });
      const costUsd = estimateUsageCost({ usage, cost: costConfig });
      emitDiagnosticEvent({
        type: "model.usage",
        sessionKey,
        sessionId: followupRun.run.sessionId,
        channel: replyToChannel,
        provider: providerUsed,
        model: modelUsed,
        usage: {
          input,
          output,
          cacheRead,
          cacheWrite,
          promptTokens,
          total: totalTokens,
        },
        lastCallUsage: runResult.meta?.agentMeta?.lastCallUsage,
        context: {
          limit: contextTokensUsed,
          used: totalTokens,
        },
        costUsd,
        durationMs: Date.now() - runStartedAt,
      });
    }

    const responseUsageRaw =
      activeSessionEntry?.responseUsage ?? (sessionKey ? activeSessionStore?.[sessionKey]?.responseUsage : undefined);
    const responseUsageMode = resolveResponseUsageMode(responseUsageRaw);
    if (responseUsageMode !== "off" && hasNonzeroUsage(usage)) {
      const authMode = resolveModelAuthMode(providerUsed, cfg);
      const showCost = authMode === "api-key";
      const costConfig = showCost
        ? resolveModelCostConfig({
            provider: providerUsed,
            model: modelUsed,
            config: cfg,
            accountPlan: runResult.meta?.agentMeta?.accountPlan === true,
          })
        : undefined;
      let formatted = formatResponseUsageLine({
        usage,
        showCost,
        costConfig,
      });
      if (formatted && responseUsageMode === "full" && sessionKey) {
        formatted = `${formatted} · session \`${sessionKey}\``;
      }
      if (formatted) {
        responseUsageLine = formatted;
      }
    }

    // If verbose is enabled, prepend operational run notices.
    let finalPayloads = guardedReplyPayloads;
    const verboseNotices: ReplyPayload[] = [];

    if (verboseEnabled && !contact && activeIsNewSession) {
      verboseNotices.push({ text: `🧭 New session: ${followupRun.run.sessionId}` });
    }

    if (speaksForChat && fallbackTransition.fallbackTransitioned) {
      emitAgentEvent({
        runId,
        sessionKey,
        stream: "lifecycle",
        data: {
          phase: "fallback",
          selectedProvider,
          selectedModel,
          activeProvider: providerUsed,
          activeModel: modelUsed,
          // True when the fallback was sticky-promoted to the session's model
          // selection (the picker should follow). Transient fallbacks leave the
          // selection alone and the picker must not move.
          promoted: fallbackPromoted,
          reasonSummary: fallbackTransition.reasonSummary,
          attemptSummaries: fallbackTransition.attemptSummaries,
          attempts: fallbackAttempts,
        },
      });
      // A walk past a model refused for this turn (`agents/cli-owner-turn.ts`) is not named in the chat, where the
      // turn's sender reads it.
      const walkedPastRefusal = fallbackAttempts.some((attempt) =>
        attempt.error?.includes(OUTSIDE_TURN_NO_ANSWER_MESSAGE),
      );
      if (verboseEnabled && !contact && !walkedPastRefusal) {
        const fallbackNotice = buildFallbackNotice({
          selectedProvider,
          selectedModel,
          activeProvider: providerUsed,
          activeModel: modelUsed,
          attempts: fallbackAttempts,
          priorTrace,
        });
        if (fallbackNotice) {
          verboseNotices.push({ text: fallbackNotice });
        }
      }
    }
    if (speaksForChat && fallbackTransition.fallbackCleared) {
      emitAgentEvent({
        runId,
        sessionKey,
        stream: "lifecycle",
        data: {
          phase: "fallback_cleared",
          selectedProvider,
          selectedModel,
          activeProvider: providerUsed,
          activeModel: modelUsed,
          previousActiveModel: fallbackTransition.previousState.activeModel,
        },
      });
      if (verboseEnabled && !contact) {
        verboseNotices.push({
          text: buildFallbackClearedNotice({
            selectedProvider,
            selectedModel,
            previousActiveModel: fallbackTransition.previousState.activeModel,
          }),
        });
      }
    }

    if (autoCompactionCount > 0) {
      const previousSessionId = activeSessionEntry?.sessionId ?? followupRun.run.sessionId;
      const compactionResult = await incrementRunCompactionCount({
        sessionEntry: activeSessionEntry,
        sessionStore: activeSessionStore,
        sessionKey,
        storePath,
        amount: autoCompactionCount,
        lastCallUsage: runResult.meta?.agentMeta?.lastCallUsage,
        contextTokensUsed,
        newSessionId: runResult.meta?.agentMeta?.sessionId,
      });
      const count = compactionResult?.count;
      // B3: consume the returned entry rather than re-reading the shared map.
      const refreshedSessionEntry = compactionResult?.entry;
      if (refreshedSessionEntry) {
        activeSessionEntry = refreshedSessionEntry;
        refreshQueuedFollowupSession({
          key: queueKey,
          previousSessionId,
          nextSessionId: refreshedSessionEntry.sessionId,
          nextSessionFile: refreshedSessionEntry.sessionFile,
        });
      }

      // Inject post-compaction workspace context for the next agent turn, its
      // time in the zone this turn may be told (`operatorTimeZoneForTurn`).
      if (sessionKey) {
        const workspaceDir = process.cwd();
        const timeZone = operatorTimeZoneForTurn({ agentId: followupRun.run.agentId, sessionKey });
        readPostCompactionContext(workspaceDir, cfg, undefined, timeZone)
          .then((contextContent) => {
            if (contextContent) {
              enqueueSystemEvent(contextContent, { sessionKey });
            }
          })
          .catch(() => {
            // Silent failure — post-compaction context is best-effort
          });
      }

      if (verboseEnabled && !contact) {
        const suffix = typeof count === "number" ? ` (count ${count})` : "";
        verboseNotices.push({ text: `🧹 Auto-compaction complete${suffix}.` });
      }
    }
    if (verboseNotices.length > 0) {
      finalPayloads = [...verboseNotices, ...finalPayloads];
    }
    // A repinned chat says so once, in the channel it is read in, whatever its verbose level. The web UI
    // shows the same notice itself (chat.activity), so a web turn carries no line. A contact's reply carries none
    // either: the line waits for the owner's next one.
    if (finalPayloads.length > 0 && !contact && !isInternalMessageChannel(sessionCtx.Surface ?? sessionCtx.Provider)) {
      const repinPayload = buildRepinNoticePayload({ entry: activeSessionEntry, storePath, sessionKey });
      if (repinPayload) {
        finalPayloads = [repinPayload, ...finalPayloads];
      }
    }
    if (responseUsageLine) {
      finalPayloads = appendUsageLine(finalPayloads, responseUsageLine);
    }

    return finalizeWithFollowup(
      finalPayloads.length === 1 ? finalPayloads[0] : finalPayloads,
      queueKey,
      runFollowupTurn,
    );
  } catch (error) {
    // Keep the followup queue moving even when an unexpected exception escapes
    // the run path; the caller still receives the original error.
    finalizeWithFollowup(undefined, queueKey, runFollowupTurn);
    throw error;
  } finally {
    blockReplyPipeline?.stop();
    typing.markRunComplete();
    // Safety net: the dispatcher's onIdle callback normally fires
    // markDispatchIdle(), but if the dispatcher exits early, errors,
    // or the reply path doesn't go through it cleanly, the second
    // signal never fires and the typing keepalive loop runs forever.
    // Calling this twice is harmless — cleanup() is guarded by the
    // `active` flag.  Same pattern as the followup runner fix (#26881).
    typing.markDispatchIdle();
  }
}
