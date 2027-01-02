/**
 * Wires the operator-channel module into Player One:
 *   - sync config reader from the operator's contact card (`store.ts`)
 *   - outbound sender via Player One's session-aware channel runtime
 *   - the per-channel return adapters
 *   - the channel-agnostic handlers for question (`opr`, `opx`) and
 *     exec-approval (`exa`) buttons, which answer a press on a closed one with a notice
 *   - the handler for card buttons (`crd`, ui-cards/channels)
 *   - inbound_claim hook -- matching replies update the request registry but
 *     remain normal conversation unless an active flow owns the chat; a button
 *     press is never taken for a reply
 *   - message_received hook -- the flow-bridge safety net
 *   - timeout sweep every 60s, a job on the gateway's maintenance scheduler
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
 * `player-one/plugin-sdk/player-one-operator-channel` seam, because installing hooks is
 * `api.on` and the runtime has no core-side typed-hook registration -- chunk 22
 * owns that design and deletes the call.
 */

import type { PlayerOneConfig } from "../../config/types.player-one.js";
import { emitProviderEvent } from "../../flowdown/runtime/provider-events.js";
import { registerMaintenanceJob } from "../../gateway/maintenance-scheduler.js";
import { isChannelOperatorIdentity, isGroupOperatorContext } from "../../infra/exec-approval-chat-approver.js";
import { answerExecApprovalChoice, EXEC_APPROVAL_CHOICE_PREFIX } from "../../infra/exec-approval-chat.js";
import { registerOperatorChannelTargetCheck } from "../../infra/operator-card-facts.js";
import { registerCoreButtonPressHandler, type CoreButtonPress } from "../../plugins/interactive.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { claimCardChoiceInbound, registerCardChoiceHandlers } from "../../ui-cards/channels/press-entry.js";
import { isConversationLocked } from "../flow-conversation-locks.js";
import { sendRuntimeChannelMessage } from "../runtime-channel-send.js";
import { createConversationReplyAdapter } from "./adapters/conversation.js";
import { inAppAdapter } from "./adapters/in-app.js";
import {
  OPERATOR_CHOICE_PREFIX,
  OPERATOR_EXPLAIN_PREFIX,
  operatorChoiceAnswers,
  parseOperatorChoiceValue,
  parseOperatorExplainValue,
  resolveOperatorChoiceAnswer,
} from "./choices.js";
import { channelCanAnswerAsOperator } from "./inbound-authority.js";
import { pretendOriginOf } from "./pretend-origin.js";
import {
  explainOperatorRequest as opExplainRequest,
  finalizeDuePendingDismissals as opFinalizeDuePendingDismissals,
  getOperatorChannelAdapter as opGetAdapter,
  getOperatorChannelConfig as opGetConfig,
  getOperatorRequest as opGetRequest,
  isConfiguredOperatorChannelTarget as opIsConfiguredTarget,
  normaliseChannelTargets as opNormaliseChannelTargets,
  operatorTargetAddress,
  registerOperatorChannelAdapter as opRegisterAdapter,
  releaseDueHeldRequests as opReleaseDueHeldRequests,
  releaseHeldOperatorRequestsForSession as opReleaseHeldForSession,
  respondToOperatorRequest as opRespondToRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  setOperatorPretendOrigin,
  settledOperatorRequestMessage,
  startOperatorDeadlineTimer,
  stopOperatorDeadlineTimer,
  escalateDueReminders as opEscalateDueReminders,
  timeoutPastDeadline as opTimeoutPastDeadline,
  type OperatorConfig,
  type OperatorRequest,
} from "./registry.js";
import { markOperatorReplyRouted, operatorRequestClosedMark, relayOperatorReplyToChat } from "./request-entries.js";
import { listUnverifiedOperatorChannelRows, readOperatorChannelConfig } from "./store.js";
import { reconcileVaultInboxRequests } from "./vault-request-sync.js";

export function setupOperatorChannel(api: PlayerOnePluginApi): void {
  // -- sync config reader -------------------------------------------------
  // Delivery path fails open to in-app only when operator config migration or
  // read fails (e.g. corrupt operator.json before migration), logging loudly
  // without writing an empty routing row so D5 ("the inbox always records")
  // still holds while N-06's `readMigratedOperatorRouting` continues to throw.
  setOperatorConfigReader(
    (): OperatorConfig => {
      try {
        const parsed = readOperatorChannelConfig();
        return {
          channels: opNormaliseChannelTargets(parsed.channels),
          routing: (parsed.routing ?? {}) as OperatorConfig["routing"],
        };
      } catch (err) {
        if (err instanceof Error && err.name === "OperatorConfigMigrationReadError") {
          api.logger.error(
            `[operator-channel] failed to read operator channel config; falling back to in-app delivery only: ${err.message}`,
          );
          return { channels: {}, routing: {} };
        }
        throw err;
      }
    },
    { cardBacked: true },
  );
  registerOperatorChannelTargetCheck((chat) =>
    opIsConfiguredTarget({
      channel: chat.channel,
      accountId: chat.accountId,
      conversationId: chat.peerId,
    }),
  );

  // Surface any unverified / non-operator-vouched rows on the operator card
  // loudly at startup so day-one routing exclusions are never silent.
  try {
    const unverifiedRows = listUnverifiedOperatorChannelRows();
    if (unverifiedRows.length > 0) {
      const summary = unverifiedRows
        .map((row) => `${row.channel}:${row.address}${row.label ? ` (${row.label})` : ""}`)
        .join(", ");
      api.logger.warn(
        `[operator-channel] Operator contact card has unverified channel row(s) (${summary}). ` +
          `Not verified: alerts to you don't go here until you verify it.`,
      );
    }
  } catch {
    // Advisory startup diagnostic: never block gateway boot if DB is not ready.
  }

  // -- requests raised in a pretend project ---------------------------------
  // A question a chat of a pretend project asks stays in that project: no channel, and off the operator's own lists
  // (`pretend-origin.ts`, D-1127).
  setOperatorPretendOrigin((source) => pretendOriginOf(source));

  // -- outbound sender --------------------------------------------------
  // Route every configured operator target through Player One's standard
  // registered-channel transport. This keeps operator alerts on the same
  // adapter path as agents, cron delivery, and the message tool.
  setOperatorOutboundSender(async ({ channel, target, text, interactive, request }) => {
    const to = operatorTargetAddress(channel, target);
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

  // -- return adapters ----------------------------------------------------
  // Register the in-app return adapter before installing `inbound_claim`.
  // Every messaging channel correlates replies through the shared
  // `createConversationReplyAdapter` fallback below without per-channel
  // registration.
  opRegisterAdapter(inAppAdapter);

  // -- Question, explain and exec-approval buttons -------------------------
  // Channels that deliver button presses through the interactive dispatcher
  // normalize each press into a `CoreButtonPress` and route by namespace once
  // for every channel that declares buttons. The press answers only the
  // question or approval its value names; a press on one that has closed is
  // told so, to the presser alone, instead of doing nothing in silence. Every
  // other channel's press arrives through `inbound_claim` below as the
  // button's value.
  registerCoreButtonPressHandler(api.id, {
    namespace: OPERATOR_CHOICE_PREFIX,
    handler: async (press) => {
      await pressOperatorChoice(api, press);
      return { handled: true };
    },
  });

  // "Explain more" (`opx`): answers nothing, and asks the chat that asked to
  // explain the question its value names.
  registerCoreButtonPressHandler(api.id, {
    namespace: OPERATOR_EXPLAIN_PREFIX,
    handler: async (press) => {
      await pressOperatorExplain(api, press);
      return { handled: true };
    },
  });

  // Exec approval Once, Always and No (`exa`) put into the operator's chat
  // (`infra/exec-approval-chat.ts`), which checks the presser is the operator:
  // a press on one no longer waiting gets its `⌛`.
  registerCoreButtonPressHandler(api.id, {
    namespace: EXEC_APPROVAL_CHOICE_PREFIX,
    handler: async (press) => {
      await pressExecApprovalChoice(press);
      return { handled: true };
    },
  });

  // The same for a card's buttons (private-repo/1p/plans/ui-cards/ slice 6): a press answers
  // the card its value names, through the card's own door, and a press on a
  // card that has closed, changed or gone is told so.
  registerCardChoiceHandlers(api.id);

  // -- inbound_claim hook (observer + flow ownership) ---------------------
  // Player One runs this synchronously for every inbound conversation. A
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
        // A sender the channel could not verify answers nothing: a message
        // forged in the operator's name must not settle their questions or
        // approvals. It goes on to its conversation and to flows as before.
        // Non-operator inbound channels (D-1211) never settle exec approvals,
        // card buttons, or operator choice/explain values either.
        const channelCanAnswerOperator = channelCanAnswerAsOperator(channel);
        const senderUnverified = event?.senderIdentityUnverified === true;
        if (senderUnverified) {
          api.logger.info(
            `[operator-channel] ${channel} sender not verified; not matched against open questions or approvals`,
          );
        }

        // The chat this inbound is about to run in: the channel's own
        // conversation, which is where the outbound copy went too.
        const replySessionKey =
          typeof ctx?.sessionKey === "string" && ctx.sessionKey.trim() ? ctx.sessionKey.trim() : undefined;
        const replyMessageId = typeof event.messageId === "string" ? event.messageId : undefined;

        // Prefer the channel's plain sender-written body when `content`
        // carries synthetic envelope headers (for example, an email whose
        // `content` begins with Subject/From/Auth for flow triggers). Flow
        // bridging below still receives `event.content` untouched.
        const answerContent =
          typeof event.plainBody === "string"
            ? event.plainBody
            : typeof event.content === "string"
              ? event.content
              : undefined;

        // A pressed Once, Always or No on an exec approval put into the
        // operator's chat (infra/exec-approval-chat.ts): answered as the web
        // card answers, when the operator pressed it, and claimed either way.
        if (
          !senderUnverified &&
          channelCanAnswerOperator &&
          (await answerExecApprovalChoice({
            content: answerContent,
            channel,
            accountId: typeof event.accountId === "string" ? event.accountId : undefined,
            senderId: typeof event.senderId === "string" ? event.senderId : undefined,
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            isGroup: event?.isGroup === true,
          }))
        ) {
          return { handled: true };
        }

        // A pressed card button, on a channel whose presses arrive as an
        // inbound whose text is the button's value (Teams): answered through
        // the card's own path, and claimed either way (ui-cards/channels).
        if (
          !senderUnverified &&
          channelCanAnswerOperator &&
          (await claimCardChoiceInbound({
            channel,
            content: answerContent,
            accountId: typeof event.accountId === "string" ? event.accountId : undefined,
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            senderId: typeof event.senderId === "string" ? event.senderId : undefined,
            messageId: replyMessageId,
            isGroup: event?.isGroup === true,
          }))
        ) {
          return { handled: true };
        }

        // A pressed choice button, on a channel whose presses arrive as an
        // inbound whose text is the button's value (channels with interactive
        // dispatch go to the handlers above). It answers the question it names
        // and is claimed, because a button press is not something to say to the
        // conversation's agent.
        const choice = senderUnverified || !channelCanAnswerOperator ? null : parseOperatorChoiceValue(answerContent);
        if (choice) {
          await answerOperatorChoice({
            api,
            channel,
            choice,
            conversationId: typeof event.conversationId === "string" ? event.conversationId : "",
            accountId: typeof event.accountId === "string" ? event.accountId : undefined,
            senderId: typeof event.senderId === "string" ? event.senderId : undefined,
            isGroup: event?.isGroup === true,
            sessionKey: replySessionKey,
          });
          return { handled: true };
        }
        // A pressed "Explain more", the same way: it answers nothing, asks the
        // chat that asked to explain the question, and is claimed.
        const explain = senderUnverified || !channelCanAnswerOperator ? null : parseOperatorExplainValue(answerContent);
        if (explain) {
          await explainFromButton({
            api,
            channel,
            requestId: explain.requestId,
            conversationId: typeof event.conversationId === "string" ? event.conversationId : "",
            accountId: typeof event.accountId === "string" ? event.accountId : undefined,
            senderId: typeof event.senderId === "string" ? event.senderId : undefined,
            isGroup: event?.isGroup === true,
            sessionKey: replySessionKey,
          });
          return { handled: true };
        }

        // Any other button press: its text is the button's value (an agent's
        // own buttons on its own message), never words the operator wrote, so
        // it answers no question, however many are open. It goes on to the
        // conversation as before. On mai (2026-09-30) a press on an email
        // triage message was taken as the typed answer to the one open
        // question, an unrelated one.
        const pressedMessageId =
          typeof event?.metadata?.pressedMessageId === "string" ? event.metadata.pressedMessageId : undefined;
        if (pressedMessageId) {
          api.logger.info(
            `[operator-channel] a ${channel} button press on message ${pressedMessageId} answers no question; continuing normal ${channel} conversation`,
          );
        }
        const adapter =
          pressedMessageId || senderUnverified
            ? null
            : (opGetAdapter(channel) ??
              createConversationReplyAdapter({
                channel,
                cfg: resolveRuntimeConfig(api),
                log: {
                  info: (message) => api.logger.info(`[operator-channel/${channel}] ${message}`),
                },
              }));
        if (adapter?.enabled()) {
          const rawReplyToIds = Array.isArray(event?.metadata?.replyToMessageIds)
            ? (event.metadata.replyToMessageIds as unknown[]).filter(
                (value): value is string => typeof value === "string" && value.trim().length > 0,
              )
            : undefined;
          const result = await adapter.onInbound({
            channel,
            content: answerContent ?? "",
            accountId: typeof event.accountId === "string" ? event.accountId : undefined,
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            senderId: typeof event.senderId === "string" ? event.senderId : undefined,
            messageId: typeof event.messageId === "string" ? event.messageId : undefined,
            replyToMessageId:
              typeof event?.metadata?.replyToMessageId === "string" ? event.metadata.replyToMessageId : undefined,
            ...(rawReplyToIds && rawReplyToIds.length > 0 ? { replyToMessageIds: rawReplyToIds } : {}),
            ...(event?.requireNativeReplyForAnswer === true ? { requireNativeReply: true } : {}),
            isGroup: !!event?.isGroup,
            ...(replySessionKey ? { sessionKey: replySessionKey } : {}),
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
            const asked = opGetRequest(result.requestId);
            const inboundConversationId = typeof event.conversationId === "string" ? event.conversationId : "";
            const inboundAccountId = typeof event.accountId === "string" ? event.accountId : undefined;
            const isGroupContext = isGroupOperatorContext({
              channel,
              conversationId: inboundConversationId,
              sessionKey: replySessionKey,
              isGroup: event?.isGroup === true,
            });
            const verifiedOperatorDm =
              channelCanAnswerOperator &&
              !senderUnverified &&
              !isGroupContext &&
              Boolean(inboundConversationId) &&
              opIsConfiguredTarget({
                channel,
                accountId: inboundAccountId,
                conversationId: inboundConversationId,
              });
            const outcome = await opRespondToRequest({
              requestId: result.requestId,
              // "2", or a choice's exact text, picks that choice.
              answer: resolveOperatorChoiceAnswer(asked?.options, result.answer, asked?.recommendation),
              via: channel,
              ...(verifiedOperatorDm ? { answeredAsOperator: true as const } : {}),
              from: {
                conversationId: inboundConversationId || undefined,
                senderId: result.senderRef ?? (typeof event.senderId === "string" ? event.senderId : undefined),
                ...(replySessionKey ? { sessionKey: replySessionKey } : {}),
              },
            });
            // The answer went to the chat that asked: tell this conversation,
            // ahead of the turn the reply starts, so it does not redo the work.
            if (outcome.ok && outcome.sourceHandled && outcome.request) {
              markOperatorReplyRouted({
                request: outcome.request,
                replySessionKey,
                replyMessageId,
              });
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

  // Release any held live questions immediately when an auto-reply session rolls over.
  api.on("session_end", async (_event: unknown, ctx?: { sessionKey?: string }) => {
    const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey.trim() : "";
    if (!sessionKey) {
      return;
    }
    try {
      await opReleaseHeldForSession(sessionKey);
    } catch (err) {
      api.logger.warn(
        `[operator-channel] failed to release held questions on session_end for ${sessionKey}: ${(err as Error).message}`,
      );
    }
  });

  // -- timeout sweep ------------------------------------------------------
  // Registration installs hooks and must not fail on the sweep: a refusal costs
  // the sweep's cadence and is logged.
  try {
    startOperatorTimeoutSweep();
  } catch (err) {
    api.logger.warn(`[operator-channel] timeout sweep not scheduled: ${(err as Error).message}`);
  }

  api.logger.info("[operator-channel] wired (gateway methods + inbound_claim + outbound + flow callback)");
}

/** The timeout sweep's job on the gateway's maintenance scheduler (#13). */
export const OPERATOR_TIMEOUT_SWEEP_JOB = "operator-timeout-sweep";
const OPERATOR_TIMEOUT_SWEEP_INTERVAL_MS = 60_000;

// One registration per process, on a global symbol: the plugin sets the channel
// up through the `player-one-operator-channel` seam, in a module graph of its own.
const TIMEOUT_SWEEP_KEY = Symbol.for("player-one.operator-channel.timeout-sweep");

function timeoutSweepSlot(): { unregister: (() => void) | null } {
  return resolveGlobalSingleton(TIMEOUT_SWEEP_KEY, () => ({
    unregister: null as (() => void) | null,
  }));
}

/**
 * Starts the sweep that times out operator requests past their deadline,
 * prunes their old deliveries and pushes the quiet questions whose reminder is
 * due: a job on the gateway's maintenance scheduler
 * (#13), first one minute after it starts and then every minute, never in the
 * same tick as another maintenance job. Once per process and idempotent; an
 * in-process restart hands the job on to the next scheduler, so a second
 * setup adds nothing.
 *
 * The sweep is the backstop: the deadline timer (`deadline-timer.ts`) times
 * each request out, and pushes each reminder, within a moment of its own time, so a question leaves
 * the bell, Now and the channels then, not up to a minute later (25 Nov 2026).
 */
export function startOperatorTimeoutSweep(): void {
  startOperatorDeadlineTimer();
  const slot = timeoutSweepSlot();
  if (slot.unregister) {
    return;
  }
  slot.unregister = registerMaintenanceJob({
    name: OPERATOR_TIMEOUT_SWEEP_JOB,
    label: "Operator request timeouts",
    description:
      "Times out requests to the operator that have passed their deadline, deletes their old deliveries, and pushes a quiet question nobody answered to the operator's channels.",
    intervalMs: OPERATOR_TIMEOUT_SWEEP_INTERVAL_MS,
    run: async () => {
      await opFinalizeDuePendingDismissals();
      await opTimeoutPastDeadline();
      await opReleaseDueHeldRequests();
      await opEscalateDueReminders();
      await reconcileVaultInboxRequests();
    },
  });
}

/**
 * Takes the sweep's job off the scheduler. Nothing in the gateway stops the
 * operator channel, which lives as long as the process, so only tests call it.
 */
export function stopOperatorTimeoutSweep(): void {
  stopOperatorDeadlineTimer();
  const slot = timeoutSweepSlot();
  slot.unregister?.();
  slot.unregister = null;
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
async function tryBridgeInboundToFlowDispatcher(
  api: PlayerOnePluginApi,
  event: any,
  channel: string,
): Promise<boolean> {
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
        // Present only when true: a flow that asked the owner must not take
        // this as the owner's answer.
        ...(event?.senderIdentityUnverified === true || event?.metadata?.senderIdentityUnverified === true
          ? { senderIdentityUnverified: true }
          : {}),
      },
    };

    const emitted = await emitProviderEvent({
      providerId,
      type: "channel.message",
      payload,
      dedupeKey: messageId ?? null,
      occurredAt: new Date().toISOString(),
      cfg: api.config,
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

/** Answers or settles a press, logging rather than throwing when the channel refuses. */
async function safePressFeedback(
  api: PlayerOnePluginApi,
  channel: string,
  what: string,
  send: (() => Promise<void>) | undefined,
): Promise<void> {
  if (!send) {
    return;
  }
  try {
    await send();
  } catch (err) {
    api.logger.warn(`[operator-channel] could not ${what} a ${channel} press: ${(err as Error).message}`);
  }
}

function resolveRuntimeConfig(api: PlayerOnePluginApi): PlayerOneConfig | undefined {
  try {
    return api.runtime?.config?.loadConfig?.() ?? api.config;
  } catch {
    return api.config;
  }
}

/** A pressed choice button: answers exactly the question it names, while it is open. */
async function pressOperatorChoice(api: PlayerOnePluginApi, press: CoreButtonPress): Promise<void> {
  const choice = parseOperatorChoiceValue(press.data);
  if (!choice) {
    return;
  }
  const outcome = await answerOperatorChoice({
    api,
    channel: press.channel,
    choice,
    conversationId: press.conversationId,
    accountId: press.accountId,
    senderId: press.senderId,
    isGroup: press.isGroup === true,
  });
  if (outcome.kind === "ignored") {
    return;
  }
  if (outcome.kind === "closed") {
    await safePressFeedback(
      api,
      press.channel,
      "answer",
      press.notice
        ? () => press.notice!(operatorRequestClosedMark(outcome.request, press.noticeAnswerLimit))
        : undefined,
    );
  }
  if (outcome.request && outcome.request.status !== "pending") {
    await safePressFeedback(
      api,
      press.channel,
      "settle the message of",
      press.settle ? () => press.settle!(settledOperatorRequestMessage(outcome.request!, press.channel)) : undefined,
    );
  }
}

/**
 * A pressed "Explain more": asks the chat that asked to explain the question
 * its value names, and answers nothing. A press on one that has closed is told
 * so, as a choice's press is.
 */
async function pressOperatorExplain(api: PlayerOnePluginApi, press: CoreButtonPress): Promise<void> {
  const explain = parseOperatorExplainValue(press.data);
  if (!explain) {
    return;
  }
  const outcome = await explainFromButton({
    api,
    channel: press.channel,
    requestId: explain.requestId,
    conversationId: press.conversationId,
    accountId: press.accountId,
    senderId: press.senderId,
    isGroup: press.isGroup === true,
  });
  if (outcome.kind !== "closed") {
    return;
  }
  await safePressFeedback(
    api,
    press.channel,
    "answer",
    press.notice ? () => press.notice!(operatorRequestClosedMark(outcome.request, press.noticeAnswerLimit)) : undefined,
  );
  if (outcome.request && outcome.request.status !== "pending") {
    await safePressFeedback(
      api,
      press.channel,
      "settle the message of",
      press.settle ? () => press.settle!(settledOperatorRequestMessage(outcome.request!, press.channel)) : undefined,
    );
  }
}

/** A pressed Once, Always or No: answers exactly the approval it names, for the operator. */
async function pressExecApprovalChoice(press: CoreButtonPress): Promise<void> {
  await answerExecApprovalChoice({
    content: press.data,
    channel: press.channel,
    accountId: press.accountId,
    senderId: press.senderId,
    conversationId: press.conversationId,
    isGroup: press.isGroup,
    ...(press.notice ? { answerPress: press.notice } : {}),
    ...(press.settle ? { settlePress: press.settle } : {}),
  });
}

type OperatorChoicePress =
  /** The press answered the question its value names. */
  | { kind: "answered"; request: OperatorRequest }
  /** Not the operator's conversation, or not one of that question's choices. */
  | { kind: "ignored" }
  /** The question it names was answered already, has closed, or is gone. */
  | { kind: "closed"; request: OperatorRequest | null };

/**
 * Answer a question from a pressed choice button: exactly the question the
 * button's value names, and only while it is pending. Only the operator's own
 * configured conversation may answer. A press on a question that is no longer
 * open changes nothing and says so to the caller, which tells the operator
 * where the channel can. The request and its choices are rows in the store, so
 * a press after a restart finds its question like any other.
 *
 * The press is not a turn in the chat it came from, so that chat is not
 * recorded as where the answer was made: an asker in that same chat still
 * gets the answer back.
 */
async function answerOperatorChoice(params: {
  api: PlayerOnePluginApi;
  channel: string;
  choice: { requestId: string; index: number };
  conversationId: string;
  accountId: string | undefined;
  senderId: string | undefined;
  isGroup?: boolean;
  sessionKey?: string;
}): Promise<OperatorChoicePress> {
  const { api, channel, choice, conversationId, accountId } = params;
  if (!conversationId || !opIsConfiguredTarget({ channel, accountId, conversationId })) {
    api.logger.warn(
      `[operator-channel] ignored a choice for request=${choice.requestId} from an unconfigured ${channel} conversation`,
    );
    return { kind: "ignored" };
  }
  const isGroupContext = isGroupOperatorContext({
    channel,
    conversationId,
    sessionKey: params.sessionKey,
    isGroup: params.isGroup,
  });
  if (
    isGroupContext &&
    !isChannelOperatorIdentity({
      channel,
      accountId,
      senderId: params.senderId,
      isGroup: true,
      conversationId,
      cfg: resolveRuntimeConfig(api),
      readConfig: opGetConfig,
    })
  ) {
    api.logger.warn(
      `[operator-channel] ignored a choice for request=${choice.requestId} from a non-operator ${channel} sender`,
    );
    return { kind: "ignored" };
  }
  const request = opGetRequest(choice.requestId);
  if (!request || request.status !== "pending") {
    api.logger.info(
      `[operator-channel] a ${channel} choice for request=${choice.requestId} (${request?.status ?? "gone"}) answered nothing`,
    );
    return { kind: "closed", request };
  }
  // The index names a place among the answers, not on screen: the recommended choice is shown first.
  const option: string | undefined = operatorChoiceAnswers(request.options, request.recommendation)[choice.index];
  if (option === undefined) {
    return { kind: "ignored" };
  }
  const verifiedOperatorDm = channelCanAnswerAsOperator(channel) && !isGroupContext;
  const outcome = await opRespondToRequest({
    requestId: request.id,
    answer: option,
    via: channel,
    ...(verifiedOperatorDm ? { answeredAsOperator: true as const } : {}),
    from: {
      conversationId,
      ...(params.senderId ? { senderId: params.senderId } : {}),
    },
  });
  if (!outcome.ok) {
    // Answered from somewhere else in the moment between the read and the write.
    return { kind: "closed", request: outcome.request ?? opGetRequest(request.id) };
  }
  api.logger.info(`[operator-channel] answered request=${request.id} from a ${channel} choice button`);
  return { kind: "answered", request: outcome.request ?? request };
}

type OperatorExplainPress =
  /** The chat that asked was asked to explain, now or within the last minute. */
  | { kind: "explained" }
  /** Not the operator's conversation, or not a question a chat can explain. */
  | { kind: "ignored" }
  /** The question it names was answered already, has closed, or is gone. */
  | { kind: "closed"; request: OperatorRequest | null };

/**
 * Ask for an explanation from a pressed "Explain more" button
 * (`explainOperatorRequest`): only from the operator's own configured
 * conversation, as a choice, and never an answer. A press within a minute of
 * the last is taken and writes nothing.
 */
async function explainFromButton(params: {
  api: PlayerOnePluginApi;
  channel: string;
  requestId: string;
  conversationId: string;
  accountId: string | undefined;
  senderId: string | undefined;
  isGroup?: boolean;
  sessionKey?: string;
}): Promise<OperatorExplainPress> {
  const { api, channel, requestId, conversationId, accountId } = params;
  if (!conversationId || !opIsConfiguredTarget({ channel, accountId, conversationId })) {
    api.logger.warn(
      `[operator-channel] ignored an explain press for request=${requestId} from an unconfigured ${channel} conversation`,
    );
    return { kind: "ignored" };
  }
  const isGroupContext = isGroupOperatorContext({
    channel,
    conversationId,
    sessionKey: params.sessionKey,
    isGroup: params.isGroup,
  });
  if (
    isGroupContext &&
    !isChannelOperatorIdentity({
      channel,
      accountId,
      senderId: params.senderId,
      isGroup: true,
      conversationId,
      cfg: resolveRuntimeConfig(api),
      readConfig: opGetConfig,
    })
  ) {
    api.logger.warn(
      `[operator-channel] ignored an explain press for request=${requestId} from a non-operator ${channel} sender`,
    );
    return { kind: "ignored" };
  }
  const result = await opExplainRequest({
    requestId,
    via: channel,
    from: { conversationId, ...(params.senderId ? { senderId: params.senderId } : {}) },
  });
  if (result.ok) {
    api.logger.info(
      `[operator-channel] explain press for request=${requestId} on ${channel}: ${result.explained ? "asked the chat" : "within the minute, nothing written"}`,
    );
    return { kind: "explained" };
  }
  if (result.error === "not_found" || result.error.startsWith("already_")) {
    api.logger.info(
      `[operator-channel] a ${channel} explain press for request=${requestId} (${result.error}) did nothing`,
    );
    return { kind: "closed", request: result.request ?? null };
  }
  return { kind: "ignored" };
}
