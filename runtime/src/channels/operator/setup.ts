/**
 * Wires the operator-channel module into Easy:
 *   - sync config reader from the resolved state dir's operator.json
 *   - outbound sender via Easy's session-aware channel runtime
 *   - the per-channel return adapters
 *   - inbound_claim hook -- matching replies update the request registry but
 *     remain normal conversation unless an active flow owns the chat
 *   - message_received hook -- the flow-bridge safety net
 *   - timeout sweep on a 60s timer
 *
 * The eleven `operator.*` runtime methods are core handlers
 * (`gateway/server-methods/operator.ts`); registering one here again would be a
 * duplicate-registration diagnostic, so this registrar registers none.
 *
 * Moved from the plugin in plugin-migration chunk 16
 * (`src/setup-operator-channel.ts`), the LAST of that chunk's sixteen files and
 * the one that waited on chunk 17: the flow bridge below needed
 * `emitProviderEvent`, which took the plugin api handle until 17's registration
 * inversion dropped that parameter and made `flowProviderRuntime` runtime code.
 * The body is the plugin's. It still takes the plugin api handle as its only
 * argument, and `plugin/index.ts` still calls it through the
 * `easy/plugin-sdk/easy-operator-channel` seam, because installing hooks is
 * `api.on` and the runtime has no core-side typed-hook registration -- chunk 22
 * owns that design and deletes the call.
 */

import { emitProviderEvent } from "../../flowdown/runtime/provider-events.js";
import { answerExecApprovalChoice } from "../../infra/exec-approval-chat.js";
import type { EasyPluginApi } from "../../plugins/types.js";
import { isConversationLocked } from "../flow-conversation-locks.js";
import { sendRuntimeChannelMessage } from "../runtime-channel-send.js";
import { createConversationReplyAdapter } from "./adapters/conversation.js";
import { inAppAdapter } from "./adapters/in-app.js";
import { createTelegramAdapter } from "./adapters/telegram.js";
import { parseOperatorChoiceValue, resolveOperatorChoiceAnswer } from "./choices.js";
import {
  getOperatorChannelAdapter as opGetAdapter,
  getOperatorRequest as opGetRequest,
  isConfiguredOperatorChannelTarget as opIsConfiguredTarget,
  normaliseChannelTargets as opNormaliseChannelTargets,
  registerOperatorChannelAdapter as opRegisterAdapter,
  respondToOperatorRequest as opRespondToRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline as opTimeoutPastDeadline,
  type OperatorConfig,
} from "./registry.js";
import { markOperatorReplyRouted, relayOperatorReplyToChat } from "./request-entries.js";
import { readOperatorChannelConfig } from "./store.js";

export function setupOperatorChannel(api: EasyPluginApi): void {
  // -- sync config reader -------------------------------------------------
  setOperatorConfigReader((): OperatorConfig => {
    const parsed = readOperatorChannelConfig();
    return {
      channels: opNormaliseChannelTargets(parsed.channels),
      routing: (parsed.routing ?? {}) as OperatorConfig["routing"],
    };
  });

  // -- outbound sender --------------------------------------------------
  // Route every configured operator target through Easy's standard
  // registered-channel transport. This keeps operator alerts on the same
  // adapter path as agents, cron delivery, and the message tool.
  setOperatorOutboundSender(async ({ channel, target, text, interactive, request }) => {
    const to =
      target.chat_id ??
      target.user_id ??
      target.address ??
      target.jid ??
      target.phone ??
      target.to ??
      Object.entries(target).find(
        ([k, v]) => k !== "label" && k !== "account" && k !== "accountId" && typeof v === "string",
      )?.[1];
    if (!to) {
      return { ok: false, error: "no_target_field" };
    }

    const accountId = target.account ?? target.accountId ?? undefined;
    const result = await sendRuntimeChannelMessage(api, {
      channel,
      to,
      text,
      ...(interactive ? { interactive } : {}),
      accountId,
      idempotencyKey: `op_${request.id}_${channel}`,
      sessionKeyPrefix: "operator",
    });
    if (!result.ok) {
      return result;
    }
    return {
      ok: true,
      messageId: result.messageId,
      accountId: result.accountId ?? undefined,
      conversationId: result.conversationId,
      ...(result.sessionKey ? { sessionKey: result.sessionKey } : {}),
    };
  });

  // -- per-channel return adapters ----------------------------------------
  // Each adapter owns its platform's reply correlation (native Reply or the
  // sole pending delivered request). Registered before the inbound_claim hook
  // so the router can find them.
  opRegisterAdapter(inAppAdapter);
  api.logger.info(
    `[operator-channel] registering telegram adapter with pluginId='${api.id}' pluginName='${api.name}' pluginRoot='${api.rootDir ?? api.source}'`,
  );
  opRegisterAdapter(
    createTelegramAdapter({
      pluginId: api.id,
      pluginName: api.name,
      pluginRoot: api.rootDir ?? api.source,
      log: {
        info: (msg: string) => api.logger.info(`[operator-channel/telegram] ${msg}`),
        warn: (msg: string) => api.logger.warn(`[operator-channel/telegram] ${msg}`),
      },
    }),
  );

  // -- inbound_claim hook (observer + flow ownership) ---------------------
  // Easy runs this synchronously for every inbound conversation. A
  // matching operator reply updates the waiting request, but deliberately
  // returns handled:false so the channel agent sees and understands it as an
  // ordinary turn. Only an active flow conversation lock claims the message.
  api.on(
    "inbound_claim",
    async (event: any, ctx?: any) => {
      try {
        const channel = typeof event?.channel === "string" ? event.channel : "";
        if (!channel) {
          return { handled: false };
        }
        // The chat this inbound is about to run in: the channel's own
        // conversation, which is where the outbound copy went too.
        const replySessionKey =
          typeof ctx?.sessionKey === "string" && ctx.sessionKey.trim() ? ctx.sessionKey.trim() : undefined;
        const replyMessageId = typeof event.messageId === "string" ? event.messageId : undefined;

        // A pressed Once, Always or No on an exec approval put into the
        // operator's chat (infra/exec-approval-chat.ts): answered as the web
        // card answers, when the operator pressed it, and claimed either way.
        if (
          await answerExecApprovalChoice({
            content: typeof event.content === "string" ? event.content : undefined,
            channel,
            accountId: typeof event.accountId === "string" ? event.accountId : undefined,
            senderId: typeof event.senderId === "string" ? event.senderId : undefined,
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            isGroup: event?.isGroup === true,
          })
        ) {
          return { handled: true };
        }

        // A pressed choice button, on any channel: it arrives as an inbound
        // whose text is the button's value. It answers the question and is
        // claimed, because a button press is not something to say to the
        // conversation's agent.
        const choice = parseOperatorChoiceValue(typeof event.content === "string" ? event.content : undefined);
        if (choice) {
          await answerOperatorChoice({
            api,
            channel,
            choice,
            event,
            replySessionKey,
          });
          return { handled: true };
        }

        const adapter =
          opGetAdapter(channel) ??
          createConversationReplyAdapter({
            channel,
            log: {
              info: (message) => api.logger.info(`[operator-channel/${channel}] ${message}`),
            },
          });
        if (adapter?.enabled()) {
          const result = await adapter.onInbound({
            channel,
            content: typeof event.content === "string" ? event.content : "",
            accountId: typeof event.accountId === "string" ? event.accountId : undefined,
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            senderId: typeof event.senderId === "string" ? event.senderId : undefined,
            messageId: typeof event.messageId === "string" ? event.messageId : undefined,
            replyToMessageId:
              typeof event?.metadata?.replyToMessageId === "string" ? event.metadata.replyToMessageId : undefined,
            isGroup: !!event?.isGroup,
            raw: event,
          });

          if (result.matched && result.kind === "reply") {
            // A native reply to a notice, or to a question already settled:
            // nothing to answer, so the words go to where the message came
            // from, and this conversation is told they went there.
            const request = opGetRequest(result.requestId);
            if (
              request &&
              (await relayOperatorReplyToChat({
                request,
                text: result.answer,
                via: channel,
                replySessionKey,
                replyMessageId,
              }))
            ) {
              markOperatorReplyRouted({ request, replySessionKey, replyMessageId });
              api.logger.info(
                `[operator-channel] passed a reply to request=${request.id} to its chat; continuing normal ${channel} conversation`,
              );
            }
          } else if (result.matched) {
            const outcome = await opRespondToRequest({
              requestId: result.requestId,
              // "2", or a choice's exact text, picks that choice.
              answer: resolveOperatorChoiceAnswer(opGetRequest(result.requestId)?.options, result.answer),
              via: channel,
              from: {
                conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
                senderId: result.senderRef ?? (typeof event.senderId === "string" ? event.senderId : undefined),
                ...(replySessionKey ? { sessionKey: replySessionKey } : {}),
              },
            });
            // The answer went to the chat that asked: tell this conversation,
            // ahead of the turn the reply starts, so it does not redo the work.
            if (outcome.ok && outcome.sourceHandled && outcome.request) {
              markOperatorReplyRouted({ request: outcome.request, replySessionKey, replyMessageId });
            }
            api.logger.info(
              `[operator-channel] observed reply for request=${result.requestId}; continuing normal ${channel} conversation`,
            );
          }
        }

        // Emit channel.message for flows, then claim only if an active flow
        // has explicitly locked this conversation.
        await tryBridgeInboundToFlowDispatcher(api, event, channel);
        const lockAccountId = typeof event?.accountId === "string" ? event.accountId : null;
        const lockConversationId = typeof event?.conversationId === "string" ? event.conversationId : "";
        if (lockConversationId) {
          const lock = isConversationLocked({
            channel,
            accountId: lockAccountId,
            conversationId: lockConversationId,
          });
          if (lock) {
            api.logger.info(
              `[flow-conversation-lock] inbound_claim swallowing inbound on ${channel}/${lockAccountId ?? "*"}/${lockConversationId} — owned by flow ${lock.flowName} (run ${lock.runId ?? "?"})`,
            );
            return { handled: true };
          }
        }
        return { handled: false };
      } catch (err) {
        api.logger.warn(`[operator-channel] inbound_claim error: ${(err as Error).message}`);
        return { handled: false };
      }
    },
    { priority: 100 },
  );

  // -- message_received hook (flow bridge safety net) ---------------------
  // The synchronous inbound_claim hook owns operator-request observation.
  // This fire-and-forget hook only preserves the existing flow event bridge;
  // message-id deduplication prevents a second channel.message emission.
  api.on(
    "message_received",
    async (event: any) => {
      try {
        const channel = typeof event?.channel === "string" ? event.channel : "";
        if (!channel) {
          return;
        }
        await tryBridgeInboundToFlowDispatcher(api, event, channel);
      } catch (err) {
        api.logger.warn(`[operator-channel] message_received error: ${(err as Error).message}`);
      }
    },
    { priority: 100 },
  );

  // -- timeout sweep ------------------------------------------------------
  if (!(globalThis as any).__operatorTimeoutSweep) {
    (globalThis as any).__operatorTimeoutSweep = true;
    const sweep = setInterval(async () => {
      try {
        await opTimeoutPastDeadline();
      } catch {
        /* ignore */
      }
    }, 60_000);
    sweep.unref();
  }

  api.logger.info("[operator-channel] wired (gateway methods + inbound_claim + outbound + flow callback)");
}

// In-memory dedup cache: messageId → expiry-ms. Both inbound_claim
// and message_received hooks fire for the same message; without this
// each inbound would emit two channel.message events and fire each
// matched flow twice.
const recentBridgedMessageIds = new Map<string, number>();
const BRIDGE_DEDUP_TTL_MS = 5 * 60_000;

function gcRecentBridgedMessageIds(): void {
  const now = Date.now();
  for (const [k, expiresAt] of recentBridgedMessageIds) {
    if (expiresAt < now) {
      recentBridgedMessageIds.delete(k);
    }
  }
}

/**
 * Whether the dispatcher refused because no flow provider is registered for
 * this (channel, accountId) pair.
 *
 * `flowProviderRuntime`'s `requireProviderId` throws exactly this sentence, and
 * a provider exists only once someone builds a flow that subscribes to the
 * channel. Every other throw from the emit path is a real failure.
 */
export function isNoSuchFlowProvider(message: string): boolean {
  return message.startsWith("provider not found: channel-message-");
}

/**
 * Bridge an inbound channel message into the flow dispatcher as a
 * `channel.message` event against the channel-adapter provider for
 * (channel, accountId). Returns `true` if at least one active flow
 * subscription matched (caller may use that to claim the inbound away
 * from the agent pipeline).
 *
 * Deduplicates on messageId so the inbound_claim and message_received
 * hooks firing for the same message only emit once.
 */
async function tryBridgeInboundToFlowDispatcher(api: EasyPluginApi, event: any, channel: string): Promise<boolean> {
  try {
    const messageId = typeof event?.messageId === "string" ? event.messageId : undefined;
    gcRecentBridgedMessageIds();
    if (messageId && recentBridgedMessageIds.has(messageId)) {
      // Already bridged by the other hook; the result of that emission
      // already drove (or didn't drive) the claim decision.
      return false;
    }
    if (messageId) {
      recentBridgedMessageIds.set(messageId, Date.now() + BRIDGE_DEDUP_TTL_MS);
    }

    const accountId =
      typeof event?.accountId === "string" && event.accountId.trim() ? event.accountId.trim() : "default";
    const providerId = `channel-message-${channel}-${accountId}`;

    const conversationId = typeof event?.conversationId === "string" ? event.conversationId : "";
    const senderId = typeof event?.senderId === "string" ? event.senderId : "";
    const text = typeof event?.content === "string" ? event.content : "";
    const isGroup = !!event?.isGroup;

    const chatId = conversationId.includes(":") ? conversationId : `${channel}:${conversationId}`;

    const payload = {
      message: {
        channel,
        accountId,
        chatId,
        chatIdBare: conversationId,
        senderId,
        text,
        messageId: messageId ?? null,
        messageType: "text",
        isFromBot: !!event?.isFromBot,
        isGroup,
        replyToMessageId:
          typeof event?.metadata?.replyToMessageId === "string" ? event.metadata.replyToMessageId : null,
      },
    };

    const emitted = await emitProviderEvent({
      providerId,
      type: "channel.message",
      payload,
      dedupeKey: messageId ?? null,
      occurredAt: new Date().toISOString(),
    });

    const matched = Array.isArray(emitted?.matchedFlowNames) && emitted.matchedFlowNames.length > 0;
    if (matched) {
      api.logger.info(`[operator-channel] channel.message claimed by flow(s): ${emitted.matchedFlowNames.join(", ")}`);
    }
    return matched;
  } catch (err) {
    const message = (err as Error).message;
    if (isNoSuchFlowProvider(message)) {
      // Nobody has built a flow with a channel-message ingress for this
      // channel and account, which is the ordinary case: webchat alone raised
      // this warning on every inbound message on mai (2026-09-03). An absent
      // subscription is "not claimed", not a dispatch failure.
      api.logger.debug?.(`[operator-channel] no channel.message flow subscribed: ${message}`);
      return false;
    }
    api.logger.warn(`[operator-channel] channel.message dispatch failed: ${message}`);
    return false;
  }
}

/**
 * Answer a question from a pressed choice button. Only the operator's own
 * configured conversation may answer, only a pending question with that many
 * choices is answered, and a press on anything else (a question already
 * answered, one from before a restart the store no longer has) changes
 * nothing. The press itself is claimed either way.
 */
async function answerOperatorChoice(params: {
  api: EasyPluginApi;
  channel: string;
  choice: { requestId: string; index: number };
  event: any;
  replySessionKey: string | undefined;
}): Promise<void> {
  const { api, channel, choice, event } = params;
  const conversationId = typeof event?.conversationId === "string" ? event.conversationId : "";
  const accountId = typeof event?.accountId === "string" ? event.accountId : undefined;
  if (!conversationId || !opIsConfiguredTarget({ channel, accountId, conversationId })) {
    api.logger.warn(
      `[operator-channel] ignored a choice for request=${choice.requestId} from an unconfigured ${channel} conversation`,
    );
    return;
  }
  const request = opGetRequest(choice.requestId);
  const option = request?.options?.[choice.index];
  if (!request || request.status !== "pending" || option === undefined) {
    return;
  }
  const outcome = await opRespondToRequest({
    requestId: request.id,
    answer: option,
    via: channel,
    from: {
      conversationId,
      ...(typeof event?.senderId === "string" ? { senderId: event.senderId } : {}),
      ...(params.replySessionKey ? { sessionKey: params.replySessionKey } : {}),
    },
  });
  if (outcome.ok) {
    api.logger.info(`[operator-channel] answered request=${request.id} from a ${channel} choice button`);
  }
}
