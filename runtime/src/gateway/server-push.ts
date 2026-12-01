import { resolveOwnAgentName } from "../agents/agent-name.js";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { sessionIndexCount, sessionIndexGet } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { listLiveActivityRegistrations, removeLiveActivityTokens } from "../infra/push-live-activities.js";
import {
  listPushRegistrations,
  peekPushRegistrationCount,
  peekRunPushTargets,
  prunePushToken,
} from "../infra/push-registrations.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  createPhoneNotificationChannel,
  registerNotificationChannel,
  type NotificationDeliveryInput,
} from "../notifications/index.js";
import { createPushOutbox } from "../push/outbox.js";
import { setProcessPushService } from "../push/process.js";
import { createPushProviders } from "../push/providers.js";
import type { ChatViewer } from "../push/reply-decision.js";
import { createRunPushService, type RunPushChatFacts, type RunPushService } from "../push/run-push.js";
import { createPushService, type OperatorPushRequest, type PushChatFacts, type PushService } from "../push/service.js";
import { extractGatewayChannelFromSessionKey } from "../routing/session-key-channel.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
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

/** The run status's own outbox: a gate of its own, one send at a time, a short queue. */
export const RUN_PUSH_OUTBOX_GATE = "push-run-outbox";
export const RUN_PUSH_OUTBOX_WIDTH = 1;
export const RUN_PUSH_OUTBOX_MAX_QUEUED = 64;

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
  return pushChatFactsOf(sessionKey, readCatalogueRow(sessionKey));
}

function readCatalogueRow(sessionKey: string): ReturnType<typeof sessionIndexGet> {
  try {
    return sessionIndexGet(sessionKey);
  } catch {
    // The catalogue is a cache; without it the key alone still says what kind of chat this is.
    return null;
  }
}

function pushChatFactsOf(sessionKey: string, row: ReturnType<typeof sessionIndexGet>): PushChatFacts {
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

/** The devices with a live chat-client connection: their apps follow a run themselves. */
export function listConnectedChatDevices(params: Pick<GatewayPushParams, "connections">): Set<string> {
  const devices = new Set<string>();
  for (const connection of params.connections()) {
    const deviceId = connection.connect.device?.id?.trim();
    if (deviceId && isChatUiClient(connection.connect.client)) {
      devices.add(deviceId);
    }
  }
  return devices;
}

/**
 * What the run status needs of a chat: what kind it is, its agent, whether
 * the instance may start a status for it, and its title for a preview. One
 * catalogue read.
 */
export function readRunPushChatFacts(sessionKey: string): RunPushChatFacts {
  const row = readCatalogueRow(sessionKey);
  const facts = pushChatFactsOf(sessionKey, row);
  // No catalogue: no title, which is what a phone without a preview gets anyway.
  const title = row?.title?.trim() || undefined;
  return {
    chatKind: facts.chatKind,
    agentName: facts.agentName,
    onChannel: facts.onChannel,
    startedElsewhere: facts.startedElsewhere,
    voiceCallLive: facts.voiceCallLive,
    harness: isAcpSessionKey(sessionKey),
    ...(title ? { title } : {}),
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
export function startGatewayPush(params: GatewayPushParams): { service: PushService; runs: RunPushService } {
  const outbox = createPushOutbox({ log });
  const providers = createPushProviders({ loadGatewayConfig: () => loadConfig().gateway });
  const allowPreviews = () => loadConfig().gateway?.push?.allowPreviews === true;
  const service = createPushService({
    listRegistrations: async () => await listPushRegistrations(),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind }),
    providers,
    outbox,
    chatFacts: readPushChatFacts,
    chatViewers: (sessionKey) => listChatViewers(params, sessionKey),
    unreadChatCount,
    instanceOrigin: () => resolvePublicOrigin(),
    allowPreviews,
    now: Date.now,
    log,
  });
  setProcessPushService(service);
  // A run's status on a phone whose app is not running: Live Activities and the Android notification.
  // Its own outbox, one at a time behind a short queue, so its steps never take a notification's place.
  const runOutbox = createPushOutbox({
    log,
    gateKey: RUN_PUSH_OUTBOX_GATE,
    width: RUN_PUSH_OUTBOX_WIDTH,
    maxQueued: RUN_PUSH_OUTBOX_MAX_QUEUED,
  });
  const runs = createRunPushService({
    targets: () => peekRunPushTargets(),
    listLiveActivities: async () => await listLiveActivityRegistrations(),
    removeLiveActivities: async (match) => await removeLiveActivityTokens({ match }),
    listRegistrations: async () => await listPushRegistrations(),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind }),
    providers,
    outbox: runOutbox,
    chatFacts: readRunPushChatFacts,
    chatViewers: (sessionKey) => listChatViewers(params, sessionKey),
    connectedDevices: () => listConnectedChatDevices(params),
    instanceOrigin: () => resolvePublicOrigin(),
    allowPreviews,
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    log,
  });
  registerNotificationChannel(
    createPhoneNotificationChannel({
      hasPhone: () => (peekPushRegistrationCount() ?? 0) > 0,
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
  return { service, runs };
}
