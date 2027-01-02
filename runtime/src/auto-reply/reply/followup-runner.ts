import crypto from "node:crypto";
import { hasOutboundReplyContent, resolveSendableOutboundReplyParts } from "player-one/plugin-sdk/reply-payload";
import {
  isRegisteredAgentId,
  resolveNextRecommendedModel,
  resolveRunModelFallbacksOverride,
} from "../../agents/agent-scope.js";
import {
  parsePinnedModelOverride,
  resolveStoredSessionPinProfileId,
} from "../../agents/auth-profiles/payer-affinity.js";
import { sessionAccountSource } from "../../agents/auth-profiles/place-session-account.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { fastModeOfAttempt } from "../../agents/fast-mode.js";
import { pinnedChoiceNeedsSignIn } from "../../agents/model-auth.js";
import {
  createModelFallbackCompactionController,
  estimateModelFallbackPendingInputTokens,
  resolveModelFallbackInitialInputTokens,
} from "../../agents/model-fallback-compaction.js";
import {
  formatTerminalModelFailureForUser,
  isModelFallbackFailureError,
  resolveCooldownWaitResetAt,
  serializeTerminalModelFailure,
} from "../../agents/model-fallback-failure.js";
import {
  combineModelFallbackAbortSignals,
  resolveSessionActiveModelCandidate,
  runWithModelFallback,
} from "../../agents/model-fallback.js";
import { ownersFailureOf, poolRefusalCard, withRefusalCard } from "../../agents/no-answer/refusal-card.js";
import { didAgentRunAnswerSuccessfully } from "../../agents/pi-embedded-helpers.js";
import { compactEmbeddedPiSession } from "../../agents/pi-embedded-runner/compact.js";
import { readChatAccountAt } from "../../agents/pi-embedded-runner/run/keep-account.js";
import { runEmbeddedPiAgent } from "../../agents/pi-embedded.js";
import {
  resolveActivePoolForContext,
  sessionRowPoolInput,
  type ResolvedPoolRef,
} from "../../agents/routing/active-pool.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../../agents/routing/pool-fence-seen.js";
import { isNamedAccountPinSource } from "../../agents/routing/removed-account-refusal.js";
import { formatPoolRefusalReason, poolRefusalMessageForAudience } from "../../agents/routing/router.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { readTurnUseContextOfRun, runAnswersOwnersMessage } from "../../agents/turn-use-context-of-run.js";
import { clearOperatorAnswerRunGate } from "../../channels/operator/operator-answer-run-gate.js";
import { loadConfig } from "../../config/config.js";
import { SessionStore, type SessionEntry } from "../../config/sessions.js";
import type { TypingMode } from "../../config/types.js";
import { logVerbose } from "../../globals.js";
import {
  clearAgentRunContext,
  deferAgentTerminalError,
  emitAgentEvent,
  registerAgentRunContext,
} from "../../infra/agent-events.js";
import { CANCELLED_TURN_MESSAGE, isCommandLaneCancelled } from "../../process/command-queue.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { defaultRuntime } from "../../runtime.js";
import { settleAutoWayRound, toldWayRound } from "../../sessions/provider-off-notice.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { stripSentryToken } from "../sentry.js";
import type { OriginatingChannelType } from "../templating.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../tokens.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import {
  recordMemoryReminderReply,
  runMemoryReminderIfNeeded,
  shouldTrackMemoryReminderReplies,
} from "./agent-runner-memory.js";
import {
  resolveRunAttemptThinkLevel,
  resolveRunAuthProfile,
  resolveRunNamedAccount,
  resolveRunPriorTrace,
  runProviderIsOff,
} from "./agent-runner-utils.js";
import { CONTACT_FAILURE_TEXT, failureReplyText, recordContactFailure, withContactReplies } from "./failure-reply.js";
import { resolveOriginAccountId, resolveOriginMessageProvider, resolveOriginMessageTo } from "./origin-routing.js";
import { QueuedFollowupCancelledError, refreshQueuedFollowupSession, type FollowupRun } from "./queue.js";
import {
  applyReplyThreading,
  filterMessagingToolDuplicates,
  filterMessagingToolMediaDuplicates,
  shouldSuppressMessagingToolReplies,
} from "./reply-payloads.js";
import { resolveReplyToMode } from "./reply-threading.js";
import { isRoutableChannel, routeReply } from "./route-reply.js";
import { resolveRunAccounts, routedAsNow, ruleOfRun } from "./run-route-accounts.js";
import {
  applyPersistedSessionUsage,
  incrementRunCompactionCount,
  persistRunSessionUsage,
} from "./session-run-accounting.js";
import { createTypingSignaler } from "./typing-mode.js";
import type { TypingController } from "./typing.js";

/** Whether the message's agent was deleted while it waited: registered when it was queued, and no longer. */
function agentWasDeleted({ run }: FollowupRun): boolean {
  return isRegisteredAgentId(run.config, run.agentId) && !isRegisteredAgentId(loadConfig(), run.agentId);
}

export function createFollowupRunner(params: {
  opts?: GetReplyOptions;
  typing: TypingController;
  typingMode: TypingMode;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  defaultModel: string;
  agentCfgContextTokens?: number;
}): (queued: FollowupRun) => Promise<void> {
  const {
    opts,
    typing,
    typingMode,
    sessionEntry,
    sessionStore,
    sessionKey,
    storePath,
    defaultModel,
    agentCfgContextTokens,
  } = params;
  const typingSignals = createTypingSignaler({
    typing,
    mode: typingMode,
    isSentry: opts?.isSentry === true,
  });

  /**
   * Sends followup payloads, routing to the originating channel if set.
   *
   * When originatingChannel/originatingTo are set on the queued run,
   * replies are routed directly to that provider instead of using the
   * session's current dispatcher. This ensures replies go back to
   * where the message originated.
   */
  const sendFollowupPayloads = async (payloads: ReplyPayload[], queued: FollowupRun) => {
    // Check if we should route to originating channel.
    const { originatingChannel, originatingTo } = queued;
    const shouldRouteToOriginating = isRoutableChannel(originatingChannel) && originatingTo;

    if (!shouldRouteToOriginating && !opts?.onBlockReply) {
      logVerbose("followup queue: no onBlockReply handler; dropping payloads");
      return;
    }

    for (const payload of payloads) {
      if (!payload || !hasOutboundReplyContent(payload)) {
        continue;
      }
      if (isSilentReplyText(payload.text, SILENT_REPLY_TOKEN) && !resolveSendableOutboundReplyParts(payload).hasMedia) {
        continue;
      }
      await typingSignals.signalTextDelta(payload.text);

      // Route to originating channel if set, otherwise fall back to dispatcher.
      if (shouldRouteToOriginating) {
        const result = await routeReply({
          payload,
          channel: originatingChannel,
          to: originatingTo,
          sessionKey: queued.run.sessionKey,
          accountId: queued.originatingAccountId,
          threadId: queued.originatingThreadId,
          cfg: queued.run.config,
          mirror: false,
        });
        if (!result.ok) {
          const errorMsg = result.error ?? "unknown error";
          logVerbose(`followup queue: route-reply failed: ${errorMsg}`);
          // Fall back to the caller-provided dispatcher only when the
          // originating channel matches the session's message provider.
          // In that case onBlockReply was created by the same channel's
          // handler and delivers to the correct destination.  For true
          // cross-channel routing (origin !== provider), falling back
          // would send to the wrong channel, so we drop the payload.
          const provider = resolveOriginMessageProvider({
            provider: queued.run.messageProvider,
          });
          const origin = resolveOriginMessageProvider({
            originatingChannel,
          });
          if (opts?.onBlockReply && origin && origin === provider) {
            await opts.onBlockReply(payload);
          }
        }
      } else if (opts?.onBlockReply) {
        await opts.onBlockReply(payload);
      }
    }
  };

  return async (queued: FollowupRun) => {
    if (queued.deferredDispatch) {
      queued.deferredDispatch.started = true;
    }
    let deferredError: unknown;
    const runId = queued.deferredDispatch?.runId ?? crypto.randomUUID();
    let lifecycleEnded = false;
    const terminalError = deferAgentTerminalError(runId);
    const releaseTerminalFailure = (error: unknown): void => {
      const emittedDeferredError = terminalError.flush();
      if (!emittedDeferredError && !lifecycleEnded) {
        const modelFailure = isModelFallbackFailureError(error) ? error : undefined;
        const nowEnded = Date.now();
        const cooldownResetAt = modelFailure ? resolveCooldownWaitResetAt(modelFailure, nowEnded) : undefined;
        emitAgentEvent({
          runId,
          stream: "lifecycle",
          data: {
            phase: "error",
            endedAt: nowEnded,
            error: modelFailure
              ? formatTerminalModelFailureForUser(modelFailure)
              : isCommandLaneCancelled(error)
                ? CANCELLED_TURN_MESSAGE
                : error instanceof Error
                  ? error.message
                  : String(error),
            ...(modelFailure
              ? {
                  rawError: modelFailure.message,
                  modelFailure: serializeTerminalModelFailure(modelFailure),
                  ...(cooldownResetAt !== undefined ? { cooldownResetAt } : {}),
                }
              : {}),
          },
        });
      }
      lifecycleEnded = true;
    };
    try {
      // A deleted agent's queued message does not run: its own account pool went with it, and no other pays for it.
      if (agentWasDeleted(queued)) {
        logVerbose(`followup queue: agent ${queued.run.agentId} was deleted; its queued message does not run`);
        deferredError = new QueuedFollowupCancelledError(runId, "cancelled");
        return;
      }
      const shouldSurfaceToControlUi = isInternalMessageChannel(
        resolveOriginMessageProvider({
          originatingChannel: queued.originatingChannel,
          provider: queued.run.messageProvider,
        }),
      );
      if (queued.run.sessionKey) {
        registerAgentRunContext(runId, {
          sessionKey: queued.run.sessionKey,
          verboseLevel: queued.run.verboseLevel,
          isControlUiVisible: shouldSurfaceToControlUi,
        });
      }
      let autoCompactionCount = 0;
      let runResult: Awaited<ReturnType<typeof runEmbeddedPiAgent>>;
      let fallbackProvider = queued.run.provider;
      let fallbackModel = queued.run.model;
      let activeSessionEntry = (sessionKey ? sessionStore?.[sessionKey] : undefined) ?? sessionEntry;
      // Re-resolve the queued run's pool fresh from the live session row and live project policy
      // so any pool or project change made while the run sat in the queue takes effect on start.
      const liveSessionKey = queued.run.sessionKey ?? sessionKey;
      const liveSessionRow =
        (storePath && liveSessionKey ? SessionStore.get(storePath, liveSessionKey) : undefined) ?? activeSessionEntry;
      const liveProjectId = liveSessionKey ? readSessionProjectId(liveSessionKey) : undefined;
      const freshRunPool = liveSessionKey
        ? resolveActivePoolForContext({
            // The queued follow-up about to pay from this row.
            ...sessionRowPoolInput(liveSessionRow, { sessionKey: liveSessionKey }),
            agentId: queued.run.agentId,
            ...(liveProjectId ? { projectId: liveProjectId } : {}),
          })
        : undefined;
      const runResolvedPool: ResolvedPoolRef | undefined = freshRunPool
        ? {
            poolId: freshRunPool.poolId,
            source: freshRunPool.source,
            ...(freshRunPool.storeUnavailableFenced ? { storeUnavailableFenced: true as const } : {}),
          }
        : queued.run.resolvedPool;
      const runPoolId = freshRunPool
        ? freshRunPool.source === "default" && !freshRunPool.pool
          ? undefined
          : freshRunPool.poolId
        : queued.run.poolId;
      const poolForRefusalCheck =
        freshRunPool ??
        (queued.run.resolvedPool
          ? resolveActivePoolForContext({
              resolvedPool: queued.run.resolvedPool,
              agentId: queued.run.agentId,
            })
          : queued.run.poolId
            ? resolveActivePoolForContext({
                sessionPoolId: queued.run.poolId,
                agentId: queued.run.agentId,
              })
            : undefined);
      // What the turn is for the accounts it may use (T-1206), from the facts its run reads.
      const turnFacts = {
        sessionKey: queued.run.sessionKey,
        trigger: "user",
        messageChannel: queued.originatingChannel ?? undefined,
        messageProvider: queued.run.messageProvider,
        senderIsOwner: queued.run.senderIsOwner,
        ownerAuthoritySource: queued.run.ownerAuthoritySource,
      };
      const turnContext = readTurnUseContextOfRun(turnFacts);
      const contact =
        !shouldSurfaceToControlUi &&
        readTurnUseContextOfRun({ ...turnFacts, inputProvenance: queued.run.inputProvenance }).outside;
      let poolRefusal = poolForRefusalCheck ? formatPoolRefusalReason(poolForRefusalCheck, "arc") : undefined;
      if (!poolRefusal && poolForRefusalCheck?.storeUnavailableFenced) {
        const pinStore = ensureAuthProfileStore(queued.run.agentDir, { allowKeychainPrompt: false });
        const storedModelOverride = activeSessionEntry?.modelOverride?.trim();
        const storedPinProfileId = activeSessionEntry
          ? resolveStoredSessionPinProfileId({
              modelOverride: activeSessionEntry.modelOverride,
              authProfileOverride: activeSessionEntry.authProfileOverride,
              authProfileOverrideSource: activeSessionEntry.authProfileOverrideSource,
              store: pinStore,
            })
          : undefined;
        const storedUserAccountPin =
          activeSessionEntry?.authProfileOverride?.trim() &&
          isNamedAccountPinSource(sessionAccountSource(activeSessionEntry))
            ? activeSessionEntry.authProfileOverride.trim()
            : undefined;
        const pickedAccountPin =
          storedPinProfileId ??
          storedUserAccountPin ??
          (queued.run.authProfileId && queued.run.authProfileIdSource === "user"
            ? queued.run.authProfileId.trim()
            : undefined);
        const pickedProvider = storedModelOverride
          ? activeSessionEntry?.providerOverride?.trim() ||
            (() => {
              const parsed = parsePinnedModelOverride(storedModelOverride).model;
              const slash = parsed.indexOf("/");
              return slash > 0 ? parsed.slice(0, slash).trim() : queued.run.provider;
            })()
          : queued.run.pickedModel
            ? queued.run.provider
            : undefined;
        if (
          (pickedAccountPin || pickedProvider) &&
          pinnedChoiceNeedsSignIn({
            ...(pickedProvider ? { provider: pickedProvider } : {}),
            ...(pickedAccountPin ? { profileId: pickedAccountPin } : {}),
            store: pinStore,
            cfg: queued.run.config,
          })
        ) {
          poolRefusal = ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
        }
      }
      if (poolRefusal) {
        const audienceRefusal = poolRefusalMessageForAudience(poolRefusal, contact || turnContext.outside === true);
        releaseTerminalFailure(audienceRefusal);
        defaultRuntime.error?.(`Followup agent stopped by pool: ${poolRefusal}`);
        if (queued.deferredDispatch) {
          throw new Error(audienceRefusal);
        }
        if (contact) {
          recordContactFailure({
            sessionKey: queued.run.sessionKey,
            runId,
            error: withRefusalCard(
              new Error(poolRefusal),
              poolRefusalCard(
                {
                  poolId: poolForRefusalCheck?.poolId,
                  poolName: poolForRefusalCheck?.pool?.name,
                  poolExists: poolForRefusalCheck?.exists,
                },
                poolRefusal,
              ),
            ),
            message: poolRefusal,
          });
        }
        await sendFollowupPayloads([{ text: audienceRefusal, isError: true }], queued);
        return;
      }
      activeSessionEntry = await runMemoryReminderIfNeeded({
        cfg: queued.run.config,
        provider: queued.run.provider,
        sessionId: queued.run.sessionId,
        sessionFile: queued.run.sessionFile,
        sessionEntry: activeSessionEntry,
        sessionStore,
        sessionKey,
        storePath,
        isSentry: opts?.isSentry === true,
      });
      let bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
        activeSessionEntry?.systemPromptReport,
      );
      // The message's own typed entries are input this turn sends too.
      const pendingInputs = [
        queued.prompt,
        queued.inboundSystemContext,
        ...(queued.inboundSystemEntries ?? []).map((entry) => entry.text),
      ];
      const fallbackCompaction = createModelFallbackCompactionController({
        initialProjectedInputTokens: resolveModelFallbackInitialInputTokens(activeSessionEntry),
        pendingInputTokens: estimateModelFallbackPendingInputTokens(...pendingInputs), // secret-scan-ok -- token estimate
        compact: async (candidate) =>
          await compactEmbeddedPiSession({
            sessionId: queued.run.sessionId,
            runId,
            sessionKey: queued.run.sessionKey,
            messageChannel: queued.originatingChannel ?? undefined,
            messageProvider: queued.run.messageProvider,
            agentAccountId: queued.run.agentAccountId,
            currentChannelId: queued.originatingTo,
            currentThreadTs: queued.originatingThreadId != null ? String(queued.originatingThreadId) : undefined,
            groupId: queued.run.groupId,
            groupChannel: queued.run.groupChannel,
            groupSpace: queued.run.groupSpace,
            senderId: queued.run.senderId,
            senderIsOwner: queued.run.senderIsOwner,
            ownerAuthoritySource: queued.run.ownerAuthoritySource,
            sessionFile: queued.run.sessionFile,
            currentTokenCount: candidate.persistedInputTokens,
            workspaceDir: queued.run.workspaceDir,
            agentDir: queued.run.agentDir,
            config: queued.run.config,
            skillsSnapshot: queued.run.skillsSnapshot,
            provider: candidate.provider,
            model: candidate.model,
            ...(runResolvedPool?.storeUnavailableFenced
              ? { poolId: payingPoolIdOf(runResolvedPool) }
              : runPoolId
                ? { poolId: runPoolId }
                : {}),
            ...(() => {
              const rawAuth = resolveRunAuthProfile(queued.run, candidate.provider).authProfileId;
              const allowed = candidate.allowedProfileIds;
              if (allowed !== undefined) {
                return {
                  allowedProfileIds: allowed,
                  ...(candidate.routeAccount ? { routeAccount: candidate.routeAccount } : {}),
                  ...(rawAuth && allowed.includes(rawAuth) ? { authProfileId: rawAuth } : {}),
                };
              }
              return { authProfileId: rawAuth };
            })(),
            ...(candidate.operatorPickedModel ? { operatorPickedModel: true } : {}),
            ...(candidate.pickedAccountId ? { pickedAccountId: candidate.pickedAccountId } : {}),
            thinkLevel: resolveRunAttemptThinkLevel(queued.run, candidate.provider, candidate.model),
            reasoningLevel: queued.run.reasoningLevel,
            bashElevated: queued.run.bashElevated,
            tokenBudget: candidate.contextWindowTokens,
            force: true,
            trigger: "local_player_one",
            extraSystemPrompt: queued.run.extraSystemPrompt,
            ownerNumbers: queued.run.ownerNumbers,
            abortSignal: queued.deferredDispatch?.abortSignal,
            allowGatewaySubagentBinding: true,
          }),
      });
      // Non-primary attempts must not re-apply hook model overrides
      // (before_model_resolve) -- see isFallbackRetry in the runner.
      let fallbackAttemptIndex = 0;
      // Continue only after the embedded runner reports the real durable-input
      // boundary; an auth error alone does not say whether prompt ran.
      let turnPersisted = false;
      let deferredRunStarted = false;
      try {
        const priorTrace = resolveRunPriorTrace(queued.run);
        const nextRecommendedModel = resolveNextRecommendedModel({
          cfg: queued.run.config,
          agentId: queued.run.agentId,
          sessionKey: queued.run.sessionKey,
          provider: queued.run.provider,
          model: queued.run.model,
          ...(queued.run.pickedModel ? { pickedModel: true, pickedByAuto: queued.run.pickedByAuto } : {}),
          ...(queued.run.configuredModel ? { configuredModel: queued.run.configuredModel } : {}),
          ...(queued.run.routedAs ? { routedAs: routedAsNow(queued.run) } : {}),
          ...(runResolvedPool ? { resolvedPool: runResolvedPool } : runPoolId ? { poolId: runPoolId } : {}),
        });
        const { fallbacks, ...allowed } = resolveRunAccounts(queued.run, {
          resolvedPool: runResolvedPool,
          poolId: runPoolId,
        });
        const fallbacksOverride =
          fallbacks ??
          resolveRunModelFallbacksOverride({
            cfg: queued.run.config,
            agentId: queued.run.agentId,
            sessionKey: queued.run.sessionKey,
            provider: queued.run.provider,
            model: queued.run.model,
            ...(allowed.primaryAllowedProfileIds ? { primaryAllowedProfileIds: allowed.primaryAllowedProfileIds } : {}),
            ...(queued.run.pickedByAuto ? { pickedByAuto: queued.run.pickedByAuto } : {}),
            ...(queued.run.routedAs ? { routedAs: routedAsNow(queued.run) } : {}),
            ...(runResolvedPool ? { resolvedPool: runResolvedPool } : runPoolId ? { poolId: runPoolId } : {}),
            ...(runProviderIsOff(queued.run) ? { primaryRefusedForTurn: true } : {}),
          });
        const fallbackResult = await runWithModelFallback({
          ...(queued.run.pickedByAuto ? { autoPick: { told: toldWayRound(activeSessionEntry) } } : {}),
          cfg: queued.run.config,
          // A sandboxed session's walk names resting accounts by their stand-ins; a check that cannot tell reads as sandboxed.
          ...(sessionSandboxedOrUnknown({
            cfg: queued.run.config,
            sessionKey: queued.run.sessionKey,
            sessionId: queued.run.sessionId,
          })
            ? { sandboxed: true }
            : {}),
          provider: queued.run.provider,
          model: queued.run.model,
          ...(queued.run.pickedModel ? { pickedModel: true } : {}),
          ...(queued.run.operatorPickedModel
            ? { operatorPickedModel: true, chatAccountOf: readChatAccountAt(queued.run) }
            : {}),
          ...allowed,
          ruleId: ruleOfRun(queued.run),
          ...(runPoolId ? { poolId: runPoolId } : {}),
          turnContext,
          ownMessage: runAnswersOwnersMessage({ ...turnFacts, inputProvenance: queued.run.inputProvenance }),
          runId,
          ...(queued.run.agentId ? { agentId: queued.run.agentId } : {}),
          agentDir: queued.run.agentDir,
          includeFallbackTransition: true,
          ...resolveRunNamedAccount(queued.run),
          fallbacksOverride,
          ...(nextRecommendedModel ? { nextRecommendedModel } : {}),
          ...(priorTrace ? { priorTrace } : {}),
          sessionInputTokens: fallbackCompaction.getProjectedInputTokens(),
          getProjectedInputTokens: fallbackCompaction.getProjectedInputTokens,
          // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
          getProjectedInputMeasurement: fallbackCompaction.getProjectedInputMeasurement,
          activeCandidate: resolveSessionActiveModelCandidate(activeSessionEntry),
          // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
          beforeUndersizedCandidate: fallbackCompaction.beforeUndersizedCandidate,
          run: async (provider, model, runOptions) => {
            const isFallbackRetry = runOptions?.fallbackTransition !== undefined || fallbackAttemptIndex > 0;
            fallbackAttemptIndex += 1;
            const resumeFailedTurn = isFallbackRetry && turnPersisted;
            const attemptPrompt = queued.prompt;
            const authProfile = resolveRunAuthProfile(queued.run, provider);
            let attemptCompactionCount = 0;
            try {
              if (!deferredRunStarted) {
                deferredRunStarted = true;
                queued.deferredDispatch?.onAgentRunStart?.(runId);
              }
              const result = await runEmbeddedPiAgent({
                allowGatewaySubagentBinding: true,
                sessionId: queued.run.sessionId,
                sessionKey: queued.run.sessionKey,
                agentId: queued.run.agentId,
                trigger: "user",
                messageChannel: queued.originatingChannel ?? undefined,
                messageProvider: queued.run.messageProvider,
                agentAccountId: queued.run.agentAccountId,
                messageTo: queued.originatingTo,
                messageThreadId: queued.originatingThreadId,
                currentChannelId: queued.originatingTo,
                currentThreadTs: queued.originatingThreadId != null ? String(queued.originatingThreadId) : undefined,
                groupId: queued.run.groupId,
                groupChannel: queued.run.groupChannel,
                groupSpace: queued.run.groupSpace,
                senderId: queued.run.senderId,
                senderName: queued.run.senderName,
                senderUsername: queued.run.senderUsername,
                senderE164: queued.run.senderE164,
                senderIsOwner: queued.run.senderIsOwner,
                ownerAuthoritySource: queued.run.ownerAuthoritySource,
                ...(queued.run.primaryOperatorTurn === true ? { primaryOperatorTurn: true } : {}),
                sessionFile: queued.run.sessionFile,
                agentDir: queued.run.agentDir,
                workspaceDir: queued.run.workspaceDir,
                config: queued.run.config,
                skillsSnapshot: queued.run.skillsSnapshot,
                prompt: attemptPrompt,
                // System-provided request context rides a hidden entry ahead of
                // the clean turn and stays out of the visible prompt body.
                inboundSystemContext: queued.inboundSystemContext,
                inboundSystemEntries: queued.inboundSystemEntries,
                extraSystemPrompt: queued.run.extraSystemPrompt,
                ownerNumbers: queued.run.ownerNumbers,
                clientMessageId: queued.run.clientMessageId,
                uiResponse: queued.run.uiResponse,
                onQueued: queued.deferredDispatch?.onQueued,
                replyToMessage: queued.run.replyToMessage,
                enforceFinalTag: queued.run.enforceFinalTag,
                provider,
                model,
                isFallbackRetry,
                resumeFailedTurn,
                // Inside the walk: an agent's own model switch moves this turn.
                acceptsModelSwitch: true,
                callerHasFallbacks: (fallbacksOverride?.length ?? 0) > 0,
                callerNamesRule: ruleOfRun(queued.run) !== undefined,
                ...(runOptions?.hasNextCandidate ? { callerHasNextCandidate: true } : {}),
                onTurnPersisted: () => {
                  turnPersisted = true;
                },
                // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
                onProviderPromptTokens: fallbackCompaction.observeProviderPromptTokens, // secret-scan-ok -- token callback
                fallbackTransition: runOptions?.fallbackTransition,
                ...authProfile,
                ...(runPoolId ? { poolId: runPoolId } : {}),
                ...(runResolvedPool?.storeUnavailableFenced ? { poolStoreUnavailableFenced: true as const } : {}),
                ...(runOptions?.allowedProfileIds !== undefined
                  ? {
                      allowedProfileIds: runOptions.allowedProfileIds,
                      ...(runOptions.allowedInOrder ? { allowedInOrder: true } : {}),
                      ...(runOptions.routeAccount ? { routeAccount: runOptions.routeAccount } : {}),
                      ...(runOptions.allowedProfileIds.length > 0 &&
                      (!authProfile.authProfileId ||
                        !runOptions.allowedProfileIds.includes(authProfile.authProfileId) ||
                        // The order's first, which the route may have changed while the message waited.
                        (runOptions.allowedInOrder && authProfile.authProfileId !== runOptions.allowedProfileIds[0]))
                        ? { authProfileId: runOptions.allowedProfileIds[0], authProfileIdSource: "auto" as const }
                        : {}),
                    }
                  : {}),
                ...(runOptions?.pickedAccountId ? { pickedAccountId: runOptions.pickedAccountId } : {}),
                ...(runOptions?.operatorPickedModel ? { operatorPickedModel: true } : {}),
                // Per candidate, not per run: a fallback serving in place of
                // the requested model runs at ITS own effort, never at the
                // level the requested model's entry or the chat's pin named
                // (operator, 2026-09-15).
                // An agent's mid-turn switch may have set this candidate's effort.
                thinkLevel:
                  runOptions?.thinkLevel ??
                  resolveRunAttemptThinkLevel(queued.run, provider, model, runOptions?.standIn),
                ...fastModeOfAttempt({
                  chat: queued.run.fastMode,
                  turn: queued.run,
                  provider,
                  model,
                  fallback: runOptions?.fallbackTransition !== undefined || runOptions?.standIn === true,
                }),
                verboseLevel: contact ? "off" : queued.run.verboseLevel,
                reasoningLevel: queued.run.reasoningLevel,
                suppressToolErrorWarnings: opts?.suppressToolErrorWarnings,
                execOverrides: queued.run.execOverrides,
                bashElevated: queued.run.bashElevated,
                attended: queued.run.attended,
                timeoutMs: queued.run.timeoutMs,
                runId,
                deferAttemptTimeoutLifecycle: true,
                abortSignal: combineModelFallbackAbortSignals(queued.deferredDispatch?.abortSignal, runOptions?.signal),
                allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
                ...(runOptions?.onModelRefusal ? { onModelRefusal: runOptions.onModelRefusal } : {}),
                blockReplyBreak: queued.run.blockReplyBreak,
                bootstrapPromptWarningSignaturesSeen,
                bootstrapPromptWarningSignature:
                  bootstrapPromptWarningSignaturesSeen[bootstrapPromptWarningSignaturesSeen.length - 1],
                onAgentEvent: (evt) => {
                  if (evt.stream === "lifecycle" && (evt.data.phase === "end" || evt.data.phase === "error")) {
                    lifecycleEnded = true;
                  }
                  if (evt.stream !== "compaction") {
                    return;
                  }
                  const phase = typeof evt.data.phase === "string" ? evt.data.phase : "";
                  const completed = evt.data?.completed === true;
                  if (phase === "end" && completed) {
                    attemptCompactionCount += 1;
                  }
                },
              });
              bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
                result.meta?.systemPromptReport,
              );
              const resultCompactionCount = Math.max(0, result.meta?.agentMeta?.compactionCount ?? 0);
              attemptCompactionCount = Math.max(attemptCompactionCount, resultCompactionCount);
              return result;
            } finally {
              autoCompactionCount += attemptCompactionCount;
            }
          },
        });
        runResult = fallbackResult.result;
        // Compactions made before a fallback candidate ran outside every attempt.
        autoCompactionCount += fallbackCompaction.compactionsBeforeCandidates();
        fallbackProvider = fallbackResult.provider;
        fallbackModel = fallbackResult.model;
        if (queued.run.pickedByAuto) {
          await settleAutoWayRound({
            entry: activeSessionEntry,
            ...(storePath ? { storePath } : {}),
            ...(sessionKey ? { sessionKey } : {}),
            asked: `${queued.run.provider}/${queued.run.model}`,
            served: `${fallbackResult.provider}/${fallbackResult.model}`,
            attempts: fallbackResult.attempts,
          });
        }
        const answered = didAgentRunAnswerSuccessfully(runResult);
        if (answered) {
          terminalError.cancel();
          if (contact) {
            runResult = withContactReplies(runResult, answered);
          }
        } else {
          const reason =
            runResult.meta.error?.message?.trim() ||
            runResult.payloads?.find((payload) => payload.isError && payload.text?.trim())?.text?.trim();
          const failureText = reason || "LLM request failed.";
          releaseTerminalFailure(failureText);
          if (contact) {
            if (reason || runResult.payloads?.some((payload) => payload.isError)) {
              recordContactFailure({
                sessionKey: queued.run.sessionKey,
                runId,
                error: ownersFailureOf(runResult.meta, failureText),
                message: failureText,
              });
            }
            const text = reason
              ? failureReplyText(runResult.meta.error, reason, contact, queued.run.senderMayCommand)
              : CONTACT_FAILURE_TEXT;
            runResult = withContactReplies(runResult, answered, text);
          }
        }
      } catch (err) {
        releaseTerminalFailure(err);
        const message = err instanceof Error ? err.message : String(err);
        defaultRuntime.error?.(`Followup agent failed before reply: ${message}`);
        if (queued.deferredDispatch) {
          throw err;
        }
        // The web app shows the failure itself. On a channel nobody would hear of it.
        if (!shouldSurfaceToControlUi && !isCommandLaneCancelled(err)) {
          const poolsUnread =
            poolForRefusalCheck?.storeUnavailableFenced === true &&
            (message.includes(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL) ||
              (isModelFallbackFailureError(err) &&
                err.attempts.some((attempt) => attempt.error.includes(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL))));
          if (contact) {
            recordContactFailure({ sessionKey: queued.run.sessionKey, runId, error: err, message });
          }
          const text =
            poolsUnread && !contact
              ? ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL
              : failureReplyText(err, message, contact, queued.run.senderMayCommand);
          await sendFollowupPayloads([{ text, isError: true }], queued);
        }
        return;
      }

      const trackMemoryReminderReply =
        didAgentRunAnswerSuccessfully(runResult) &&
        shouldTrackMemoryReminderReplies({
          cfg: queued.run.config,
          provider: fallbackProvider,
          isSentry: opts?.isSentry === true,
        });
      if (trackMemoryReminderReply) {
        activeSessionEntry = recordMemoryReminderReply({
          cfg: queued.run.config,
          provider: fallbackProvider,
          sessionEntry: activeSessionEntry,
          sessionStore,
          sessionKey,
          isSentry: opts?.isSentry === true,
        });
      }

      const usage = runResult.meta?.agentMeta?.usage;
      const promptTokens = runResult.meta?.agentMeta?.promptTokens;
      const modelUsed = runResult.meta?.agentMeta?.model ?? fallbackModel ?? defaultModel;
      const providerUsed = runResult.meta?.agentMeta?.provider ?? fallbackProvider;
      const prevModelForContext = activeSessionEntry?.usageModel ?? activeSessionEntry?.model;
      const prevProviderForContext = activeSessionEntry?.usageModel
        ? activeSessionEntry?.usageModelProvider
        : activeSessionEntry?.modelProvider;
      const sameModelAsActiveSession =
        Boolean(modelUsed) &&
        prevModelForContext === modelUsed &&
        (prevProviderForContext ?? "").trim().toLowerCase() === (providerUsed ?? "").trim().toLowerCase();
      const resolvedModelContextTokens = /* secret-scan-ok -- token count */ resolveContextTokensForModel({
        // The provider that served modelUsed, from the same run record (#589).
        cfg: queued.run.config,
        // The provider that served modelUsed, from the same run record (#589).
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

      if (storePath && sessionKey) {
        const persistedUsageEntry = await persistRunSessionUsage({
          storePath,
          sessionKey,
          cfg: queued.run.config,
          usage,
          lastCallUsage: runResult.meta?.agentMeta?.lastCallUsage,
          promptTokens,
          modelUsed,
          providerUsed: fallbackProvider,
          accountPlan: runResult.meta?.agentMeta?.accountPlan === true,
          contextTokensUsed,
          systemPromptReport: runResult.meta?.systemPromptReport,
          logLabel: "followup",
          incrementMemoryReminderReply: trackMemoryReminderReply,
        });
        activeSessionEntry =
          applyPersistedSessionUsage({
            persistedEntry: persistedUsageEntry,
            capturedEntry: sessionEntry,
            sessionStore,
            sessionKey,
          }) ?? activeSessionEntry;
      }

      const payloadArray = runResult.payloads ?? [];
      if (payloadArray.length === 0) {
        return;
      }
      const sanitizedPayloads = payloadArray.flatMap((payload) => {
        const text = payload.text;
        if (!text || !text.includes("HEARTBEAT_OK")) {
          return [payload];
        }
        const stripped = stripSentryToken(text, { mode: "message" });
        const hasMedia = resolveSendableOutboundReplyParts(payload).hasMedia;
        if (stripped.shouldSkip && !hasMedia) {
          return [];
        }
        return [{ ...payload, text: stripped.text }];
      });
      const replyToChannel = resolveOriginMessageProvider({
        originatingChannel: queued.originatingChannel,
        provider: queued.run.messageProvider,
      }) as OriginatingChannelType | undefined;
      const replyToMode = resolveReplyToMode(
        queued.run.config,
        replyToChannel,
        queued.originatingAccountId,
        queued.originatingChatType,
      );

      const replyTaggedPayloads: ReplyPayload[] = applyReplyThreading({
        payloads: sanitizedPayloads,
        replyToMode,
        replyToChannel,
      });

      const dedupedPayloads = filterMessagingToolDuplicates({
        payloads: replyTaggedPayloads,
        sentTexts: runResult.messagingToolSentTexts ?? [],
      });
      const mediaFilteredPayloads = filterMessagingToolMediaDuplicates({
        payloads: dedupedPayloads,
        sentMediaUrls: runResult.messagingToolSentMediaUrls ?? [],
      });
      const suppressMessagingToolReplies = shouldSuppressMessagingToolReplies({
        messageProvider: resolveOriginMessageProvider({
          originatingChannel: queued.originatingChannel,
          provider: queued.run.messageProvider,
        }),
        messagingToolSentTargets: runResult.messagingToolSentTargets,
        originatingTo: resolveOriginMessageTo({
          originatingTo: queued.originatingTo,
        }),
        accountId: resolveOriginAccountId({
          originatingAccountId: queued.originatingAccountId,
          accountId: queued.run.agentAccountId,
        }),
      });
      const finalPayloads = suppressMessagingToolReplies ? [] : mediaFilteredPayloads;

      if (finalPayloads.length === 0) {
        return;
      }

      if (autoCompactionCount > 0) {
        const previousSessionId = queued.run.sessionId;
        const compactionResult = await incrementRunCompactionCount({
          sessionEntry,
          sessionStore,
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
          const queueKey = queued.run.sessionKey ?? sessionKey;
          if (queueKey) {
            refreshQueuedFollowupSession({
              key: queueKey,
              previousSessionId,
              nextSessionId: refreshedSessionEntry.sessionId,
              nextSessionFile: refreshedSessionEntry.sessionFile,
            });
          }
        }
        if (!contact && queued.run.verboseLevel && queued.run.verboseLevel !== "off") {
          const suffix = typeof count === "number" ? ` (count ${count})` : "";
          finalPayloads.unshift({
            text: `🧹 Auto-compaction complete${suffix}.`,
          });
        }
      }

      await sendFollowupPayloads(finalPayloads, queued);
    } catch (err) {
      releaseTerminalFailure(err);
      deferredError = err;
      if (!queued.deferredDispatch) {
        throw err;
      }
    } finally {
      terminalError.cancel();
      clearOperatorAnswerRunGate(runId);
      clearAgentRunContext(runId);
      // Both signals are required for the typing controller to clean up.
      // The main inbound dispatch path calls markDispatchIdle() from the
      // buffered dispatcher's finally block, but followup turns bypass the
      // dispatcher entirely — so we must fire both signals here.  Without
      // this, NO_REPLY / empty-payload followups leave the typing indicator
      // stuck (the keepalive loop keeps sending "typing" to Telegram
      // indefinitely until the TTL expires).
      typing.markRunComplete();
      typing.markDispatchIdle();
      queued.deferredDispatch?.settle(deferredError);
    }
  };
}
