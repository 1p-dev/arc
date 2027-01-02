import fs from "node:fs/promises";
import { withHarnessTurnOrigin } from "../../acp/control-plane/harness-turn-origin.js";
import { getAcpSessionManager } from "../../acp/control-plane/manager.js";
import type { AcpTurnAttachment } from "../../acp/control-plane/manager.types.js";
import { readHarnessLockNote } from "../../acp/harness-lock-note.js";
import { type HarnessSteerInput, steerIntoHarnessTurn } from "../../acp/harness-steer.js";
import { harnessWaitOf, harnessWaitText } from "../../acp/harness-wait.js";
import { formatAcpRuntimeErrorText } from "../../acp/runtime/error-text.js";
import { AcpRuntimeError, toAcpRuntimeError } from "../../acp/runtime/errors.js";
import { resolveAcpThreadSessionDetailLines } from "../../acp/runtime/session-identifiers.js";
import { isSessionIdentityPending, resolveSessionIdentityFromMeta } from "../../acp/runtime/session-identity.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import { harnessTurnModel } from "../../agents/harness-chat-model/chat-models.js";
import {
  harnessAgentUseRefusal,
  harnessTurnIsInside,
  harnessTurnOutsideRefusal,
  isPersonsOwnChatTurn,
  resolveAcpAgentPolicyError,
  resolveAcpDispatchPolicyError,
  scheduledHarnessTurnRefusal,
} from "../../agents/harness-permissions/index.js";
import { createHarnessEventScrub } from "../../agents/tool-result-mask/harness-event-scrub.js";
import { harnessSecretValues } from "../../agents/tool-result-mask/harness-secrets.js";
import { withSessionPassOnMark } from "../../agents/tools/policy/inside-session.js";
import { withTurnPool } from "../../agents/turn-use-context-of-run.js";
import { runInTurnUseScope } from "../../agents/turn-use-scope.js";
import { appMessageIsOutside } from "../../apps/permissions/index.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import { logVerbose } from "../../globals.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import { generateSecureUuid } from "../../infra/secure-random.js";
import { prefixSystemMessage } from "../../infra/system-message.js";
import { applyMediaUnderstanding } from "../../media-understanding/apply.js";
import { normalizeAttachmentPath, normalizeAttachments } from "../../media-understanding/attachments.normalize.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { turnUseContext } from "../../sessions/turn-use-context.js";
import { shareFilesHooks } from "../../sharing/files-hooks.js";
import {
  recordOperatorParticipation,
  resolveInboundParticipationChannel,
  shouldRecordInboundChannelParticipation,
} from "../../sidebar/operator-participation.js";
import type { TtsSummarySession } from "../../tts/tts-core.js";
import { maybeApplyTtsToPayload, resolveTtsConfig } from "../../tts/tts.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveCommandAuthorization } from "../command-auth.js";
import { isCommandEnabled, maybeResolveTextAlias, shouldHandleTextCommands } from "../commands-registry.js";
import type { FinalizedMsgContext } from "../templating.js";
import { createAcpReplyProjector } from "./acp-projector.js";
import { createAcpDispatchDeliveryCoordinator } from "./dispatch-acp-delivery.js";
import { openDispatchTranscript } from "./dispatch-acp-transcript.js";
import { CONTACT_FAILURE_TEXT, recordContactFailure } from "./failure-reply.js";
import { inboundReaderIsContact } from "./inbound-turn-use.js";
import { messageTurnChannel, readMessageTurnOrigin } from "./message-turn-origin.js";
import type { ReplyDispatcher, ReplyDispatchKind } from "./reply-dispatcher.js";

type DispatchProcessedRecorder = (
  outcome: "completed" | "skipped" | "error",
  opts?: {
    reason?: string;
    error?: string;
  },
) => void;

function resolveFirstContextText(
  ctx: FinalizedMsgContext,
  keys: Array<"BodyForAgent" | "BodyForCommands" | "CommandBody" | "RawBody" | "Body">,
): string {
  for (const key of keys) {
    const value = ctx[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return "";
}

function resolveAcpPromptText(ctx: FinalizedMsgContext): string {
  return resolveFirstContextText(ctx, ["BodyForAgent", "BodyForCommands", "CommandBody", "RawBody", "Body"]).trim();
}

const ACP_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

async function resolveAcpAttachments(ctx: FinalizedMsgContext): Promise<AcpTurnAttachment[]> {
  const mediaAttachments = normalizeAttachments(ctx);
  const results: AcpTurnAttachment[] = [];
  for (const attachment of mediaAttachments) {
    const mediaType = attachment.mime ?? "application/octet-stream";
    if (!mediaType.startsWith("image/")) {
      continue;
    }
    const filePath = normalizeAttachmentPath(attachment.path);
    if (!filePath) {
      continue;
    }
    try {
      const stat = await fs.stat(filePath);
      if (stat.size > ACP_ATTACHMENT_MAX_BYTES) {
        logVerbose(
          `dispatch-acp: skipping an attachment (${stat.size} bytes exceeds ${ACP_ATTACHMENT_MAX_BYTES} byte limit)`,
        );
        continue;
      }
      const buf = await fs.readFile(filePath);
      results.push({
        mediaType,
        data: buf.toString("base64"),
      });
    } catch {
      // Skip unreadable files. Text content should still be delivered.
    }
  }
  return results;
}

function resolveCommandCandidateText(ctx: FinalizedMsgContext): string {
  return resolveFirstContextText(ctx, ["CommandBody", "BodyForCommands", "RawBody", "Body"]).trim();
}

export function shouldBypassAcpDispatchForCommand(ctx: FinalizedMsgContext, cfg: PlayerOneConfig): boolean {
  const candidate = resolveCommandCandidateText(ctx);
  if (!candidate) {
    return false;
  }
  const allowTextCommands = shouldHandleTextCommands({
    cfg,
    surface: ctx.Surface ?? ctx.Provider ?? "",
    commandSource: ctx.CommandSource,
  });
  if (maybeResolveTextAlias(candidate, cfg) != null) {
    return allowTextCommands;
  }

  const normalized = candidate.trim();
  if (!normalized.startsWith("!")) {
    return false;
  }

  if (!ctx.CommandAuthorized) {
    return false;
  }

  if (!isCommandEnabled(cfg, "bash")) {
    return false;
  }

  return allowTextCommands;
}

function resolveAcpRequestId(ctx: FinalizedMsgContext): string {
  const id = ctx.MessageSidFull ?? ctx.MessageSid ?? ctx.MessageSidFirst ?? ctx.MessageSidLast;
  if (typeof id === "string" && id.trim()) {
    return id.trim();
  }
  if (typeof id === "number" || typeof id === "bigint") {
    return String(id);
  }
  return generateSecureUuid();
}

function hasBoundConversationForSession(params: {
  sessionKey: string;
  channelRaw: string | undefined;
  accountIdRaw: string | undefined;
}): boolean {
  const channel = (params.channelRaw ?? "").trim().toLowerCase();
  if (!channel) {
    return false;
  }
  const accountId = (params.accountIdRaw ?? "").trim().toLowerCase();
  const normalizedAccountId = accountId || "default";
  const bindingService = getSessionBindingService();
  const bindings = bindingService.listBySession(params.sessionKey);
  return bindings.some((binding) => {
    const bindingChannel = (binding.conversation.channel ?? "").trim().toLowerCase();
    const bindingAccountId = (binding.conversation.accountId ?? "").trim().toLowerCase();
    const conversationId = (binding.conversation.conversationId ?? "").trim();
    return (
      bindingChannel === channel && (bindingAccountId || "default") === normalizedAccountId && conversationId.length > 0
    );
  });
}

export type AcpDispatchAttemptResult = {
  queuedFinal: boolean;
  counts: Record<ReplyDispatchKind, number>;
};

/** The account limit a turn started at `since` failed on, with its reset and no computer's name; none for another failure. */
function turnLimitText(params: {
  error: AcpRuntimeError;
  cfg: PlayerOneConfig;
  sessionKey: string;
  since: number;
}): string | undefined {
  const { error, cfg, sessionKey, since } = params;
  const wait = harnessWaitOf(sessionKey, readAcpSessionEntry({ cfg, sessionKey })?.acp);
  return wait && wait.since >= since ? harnessWaitText(wait) : error.limitText;
}

function generalChannelAcpError(error: AcpRuntimeError, limitText?: string): AcpRuntimeError {
  if (limitText) {
    return new AcpRuntimeError(error.code, limitText, { cause: error });
  }
  if (error.code === "ACP_SESSION_INIT_FAILED") {
    return new AcpRuntimeError(
      error.code,
      "This chat's harness session could not be started right now. Check it in the dashboard, then send again.",
      { cause: error },
    );
  }
  if (error.code === "ACP_TURN_FAILED") {
    return new AcpRuntimeError(
      error.code,
      "This chat's harness turn could not be completed. Check it in the dashboard, then send again.",
      { cause: error },
    );
  }
  return error;
}

/** Whether the session manager reads this chat as a coding harness's, one whose session cannot be opened included. */
export function isHarnessChat(params: { cfg: PlayerOneConfig; sessionKey?: string }): boolean {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  const { kind } = getAcpSessionManager().resolveSession({ cfg: params.cfg, sessionKey });
  return kind === "ready" || kind === "stale";
}

/**
 * Whether this message is the harness's alone: its chat runs on a coding
 * harness and its turn is from outside, or its origin cannot be read. Judged
 * by the rule the harness's own door applies below (`harnessTurnIsInside`).
 */
export function isHarnessOnlyTurn(params: {
  ctx: FinalizedMsgContext;
  cfg: PlayerOneConfig;
  sessionKey?: string;
}): boolean {
  const { ctx, cfg } = params;
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || !isHarnessChat({ cfg, sessionKey })) {
    return false;
  }
  try {
    const sender = resolveCommandAuthorization({ ctx, cfg, commandAuthorized: ctx.CommandAuthorized });
    return !harnessTurnIsInside(readMessageTurnOrigin({ sessionKey, ctx, sender }), ctx.InputProvenance);
  } catch {
    return true;
  }
}

export async function tryDispatchAcpReply(params: {
  ctx: FinalizedMsgContext;
  cfg: PlayerOneConfig;
  dispatcher: ReplyDispatcher;
  sessionKey?: string;
  abortSignal?: AbortSignal;
  inboundAudio: boolean;
  sessionTtsAuto?: TtsAutoMode;
  /** The chat the replies answer: a long reply's spoken summary runs on its account. */
  ttsSession?: TtsSummarySession;
  ttsChannel?: string;
  shouldRouteToOriginating: boolean;
  originatingChannel?: string;
  originatingTo?: string;
  shouldSendToolSummaries: boolean;
  bypassForCommand: boolean;
  onReplyStart?: () => Promise<void> | void;
  /** The run's id, which keys its user message in the transcript (`chat.send` writes it under the same one). */
  runId?: string;
  /** The turn was written into the transcript by its own writer (`GetReplyOptions.onAcpTurnWritten`). */
  onTurnWritten?: () => void;
  recordProcessed: DispatchProcessedRecorder;
  markIdle: (reason: string) => void;
  /** The turn is a heartbeat's (`GetReplyOptions.isSentry`): the runtime's own, which nobody watches (T-1206). */
  isHeartbeat?: boolean;
  /** Set when dispatching a queued composer command (`chat-queue-executors.ts`). */
  queuedComposerCommand?: boolean;
}): Promise<AcpDispatchAttemptResult | null> {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || params.bypassForCommand) {
    return null;
  }

  const acpManager = getAcpSessionManager();
  const acpResolution = acpManager.resolveSession({
    cfg: params.cfg,
    sessionKey,
  });
  // A chat stored on Arc is answered by Arc's own run, as one with no harness is.
  if (acpResolution.kind === "none" || acpResolution.kind === "native") {
    return null;
  }

  let queuedFinal = false;
  const delivery = createAcpDispatchDeliveryCoordinator({
    cfg: params.cfg,
    ctx: params.ctx,
    dispatcher: params.dispatcher,
    inboundAudio: params.inboundAudio,
    sessionTtsAuto: params.sessionTtsAuto,
    ...(params.ttsSession ? { ttsSession: params.ttsSession } : {}),
    ttsChannel: params.ttsChannel,
    shouldRouteToOriginating: params.shouldRouteToOriginating,
    originatingChannel: params.originatingChannel,
    originatingTo: params.originatingTo,
    onReplyStart: params.onReplyStart,
  });

  const identityPendingBeforeTurn = isSessionIdentityPending(
    resolveSessionIdentityFromMeta(acpResolution.kind === "ready" ? acpResolution.meta : undefined),
  );
  const shouldEmitResolvedIdentityNotice =
    identityPendingBeforeTurn &&
    (Boolean(params.ctx.MessageThreadId != null && String(params.ctx.MessageThreadId).trim()) ||
      hasBoundConversationForSession({
        sessionKey,
        channelRaw: params.ctx.OriginatingChannel ?? params.ctx.Surface ?? params.ctx.Provider,
        accountIdRaw: params.ctx.AccountId,
      }));

  const resolvedAcpAgent =
    acpResolution.kind === "ready"
      ? (
          acpResolution.meta.agent?.trim() ||
          params.cfg.acp?.defaultAgent?.trim() ||
          resolveAgentIdFromSessionKey(sessionKey)
        ).trim()
      : resolveAgentIdFromSessionKey(sessionKey);
  const contact = inboundReaderIsContact({
    ctx: params.ctx,
    cfg: params.cfg,
    sessionKey,
    trigger: params.isHeartbeat ? "heartbeat" : "user",
  });
  const projector = createAcpReplyProjector({
    cfg: params.cfg,
    contact,
    shouldSendToolSummaries: params.shouldSendToolSummaries,
    deliver: delivery.deliver,
    provider: params.ctx.Surface ?? params.ctx.Provider,
    accountId: params.ctx.AccountId,
  });
  // What the harness says goes to a channel masked of every stored secret and the session's own credentials, its reply
  // through a held-back stream (security re-read of lane J, G2). The values are read when the turn starts.
  let secretValues: readonly string[] = [];
  const scrubbed = createHarnessEventScrub(() => secretValues);
  const releaseHeld = async () => {
    for (const event of scrubbed.end()) {
      await projector.onEvent(event);
    }
  };

  const acpDispatchStartedAt = Date.now();
  let isPersonsOwnDashboardChat = false;
  let isPersonsOwnDirectChat = false;
  let runTurnFailed = false;
  try {
    const dispatchPolicyError = resolveAcpDispatchPolicyError(params.cfg);
    if (dispatchPolicyError) {
      throw dispatchPolicyError;
    }
    if (acpResolution.kind === "stale") {
      throw acpResolution.error;
    }
    const agentPolicyError = resolveAcpAgentPolicyError(params.cfg, resolvedAcpAgent);
    if (agentPolicyError) {
      throw agentPolicyError;
    }
    // Where this turn came from, read as the embedded reply path reads it
    // (the one owner-authority resolver, then `readTurnOrigin`): refused when
    // it is from outside, and held while it runs for the tools the harness's
    // session MCP serves (`acp/control-plane/harness-turn-origin.ts`).
    const authorization = resolveCommandAuthorization({
      ctx: params.ctx,
      cfg: params.cfg,
      commandAuthorized: params.ctx.CommandAuthorized,
    });
    const turnMessageChannel = messageTurnChannel(params.ctx);
    const turnOrigin = readMessageTurnOrigin({ sessionKey, ctx: params.ctx, sender: authorization });
    const outsideRefusal = harnessTurnOutsideRefusal(sessionKey, turnOrigin, params.ctx.InputProvenance);
    if (outsideRefusal) {
      throw new Error(
        params.queuedComposerCommand
          ? `${outsideRefusal} Send it again when the harness has finished, or use the web chat.`
          : outsideRefusal,
      );
    }
    // A scheduled job's turn (its run's message, a heartbeat jobs woke) drives it only on a maker who could start it.
    const scheduledRefusal = await scheduledHarnessTurnRefusal({
      sessionKey,
      origin: turnOrigin,
      inputProvenance: params.ctx.InputProvenance,
      cfg: params.cfg,
    });
    if (scheduledRefusal) {
      throw new Error(scheduledRefusal);
    }
    // An account whose "Let my agents use it" switch is off takes only a person's own chat (A-1127-11).
    const turnEntry = params.ctx.InputProvenance ? { inputProvenance: params.ctx.InputProvenance } : {};
    const personsOwnChat = isPersonsOwnChatTurn(turnOrigin, turnEntry);
    isPersonsOwnDashboardChat =
      personsOwnChat &&
      params.isHeartbeat !== true &&
      isInternalMessageChannel(turnMessageChannel) &&
      (!params.shouldRouteToOriginating || isInternalMessageChannel(params.originatingChannel));
    // What the turn is for the accounts its harness's pool may use (unattended, from outside; T-1206).
    const useContext = withTurnPool(
      turnUseContext(withSessionPassOnMark(turnOrigin, sessionKey), {
        ...turnEntry,
        ...(params.isHeartbeat ? { trigger: "heartbeat" } : {}),
      }),
      sessionKey,
    );
    // The owner's own direct chat on a channel. A dashboard message sent on to a channel says nothing of who reads there.
    isPersonsOwnDirectChat =
      personsOwnChat &&
      !useContext.outside &&
      params.isHeartbeat !== true &&
      normalizeChatType(params.ctx.ChatType) === "direct" &&
      !(params.shouldRouteToOriginating && isInternalMessageChannel(params.ctx.Provider ?? params.ctx.Surface));
    // Its replies are spoken by the same turn (T-1207).
    delivery.setTurnContext(useContext);
    const agentUseRefusal = await harnessAgentUseRefusal({
      sessionKey,
      origin: turnOrigin,
      ...turnEntry,
      ...(!isPersonsOwnDashboardChat ? { redactLocations: true } : {}),
    });
    if (agentUseRefusal) {
      throw new Error(agentUseRefusal);
    }
    if (!params.ctx.MediaUnderstanding?.length) {
      try {
        // The harness turn's own context judges the accounts that read its media (T-1207).
        await runInTurnUseScope(useContext, () =>
          applyMediaUnderstanding({
            ctx: params.ctx,
            cfg: params.cfg,
          }),
        );
      } catch (err) {
        logVerbose(
          `dispatch-acp: media understanding failed, proceeding with raw content: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const promptText = resolveAcpPromptText(params.ctx);
    const attachments = await resolveAcpAttachments(params.ctx);
    if (!promptText && attachments.length === 0) {
      const counts = params.dispatcher.getQueuedCounts();
      delivery.applyRoutedCounts(counts);
      params.recordProcessed("completed", { reason: "acp_empty_prompt" });
      params.markIdle("message_completed");
      return { queuedFinal: false, counts };
    }

    if (
      shouldRecordInboundChannelParticipation({
        sessionKey,
        senderIsOwner: authorization.senderIsOwner,
        ownerAuthoritySource: authorization.ownerAuthoritySource,
        channel: resolveInboundParticipationChannel(params.ctx),
        surface: params.ctx.Surface,
        provenanceKind: params.ctx.InputProvenance?.kind,
        isSentry: params.isHeartbeat,
        trustedRunAuthority: params.ctx.TrustedRunAuthority,
        senderIsApp: appMessageIsOutside(params.ctx),
        senderIsSoftware: params.ctx.SenderIsSoftware,
      })
    ) {
      void recordOperatorParticipation({
        sessionKey,
        agentId: resolveAgentIdFromSessionKey(sessionKey),
      }).catch((error: unknown) => {
        logVerbose(
          `operator participation index failed for ${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }

    // The harness is working: the operator's message joins its running turn rather than cutting it, when its
    // harness offers that (`acp/harness-steer.ts`). Its row is written by that turn, with the page's client id, so the
    // page sees it delivered; the turn's reply answers it. Anything else sends it as before: cancel and send. While the
    // turn is still being set up there is nothing to join: the message takes its place on the session's queue, and joins
    // that turn first once it takes messages (`AcpRunTurnInput.joinRunningTurn`).
    const steer: HarnessSteerInput = {
      cfg: params.cfg,
      sessionKey,
      text: promptText,
      ...(params.ctx.ClientMessageId ? { clientMessageId: params.ctx.ClientMessageId } : {}),
      ...(params.ctx.InputProvenance ? { inputProvenance: params.ctx.InputProvenance } : {}),
      senderIsOwner: authorization.senderIsOwner,
      ...(authorization.ownerAuthoritySource ? { ownerAuthoritySource: authorization.ownerAuthoritySource } : {}),
      ...(turnMessageChannel ? { messageChannel: turnMessageChannel } : {}),
    };
    const joinedRunningTurn = (): AcpDispatchAttemptResult => {
      params.onTurnWritten?.();
      const counts = params.dispatcher.getQueuedCounts();
      delivery.applyRoutedCounts(counts);
      params.recordProcessed("completed", { reason: "acp_steered" });
      params.markIdle("message_completed");
      return { queuedFinal: false, counts };
    };
    const turnTakesMessages = acpManager.hasRunningTurn(sessionKey) && !acpManager.isSettingUpTurn(sessionKey);
    if (attachments.length === 0 && turnTakesMessages && (await steerIntoHarnessTurn(steer)) === "injected") {
      return joinedRunningTurn();
    }
    const joining = { taken: false };
    const joinRunningTurn =
      attachments.length === 0 && !turnTakesMessages
        ? {
            join: async () => (await steerIntoHarnessTurn({ ...steer, waitedForTurn: true })) === "injected",
            onJoined: () => {
              joining.taken = true;
            },
          }
        : undefined;

    try {
      await delivery.startReplyLifecycle();
    } catch (error) {
      logVerbose(
        `dispatch-acp: start reply lifecycle failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    secretValues = await harnessSecretValues(sessionKey);
    // The turn is written as the `agent` RPC writes one, by the one writer: its message, its steps with what each was
    // called with and reported, and its reply, all masked (`commands/acp-turn-writer.ts`). Before, this route kept only
    // the reply's text, which `chat.send` wrote, and a channel's turn nothing at all.
    const transcript = openDispatchTranscript({
      cfg: params.cfg,
      sessionKey,
      runId: params.runId ?? `acp-dispatch:${generateSecureUuid()}`,
      userText: promptText,
      // The page's id for the message, so the page sees it written and stops showing it as delivering.
      ...(params.ctx.ClientMessageId ? { clientMessageId: params.ctx.ClientMessageId } : {}),
      ...(params.ctx.InputProvenance ? { inputProvenance: params.ctx.InputProvenance } : {}),
      turnModel: async () => {
        const now = acpManager.resolveSession({ cfg: params.cfg, sessionKey });
        return await harnessTurnModel({
          cfg: params.cfg,
          sessionKey,
          meta: now.kind === "ready" ? now.meta : undefined,
        });
      },
    });
    // A harness's own slash command goes as typed; what waits in a share stays for the next message.
    const shareTakeIn =
      personsOwnChat && !promptText.startsWith("/") ? shareFilesHooks().readHarnessTakeIn(sessionKey) : null;
    const transcriptWritten = () => {
      if (transcript && (transcript.wroteUserTurn || transcript.hasOutput())) {
        params.onTurnWritten?.();
      }
    };
    // A lock passed on while the harness could not be reached is said after the message, in the prompt only.
    const lockNote = readHarnessLockNote(sessionKey, !promptText.startsWith("/"));
    try {
      await acpManager.runTurn(
        withHarnessTurnOrigin(
          {
            cfg: params.cfg,
            sessionKey,
            text: lockNote.withNote(shareTakeIn?.note ? `${promptText}\n\n${shareTakeIn.note}`.trim() : promptText),
            onPromptSending: async () => {
              await lockNote.sent();
              await shareTakeIn?.sent();
            },
            attachments: attachments.length > 0 ? attachments : undefined,
            mode: "prompt",
            requestId: resolveAcpRequestId(params.ctx),
            ...(params.abortSignal ? { signal: params.abortSignal } : {}),
            ...(joinRunningTurn ? { joinRunningTurn } : {}),
            onEvent: async (event) => {
              transcript?.onEvent(event);
              for (const shown of scrubbed.onEvent(event)) {
                await projector.onEvent(shown);
              }
            },
            ...(transcript
              ? {
                  onTurnStart: () => transcript.start(),
                  onTurnSettled: ({ failed, cancelled }: { failed: boolean; cancelled: boolean }) =>
                    transcript.settle({ interrupted: failed || cancelled, failed }),
                  onSteered: (row: Record<string, unknown>) => transcript.writeSteered(row),
                }
              : {}),
          },
          turnOrigin,
          { personsOwnChat, useContext },
        ),
      );
    } catch (runErr) {
      runTurnFailed = true;
      throw runErr;
    } finally {
      transcriptWritten();
    }
    if (joining.taken) {
      return joinedRunningTurn();
    }

    await releaseHeld();
    await projector.flush(true);
    const ttsMode = resolveTtsConfig(params.cfg).mode ?? "final";
    const accumulatedBlockText = delivery.getAccumulatedBlockText();
    if (ttsMode === "final" && delivery.getBlockCount() > 0 && accumulatedBlockText.trim()) {
      try {
        const ttsSyntheticReply = await maybeApplyTtsToPayload({
          payload: { text: accumulatedBlockText },
          cfg: params.cfg,
          channel: params.ttsChannel,
          kind: "final",
          inboundAudio: params.inboundAudio,
          ttsAuto: params.sessionTtsAuto,
          ...(params.ttsSession ? { session: params.ttsSession } : {}),
          turnContext: delivery.turnContext(),
        });
        if (ttsSyntheticReply.mediaUrl || ttsSyntheticReply.ttsNotice) {
          // The audio, and the line about how it was spoken when there is one (a later provider, or an own voice that could not).
          const delivered = await delivery.deliver("final", {
            ...(ttsSyntheticReply.mediaUrl
              ? { mediaUrl: ttsSyntheticReply.mediaUrl, audioAsVoice: ttsSyntheticReply.audioAsVoice }
              : {}),
            ...(ttsSyntheticReply.ttsNotice ? { text: ttsSyntheticReply.ttsNotice } : {}),
          });
          queuedFinal = queuedFinal || delivered;
        }
      } catch (err) {
        logVerbose(
          `dispatch-acp: accumulated ACP block TTS failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (shouldEmitResolvedIdentityNotice) {
      const currentMeta = readAcpSessionEntry({
        cfg: params.cfg,
        sessionKey,
      })?.acp;
      const identityAfterTurn = resolveSessionIdentityFromMeta(currentMeta);
      if (!isSessionIdentityPending(identityAfterTurn)) {
        const resolvedDetails = resolveAcpThreadSessionDetailLines({
          sessionKey,
          meta: currentMeta,
        });
        if (resolvedDetails.length > 0) {
          const delivered = await delivery.deliver("final", {
            text: prefixSystemMessage(["Session ids resolved.", ...resolvedDetails].join("\n")),
          });
          queuedFinal = queuedFinal || delivered;
        }
      }
    }

    const counts = params.dispatcher.getQueuedCounts();
    delivery.applyRoutedCounts(counts);
    const acpStats = acpManager.getObservabilitySnapshot(params.cfg);
    logVerbose(
      `acp-dispatch: session=${sessionKey} outcome=ok latencyMs=${Date.now() - acpDispatchStartedAt} queueDepth=${acpStats.turns.queueDepth} activeRuntimes=${acpStats.runtimeCache.activeSessions}`,
    );
    params.recordProcessed("completed", { reason: "acp_dispatch" });
    params.markIdle("message_completed");
    return { queuedFinal, counts };
  } catch (err) {
    await releaseHeld();
    await projector.flush(true);
    const acpError = toAcpRuntimeError({
      error: err,
      fallbackCode: "ACP_TURN_FAILED",
      fallbackMessage: "ACP turn failed before completion.",
    });
    const reason = formatAcpRuntimeErrorText(acpError);
    if (contact) {
      recordContactFailure({ sessionKey, runId: params.runId ?? generateSecureUuid(), error: err, message: reason });
    }
    const limitText =
      runTurnFailed && isPersonsOwnDirectChat
        ? turnLimitText({ error: acpError, cfg: params.cfg, sessionKey, since: acpDispatchStartedAt })
        : undefined;
    const deliveredError =
      runTurnFailed && !isPersonsOwnDashboardChat ? generalChannelAcpError(acpError, limitText) : acpError;
    // A refusal Arc understands says all a person needs, so their own dashboard chat gets it without the code.
    const plainRefusal = !contact && isPersonsOwnDashboardChat && acpError.knownRefusal === true;
    const delivered = await delivery.deliver("final", {
      text: contact
        ? CONTACT_FAILURE_TEXT
        : plainRefusal
          ? acpError.message
          : formatAcpRuntimeErrorText(deliveredError),
      isError: true,
      ...(plainRefusal ? { isHarnessRefusal: true as const } : {}),
    });
    queuedFinal = queuedFinal || delivered;
    const counts = params.dispatcher.getQueuedCounts();
    delivery.applyRoutedCounts(counts);
    const acpStats = acpManager.getObservabilitySnapshot(params.cfg);
    logVerbose(
      `acp-dispatch: session=${sessionKey} outcome=error code=${acpError.code} latencyMs=${Date.now() - acpDispatchStartedAt} queueDepth=${acpStats.turns.queueDepth} activeRuntimes=${acpStats.runtimeCache.activeSessions}`,
    );
    params.recordProcessed("completed", {
      reason: `acp_error:${acpError.code.toLowerCase()}`,
    });
    params.markIdle("message_completed");
    return { queuedFinal, counts };
  }
}
