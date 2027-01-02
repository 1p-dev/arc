import { resolveOwnAgentName } from "../agents/agent-name.js";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { pretendOriginOf } from "../channels/operator/pretend-origin.js";
import { sessionIndexGet } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { isHookIngressSessionKeyForAgent } from "../cron/isolated-agent/run-project.js";
import { isEngramSleepSessionKey } from "../engram/runtime-policy.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  createReplyAlertService,
  isWorkerReplySessionKey,
  type ChatViewer,
  type ReplyAlertService,
  type ReplyChatFacts,
} from "../notifications/index.js";
import { getSessionProjectId } from "../projects/store.js";
import { createPushOutbox } from "../push/outbox.js";
import { extractGatewayChannelFromSessionKey } from "../routing/session-key-channel.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { normalizeSessionKey } from "../sessions/session-key-utils.js";
import { deriveChatKind } from "../sessions/session-kind.js";
import { hasDynamicSurface } from "../sessions/surface-presence.js";
import { INTERNAL_MESSAGE_CHANNEL, isChatUiClient } from "../utils/message-channel.js";
import type { PlatformTokenConnection } from "./platform-token-connection.js";
import { peekProcessPlayerOneAuthService } from "./player-one-auth-process.js";
import type { ConnectParams } from "./protocol/index.js";

/**
 * The gateway's half of routed reply alerts (D6, A2, N-10): gathers live chat
 * viewers and chat metadata and hands them to `createReplyAlertService`, which
 * routes unread replies through the unified notification router at Normal.
 *
 * Who is looking at a chat is read from the live connection table and the
 * message subscriptions (`sessions.messages.open` and `.subscribe`): a
 * connection of a chat client that subscribed to a chat has it on screen,
 * unless it said that it shows one item of it in a window of its own. The
 * surface-presence registry is not asked, on purpose: it outlives a closed tab
 * by five minutes, and a reply that lands in that time is exactly the one that
 * should alert.
 */

const log = createSubsystemLogger("reply-alerts");

/** A live connection as the gateway's table holds it, reduced to what this module reads. */
export type ReplyAlertGatewayConnection = {
  connId: string;
  connect: Pick<ConnectParams, "client" | "device" | "role">;
  /** A phone signed in to the platform: the person its instance token named (`platform-token-connection.ts`). */
  internal?: { platformToken?: Pick<PlatformTokenConnection, "subject"> };
};

export type GatewayReplyAlertsParams = {
  /** Every live connection. */
  connections: () => Iterable<ReplyAlertGatewayConnection>;
  /** The connections subscribed to a chat's messages. */
  messageSubscribersOf: (sessionKey: string) => ReadonlySet<string>;
  /** The connections that are, or were, only a window with one card or to-do list of the chat: nobody reads the chat there. */
  itemWindowsOf: (sessionKey: string) => ReadonlySet<string>;
};

/** The chat clients that have this chat open or are actively running this turn, with the person signed in on each where a browser session says. */
export function listChatViewers(
  params: GatewayReplyAlertsParams,
  sessionKey: string,
  opts?: { readonly initiatorConnId?: string },
): ChatViewer[] {
  const rawSubscribed = params.messageSubscribersOf(sessionKey);
  const normalizedKey = normalizeSessionKey(sessionKey);
  const subscribed =
    rawSubscribed.size > 0 || !normalizedKey || normalizedKey === sessionKey
      ? rawSubscribed
      : params.messageSubscribersOf(normalizedKey);
  const itemWindows = params.itemWindowsOf(normalizedKey || sessionKey);
  const initiatorConnId = opts?.initiatorConnId?.trim() || undefined;
  if (subscribed.size === 0 && !initiatorConnId) {
    return [];
  }
  const auth = peekProcessPlayerOneAuthService();
  const viewers: ChatViewer[] = [];
  for (const connection of params.connections()) {
    // An item's window shows one card or list of the chat, also when the turn began with an answer in it.
    const hasChatOpen =
      (subscribed.has(connection.connId) || connection.connId === initiatorConnId) &&
      !itemWindows.has(connection.connId);
    // A person reading: the web UI or a phone app. The runtime's own connection and a CLI are not.
    if (!hasChatOpen || !isChatUiClient(connection.connect.client)) {
      continue;
    }
    const deviceId = connection.connect.device?.id?.trim() || null;
    const userId =
      connection.internal?.platformToken?.subject ?? ((deviceId && auth?.getUserByDeviceId(deviceId)?.id) || null);
    viewers.push({ deviceId, userId });
  }
  return viewers;
}

/**
 * A top-level chat no person types in, though its key reads as `chat`: one
 * Engram memory sleep, or a webhook's own ingress chat. Neither a reply alert
 * nor a phone's run status is raised for it. A person's own chat with Engram
 * is not a sleep, and a webhook routed into a person's chat is not a hook key:
 * both stay a person's chat.
 */
export function isNotAPersonsChat(sessionKey: string, agentId: string): boolean {
  return isEngramSleepSessionKey(sessionKey) || isHookIngressSessionKeyForAgent(sessionKey, agentId);
}

/**
 * What kind of chat a reply finished in, from the catalogue row and, where the
 * row is missing or the catalogue cannot be read, from the session key alone.
 */
export function readReplyChatFacts(sessionKey: string): ReplyChatFacts {
  let row: ReturnType<typeof sessionIndexGet> = null;
  try {
    row = sessionIndexGet(sessionKey);
  } catch {
    // The catalogue is a cache; without it the key alone still says what kind of chat this is.
  }
  const agentId = row?.agentId || resolveAgentIdFromSessionKey(sessionKey);
  const channel = extractGatewayChannelFromSessionKey(sessionKey);
  let projectId: string | undefined;
  try {
    const resolved = getSessionProjectId(sessionKey)?.trim();
    if (resolved && resolved !== "default") {
      projectId = resolved;
    }
  } catch {
    // Project lookup is best-effort for tagging.
  }
  const pretend = pretendOriginOf({ kind: "agent", agentId, sessionKey });
  const hasParent = Boolean(row?.leadKey?.trim()) || (row?.depth ?? 0) > 0;
  const workerSession = isWorkerReplySessionKey(sessionKey) || hasParent || isNotAPersonsChat(sessionKey, agentId);
  return {
    chatKind: row?.chatKind ?? deriveChatKind(sessionKey),
    agentId,
    agentName: resolveOwnAgentName(loadConfig(), agentId) ?? PRODUCT_NAME,
    onChannel: channel !== undefined && channel !== INTERNAL_MESSAGE_CHANNEL,
    startedElsewhere: (row?.participantCount ?? 0) > 0,
    voiceCallLive: hasDynamicSurface(sessionKey, "voice"),
    ...(projectId ? { projectId } : {}),
    ...(pretend ? { pretend: true } : {}),
    ...(workerSession ? { workerSession: true } : {}),
  };
}

/**
 * Start routed reply alerts for this gateway.
 * Returns a non-blocking `ReplyAlertService` wired to `onChatReplyFinal`.
 */
export function startGatewayReplyAlerts(params: GatewayReplyAlertsParams): ReplyAlertService {
  return createReplyAlertService({
    outbox: createPushOutbox({ log, gateKey: "reply-alert-outbox" }),
    chatFacts: readReplyChatFacts,
    chatViewers: (sessionKey, opts) => listChatViewers(params, sessionKey, opts),
    enabled: () => loadConfig().gateway?.notifications?.replyAlerts?.enabled !== false,
    now: Date.now,
    log,
  });
}
