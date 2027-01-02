import { resolveOwnAgentName } from "../agents/agent-name.js";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { pretendOriginOf } from "../channels/operator/pretend-origin.js";
import { sessionIndexCount, sessionIndexGet } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { listLiveActivityRegistrations, removeLiveActivityTokens } from "../infra/push-live-activities.js";
import {
  listPushRegistrations,
  peekPushRegistrationCount,
  peekRunPushTargets,
  prunePushToken,
} from "../infra/push-registrations.js";
import { listVoipTokens, peekCallKeyCount, pruneVoipToken } from "../infra/push-voip-tokens.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  createPhoneNotificationChannel,
  inboxEntryWebPath,
  isInboxEntryNotificationKind,
  PHONE_NOTIFICATION_CHANNEL_ID,
  planNotificationRoute,
  registerNotificationChannel,
  type NotificationDeliveryInput,
  type PhoneRingInput,
  type PhoneRingOutcome,
} from "../notifications/index.js";
import { isWorkerReplySessionKey } from "../notifications/reply-alerts.js";
import { createIncomingCalls, type IncomingCalls, setProcessIncomingCalls } from "../push/incoming-call.js";
import { createPushOutbox } from "../push/outbox.js";
import { setProcessPushService } from "../push/process.js";
import { createPushProviders } from "../push/providers.js";
import { createRunPushService, type RunPushChatFacts, type RunPushService } from "../push/run-push.js";
import { createPushService, type OperatorPushRequest, type PushService } from "../push/service.js";
import { extractGatewayChannelFromSessionKey } from "../routing/session-key-channel.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { isAcpSessionKey } from "../sessions/session-key-utils.js";
import { deriveChatKind } from "../sessions/session-kind.js";
import { hasDynamicSurface } from "../sessions/surface-presence.js";
import { resolvePrimaryOwnerOperatorId } from "../sidebar/operator-participation.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient } from "../utils/message-channel.js";
import { resolvePublicOrigin } from "./public-url.js";
import {
  isNotAPersonsChat,
  listChatViewers,
  type GatewayReplyAlertsParams,
  type ReplyAlertGatewayConnection,
} from "./server-reply-alerts.js";

/**
 * The gateway's half of the phone notifications: builds `PushService`, puts it
 * where `push.*` handlers find it, and registers the `push`
 * `NotificationChannel` so all phone deliveries (questions, notices, and reply
 * alerts) flow through the unified notification router (N-04, N-07, N-10).
 */

const log = createSubsystemLogger("push");

/** The run status's own outbox: a gate of its own, one send at a time, a short queue. */
export const RUN_PUSH_OUTBOX_GATE = "push-run-outbox";
export const RUN_PUSH_OUTBOX_WIDTH = 1;
export const RUN_PUSH_OUTBOX_MAX_QUEUED = 64;

/** A live connection as the gateway's table holds it, reduced to what this module reads. */
export type PushGatewayConnection = ReplyAlertGatewayConnection;

export type GatewayPushParams = GatewayReplyAlertsParams;

function readCatalogueRow(sessionKey: string): ReturnType<typeof sessionIndexGet> {
  try {
    return sessionIndexGet(sessionKey);
  } catch {
    // The catalogue is a cache; without it the key alone still says what kind of chat this is.
    return null;
  }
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
  const agentId = row?.agentId || resolveAgentIdFromSessionKey(sessionKey);
  const channel = extractGatewayChannelFromSessionKey(sessionKey);
  // No catalogue: no title, which is what a phone without a preview gets anyway.
  const title = row?.title?.trim() || undefined;
  // As the reply alerts decide (N-10): a helper's or teammate's chat, a sleep's or a webhook's, and a pretend project's, start nothing on a phone.
  const workerSession =
    isWorkerReplySessionKey(sessionKey) ||
    Boolean(row?.leadKey?.trim()) ||
    (row?.depth ?? 0) > 0 ||
    isNotAPersonsChat(sessionKey, agentId);
  const pretend = pretendOriginOf({ kind: "agent", agentId, sessionKey });
  return {
    chatKind: row?.chatKind ?? deriveChatKind(sessionKey),
    agentName: resolveOwnAgentName(loadConfig(), agentId) ?? PRODUCT_NAME,
    onChannel: channel !== undefined && channel !== INTERNAL_MESSAGE_CHANNEL,
    startedElsewhere: (row?.participantCount ?? 0) > 0,
    voiceCallLive: hasDynamicSurface(sessionKey, "voice"),
    harness: isAcpSessionKey(sessionKey),
    ...(workerSession ? { workerSession: true } : {}),
    ...(pretend ? { pretend: true } : {}),
    ...(title ? { title } : {}),
  };
}
/**
 * Whether the operator's notification mode routes a normal alert (a finished reply's, N-10) to the phone now. A route
 * that cannot be read falls back to the web UI alone, so it says no.
 */
export function phoneTakesNormalAlerts(
  plan: () => { steps: readonly { channelId: string }[] } = () => planNotificationRoute({ level: "normal" }),
): boolean {
  try {
    return plan().steps.some((step) => step.channelId === PHONE_NOTIFICATION_CHANNEL_ID);
  } catch {
    return false;
  }
}

/** How many of the person's own chats hold an unread reply, matching the sidebar's "My chats" unread scope. */
export function unreadChatCount(): number | undefined {
  try {
    return sessionIndexCount({
      unread: true,
      isArchived: false,
      kinds: ["chat"],
      participatedByOperatorId: resolvePrimaryOwnerOperatorId(),
      excludeWorkerSessions: true,
    });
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
 * chat title or free-form `senderName`. Wire `kind` follows the confirmed N-01
 * vocabulary (`question`, `approval`, `notice`, `info`, `reply`, `test`); `requestId`,
 * `itemId`, and `webPath` (`/inbox/<itemId>`) ride only on inbox items
 * (`question`, `approval`, `notice`, `info`).
 */
export function buildPhoneOperatorPushRequest(
  input: NotificationDeliveryInput,
  resolveAgentName: (agentId: string) => string | undefined,
): OperatorPushRequest {
  const agentId =
    input.senderAgentId ??
    (input.tags.includes("source:agent") && input.chatId ? resolveAgentIdFromSessionKey(input.chatId) : undefined);
  const title = (agentId && resolveAgentName(agentId)) || PRODUCT_NAME;
  const kind: OperatorPushRequest["kind"] = input.kind;
  const isAsk = kind === "question" || kind === "approval";
  const hasItem = isInboxEntryNotificationKind(kind);
  const itemId = hasItem ? input.itemId?.trim() || undefined : undefined;
  return {
    ...(itemId ? { requestId: itemId, itemId, webPath: inboxEntryWebPath(itemId) } : {}),
    kind,
    level: input.level,
    ...(input.reason ? { reason: input.reason } : {}),
    title,
    ...(input.chatId ? { chatId: input.chatId } : {}),
    // The question, notice, or reply prose alone: a request's context can run to paragraphs and is not a first line.
    previewSource: input.text,
    // What the phone needs to answer from the banner: the item's own options, or that it wants words.
    ...(isAsk && input.expectReply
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
    listLiveActivities: async () => await listLiveActivityRegistrations(),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind }),
    providers,
    outbox,
    unreadChatCount,
    instanceOrigin: () => resolvePublicOrigin(),
    allowPreviews,
    now: Date.now,
    log,
  });
  setProcessPushService(service);
  const calls = createGatewayIncomingCalls(providers);
  setProcessIncomingCalls(calls);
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
    phoneTakesAlerts: () => phoneTakesNormalAlerts(),
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms).unref(),
    clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    log,
  });
  registerNotificationChannel(
    createPhoneNotificationChannel({
      hasPhone: () => (peekPushRegistrationCount() ?? 0) > 0,
      hasCallPhone: () => (peekCallKeyCount() ?? 0) > 0,
      ring: async (ring) => await ringForPhoneChannel(calls, ring),
      notify: async (input) =>
        await service.operatorRequest(
          buildPhoneOperatorPushRequest(input, (agentId) => resolveOwnAgentName(loadConfig(), agentId)),
        ),
    }),
  );
  // One line per start saying what can be sent and why not; it also reads the
  // registrations and the VoIP tokens once, so the router knows whether a phone is there.
  void Promise.all([service.logProviders(), service.hasRegistrations(), listVoipTokens()]).catch((err: unknown) => {
    log.warn("phone notification start check failed", {
      evt: "push-start-failed",
      error: err instanceof Error ? err.message : String(err),
    });
  });
  return { service, runs };
}
