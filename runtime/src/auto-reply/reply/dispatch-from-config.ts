import { resolveSendableOutboundReplyParts } from "player-one/plugin-sdk/reply-payload";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { sessionRowPoolInput } from "../../agents/routing/session-pool-rule.js";
import { appMessageIsOutside } from "../../apps/permissions/index.js";
import { resolveConversationBindingRecord, touchConversationBindingRecord } from "../../bindings/records.js";
import { stampInboundSessionProject } from "../../channels/inbound-session-project.js";
import { logInboundUnclaimedDrop, resolveInboundUnclaimedPolicy } from "../../channels/inbound-unclaimed.js";
import { shouldSuppressLocalExecApprovalPrompt } from "../../channels/plugins/exec-approval-local.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { parseSessionThreadInfo } from "../../config/sessions/delivery-info.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { logVerbose } from "../../globals.js";
import { fireAndForgetHook } from "../../hooks/fire-and-forget.js";
import { createInternalHookEvent, triggerInternalHook } from "../../hooks/internal-hooks.js";
import {
  deriveInboundMessageHookContext,
  toPluginInboundClaimContext,
  toPluginInboundClaimEvent,
  toInternalMessageReceivedContext,
  toPluginMessageContext,
  toPluginMessageReceivedEvent,
} from "../../hooks/message-hook-mappers.js";
import { isDiagnosticsEnabled } from "../../infra/diagnostic-events.js";
import { channelShowsProgressNotes, withoutProgressNotes } from "../../infra/outbound/progress-notes.js";
import { notePersonActivity } from "../../infra/person-activity.js";
import { generateSecureUuid } from "../../infra/secure-random.js";
import { logMessageProcessed, logMessageQueued, logSessionStateChange } from "../../logging/diagnostic.js";
import {
  buildPluginBindingDeclinedText,
  buildPluginBindingErrorText,
  buildPluginBindingUnavailableText,
  hasShownPluginBindingFallbackNotice,
  isPluginOwnedSessionBindingRecord,
  markPluginBindingFallbackNoticeShown,
  toPluginConversationBinding,
} from "../../plugins/conversation-binding.js";
import { coreOwnsPluginId } from "../../plugins/core-registrations.js";
import { getGlobalHookRunner, getGlobalPluginRegistry } from "../../plugins/hook-runner-global.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import { type DamagedChat, readDamagedChat } from "../../sessions/damaged-chat.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { type TurnUseContext, UNKNOWN_TURN_USE_CONTEXT } from "../../sessions/turn-use-context.js";
import { normalizeTtsAutoMode, resolveConfiguredTtsMode } from "../../tts/tts-config.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { isNonUserReplyTurn } from "../command-auth.js";
import type { FinalizedMsgContext } from "../templating.js";
import type { BlockReplyContext, GetReplyOptions, ReplyPayload } from "../types.js";
import { CONTACT_FAILURE_TEXT, recordContactFailure } from "./failure-reply.js";
import { shouldSkipDuplicateInbound } from "./inbound-dedupe.js";
import { inboundReaderIsContact } from "./inbound-turn-use.js";
import type { ReplyDispatcher, ReplyDispatchKind } from "./reply-dispatcher.js";
import { resolveRunTypingPolicy } from "./typing-policy.js";

let routeReplyRuntimePromise: Promise<typeof import("./route-reply.runtime.js")> | null = null;
let getReplyFromConfigRuntimePromise: Promise<typeof import("./get-reply-from-config.runtime.js")> | null = null;
let abortRuntimePromise: Promise<typeof import("./abort.runtime.js")> | null = null;
let dispatchAcpRuntimePromise: Promise<typeof import("./dispatch-acp.runtime.js")> | null = null;
let ttsRuntimePromise: Promise<typeof import("../../tts/tts.runtime.js")> | null = null;

function loadRouteReplyRuntime() {
  routeReplyRuntimePromise ??= import("./route-reply.runtime.js");
  return routeReplyRuntimePromise;
}

function loadGetReplyFromConfigRuntime() {
  getReplyFromConfigRuntimePromise ??= import("./get-reply-from-config.runtime.js");
  return getReplyFromConfigRuntimePromise;
}

function loadAbortRuntime() {
  abortRuntimePromise ??= import("./abort.runtime.js");
  return abortRuntimePromise;
}

function loadDispatchAcpRuntime() {
  dispatchAcpRuntimePromise ??= import("./dispatch-acp.runtime.js");
  return dispatchAcpRuntimePromise;
}

function loadTtsRuntime() {
  ttsRuntimePromise ??= import("../../tts/tts.runtime.js");
  return ttsRuntimePromise;
}

const AUDIO_PLACEHOLDER_RE = /^<media:audio>(\s*\([^)]*\))?$/i;
const AUDIO_HEADER_RE = /^\[Audio\b/i;
const normalizeMediaType = (value: string): string => value.split(";")[0]?.trim().toLowerCase();

const isInboundAudioContext = (ctx: FinalizedMsgContext): boolean => {
  const rawTypes = [
    typeof ctx.MediaType === "string" ? ctx.MediaType : undefined,
    ...(Array.isArray(ctx.MediaTypes) ? ctx.MediaTypes : []),
  ].filter(Boolean) as string[];
  const types = rawTypes.map((type) => normalizeMediaType(type));
  if (types.some((type) => type === "audio" || type.startsWith("audio/"))) {
    return true;
  }

  const body =
    typeof ctx.BodyForCommands === "string"
      ? ctx.BodyForCommands
      : typeof ctx.CommandBody === "string"
        ? ctx.CommandBody
        : typeof ctx.RawBody === "string"
          ? ctx.RawBody
          : typeof ctx.Body === "string"
            ? ctx.Body
            : "";
  const trimmed = body.trim();
  if (!trimmed) {
    return false;
  }
  if (AUDIO_PLACEHOLDER_RE.test(trimmed)) {
    return true;
  }
  return AUDIO_HEADER_RE.test(trimmed);
};

const resolveSessionStoreLookup = (
  ctx: FinalizedMsgContext,
  cfg: PlayerOneConfig,
): {
  sessionKey?: string;
  entry?: SessionEntry;
  damaged?: DamagedChat;
} => {
  const targetSessionKey = ctx.CommandSource === "native" ? ctx.CommandTargetSessionKey?.trim() : undefined;
  const sessionKey = (targetSessionKey ?? ctx.SessionKey)?.trim();
  if (!sessionKey) {
    return {};
  }
  const agentId = resolveSessionAgentId({ sessionKey, config: cfg });
  const storePath = resolveStorePath(cfg.session?.store, { agentId });
  try {
    const entry = SessionStore.get(storePath, sessionKey);
    const damaged = entry ? undefined : readDamagedChat(storePath, sessionKey, { mainKey: cfg.session?.mainKey });
    return { sessionKey, entry, ...(damaged ? { damaged } : {}) };
  } catch {
    return {
      sessionKey,
    };
  }
};

/**
 * A message someone wrote on one of this install's external messaging channels (Telegram, Slack, WhatsApp, Discord...),
 * strangers included: a person using the install (`infra/person-activity.ts`). The channel is the one the turn is on,
 * provider first as the reply routing reads it (a relayed flow's surface may carry its origin). Not a turn any door
 * stamped with its provenance (the web chat, a queued or internal dispatch, another session), not an outside Arc app's
 * (`appMessageIsOutside`) or a software caller's, and not email, whose inbox takes as much automatic mail as mail a
 * person wrote.
 */
export function isPersonChannelMessage(
  ctx: Pick<FinalizedMsgContext, "InputProvenance" | "SenderIsApp" | "SenderIsSoftware" | "Provider" | "Surface">,
): boolean {
  if (ctx.InputProvenance !== undefined || appMessageIsOutside(ctx) || ctx.SenderIsSoftware === true) {
    return false;
  }
  const channel = normalizeMessageChannel(ctx.Provider) ?? normalizeMessageChannel(ctx.Surface);
  return channel !== undefined && channel !== "email" && isDeliverableMessageChannel(channel);
}

export type DispatchFromConfigResult = {
  queuedFinal: boolean;
  counts: Record<ReplyDispatchKind, number>;
};

export async function dispatchReplyFromConfig(params: {
  ctx: FinalizedMsgContext;
  cfg: PlayerOneConfig;
  dispatcher: ReplyDispatcher;
  replyOptions?: Omit<GetReplyOptions, "onToolResult" | "onBlockReply">;
  replyResolver?: typeof import("./get-reply-from-config.runtime.js").getReplyFromConfig;
}): Promise<DispatchFromConfigResult> {
  const { ctx, cfg, dispatcher } = params;
  const diagnosticsEnabled = isDiagnosticsEnabled(cfg);
  const channel = (ctx.Surface ?? ctx.Provider ?? "unknown").toLowerCase();
  const chatId = ctx.To ?? ctx.From;
  const messageId = ctx.MessageSid ?? ctx.MessageSidFirst ?? ctx.MessageSidLast;
  const sessionKey = ctx.SessionKey;
  const startTime = diagnosticsEnabled ? Date.now() : 0;
  const canTrackSession = diagnosticsEnabled && Boolean(sessionKey);

  const recordProcessed = (
    outcome: "completed" | "skipped" | "error",
    opts?: {
      reason?: string;
      error?: string;
    },
  ) => {
    if (!diagnosticsEnabled) {
      return;
    }
    logMessageProcessed({
      channel,
      chatId,
      messageId,
      sessionKey,
      durationMs: Date.now() - startTime,
      outcome,
      reason: opts?.reason,
      error: opts?.error,
    });
  };

  const markProcessing = () => {
    if (!canTrackSession || !sessionKey) {
      return;
    }
    logMessageQueued({ sessionKey, channel, source: "dispatch" });
    logSessionStateChange({
      sessionKey,
      state: "processing",
      reason: "message_start",
    });
  };

  const markIdle = (reason: string) => {
    if (!canTrackSession || !sessionKey) {
      return;
    }
    logSessionStateChange({
      sessionKey,
      state: "idle",
      reason,
    });
  };

  if (shouldSkipDuplicateInbound(ctx)) {
    recordProcessed("skipped", { reason: "duplicate" });
    return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
  }
  if (isPersonChannelMessage(ctx)) {
    notePersonActivity();
  }

  const sessionStoreEntry = resolveSessionStoreLookup(ctx, cfg);
  const acpDispatchSessionKey = sessionStoreEntry.sessionKey ?? sessionKey;
  // Restore route thread context only from the active turn or the thread-scoped session key.
  // Do not read thread ids from the normalised session store here: `origin.threadId` can be
  // folded back into lastThreadId/deliveryContext during store normalisation and resurrect a
  // stale route after thread delivery was intentionally cleared.
  const routeThreadId = ctx.MessageThreadId ?? parseSessionThreadInfo(acpDispatchSessionKey).threadId;
  const inboundAudio = isInboundAudioContext(ctx);
  const sessionTtsAuto = normalizeTtsAutoMode(sessionStoreEntry.entry?.ttsAuto);
  // The chat a spoken reply answers: a long reply's summary runs on its account.
  const ttsSessionEntry = sessionStoreEntry.entry;
  const ttsSessionKey = sessionStoreEntry.sessionKey ?? sessionKey;
  const ttsProjectId = ttsSessionKey ? readSessionProjectId(ttsSessionKey) : undefined;
  const ttsSession = {
    agentId: resolveSessionAgentId({ sessionKey: ttsSessionKey, config: cfg }),
    // With no project read above, the summary reads it again by this key and stops when it cannot be read.
    ...(ttsSessionKey ? { sessionKey: ttsSessionKey } : {}),
    ...(ttsProjectId ? { projectId: ttsProjectId } : {}),
    ...(ttsSessionEntry?.modelProvider ? { modelProvider: ttsSessionEntry.modelProvider } : {}),
    ...(ttsSessionEntry?.model ? { model: ttsSessionEntry.model } : {}),
    ...(ttsSessionEntry?.authProfileOverride ? { authProfileOverride: ttsSessionEntry.authProfileOverride } : {}),
    // Read from the whole row, before the turn: an inherited pool is confirmed through the chat that started this one,
    // and the summary has to know when that chat could not be read.
    ...(ttsSessionEntry?.poolId ? { sessionPool: sessionRowPoolInput(ttsSessionEntry) } : {}),
  };
  const hookRunner = getGlobalHookRunner();

  // Extract message context for hooks (plugin and internal)
  const timestamp = typeof ctx.Timestamp === "number" && Number.isFinite(ctx.Timestamp) ? ctx.Timestamp : undefined;
  const messageIdForHook = ctx.MessageSidFull ?? ctx.MessageSid ?? ctx.MessageSidFirst ?? ctx.MessageSidLast;
  const hookContext = deriveInboundMessageHookContext(ctx, { messageId: messageIdForHook });
  const { isGroup, groupId } = hookContext;
  const inboundClaimContext = {
    ...toPluginInboundClaimContext(hookContext),
    ...(sessionKey ? { sessionKey } : {}),
  };
  const inboundClaimEvent = toPluginInboundClaimEvent(hookContext, {
    commandAuthorized: typeof ctx.CommandAuthorized === "boolean" ? ctx.CommandAuthorized : undefined,
    wasMentioned: typeof ctx.WasMentioned === "boolean" ? ctx.WasMentioned : undefined,
    senderIdentityUnverified: ctx.SenderIdentityUnverified === true,
  });

  // Check if we should route replies to originating channel instead of dispatcher.
  // Only route when the originating channel is DIFFERENT from the current surface.
  // This handles cross-provider routing (e.g., message from Telegram being processed
  // by a shared session that's currently on Slack) while preserving normal dispatcher
  // flow when the provider handles its own messages.
  //
  // Debug: `pnpm test src/auto-reply/reply/dispatch-from-config.test.ts`
  const originatingChannel = normalizeMessageChannel(ctx.OriginatingChannel);
  const originatingTo = ctx.OriginatingTo;
  const providerChannel = normalizeMessageChannel(ctx.Provider);
  const surfaceChannel = normalizeMessageChannel(ctx.Surface);
  // Prefer provider channel because surface may carry origin metadata in relayed flows.
  const currentSurface = providerChannel ?? surfaceChannel;
  const isInternalWebchatTurn =
    currentSurface === INTERNAL_MESSAGE_CHANNEL &&
    (surfaceChannel === INTERNAL_MESSAGE_CHANNEL || !surfaceChannel) &&
    ctx.ExplicitDeliverRoute !== true;
  const routeReplyRuntime = await loadRouteReplyRuntime();
  const shouldRouteToOriginating = Boolean(
    !isInternalWebchatTurn &&
    routeReplyRuntime.isRoutableChannel(originatingChannel) &&
    originatingTo &&
    originatingChannel !== currentSurface,
  );
  const shouldSuppressTyping = shouldRouteToOriginating || originatingChannel === INTERNAL_MESSAGE_CHANNEL;
  const replyChannel = shouldRouteToOriginating ? originatingChannel : currentSurface;
  const ttsChannel = replyChannel;
  // Progress notes are the web chat's. Anywhere else this turn's replies, and
  // the drafts streamed before them, leave without them: stripped here, before
  // TTS could speak one or a preview flash one (infra/outbound/progress-notes.ts).
  const keepProgressNotes = channelShowsProgressNotes(replyChannel);
  const forReplyChannel = (payload: ReplyPayload, opts?: { arriving?: boolean }): ReplyPayload | null =>
    keepProgressNotes ? payload : withoutProgressNotes(payload, opts);

  /**
   * Helper to send a payload via route-reply (async).
   * Only used when actually routing to a different provider.
   * Note: Only called when shouldRouteToOriginating is true, so
   * originatingChannel and originatingTo are guaranteed to be defined.
   */
  const sendPayloadAsync = async (payload: ReplyPayload, abortSignal?: AbortSignal, mirror = false): Promise<void> => {
    // TypeScript doesn't narrow these from the shouldRouteToOriginating check,
    // but they're guaranteed non-null when this function is called.
    if (!originatingChannel || !originatingTo) {
      return;
    }
    if (abortSignal?.aborted) {
      return;
    }
    const result = await routeReplyRuntime.routeReply({
      payload,
      channel: originatingChannel,
      to: originatingTo,
      sessionKey: ctx.SessionKey,
      accountId: ctx.AccountId,
      threadId: routeThreadId,
      cfg,
      abortSignal,
      mirror,
      isGroup,
      groupId,
    });
    if (!result.ok) {
      logVerbose(`dispatch-from-config: route-reply failed: ${result.error ?? "unknown error"}`);
    }
  };

  const sendBindingNotice = async (payload: ReplyPayload, mode: "additive" | "terminal"): Promise<boolean> => {
    if (shouldRouteToOriginating && originatingChannel && originatingTo) {
      const result = await routeReplyRuntime.routeReply({
        payload,
        channel: originatingChannel,
        to: originatingTo,
        sessionKey: ctx.SessionKey,
        accountId: ctx.AccountId,
        threadId: routeThreadId,
        cfg,
        mirror: true,
        isGroup,
        groupId,
      });
      if (!result.ok) {
        logVerbose(
          `dispatch-from-config: route-reply (plugin binding notice) failed: ${result.error ?? "unknown error"}`,
        );
      }
      return result.ok;
    }
    return mode === "additive" ? dispatcher.sendToolResult(payload) : dispatcher.sendFinalReply(payload);
  };

  const pluginOwnedBindingRecord =
    inboundClaimContext.conversationId && inboundClaimContext.channelId
      ? resolveConversationBindingRecord({
          channel: inboundClaimContext.channelId,
          accountId: inboundClaimContext.accountId ?? "default",
          conversationId: inboundClaimContext.conversationId,
          parentConversationId: inboundClaimContext.parentConversationId,
        })
      : null;
  const pluginOwnedBinding = isPluginOwnedSessionBindingRecord(pluginOwnedBindingRecord)
    ? toPluginConversationBinding(pluginOwnedBindingRecord)
    : null;

  let pluginFallbackReason: "plugin-bound-fallback-missing-plugin" | "plugin-bound-fallback-no-handler" | undefined;

  // Unbound conversations still need a synchronous observation point before
  // normal agent dispatch. Operator-request hooks use this to record an
  // answer, then return handled:false so the message remains ordinary chat.
  // A hook may claim only when it genuinely owns the conversation (for
  // example, an active flow lock).
  // The observer fan-out: the `message_received` plugin hook (which the flow
  // trigger dispatcher listens on) and the internal message hook. Normally it
  // runs once, below, on the way to agent dispatch. A claiming hook that asks
  // for `notifyObservers` runs it too, because the flow claiming the message
  // is started by that very hook; without it a claim would silence its own
  // flow. Fire-and-forget on both paths, and never more than once.
  let firedInboundObservers = false;
  const fireInboundObservers = (): void => {
    if (firedInboundObservers) {
      return;
    }
    firedInboundObservers = true;
    if (hookRunner?.hasHooks("message_received")) {
      fireAndForgetHook(
        hookRunner.runMessageReceived(toPluginMessageReceivedEvent(hookContext), toPluginMessageContext(hookContext)),
        "dispatch-from-config: message_received plugin hook failed",
      );
    }
    // Bridge to internal hooks (HOOK.md discovery system) - refs #8807
    if (sessionKey) {
      fireAndForgetHook(
        triggerInternalHook(
          createInternalHookEvent("message", "received", sessionKey, {
            ...toInternalMessageReceivedContext(hookContext),
            timestamp,
          }),
        ),
        "dispatch-from-config: message_received internal hook failed",
      );
    }
  };

  if (!pluginOwnedBinding && hookRunner?.hasHooks("inbound_claim")) {
    const claim = await hookRunner.runInboundClaim(inboundClaimEvent, inboundClaimContext);
    if (claim?.handled) {
      if (claim.notifyObservers) {
        fireInboundObservers();
      }
      markIdle("plugin_inbound_claim");
      recordProcessed("completed", { reason: "plugin-inbound-claimed" });
      return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
    }
  }

  if (pluginOwnedBinding) {
    touchConversationBindingRecord(pluginOwnedBinding.bindingId);
    logVerbose(
      `plugin-bound inbound routed to ${pluginOwnedBinding.pluginId} conversation=${pluginOwnedBinding.conversationId}`,
    );
    const targetedClaimOutcome = hookRunner?.runInboundClaimForPluginOutcome
      ? await hookRunner.runInboundClaimForPluginOutcome(
          pluginOwnedBinding.pluginId,
          inboundClaimEvent,
          inboundClaimContext,
        )
      : (() => {
          // Core-owned ids (the registrar's own, or one it succeeded at the
          // flip) are never "missing": the binding's owner is the runtime.
          const pluginLoaded =
            coreOwnsPluginId(pluginOwnedBinding.pluginId) ||
            (getGlobalPluginRegistry()?.plugins.some(
              (plugin) => plugin.id === pluginOwnedBinding.pluginId && plugin.status === "loaded",
            ) ??
              false);
          return pluginLoaded ? ({ status: "no_handler" } as const) : ({ status: "missing_plugin" } as const);
        })();

    const pluginBindingContact = inboundReaderIsContact({ ctx, cfg, sessionKey: ctx.SessionKey, sessionCtx: ctx });
    switch (targetedClaimOutcome.status) {
      case "handled": {
        markIdle("plugin_binding_dispatch");
        recordProcessed("completed", { reason: "plugin-bound-handled" });
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      }
      case "missing_plugin":
      case "no_handler": {
        pluginFallbackReason =
          targetedClaimOutcome.status === "missing_plugin"
            ? "plugin-bound-fallback-missing-plugin"
            : "plugin-bound-fallback-no-handler";
        if (!pluginBindingContact && !hasShownPluginBindingFallbackNotice(pluginOwnedBinding.bindingId)) {
          const didSendNotice = await sendBindingNotice(
            { text: buildPluginBindingUnavailableText(pluginOwnedBinding) },
            "additive",
          );
          if (didSendNotice) {
            markPluginBindingFallbackNoticeShown(pluginOwnedBinding.bindingId);
          }
        }
        break;
      }
      case "declined": {
        const declinedText = buildPluginBindingDeclinedText(pluginOwnedBinding);
        if (pluginBindingContact) {
          recordContactFailure({
            sessionKey: ctx.SessionKey,
            runId: generateSecureUuid(),
            error: undefined,
            message: declinedText,
          });
          await sendBindingNotice({ text: CONTACT_FAILURE_TEXT }, "terminal");
        } else {
          await sendBindingNotice({ text: declinedText }, "terminal");
        }
        markIdle("plugin_binding_declined");
        recordProcessed("completed", { reason: "plugin-bound-declined" });
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      }
      case "error": {
        logVerbose(
          `plugin-bound inbound claim failed for ${pluginOwnedBinding.pluginId}: ${targetedClaimOutcome.error}`,
        );
        const errorText = buildPluginBindingErrorText(pluginOwnedBinding);
        if (pluginBindingContact) {
          recordContactFailure({
            sessionKey: ctx.SessionKey,
            runId: generateSecureUuid(),
            error: undefined,
            message: `${errorText} (${targetedClaimOutcome.error})`,
          });
          await sendBindingNotice({ text: CONTACT_FAILURE_TEXT }, "terminal");
        } else {
          await sendBindingNotice({ text: errorText }, "terminal");
        }
        markIdle("plugin_binding_error");
        recordProcessed("completed", { reason: "plugin-bound-error" });
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      }
    }
  }

  fireInboundObservers();

  // A message nobody claimed goes to the agent, unless the account says it
  // should not. Observers have already been told either way: "none" removes
  // the agent turn and the chat it would create, not the event.
  const unclaimedPolicy = resolveInboundUnclaimedPolicy({
    cfg,
    channel: hookContext.channelId,
    accountId: hookContext.accountId,
  });
  if (unclaimedPolicy === "none") {
    logInboundUnclaimedDrop({
      channel: hookContext.channelId,
      accountId: hookContext.accountId,
      messageId: hookContext.messageId,
    });
    markIdle("inbound_unclaimed_none");
    recordProcessed("skipped", { reason: "unclaimed-none" });
    return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
  }

  // The agent turn is going ahead, so the chat it lands in is filed under the
  // Project its channel binding names before the turn creates it. Not every
  // channel calls `recordInboundSession`, where the same stamp also runs.
  if (!isInternalWebchatTurn) {
    stampInboundSessionProject({ sessionKey: ctx.SessionKey, ctx, cfg });
  }

  markProcessing();

  try {
    const abortRuntime = await loadAbortRuntime();
    const fastAbort = await abortRuntime.tryFastAbortFromMessage({ ctx, cfg });
    if (fastAbort.handled) {
      const payload = {
        text: fastAbort.refusal ?? abortRuntime.formatAbortReplyText(fastAbort.stoppedSubagents),
      } satisfies ReplyPayload;
      let queuedFinal = false;
      let routedFinalCount = 0;
      if (shouldRouteToOriginating && originatingChannel && originatingTo) {
        const result = await routeReplyRuntime.routeReply({
          payload,
          channel: originatingChannel,
          to: originatingTo,
          sessionKey: ctx.SessionKey,
          accountId: ctx.AccountId,
          threadId: routeThreadId,
          cfg,
          mirror: true,
          isGroup,
          groupId,
        });
        queuedFinal = result.ok;
        if (result.ok) {
          routedFinalCount += 1;
        }
        if (!result.ok) {
          logVerbose(`dispatch-from-config: route-reply (abort) failed: ${result.error ?? "unknown error"}`);
        }
      } else {
        queuedFinal = dispatcher.sendFinalReply(payload);
      }
      const counts = dispatcher.getQueuedCounts();
      counts.final += routedFinalCount;
      recordProcessed("completed", { reason: fastAbort.refusal ? "fast_abort_refused" : "fast_abort" });
      markIdle("message_completed");
      return { queuedFinal, counts };
    }

    const dispatchAcpRuntime = await loadDispatchAcpRuntime();
    const bypassAcpForCommand = dispatchAcpRuntime.shouldBypassAcpDispatchForCommand(ctx, cfg);

    const sendPolicy = resolveSendPolicy({
      cfg,
      entry: sessionStoreEntry.entry,
      sessionKey: sessionStoreEntry.sessionKey ?? sessionKey,
      channel: sessionStoreEntry.entry?.channel ?? ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider ?? undefined,
      chatType: sessionStoreEntry.entry?.chatType,
    });
    const finishDenied = () => {
      logVerbose(`Send blocked by policy for session ${sessionStoreEntry.sessionKey ?? sessionKey ?? "unknown"}`);
      const counts = dispatcher.getQueuedCounts();
      recordProcessed("completed", { reason: "send_policy_deny" });
      markIdle("message_completed");
      return { queuedFinal: false, counts };
    };
    if (sendPolicy === "deny" && !bypassAcpForCommand) {
      return finishDenied();
    }
    // Before a harness or a model is asked: Stop has been answered above, and nothing else runs in a damaged chat.
    if (sessionStoreEntry.damaged && sessionStoreEntry.sessionKey) {
      const { damagedChatReply } = await import("./damaged-chat-reply.runtime.js");
      const payload = damagedChatReply({
        chat: sessionStoreEntry.damaged,
        ctx,
        sessionKey: sessionStoreEntry.sessionKey,
        heartbeat: params.replyOptions?.isSentry === true,
      });
      const queuedFinal = params.replyOptions?.isSentry ? false : await sendBindingNotice(payload, "terminal");
      const counts = dispatcher.getQueuedCounts();
      if (queuedFinal && shouldRouteToOriginating) {
        counts.final += 1;
      }
      recordProcessed("completed", { reason: "chat_settings_damaged" });
      markIdle("message_completed");
      return { queuedFinal, counts };
    }

    const shouldSendToolSummaries = ctx.ChatType !== "group" && ctx.CommandSource !== "native";
    const acpDispatchParams = {
      ctx,
      cfg,
      dispatcher,
      sessionKey: acpDispatchSessionKey,
      abortSignal: params.replyOptions?.abortSignal,
      // A heartbeat's turn: nobody asked for it in that moment (unattended, Use in Arc T-1206).
      ...(params.replyOptions?.isSentry ? { isHeartbeat: true } : {}),
      ...(params.replyOptions?.queuedComposerCommand ? { queuedComposerCommand: true } : {}),
      inboundAudio,
      sessionTtsAuto,
      ttsSession,
      ttsChannel,
      shouldRouteToOriginating,
      originatingChannel,
      originatingTo,
      shouldSendToolSummaries,
      bypassForCommand: bypassAcpForCommand,
      onReplyStart: params.replyOptions?.onReplyStart,
      ...(params.replyOptions?.runId ? { runId: params.replyOptions.runId } : {}),
      ...(params.replyOptions?.onAcpTurnWritten ? { onTurnWritten: params.replyOptions.onAcpTurnWritten } : {}),
      recordProcessed,
      markIdle,
    };
    const acpDispatch = await dispatchAcpRuntime.tryDispatchAcpReply(acpDispatchParams);
    if (acpDispatch) {
      return acpDispatch;
    }
    // A chat on a coding harness hands outside messages to the harness alone: a command there is answered only when it
    // needs no model, and anything else goes to the harness below, as a plain message does. So does a message whose text
    // is never read as a command, whoever sent it. The operator's own commands stay Arc's to answer, without a model
    // for a command with a message after it.
    const commandInHarnessChat =
      bypassAcpForCommand && dispatchAcpRuntime.isHarnessChat({ cfg, sessionKey: acpDispatchSessionKey });
    const harnessOnly =
      commandInHarnessChat &&
      (isNonUserReplyTurn(ctx) ||
        ctx.UiResponse !== undefined ||
        dispatchAcpRuntime.isHarnessOnlyTurn({ ctx, cfg, sessionKey: acpDispatchSessionKey }));
    const handOver: { asked: boolean; text?: string } = { asked: false };

    // Track accumulated block text for TTS generation after streaming completes.
    // When block streaming succeeds, there's no final reply, so we need to generate
    // TTS audio separately from the accumulated block content.
    let accumulatedBlockText = "";
    let blockCount = 0;
    const { maybeApplyTtsToPayload } = await loadTtsRuntime();
    // The turn the reply answers, as the run read it; until the run reports it (a command's own reply), the reply is
    // judged an unknown turn (outside), as an unstamped one is (T-1207).
    let replyTurnContext: TurnUseContext | undefined;
    const replyTurn = (): { turnContext: TurnUseContext } => ({
      turnContext: replyTurnContext ?? UNKNOWN_TURN_USE_CONTEXT,
    });

    const resolveToolDeliveryPayload = (payload: ReplyPayload): ReplyPayload | null => {
      if (
        shouldSuppressLocalExecApprovalPrompt({
          channel: normalizeMessageChannel(ctx.Surface ?? ctx.Provider),
          cfg,
          accountId: ctx.AccountId,
          payload,
        })
      ) {
        return null;
      }
      if (shouldSendToolSummaries) {
        return payload;
      }
      const execApproval =
        payload.channelData && typeof payload.channelData === "object" && !Array.isArray(payload.channelData)
          ? payload.channelData.execApproval
          : undefined;
      if (execApproval && typeof execApproval === "object" && !Array.isArray(execApproval)) {
        return payload;
      }
      // Group/native flows intentionally suppress tool summary text, but media-only
      // tool results (for example TTS audio) must still be delivered.
      const hasMedia = resolveSendableOutboundReplyParts(payload).hasMedia;
      if (!hasMedia) {
        return null;
      }
      return { ...payload, text: undefined };
    };
    const typing = resolveRunTypingPolicy({
      requestedPolicy: params.replyOptions?.typingPolicy,
      suppressTyping: params.replyOptions?.suppressTyping === true || shouldSuppressTyping,
      originatingChannel,
      systemEvent: shouldRouteToOriginating,
    });

    const replyResolver = params.replyResolver ?? (await loadGetReplyFromConfigRuntime()).getReplyFromConfig;
    const onPartialReply = params.replyOptions?.onPartialReply;
    const replyResult = await replyResolver(
      // A copy, so the harness is given the message as it came: reading it for commands may change it.
      harnessOnly ? { ...ctx } : ctx,
      {
        ...params.replyOptions,
        ...(harnessOnly
          ? {
              onHandToHarness: () => {
                handOver.asked = true;
              },
            }
          : commandInHarnessChat
            ? {
                onHandSkillToHarness: (text: string) => {
                  handOver.asked = true;
                  handOver.text = text;
                },
              }
            : {}),
        // The turn the run reads (T-1207): every spoken reply below is judged by it, after the run has returned.
        onTurnUseContext: (context: TurnUseContext) => {
          replyTurnContext = context;
          params.replyOptions?.onTurnUseContext?.(context);
        },
        typingPolicy: typing.typingPolicy,
        suppressTyping: typing.suppressTyping,
        onPartialReply: onPartialReply
          ? async (draft: ReplyPayload) => {
              // A draft that is only notes so far has nothing to show yet.
              const visible = forReplyChannel(draft, { arriving: true });
              if (visible) {
                await onPartialReply(visible);
              }
            }
          : undefined,
        onToolResult: (rawPayload: ReplyPayload) => {
          const run = async () => {
            const payload = forReplyChannel(rawPayload);
            if (!payload) {
              return;
            }
            const ttsPayload = await maybeApplyTtsToPayload({
              caller: { sessionKey },
              payload,
              cfg,
              channel: ttsChannel,
              kind: "tool",
              inboundAudio,
              ttsAuto: sessionTtsAuto,
              session: ttsSession,
              ...replyTurn(),
            });
            const deliveryPayload = resolveToolDeliveryPayload(ttsPayload);
            if (!deliveryPayload) {
              return;
            }
            if (shouldRouteToOriginating) {
              await sendPayloadAsync(deliveryPayload, undefined, false);
            } else {
              dispatcher.sendToolResult(deliveryPayload);
            }
          };
          return run();
        },
        onBlockReply: (rawPayload: ReplyPayload, context?: BlockReplyContext) => {
          const run = async () => {
            // Suppress reasoning payloads — channels using this generic dispatch
            // path (WhatsApp, web, etc.) do not have a dedicated reasoning lane.
            // Telegram has its own dispatch path that handles reasoning splitting.
            if (rawPayload.isReasoning === true) {
              return;
            }
            const payload = forReplyChannel(rawPayload);
            if (!payload) {
              return;
            }
            // Accumulate block text for TTS generation after streaming.
            // Exclude compaction status notices — they are informational UI
            // signals and must not be synthesised into the spoken reply.
            if (payload.text && !payload.isCompactionNotice) {
              if (accumulatedBlockText.length > 0) {
                accumulatedBlockText += "\n";
              }
              accumulatedBlockText += payload.text;
              blockCount++;
            }
            const ttsPayload = await maybeApplyTtsToPayload({
              caller: { sessionKey },
              payload,
              cfg,
              channel: ttsChannel,
              kind: "block",
              inboundAudio,
              ttsAuto: sessionTtsAuto,
              session: ttsSession,
              ...replyTurn(),
            });
            if (shouldRouteToOriginating) {
              await sendPayloadAsync(ttsPayload, context?.abortSignal, false);
            } else {
              dispatcher.sendBlockReply(ttsPayload);
            }
          };
          return run();
        },
      },
      cfg,
    );

    if (handOver.asked) {
      if (sendPolicy === "deny") {
        return finishDenied();
      }
      const handedOver = await dispatchAcpRuntime.tryDispatchAcpReply({
        ...acpDispatchParams,
        // Both bodies: a file sent with the message is added to `Body`, which the prompt is then read from.
        ...(handOver.text === undefined ? {} : { ctx: { ...ctx, Body: handOver.text, BodyForAgent: handOver.text } }),
        bypassForCommand: false,
      });
      if (handedOver) {
        return handedOver;
      }
    }

    const replies = replyResult ? (Array.isArray(replyResult) ? replyResult : [replyResult]) : [];

    let queuedFinal = false;
    let routedFinalCount = 0;
    for (const rawReply of replies) {
      // Suppress reasoning payloads from channel delivery — channels using this
      // generic dispatch path do not have a dedicated reasoning lane.
      if (rawReply.isReasoning === true) {
        continue;
      }
      const reply = forReplyChannel(rawReply);
      if (!reply) {
        continue;
      }
      const ttsReply = await maybeApplyTtsToPayload({
        caller: { sessionKey },
        payload: reply,
        cfg,
        channel: ttsChannel,
        kind: "final",
        inboundAudio,
        ttsAuto: sessionTtsAuto,
        session: ttsSession,
        ...replyTurn(),
      });
      if (shouldRouteToOriginating && originatingChannel && originatingTo) {
        // Route final reply to originating channel.
        const result = await routeReplyRuntime.routeReply({
          payload: ttsReply,
          channel: originatingChannel,
          to: originatingTo,
          sessionKey: ctx.SessionKey,
          accountId: ctx.AccountId,
          threadId: routeThreadId,
          cfg,
          mirror: false,
          isGroup,
          groupId,
        });
        if (!result.ok) {
          logVerbose(`dispatch-from-config: route-reply (final) failed: ${result.error ?? "unknown error"}`);
        }
        queuedFinal = result.ok || queuedFinal;
        if (result.ok) {
          routedFinalCount += 1;
        }
      } else {
        queuedFinal = dispatcher.sendFinalReply(ttsReply) || queuedFinal;
      }
    }

    const ttsMode = resolveConfiguredTtsMode(cfg);
    // Generate TTS-only reply after block streaming completes (when there's no final reply).
    // This handles the case where block streaming succeeds and drops final payloads,
    // but we still want TTS audio to be generated from the accumulated block content.
    if (ttsMode === "final" && replies.length === 0 && blockCount > 0 && accumulatedBlockText.trim()) {
      try {
        const ttsSyntheticReply = await maybeApplyTtsToPayload({
          payload: { text: accumulatedBlockText },
          cfg,
          channel: ttsChannel,
          kind: "final",
          inboundAudio,
          ttsAuto: sessionTtsAuto,
          session: ttsSession,
          ...replyTurn(),
        });
        // Only send if TTS was actually applied (mediaUrl exists), or when it has a line to say about how the reply
        // was spoken (a later provider spoke, or an agent's own voice could not)
        if (ttsSyntheticReply.mediaUrl || ttsSyntheticReply.ttsNotice) {
          // Send the TTS-only payload (just audio, and that line) so it doesn't duplicate the block content
          const ttsOnlyPayload: ReplyPayload = {
            ...(ttsSyntheticReply.mediaUrl
              ? { mediaUrl: ttsSyntheticReply.mediaUrl, audioAsVoice: ttsSyntheticReply.audioAsVoice }
              : {}),
            ...(ttsSyntheticReply.ttsNotice ? { text: ttsSyntheticReply.ttsNotice } : {}),
          };
          if (shouldRouteToOriginating && originatingChannel && originatingTo) {
            const result = await routeReplyRuntime.routeReply({
              payload: ttsOnlyPayload,
              channel: originatingChannel,
              to: originatingTo,
              sessionKey: ctx.SessionKey,
              accountId: ctx.AccountId,
              threadId: routeThreadId,
              cfg,
              mirror: false,
              isGroup,
              groupId,
            });
            queuedFinal = result.ok || queuedFinal;
            if (result.ok) {
              routedFinalCount += 1;
            }
            if (!result.ok) {
              logVerbose(`dispatch-from-config: route-reply (tts-only) failed: ${result.error ?? "unknown error"}`);
            }
          } else {
            const didQueue = dispatcher.sendFinalReply(ttsOnlyPayload);
            queuedFinal = didQueue || queuedFinal;
          }
        }
      } catch (err) {
        logVerbose(
          `dispatch-from-config: accumulated block TTS failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const counts = dispatcher.getQueuedCounts();
    counts.final += routedFinalCount;
    recordProcessed("completed", pluginFallbackReason ? { reason: pluginFallbackReason } : undefined);
    markIdle("message_completed");
    return { queuedFinal, counts };
  } catch (err) {
    recordProcessed("error", { error: String(err) });
    markIdle("message_error");
    throw err;
  }
}
