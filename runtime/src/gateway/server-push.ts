import { resolveOwnAgentName } from "../agents/agent-name.js";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { sessionIndexCount, sessionIndexGet } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { listPushRegistrations, peekPushRegistrationCount, prunePushToken } from "../infra/push-registrations.js";
import { listVoipTokens, pruneVoipToken } from "../infra/push-voip-tokens.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  createPhoneNotificationChannel,
  registerNotificationChannel,
  type NotificationDeliveryInput,
  type PhoneRingInput,
  type PhoneRingOutcome,
} from "../notifications/index.js";
import { createIncomingCalls, type IncomingCalls, setProcessIncomingCalls } from "../push/incoming-call.js";
import { createPushOutbox } from "../push/outbox.js";
import { setProcessPushService } from "../push/process.js";
import { createPushProviders } from "../push/providers.js";
import type { ChatViewer } from "../push/reply-decision.js";
import { createPushService, type OperatorPushRequest, type PushChatFacts, type PushService } from "../push/service.js";
import { extractGatewayChannelFromSessionKey } from "../routing/session-key-channel.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { deriveChatKind } from "../sessions/session-kind.js";
import { hasDynamicSurface } from "../sessions/surface-presence.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient } from "../utils/message-channel.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import type { ConnectParams } from "./protocol/index.js";
import { resolvePublicOrigin } from "./public-url.js";

/**
 * The gateway's half of the phone notifications: the facts only the gateway
 * holds, handed to `push/service.ts` as its deps.
 *
 * Who is looking at a chat is read from the live connection table and the
 * message subscriptions (`sessions.messages.open` and `.subscribe`): a
 * connection of a chat client that subscribed to a chat has it on screen. The
 * surface-presence registry is not asked, on purpose: it outlives a closed tab
 * by five minutes, and a reply that lands in that time is exactly the one the
 * phone should announce.
 */

const log = createSubsystemLogger("push");

/** A live connection as the gateway's table holds it, reduced to what this module reads. */
export type PushGatewayConnection = { connId: string; connect: Pick<ConnectParams, "client" | "device" | "role"> };

export type GatewayPushParams = {
  /** Every live connection. */
  connections: () => Iterable<PushGatewayConnection>;
  /** The connections subscribed to a chat's messages. */
  messageSubscribersOf: (sessionKey: string) => ReadonlySet<string>;
};

/** The chat clients that have this chat open, with the person signed in on each where a browser session says. */
export function listChatViewers(params: GatewayPushParams, sessionKey: string): ChatViewer[] {
  const subscribed = params.messageSubscribersOf(sessionKey);
  if (subscribed.size === 0) {
    return [];
  }
  const auth = peekProcessPlayerOneAuthService();
  const viewers: ChatViewer[] = [];
  for (const connection of params.connections()) {
    // A person reading: the web UI or a phone app. The runtime's own connection and a CLI are not.
    if (!subscribed.has(connection.connId) || !isChatUiClient(connection.connect.client)) {
      continue;
    }
    const deviceId = connection.connect.device?.id?.trim() || null;
    viewers.push({ deviceId, userId: (deviceId && auth?.getUserByDeviceId(deviceId)?.id) || null });
  }
  return viewers;
}

/**
 * What kind of chat a reply finished in, from the catalogue row and, where the
 * row is missing or the catalogue cannot be read, from the session key alone.
 */
export function readPushChatFacts(sessionKey: string): PushChatFacts {
  let row: ReturnType<typeof sessionIndexGet> = null;
  try {
    row = sessionIndexGet(sessionKey);
  } catch {
    // The catalogue is a cache; without it the key alone still says what kind of chat this is.
  }
  const agentId = row?.agentId || resolveAgentIdFromSessionKey(sessionKey);
  const channel = extractGatewayChannelFromSessionKey(sessionKey);
  return {
    chatKind: row?.chatKind ?? deriveChatKind(sessionKey),
    agentName: resolveOwnAgentName(loadConfig(), agentId) ?? PRODUCT_NAME,
    onChannel: channel !== undefined && channel !== INTERNAL_MESSAGE_CHANNEL,
    startedElsewhere: (row?.participantCount ?? 0) > 0,
    voiceCallLive: hasDynamicSurface(sessionKey, "voice"),
  };
}

/** How many of the person's own chats hold an unread reply, as the sidebar counts them. */
function unreadChatCount(): number | undefined {
  try {
    return sessionIndexCount({ unread: true, isArchived: false, kinds: ["chat"] });
  } catch {
    return undefined;
  }
}

/**
 * The ringer for incoming calls (`push/incoming-call.ts`) with this gateway's
 * facts. The phone channel is its only caller: an Urgent item the operator's
 * mode routed to the phone (`notifications/phone.ts`). Its lines go into the
 * chat as a system notice, without starting a turn: joined to a running one
 * when there is one, else recorded.
 */
export function createGatewayIncomingCalls(providers: ReturnType<typeof createPushProviders>): IncomingCalls {
  return createIncomingCalls({
    listRegistrations: async () => await listPushRegistrations(),
    listVoipTokens: async () => await listVoipTokens(),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind }),
    pruneVoipToken: async (token) => await pruneVoipToken({ token }), // secret-scan-ok: the caller's value passed on, no literal
    providers,
    agentName: (agentId) => resolveOwnAgentName(loadConfig(), agentId) ?? PRODUCT_NAME,
    agentIdOf: (chatId) => resolveAgentIdFromSessionKey(chatId),
    writeToChat: async ({ chatId, text, event, callId }) => {
      const { deliverPassiveSystemEntry } = await import("../agents/session-input/passive-entry.runtime.js");
      const outcome = await deliverPassiveSystemEntry({
        sessionKey: chatId,
        type: "system-notice",
        severity: "info",
        text,
        data: { source: "call", event, callId },
        idempotencyKey: `call:${callId}:${event}`,
      });
      return outcome !== "skipped";
    },
    instanceOrigin: () => resolvePublicOrigin(),
    allowPreviews: () => loadConfig().gateway?.push?.allowPreviews === true,
    now: Date.now,
    log,
  });
}

/** The phone channel's ring (`PhoneNotificationPort.ring`) over the gateway's ringer. */
export async function ringForPhoneChannel(calls: IncomingCalls, ring: PhoneRingInput): Promise<PhoneRingOutcome> {
  const result = await calls.ring({
    itemId: ring.itemId,
    chatId: ring.chatId,
    reason: ring.reason,
    ...(ring.senderAgentId ? { agentId: ring.senderAgentId } : {}),
  });
  if (!result.ok) {
    return result.reason === "no-phone" ? "no-phone" : { rung: 0, phones: 0 };
  }
  return { rung: result.rung, phones: result.phones };
}

/**
 * Map a unified `NotificationDeliveryInput` into the push service's request.
 *
 * The push title is always the agent's own name or `PRODUCT_NAME` — never a
 * chat title or free-form `senderName`. Today's wire `kind` (`request` /
 * `notice`, including for operator test sends), Android channels, APNs
 * categories, and collapse ids are kept intact while newer apps read additive
 * `itemId`, `level`, and privacy-gated `reason`.
 */
export function buildPhoneOperatorPushRequest(
  input: NotificationDeliveryInput,
  resolveAgentName: (agentId: string) => string | undefined,
): OperatorPushRequest {
  const agentId =
    input.senderAgentId ??
    (input.tags.includes("source:agent") && input.chatId ? resolveAgentIdFromSessionKey(input.chatId) : undefined);
  const title = (agentId && resolveAgentName(agentId)) || PRODUCT_NAME;
  return {
    ...(input.itemId ? { requestId: input.itemId, itemId: input.itemId } : {}),
    // Keep today's wire kind ("request" / "notice") until phone apps ship new categories.
    kind: input.expectReply ? "request" : "notice",
    level: input.level,
    ...(input.reason ? { reason: input.reason } : {}),
    title,
    ...(input.chatId ? { chatId: input.chatId } : {}),
    // The question alone: a request's context can run to paragraphs and is not a first line.
    previewSource: input.text,
    // What the phone needs to answer from the banner: the item's own options, or that it wants words.
    ...(input.expectReply
      ? {
          request: input.options?.length
            ? { kind: "choice" as const, options: [...input.options] }
            : { kind: "text" as const },
        }
      : {}),
  };
}

/**
 * Start the phone notifications for this gateway: build the service, put it
 * where the `push.*` handlers find it, and register the phone notification
 * channel. Starting again replaces both, so an in-process restart is safe.
 */
export function startGatewayPush(params: GatewayPushParams): PushService {
  const providers = createPushProviders({ loadGatewayConfig: () => loadConfig().gateway });
  const service = createPushService({
    listRegistrations: async () => await listPushRegistrations(),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind }),
    providers,
    outbox: createPushOutbox({ log }),
    chatFacts: readPushChatFacts,
    chatViewers: (sessionKey) => listChatViewers(params, sessionKey),
    unreadChatCount,
    instanceOrigin: () => resolvePublicOrigin(),
    allowPreviews: () => loadConfig().gateway?.push?.allowPreviews === true,
    now: Date.now,
    log,
  });
  setProcessPushService(service);
  const calls = createGatewayIncomingCalls(providers);
  setProcessIncomingCalls(calls);
  registerNotificationChannel(
    createPhoneNotificationChannel({
      hasPhone: () => (peekPushRegistrationCount() ?? 0) > 0,
      ring: async (ring) => await ringForPhoneChannel(calls, ring),
      notify: async (input) =>
        await service.operatorRequest(
          buildPhoneOperatorPushRequest(input, (agentId) => resolveOwnAgentName(loadConfig(), agentId)),
        ),
    }),
  );
  // One line per start saying what can be sent and why not; it also reads the
  // registrations once, so the operator channel knows whether a phone is there.
  void Promise.all([service.logProviders(), service.hasRegistrations()]).catch((err: unknown) => {
    log.warn("phone notification start check failed", {
      evt: "push-start-failed",
      error: err instanceof Error ? err.message : String(err),
    });
  });
  return service;
}
