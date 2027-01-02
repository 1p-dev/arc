import crypto from "node:crypto";
import fs from "node:fs";
import { resolveSendableOutboundReplyParts } from "player-one/plugin-sdk/reply-payload";
import { resolveSessionAgentIds } from "../../agents/agent-scope.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { cliRunWasRefused } from "../../agents/cli-owner-runs.js";
import {
  cliRunMayStartForTurn,
  cliRunRefusalForTurn,
  OUTSIDE_TURN_NO_ANSWER_MESSAGE,
  tellOwnerTurnGotNoAnswer,
} from "../../agents/cli-owner-turn.js";
import { cliSessionIsMarked, getCliSessionId } from "../../agents/cli-session.js";
import { readPendingStoppedCliTurn, runCliTurnWithLifecycle } from "../../agents/cli-turn-lifecycle.js";
import { buildAgentTurnPromptWithTimeContext } from "../../agents/current-time.js";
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
import { isCliProvider } from "../../agents/model-selection.js";
import { ownersFailureOf } from "../../agents/no-answer/refusal-card.js";
import { failureHadCliTurnRefusal } from "../../agents/outside-turn-text.js";
import {
  didAgentRunAnswerSuccessfully,
  isCompactionFailureError,
  isContextOverflowError,
  isBillingErrorMessage,
  isLikelyContextOverflowError,
  isTransientHttpError,
  sanitizeUserFacingText,
} from "../../agents/pi-embedded-helpers.js";
import { compactEmbeddedPiSession } from "../../agents/pi-embedded-runner/compact.js";
import {
  imageReferenceText,
  inboundImagePaths,
  turnCarriesImageInput,
} from "../../agents/pi-embedded-runner/run/images.js";
import { runEmbeddedPiAgent } from "../../agents/pi-embedded.js";
import { operatorTimeZoneForTurn } from "../../agents/prompt/operator-section.js";
import { resolveLiveSessionPoolId, sameActivePoolId } from "../../agents/routing/live-session-pool.js";
import { payingPoolIdOf } from "../../agents/routing/session-pool-rule.js";
import { sessionSandboxedOrUnknown } from "../../agents/sandbox/runtime-status.js";
import { isSharedChatKey } from "../../agents/tools/policy/inside-session.js";
import { readTurnUseContextOfRun, runAnswersOwnersMessage } from "../../agents/turn-use-context-of-run.js";
import { CONTEXT_RECOVERY_PRESERVED_NOTICE } from "../../canon/displacement.js";
import {
  deleteSessionStoreEntries,
  resolveGroupSessionKey,
  resolveSessionTranscriptPath,
  type SessionEntry,
} from "../../config/sessions.js";
import { logVerbose } from "../../globals.js";
import { deferAgentTerminalError, emitAgentEvent, registerAgentRunContext } from "../../infra/agent-events.js";
import { CANCELLED_TURN_MESSAGE, isCommandLaneCancelled } from "../../process/command-queue.js";
import { defaultRuntime } from "../../runtime.js";
import { toldWayRound } from "../../sessions/provider-off-notice.js";
import { isChatGenerationInTrash } from "../../trash/chat-in-trash.js";
import { isMarkdownCapableMessageChannel, resolveMessageChannel } from "../../utils/message-channel.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { stripSentryToken } from "../sentry.js";
import type { TemplateContext } from "../templating.js";
import type { VerboseLevel } from "../thinking.js";
import { SENTRY_TOKEN, isSilentReplyPrefixText, isSilentReplyText, SILENT_REPLY_TOKEN } from "../tokens.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import {
  buildEmbeddedRunExecutionParams,
  resolveModelFallbackOptions,
  runProviderIsOff,
  resolveRunAttemptThinkLevel,
} from "./agent-runner-utils.js";
import { type BlockReplyPipeline } from "./block-reply-pipeline.js";
import { cliRunTurnOfReply, replyIsInSharedChat } from "./cli-run-turn.js";
import { CONTACT_FAILURE_TEXT, failureReplyText, recordContactFailure, withContactReplies } from "./failure-reply.js";
import type { FollowupRun } from "./queue.js";
import { createBlockReplyDeliveryHandler } from "./reply-delivery.js";
import { createReplyMediaPathNormalizer } from "./reply-media-paths.runtime.js";
import type { TypingSignaler } from "./typing-mode.js";

export type RuntimeFallbackAttempt = {
  provider: string;
  model: string;
  error: string;
  reason?: string;
  status?: number;
  code?: string;
  dispatched?: boolean;
  until?: number;
  /** `FallbackAttempt.recommendationMoved`. */
  recommendationMoved?: true;
};

export type AgentRunLoopResult =
  | {
      kind: "success";
      runId: string;
      runResult: Awaited<ReturnType<typeof runEmbeddedPiAgent>>;
      fallbackProvider?: string;
      fallbackModel?: string;
      fallbackAttempts: RuntimeFallbackAttempt[];
      didLogSentryStrip: boolean;
      autoCompactionCount: number;
      /** Payload keys sent directly (not via pipeline) during tool flush. */
      directlySentBlockKeys?: Set<string>;
      /** An outside contact reads the reply. */
      contact: boolean;
    }
  | { kind: "final"; payload: ReplyPayload };

const CONTEXT_RECOVERY_PRESERVED_TEXT = CONTEXT_RECOVERY_PRESERVED_NOTICE;

/**
 * The request context a CLI backend receives: one prompt, no transcript of
 * typed entries, so the message's own entries (the inbound media note) join the
 * request context that already leads it.
 */
function joinRequestContextForCli(
  inboundSystemContext: string | undefined,
  inboundSystemEntries: readonly { text: string }[] | undefined,
): string | undefined {
  const joined = [inboundSystemContext, ...(inboundSystemEntries ?? []).map((entry) => entry.text)]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
  return joined || undefined;
}

type AgentTurnTerminalScope = {
  release: (error: unknown) => void;
  cancel: () => void;
};

async function runAgentTurnWithFallbackUnchecked(
  params: {
    commandBody: string;
    followupRun: FollowupRun;
    sessionCtx: TemplateContext;
    opts?: GetReplyOptions;
    typingSignals: TypingSignaler;
    blockReplyPipeline: BlockReplyPipeline | null;
    blockStreamingEnabled: boolean;
    blockReplyChunking?: {
      minChars: number;
      maxChars: number;
      breakPreference: "paragraph" | "newline" | "sentence";
      flushOnParagraph?: boolean;
    };
    resolvedBlockStreamingBreak: "text_end" | "message_end";
    applyReplyToMode: (payload: ReplyPayload) => ReplyPayload;
    shouldEmitToolResult: () => boolean;
    shouldEmitToolOutput: () => boolean;
    pendingToolTasks: Set<Promise<void>>;
    resetSessionAfterRoleOrderingConflict: (reason: string) => Promise<boolean>;
    isSentry: boolean;
    sessionKey?: string;
    getActiveSessionEntry: () => SessionEntry | undefined;
    activeSessionStore?: Record<string, SessionEntry>;
    storePath?: string;
    resolvedVerboseLevel: VerboseLevel;
    /** Opening replies are stamped even when they start in the statement's minute. */
    isOpeningTurn: boolean;
  },
  registerTerminalScope: (scope: AgentTurnTerminalScope) => void,
): Promise<AgentRunLoopResult> {
  const TRANSIENT_HTTP_RETRY_DELAY_MS = 2_500;
  let didLogSentryStrip = false;
  let autoCompactionCount = 0;
  // Track payloads sent directly (not via pipeline) during tool flush to avoid duplicates.
  const directlySentBlockKeys = new Set<string>();

  const runId = params.opts?.runId ?? crypto.randomUUID();
  // The turn as a command-line run is given it, and whether it is the owner's own by that run's check: anyone else
  // reads no model, account or setup in a failure (`OUTSIDE_TURN_NO_ANSWER_MESSAGE`). The chat and the agent are the
  // run's own where the caller names no chat, and the agent is resolved as the program's runner resolves it.
  const cliSessionKey = params.sessionKey ?? params.followupRun.run.sessionKey;
  const cliAgentId = resolveSessionAgentIds({
    sessionKey: cliSessionKey,
    config: params.followupRun.run.config,
    agentId: params.followupRun.run.agentId,
  }).sessionAgentId;
  const cliTurn = () =>
    cliRunTurnOfReply({ run: params.followupRun.run, sessionCtx: params.sessionCtx, isSentry: params.isSentry });
  const cliCheck = () => ({
    turn: cliTurn(),
    sessionKey: cliSessionKey,
    runId,
    agentId: cliAgentId,
    cfg: params.followupRun.run.config,
  });
  const normalizeReplyMediaPaths = createReplyMediaPathNormalizer({
    cfg: params.followupRun.run.config,
    sessionKey: params.sessionKey,
    workspaceDir: params.followupRun.run.workspaceDir,
  });
  let didNotifyAgentRunStart = false;
  const notifyAgentRunStart = () => {
    if (didNotifyAgentRunStart) {
      return;
    }
    didNotifyAgentRunStart = true;
    params.opts?.onAgentRunStart?.(runId);
  };
  const shouldSurfaceToControlUi = isInternalMessageChannel(
    params.followupRun.run.messageProvider ?? params.sessionCtx.Surface ?? params.sessionCtx.Provider,
  );
  if (params.sessionKey) {
    registerAgentRunContext(runId, {
      sessionKey: params.sessionKey,
      verboseLevel: params.resolvedVerboseLevel,
      isSentry: params.isSentry,
      isControlUiVisible: shouldSurfaceToControlUi,
    });
  }
  let runResult: Awaited<ReturnType<typeof runEmbeddedPiAgent>>;
  let fallbackProvider = params.followupRun.run.provider;
  let fallbackModel = params.followupRun.run.model;
  let fallbackAttempts: RuntimeFallbackAttempt[] = [];
  let didRetryTransientHttpError = false;
  const activeSessionEntryAtStart = params.getActiveSessionEntry();
  let bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
    activeSessionEntryAtStart?.systemPromptReport,
  );
  // This state spans the outer transient-HTTP retry as well as candidates in
  // one fallback cycle. Once the input is durable, no later retry may submit it
  // again, even when the whole primary-to-fallback chain restarts.
  let turnPersisted = false;
  let liveRunPoolId = params.followupRun.run.poolId;
  const fallbackCompaction = createModelFallbackCompactionController({
    initialProjectedInputTokens: resolveModelFallbackInitialInputTokens(activeSessionEntryAtStart),
    pendingInputTokens: estimateModelFallbackPendingInputTokens(
      params.commandBody,
      params.followupRun.inboundSystemContext,
      ...(params.followupRun.inboundSystemEntries ?? []).map((entry) => entry.text),
    ),
    compact: async (candidate) => {
      const { embeddedContext, senderContext, runBaseParams } = buildEmbeddedRunExecutionParams({
        run: params.followupRun.run,
        sessionCtx: params.sessionCtx,
        hasRepliedRef: params.opts?.hasRepliedRef,
        provider: candidate.provider,
        model: candidate.model,
        runId,
      });
      return await compactEmbeddedPiSession({
        ...embeddedContext,
        ...senderContext,
        ...runBaseParams,
        ...(params.followupRun.run.resolvedPool?.storeUnavailableFenced
          ? { poolId: payingPoolIdOf(params.followupRun.run.resolvedPool) }
          : {}),
        ...(liveRunPoolId !== params.followupRun.run.poolId
          ? {
              poolId: liveRunPoolId,
              authProfileId: undefined,
            }
          : {}),
        ...(candidate.allowedProfileIds !== undefined
          ? {
              allowedProfileIds: candidate.allowedProfileIds,
              ...(candidate.routeAccount ? { routeAccount: candidate.routeAccount } : {}),
              ...(runBaseParams.authProfileId && !candidate.allowedProfileIds.includes(runBaseParams.authProfileId)
                ? { authProfileId: undefined }
                : {}),
            }
          : {}),
        ...(candidate.operatorPickedModel ? { operatorPickedModel: true } : {}),
        groupId: resolveGroupSessionKey(params.sessionCtx)?.id,
        groupChannel: params.sessionCtx.GroupChannel?.trim() ?? params.sessionCtx.GroupSubject?.trim(),
        groupSpace: params.sessionCtx.GroupSpace?.trim() ?? undefined,
        sessionFile: params.followupRun.run.sessionFile,
        ...(candidate.pickedAccountId ? { pickedAccountId: candidate.pickedAccountId } : {}),
        currentTokenCount: candidate.persistedInputTokens,
        workspaceDir: params.followupRun.run.workspaceDir,
        tokenBudget: candidate.contextWindowTokens,
        force: true,
        trigger: "local_player_one",
        abortSignal: params.opts?.abortSignal,
        extraSystemPrompt: params.followupRun.run.extraSystemPrompt,
      });
    },
  });
  let lifecycleEnded = false;
  let terminalError = deferAgentTerminalError(runId);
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
  registerTerminalScope({
    release: releaseTerminalFailure,
    cancel: () => terminalError.cancel(),
  });

  // Until the turn says otherwise, a channel's failure is read by an outside contact.
  let contact = !shouldSurfaceToControlUi;
  const mayCommand = params.followupRun.run.senderMayCommand;
  // A chat too long for its model. `/compact` repairs it, so whoever may run that reads so.
  const overflowText = () => (contact && !mayCommand ? CONTACT_FAILURE_TEXT : CONTEXT_RECOVERY_PRESERVED_TEXT);
  const tellOwner = (error: unknown, message: string): void => {
    if (contact) {
      recordContactFailure({ sessionKey: params.sessionKey, runId, error, message });
    }
  };

  while (true) {
    try {
      const normalizeStreamingText = (payload: ReplyPayload): { text?: string; skip: boolean } => {
        let text = payload.text;
        const reply = resolveSendableOutboundReplyParts(payload);
        if (!params.isSentry && text?.includes("HEARTBEAT_OK")) {
          const stripped = stripSentryToken(text, {
            mode: "message",
          });
          if (stripped.didStrip && !didLogSentryStrip) {
            didLogSentryStrip = true;
            logVerbose("Stripped stray HEARTBEAT_OK token from reply");
          }
          if (stripped.shouldSkip && !reply.hasMedia) {
            return { skip: true };
          }
          text = stripped.text;
        }
        if (isSilentReplyText(text, SILENT_REPLY_TOKEN)) {
          return { skip: true };
        }
        if (isSilentReplyPrefixText(text, SILENT_REPLY_TOKEN) || isSilentReplyPrefixText(text, SENTRY_TOKEN)) {
          return { skip: true };
        }
        if (!text) {
          // Allow media-only payloads (e.g. tool result screenshots) through.
          if (reply.hasMedia) {
            return { text: undefined, skip: false };
          }
          return { skip: true };
        }
        const sanitized = sanitizeUserFacingText(text, {
          errorContext: Boolean(payload.isError),
        });
        if (!sanitized.trim()) {
          return { skip: true };
        }
        return { text: sanitized, skip: false };
      };
      const handlePartialForTyping = async (payload: ReplyPayload): Promise<string | undefined> => {
        if (isSilentReplyPrefixText(payload.text, SILENT_REPLY_TOKEN)) {
          return undefined;
        }
        const { text, skip } = normalizeStreamingText(payload);
        if (skip || !text) {
          return undefined;
        }
        await params.typingSignals.signalTextDelta(text);
        return text;
      };
      const blockReplyPipeline = params.blockReplyPipeline;
      // Build the delivery handler once so both onAgentEvent (compaction start
      // notice) and the onBlockReply field share the same instance.  This
      // ensures replyToId threading (replyToMode=all|first) is applied to
      // compaction notices just like every other block reply.
      const blockReplyHandler = params.opts?.onBlockReply
        ? createBlockReplyDeliveryHandler({
            onBlockReply: params.opts.onBlockReply,
            currentMessageId: params.sessionCtx.MessageSidFull ?? params.sessionCtx.MessageSid,
            normalizeStreamingText,
            applyReplyToMode: params.applyReplyToMode,
            normalizeMediaPaths: normalizeReplyMediaPaths,
            typingSignals: params.typingSignals,
            blockStreamingEnabled: params.blockStreamingEnabled,
            blockReplyPipeline,
            directlySentBlockKeys,
          })
        : undefined;
      const onToolResult = params.opts?.onToolResult;
      // Non-primary attempts must not re-apply hook model overrides
      // (before_model_resolve) -- see isFallbackRetry in the runner.
      let fallbackAttemptIndex = 0;
      // What the turn is for the accounts it may use (T-1206), read from the facts each attempt's run reads, so the
      // walk passes over a model whose accounts are all switched off for it.
      const turnFacts = buildEmbeddedRunExecutionParams({
        run: params.followupRun.run,
        sessionCtx: params.sessionCtx,
        hasRepliedRef: params.opts?.hasRepliedRef,
        provider: params.followupRun.run.provider,
        model: params.followupRun.run.model,
        runId,
      });
      const originFacts = {
        ...turnFacts.embeddedContext,
        ...turnFacts.senderContext,
        ...turnFacts.runBaseParams,
        trigger: params.isSentry ? "heartbeat" : "user",
      };
      const turnContext = readTurnUseContextOfRun({
        ...originFacts,
        // A turn on an account that needs no sign-in goes on while the pools can't be read; its side calls (the voice
        // that speaks the reply among them) must not pay from the Default Pool that stands in.
        ...(params.followupRun.run.resolvedPool?.storeUnavailableFenced
          ? { poolId: payingPoolIdOf(params.followupRun.run.resolvedPool) }
          : {}),
      });
      // The dispatch speaks the reply after the run returns, by this same turn (T-1207).
      params.opts?.onTurnUseContext?.(turnContext);
      contact = !shouldSurfaceToControlUi && turnContext.outside;
      const walk = resolveModelFallbackOptions(params.followupRun.run, {
        // A chosen first model that runs as a program here, refused for this turn: the owner's list is tried from
        // its start (`withRoutePrimaryAhead`). Read only then; every other turn walks as before.
        primaryRefusedForTurn:
          (isCliProvider(params.followupRun.run.provider, params.followupRun.run.config) &&
            !cliRunMayStartForTurn(cliCheck())) ||
          runProviderIsOff(params.followupRun.run),
      });
      const fallbackResult = await runWithModelFallback({
        ...walk,
        ...(params.followupRun.run.pickedByAuto
          ? { autoPick: { told: toldWayRound(params.getActiveSessionEntry()) } }
          : {}),
        // A sandboxed session's walk names resting accounts by their stand-ins; a check that cannot tell reads as sandboxed.
        ...(sessionSandboxedOrUnknown({
          cfg: params.followupRun.run.config,
          sessionKey: params.followupRun.run.sessionKey?.trim() || params.sessionKey,
          sessionId: params.followupRun.run.sessionId,
        })
          ? { sandboxed: true }
          : {}),
        resolvePoolId: () => {
          const refreshed = resolveLiveSessionPoolId({
            storePath: params.storePath,
            sessionKey: params.sessionKey,
            agentId: params.followupRun.run.agentId,
            fallbackPoolId: liveRunPoolId,
            fallbackEntry: params.getActiveSessionEntry(),
          });
          if (!sameActivePoolId(refreshed, liveRunPoolId)) {
            liveRunPoolId = refreshed;
          }
          return refreshed;
        },
        turnContext,
        ownMessage: runAnswersOwnersMessage(originFacts),
        runId,
        // The whole walk is run once more after a passing HTTP error, and its first round may have done work.
        turnAlreadyRan: () => didRetryTransientHttpError || turnPersisted,
        ...(params.followupRun.run.agentId ? { agentId: params.followupRun.run.agentId } : {}),
        includeFallbackTransition: true,
        // The image travels with the persisted user turn, so a continuation
        // resends it to whichever candidate answers (old tracker #242).
        requiresImageInput: turnCarriesImageInput({
          prompt: imageReferenceText(params.commandBody, params.followupRun.inboundSystemEntries),
          imagePaths: inboundImagePaths(params.followupRun.inboundSystemEntries),
          images: params.opts?.images,
        }),
        sessionInputTokens: fallbackCompaction.getProjectedInputTokens(),
        getProjectedInputTokens: fallbackCompaction.getProjectedInputTokens,
        // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
        getProjectedInputMeasurement: fallbackCompaction.getProjectedInputMeasurement,
        activeCandidate: resolveSessionActiveModelCandidate(activeSessionEntryAtStart),
        // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
        beforeUndersizedCandidate: fallbackCompaction.beforeUndersizedCandidate,
        run: (provider, model, runOptions) => {
          const resumesPersistedWholeCycle = didRetryTransientHttpError && fallbackAttemptIndex === 0 && turnPersisted;
          const isFallbackRetry =
            runOptions?.fallbackTransition !== undefined || fallbackAttemptIndex > 0 || resumesPersistedWholeCycle;
          fallbackAttemptIndex += 1;
          const resumeFailedTurn = isFallbackRetry && turnPersisted;
          const attemptPrompt = params.commandBody;
          // Images already travel with the persisted user turn. A continuation
          // reuses that history, so passing them again would duplicate them.
          const attemptImages = resumeFailedTurn ? undefined : params.opts?.images;
          // Notify that model selection is complete (including after fallback).
          // This allows responsePrefix template interpolation with the actual model.
          params.opts?.onModelSelected?.({
            provider,
            model,
            thinkLevel: resolveRunAttemptThinkLevel(params.followupRun.run, provider, model),
          });

          if (isCliProvider(provider, params.followupRun.run.config)) {
            const startedAt = Date.now();
            const activeEntry = params.getActiveSessionEntry();
            const groupTurnForCli =
              Boolean(cliSessionKey && isSharedChatKey(cliSessionKey)) ||
              replyIsInSharedChat(params.sessionCtx) ||
              activeEntry?.chatType === "group" ||
              activeEntry?.chatType === "channel" ||
              activeEntry?.origin?.chatType === "group" ||
              activeEntry?.origin?.chatType === "channel";
            const pendingStoppedCliTurn = readPendingStoppedCliTurn({
              sessionKey: cliSessionKey,
              sessionId: params.followupRun.run.sessionId,
              isGroupTurn: groupTurnForCli,
              isBackgroundOrHeartbeat: params.isSentry,
            });
            const cliRequestSystemContext = groupTurnForCli
              ? undefined
              : [
                  joinRequestContextForCli(
                    params.followupRun.inboundSystemContext,
                    params.followupRun.inboundSystemEntries,
                  ),
                  pendingStoppedCliTurn?.contextText,
                ]
                  .filter(Boolean)
                  .join("\n\n") || undefined;
            const timedPrompt = buildAgentTurnPromptWithTimeContext({
              // A CLI backend takes one prompt and writes no typed entries, so
              // the message's own entries join the request context there.
              // In a group, the program gets the owner's words alone: none of the context others can write (the
              // group's title, its members' names, labels), only the group's own instructions the owner configured.
              requestSystemContext: cliRequestSystemContext,
              prompt: attemptPrompt,
              requestTimestampMs: params.followupRun.enqueuedAt,
              replyTimestampMs: startedAt,
              forceReplyTimestamp: params.isOpeningTurn,
              timeZone: operatorTimeZoneForTurn({
                agentId: params.followupRun.run.agentId,
                sessionKey: params.sessionKey,
              }),
            });
            notifyAgentRunStart();
            emitAgentEvent({
              runId,
              stream: "lifecycle",
              data: {
                phase: "start",
                startedAt,
              },
            });
            const cliSessionId = getCliSessionId(params.getActiveSessionEntry(), provider);
            const cliSessionFile = params.followupRun.run.sessionFile?.trim();
            return (async () => {
              try {
                const result = await runCliTurnWithLifecycle({
                  cli: {
                    sessionId: params.followupRun.run.sessionId,
                    sessionKey: cliSessionKey,
                    turn: cliTurn(),
                    agentId: cliAgentId,
                    trigger: params.isSentry ? "heartbeat" : "user",
                    sessionFile: params.followupRun.run.sessionFile,
                    workspaceDir: params.followupRun.run.workspaceDir,
                    config: params.followupRun.run.config,
                    // The CLI runner has no hidden-message channel, so keep the
                    // system-provided context in this newest prompt suffix. Only
                    // the embedded runner can split it into a hidden entry.
                    prompt: timedPrompt,
                    userRequestText: attemptPrompt,
                    provider,
                    model,
                    thinkLevel: resolveRunAttemptThinkLevel(params.followupRun.run, provider, model),
                    timeoutMs: params.followupRun.run.timeoutMs,
                    abortSignal: combineModelFallbackAbortSignals(params.opts?.abortSignal, runOptions?.signal),
                    runId,
                    extraSystemPrompt: groupTurnForCli
                      ? params.sessionCtx.GroupSystemPrompt?.trim() || undefined
                      : params.followupRun.run.extraSystemPrompt,
                    ownerNumbers: params.followupRun.run.ownerNumbers,
                    cliSessionId,
                    cliSessionMarked: cliSessionIsMarked(params.getActiveSessionEntry(), provider, cliSessionId),
                    bootstrapPromptWarningSignaturesSeen,
                    bootstrapPromptWarningSignature:
                      bootstrapPromptWarningSignaturesSeen[bootstrapPromptWarningSignaturesSeen.length - 1],
                    images: attemptImages,
                  },
                  storePath: params.storePath,
                  sessionStore: params.activeSessionStore,
                  getSessionEntry: params.getActiveSessionEntry,
                  pendingStoppedCliTurn: pendingStoppedCliTurn?.stoppedTurn,
                  onTurnPersisted: () => {
                    turnPersisted = true;
                  },
                  onAftermathError: (kind, error) => {
                    const label =
                      kind === "stopped"
                        ? "CLI stopped-turn persistence"
                        : kind === "session"
                          ? "CLI session-id persistence"
                          : "CLI transcript persistence";
                    logVerbose(
                      `${label} failed for ${cliSessionKey}: ${error instanceof Error ? error.message : String(error)}`,
                    );
                  },
                  transcript: {
                    body: attemptPrompt,
                    sessionAgentId: cliAgentId,
                    sessionCwd: params.followupRun.run.workspaceDir,
                    ...(cliSessionFile ? { sessionFile: cliSessionFile } : {}),
                    useStoreForTranscript: !cliSessionFile,
                    threadId: params.sessionCtx.MessageThreadId ?? undefined,
                    userIdempotencyKey: runId,
                    skipUserMessage: resumeFailedTurn,
                    clientMessageId: params.followupRun.run.clientMessageId,
                    uiResponse: params.followupRun.run.uiResponse,
                    replyToMessage: params.followupRun.run.replyToMessage,
                    inputProvenance: params.followupRun.run.inputProvenance,
                    emitAssistantSessionKey: false,
                  },
                });
                bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
                  result.meta?.systemPromptReport,
                );
                const supersededCliTurn = result.meta.aborted === true && result.meta.abortReason === "superseded";

                emitAgentEvent({
                  runId,
                  stream: "lifecycle",
                  data: {
                    phase: "end",
                    startedAt,
                    endedAt: Date.now(),
                    ...(supersededCliTurn ? { aborted: true, stopReason: "aborted", abortReason: "superseded" } : {}),
                  },
                });
                lifecycleEnded = true;

                return result;
              } catch (err) {
                emitAgentEvent({
                  runId,
                  stream: "lifecycle",
                  data: {
                    phase: "attempt_error",
                    startedAt,
                    endedAt: Date.now(),
                    error: String(err),
                  },
                });
                throw err;
              }
            })();
          }
          const { embeddedContext, senderContext, runBaseParams } = buildEmbeddedRunExecutionParams({
            run: params.followupRun.run,
            sessionCtx: params.sessionCtx,
            hasRepliedRef: params.opts?.hasRepliedRef,
            provider,
            runId,
            allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
            ...(runOptions?.onModelRefusal ? { onModelRefusal: runOptions.onModelRefusal } : {}),
            ...(runOptions?.standIn ? { standIn: true as const } : {}),
            ...(runOptions?.fallbackTransition ? { fallback: true as const } : {}),
            model,
          });
          const attemptPoolId = runOptions && "poolId" in runOptions ? runOptions.poolId : liveRunPoolId;
          const poolChangedOnSwitch = !sameActivePoolId(attemptPoolId, params.followupRun.run.poolId);
          return (async () => {
            let attemptCompactionCount = 0;
            try {
              const result = await runEmbeddedPiAgent({
                ...embeddedContext,
                isFallbackRetry,
                ...(resumesPersistedWholeCycle && runOptions?.fallbackTransition === undefined
                  ? { retriesOwnModel: true as const }
                  : {}),
                resumeFailedTurn,
                // Inside the walk: an agent's own model switch moves this turn.
                acceptsModelSwitch: true,
                callerHasFallbacks: (walk.fallbacksOverride?.length ?? 0) > 0,
                callerNamesRule: "ruleId" in walk && walk.ruleId !== undefined,
                ...(runOptions?.hasNextCandidate ? { callerHasNextCandidate: true } : {}),
                onTurnPersisted: () => {
                  turnPersisted = true;
                },
                // oxlint-disable-next-line typescript/unbound-method -- the compaction controller is a closure-backed object literal with no `this`.
                onProviderPromptTokens: fallbackCompaction.observeProviderPromptTokens, // secret-scan-ok -- token callback
                fallbackTransition: runOptions?.fallbackTransition,
                allowGatewaySubagentBinding: true,
                trigger: params.isSentry ? "heartbeat" : "user",
                groupId: resolveGroupSessionKey(params.sessionCtx)?.id,
                groupChannel: params.sessionCtx.GroupChannel?.trim() ?? params.sessionCtx.GroupSubject?.trim(),
                groupSpace: params.sessionCtx.GroupSpace?.trim() ?? undefined,
                ...senderContext,
                ...runBaseParams,
                ...(poolChangedOnSwitch
                  ? {
                      poolId: attemptPoolId,
                      poolStoreUnavailableFenced: undefined,
                      authProfileId: undefined,
                      authProfileIdSource: undefined,
                      chatFastMode: undefined,
                    }
                  : {}),
                ...(runOptions?.allowedProfileIds !== undefined
                  ? {
                      allowedProfileIds: runOptions.allowedProfileIds,
                      ...(runOptions.allowedInOrder ? { allowedInOrder: true } : {}),
                      ...(runOptions.routeAccount ? { routeAccount: runOptions.routeAccount } : {}),
                      ...(runOptions.allowedProfileIds.length > 0 &&
                      (!runBaseParams.authProfileId ||
                        !runOptions.allowedProfileIds.includes(runBaseParams.authProfileId))
                        ? { authProfileId: runOptions.allowedProfileIds[0], authProfileIdSource: "auto" as const }
                        : {}),
                    }
                  : {}),
                ...(runOptions?.pickedAccountId ? { pickedAccountId: runOptions.pickedAccountId } : {}),
                ...(runOptions?.operatorPickedModel ? { operatorPickedModel: true } : {}),
                // The effort an agent's mid-turn switch set, over the turn's own.
                ...(runOptions?.thinkLevel ? { thinkLevel: runOptions.thinkLevel } : {}),
                prompt: attemptPrompt,
                // System-provided request context rides a hidden entry ahead of
                // the clean turn and stays out of the visible prompt body.
                inboundSystemContext: params.followupRun.inboundSystemContext,
                inboundSystemEntries: params.followupRun.inboundSystemEntries,
                ...(params.followupRun.inboundAttachmentPaths?.length
                  ? { inboundAttachmentPaths: params.followupRun.inboundAttachmentPaths }
                  : {}),
                extraSystemPrompt: params.followupRun.run.extraSystemPrompt,
                toolResultFormat: (() => {
                  const channel = resolveMessageChannel(params.sessionCtx.Surface, params.sessionCtx.Provider);
                  if (!channel) {
                    return "markdown";
                  }
                  return isMarkdownCapableMessageChannel(channel) ? "markdown" : "plain";
                })(),
                suppressToolErrorWarnings: params.opts?.suppressToolErrorWarnings,
                bootstrapContextMode: params.opts?.bootstrapContextMode,
                bootstrapContextRunKind: params.opts?.isSentry ? "heartbeat" : "default",
                images: attemptImages,
                abortSignal: combineModelFallbackAbortSignals(params.opts?.abortSignal, runOptions?.signal),
                blockReplyBreak: params.resolvedBlockStreamingBreak,
                blockReplyChunking: params.blockReplyChunking,
                onPartialReply: async (payload) => {
                  const textForTyping = await handlePartialForTyping(payload);
                  if (!params.opts?.onPartialReply || textForTyping === undefined) {
                    return;
                  }
                  await params.opts.onPartialReply({
                    text: textForTyping,
                    mediaUrls: payload.mediaUrls,
                  });
                },
                onAssistantMessageStart: async () => {
                  await params.typingSignals.signalMessageStart();
                  await params.opts?.onAssistantMessageStart?.();
                },
                onReasoningStream:
                  params.typingSignals.shouldStartOnReasoning || params.opts?.onReasoningStream
                    ? async (payload) => {
                        await params.typingSignals.signalReasoningDelta();
                        await params.opts?.onReasoningStream?.({
                          text: payload.text,
                          mediaUrls: payload.mediaUrls,
                        });
                      }
                    : undefined,
                onReasoningEnd: params.opts?.onReasoningEnd,
                onAgentEvent: async (evt) => {
                  if (evt.stream === "lifecycle" && (evt.data.phase === "end" || evt.data.phase === "error")) {
                    lifecycleEnded = true;
                  }
                  // Signal run start only after the embedded agent emits real activity.
                  const hasLifecyclePhase = evt.stream === "lifecycle" && typeof evt.data.phase === "string";
                  if (evt.stream !== "lifecycle" || hasLifecyclePhase) {
                    notifyAgentRunStart();
                  }
                  // Trigger typing when tools start executing.
                  // Must await to ensure typing indicator starts before tool summaries are emitted.
                  if (evt.stream === "tool") {
                    const phase = typeof evt.data.phase === "string" ? evt.data.phase : "";
                    const name = typeof evt.data.name === "string" ? evt.data.name : undefined;
                    if (phase === "start" || phase === "update") {
                      await params.typingSignals.signalToolStart();
                      await params.opts?.onToolStart?.({
                        name,
                        phase,
                        ...(evt.data.onlyReads === true ? { onlyReads: true } : {}),
                      });
                    }
                  }
                  // Track auto-compaction and notify higher layers.
                  if (evt.stream === "compaction") {
                    const phase = typeof evt.data.phase === "string" ? evt.data.phase : "";
                    if (phase === "start") {
                      if (params.opts?.onCompactionStart) {
                        await params.opts.onCompactionStart();
                      } else if (!contact && params.opts?.onBlockReply) {
                        // Send directly via opts.onBlockReply (bypassing the
                        // pipeline) so the notice does not cause final payloads
                        // to be discarded on non-streaming model paths.
                        const currentMessageId = params.sessionCtx.MessageSidFull ?? params.sessionCtx.MessageSid;
                        const noticePayload = params.applyReplyToMode({
                          text: "🧹 Compacting context...",
                          replyToId: currentMessageId,
                          replyToCurrent: true,
                          isCompactionNotice: true,
                        });
                        try {
                          await params.opts.onBlockReply(noticePayload);
                        } catch (err) {
                          // Non-critical notice delivery failure should not
                          // bubble out of the fire-and-forget event handler.
                          logVerbose(`compaction start notice delivery failed (non-fatal): ${String(err)}`);
                        }
                      }
                    }
                    const completed = evt.data?.completed === true;
                    if (phase === "end" && completed) {
                      attemptCompactionCount += 1;
                      await params.opts?.onCompactionEnd?.();
                    }
                  }
                },
                // Always pass onBlockReply so flushBlockReplyBuffer works before tool execution,
                // even when regular block streaming is disabled. The handler sends directly
                // via opts.onBlockReply when the pipeline isn't available.
                onBlockReply: blockReplyHandler,
                onBlockReplyFlush:
                  params.blockStreamingEnabled && blockReplyPipeline
                    ? async () => {
                        await blockReplyPipeline.flush({ force: true });
                      }
                    : undefined,
                shouldEmitToolResult: contact ? () => false : params.shouldEmitToolResult,
                shouldEmitToolOutput: contact ? () => false : params.shouldEmitToolOutput,
                bootstrapPromptWarningSignaturesSeen,
                bootstrapPromptWarningSignature:
                  bootstrapPromptWarningSignaturesSeen[bootstrapPromptWarningSignaturesSeen.length - 1],
                onToolResult:
                  !contact && onToolResult
                    ? (() => {
                        // Serialize tool result delivery to preserve message ordering.
                        // Without this, concurrent tool callbacks race through typing signals
                        // and message sends, causing out-of-order delivery to the user.
                        let toolResultChain: Promise<void> = Promise.resolve();
                        return (payload: ReplyPayload) => {
                          toolResultChain = toolResultChain
                            .then(async () => {
                              const { text, skip } = normalizeStreamingText(payload);
                              if (skip) {
                                return;
                              }
                              await params.typingSignals.signalTextDelta(text);
                              await onToolResult({
                                ...payload,
                                text,
                              });
                            })
                            .catch((err) => {
                              // Keep chain healthy after an error so later tool results still deliver.
                              logVerbose(`tool result delivery failed: ${String(err)}`);
                            });
                          const task = toolResultChain.finally(() => {
                            params.pendingToolTasks.delete(task);
                          });
                          params.pendingToolTasks.add(task);
                        };
                      })()
                    : undefined,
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
          })();
        },
      });
      runResult = fallbackResult.result;
      // Compactions made before a fallback candidate ran outside every attempt.
      autoCompactionCount += fallbackCompaction.compactionsBeforeCandidates();
      fallbackProvider = fallbackResult.provider;
      fallbackModel = fallbackResult.model;
      fallbackAttempts = Array.isArray(fallbackResult.attempts)
        ? fallbackResult.attempts.map((attempt) => ({
            provider: attempt.provider ?? "",
            model: attempt.model ?? "",
            error: attempt.error ?? "",
            reason: attempt.reason ? attempt.reason : undefined,
            status: typeof attempt.status === "number" ? attempt.status : undefined,
            code: attempt.code ? attempt.code : undefined,
            ...(attempt.dispatched !== undefined ? { dispatched: attempt.dispatched } : {}),
            ...(attempt.until !== undefined ? { until: attempt.until } : {}),
            ...(attempt.recommendationMoved ? { recommendationMoved: true as const } : {}),
          }))
        : [];

      // Some embedded runs surface context overflow as an error payload instead of throwing.
      // Preserve the session so the operator can retry compaction or select a larger model.
      const embeddedError = runResult.meta?.error;
      if (embeddedError && isContextOverflowError(embeddedError.message)) {
        releaseTerminalFailure(embeddedError.message);
        tellOwner(embeddedError, embeddedError.message);
        return {
          kind: "final",
          payload: {
            text: overflowText(),
          },
        };
      }
      if (embeddedError?.kind === "role_ordering") {
        const didReset = await params.resetSessionAfterRoleOrderingConflict(embeddedError.message);
        if (didReset) {
          releaseTerminalFailure(embeddedError.message);
          tellOwner(embeddedError, embeddedError.message);
          return {
            kind: "final",
            payload: {
              text: contact
                ? CONTACT_FAILURE_TEXT
                : "⚠️ Message ordering conflict. I've reset the conversation - please try again.",
            },
          };
        }
      }

      break;
    } catch (err) {
      // A turn cancelled in its queue (a newer message or a stop) is not a failure: say so, and never retry it.
      if (isCommandLaneCancelled(err)) {
        releaseTerminalFailure(err);
        return { kind: "final", payload: { text: CANCELLED_TURN_MESSAGE } };
      }
      const message = err instanceof Error ? err.message : String(err);
      const isBilling = isBillingErrorMessage(message);
      const isContextOverflow = !isBilling && isLikelyContextOverflowError(message);
      const isCompactionFailure = !isBilling && isCompactionFailureError(message);
      const isSessionCorruption = /function call turn comes immediately after/i.test(message);
      const isRoleOrderingError = /incorrect role information|roles must alternate/i.test(message);
      const isTransientHttp = isTransientHttpError(message);

      if (isCompactionFailure || isContextOverflow) {
        releaseTerminalFailure(err);
        tellOwner(err, message);
        return {
          kind: "final",
          payload: {
            text: overflowText(),
          },
        };
      }
      if (isRoleOrderingError) {
        const didReset = await params.resetSessionAfterRoleOrderingConflict(message);
        if (didReset) {
          releaseTerminalFailure(err);
          tellOwner(err, message);
          return {
            kind: "final",
            payload: {
              text: contact
                ? CONTACT_FAILURE_TEXT
                : "⚠️ Message ordering conflict. I've reset the conversation - please try again.",
            },
          };
        }
      }

      // Auto-recover from Gemini session corruption by resetting the session, never for a chat in the Trash, whose
      // generation a restore needs: its error stands.
      if (
        isSessionCorruption &&
        params.sessionKey &&
        params.activeSessionStore &&
        params.storePath &&
        !isChatGenerationInTrash(params.sessionKey, params.getActiveSessionEntry()?.sessionId)
      ) {
        const sessionKey = params.sessionKey;
        const corruptedSessionId = params.getActiveSessionEntry()?.sessionId;
        defaultRuntime.error(
          `Session history corrupted (Gemini function call ordering). Resetting session: ${params.sessionKey}`,
        );

        try {
          // Delete transcript file if it exists
          if (corruptedSessionId) {
            const transcriptPath = resolveSessionTranscriptPath(corruptedSessionId);
            try {
              fs.unlinkSync(transcriptPath);
            } catch {
              // Ignore if file doesn't exist
            }
          }

          // Keep the in-memory snapshot consistent with the on-disk store reset.
          delete params.activeSessionStore[sessionKey];

          // Remove the session entry via an O(1) point delete (was a whole-store RMW).
          await deleteSessionStoreEntries({
            storePath: params.storePath,
            sessionKeys: [sessionKey],
          });
        } catch (cleanupErr) {
          defaultRuntime.error(`Failed to reset corrupted session ${params.sessionKey}: ${String(cleanupErr)}`);
        }

        releaseTerminalFailure(err);
        tellOwner(err, message);
        return {
          kind: "final",
          payload: {
            text: contact
              ? CONTACT_FAILURE_TEXT
              : "⚠️ Session history was corrupted. I've reset the conversation - please try again!",
          },
        };
      }

      if (isTransientHttp && !didRetryTransientHttpError) {
        didRetryTransientHttpError = true;
        // This exhausted fallback cycle is being retried, so its held terminal
        // error is not the run outcome. Start a fresh deferral slot for the
        // second cycle; otherwise a later raw failure could flush stale text
        // from the first cycle.
        terminalError.cancel();
        terminalError = deferAgentTerminalError(runId);
        // Retry the full runWithModelFallback() cycle — transient errors
        // (502/521/etc.) typically affect the whole provider, so falling
        // back to an alternate model first would not help. Instead we wait
        // and retry the complete primary→fallback chain.
        defaultRuntime.error(
          `Transient HTTP provider error before reply (${message}). Retrying once in ${TRANSIENT_HTTP_RETRY_DELAY_MS}ms.`,
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, TRANSIENT_HTTP_RETRY_DELAY_MS);
        });
        continue;
      }

      defaultRuntime.error(`Embedded agent failed before reply: ${message}`);
      const safeMessage = isTransientHttp ? sanitizeUserFacingText(message, { errorContext: true }) : message;
      const fallbackText =
        isRoleOrderingError && !isBilling && !contact && !isModelFallbackFailureError(err)
          ? "⚠️ Message ordering conflict - please try again. If this persists, start a new chat."
          : failureReplyText(err, safeMessage, contact, mayCommand);

      releaseTerminalFailure(err);
      tellOwner(err, message);
      // A model that runs as a program here was refused for this turn (`agents/cli-owner-turn.ts`): the chat reads one
      // neutral sentence, and the owner, when the turn was his own, the reason where only he reads it. Any other
      // failure reads as before.
      if (cliRunWasRefused(runId) || failureHadCliTurnRefusal(err)) {
        const turnRefusal = cliRunRefusalForTurn(cliCheck());
        if (turnRefusal !== undefined && turnRefusal !== "not-owners") {
          tellOwnerTurnGotNoAnswer({
            reason: fallbackText,
            refusal: turnRefusal,
            agentId: cliAgentId,
            sessionKey: cliSessionKey,
            heartbeat: params.isSentry,
          });
        }
        return { kind: "final", payload: { text: OUTSIDE_TURN_NO_ANSWER_MESSAGE } };
      }
      return {
        kind: "final",
        payload: {
          text: fallbackText,
        },
      };
    }
  }

  const answered = didAgentRunAnswerSuccessfully(runResult);
  if (!answered) {
    const reason =
      runResult.meta.error?.message?.trim() ||
      runResult.payloads?.find((payload) => payload.isError && payload.text?.trim())?.text?.trim();
    const failureText = reason || "LLM request failed.";
    releaseTerminalFailure(failureText);
    if (contact && (reason || runResult.payloads?.some((payload) => payload.isError))) {
      tellOwner(ownersFailureOf(runResult.meta, failureText), failureText);
    }
    // A model that runs as a program here was refused for this turn, and the model that took over failed with its
    // error as the reply: the chat reads the one neutral sentence instead, and the owner, when the turn was his own,
    // the reason where only he reads it.
    if (cliRunWasRefused(runId)) {
      const turnRefusal = cliRunRefusalForTurn(cliCheck());
      if (turnRefusal !== undefined && turnRefusal !== "not-owners") {
        tellOwnerTurnGotNoAnswer({
          reason: failureText,
          refusal: turnRefusal,
          agentId: cliAgentId,
          sessionKey: cliSessionKey,
          heartbeat: params.isSentry,
        });
      }
      return { kind: "final", payload: { text: OUTSIDE_TURN_NO_ANSWER_MESSAGE } };
    }
    if (contact) {
      const text = reason ? failureReplyText(runResult.meta.error, reason, contact, mayCommand) : CONTACT_FAILURE_TEXT;
      runResult = withContactReplies(runResult, answered, text);
    }
  } else if (contact) {
    runResult = withContactReplies(runResult, answered);
  }

  return {
    kind: "success",
    runId,
    runResult,
    fallbackProvider,
    fallbackModel,
    fallbackAttempts,
    didLogSentryStrip,
    autoCompactionCount,
    directlySentBlockKeys: directlySentBlockKeys.size > 0 ? directlySentBlockKeys : undefined,
    contact,
  };
}

export async function runAgentTurnWithFallback(
  params: Parameters<typeof runAgentTurnWithFallbackUnchecked>[0],
): Promise<AgentRunLoopResult> {
  let terminalScope: AgentTurnTerminalScope | undefined;
  try {
    return await runAgentTurnWithFallbackUnchecked(params, (scope) => {
      terminalScope = scope;
    });
  } catch (error) {
    terminalScope?.release(error);
    throw error;
  } finally {
    terminalScope?.cancel();
  }
}
