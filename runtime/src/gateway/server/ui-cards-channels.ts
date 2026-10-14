/**
 * The gateway's host for cards on channels (`ui-cards/channels/channels.ts`,
 * slice 6): the sends, the edits, who the operator is on a channel, the web
 * card's address, and the door a channel press takes.
 *
 * THE PRESS TAKES THE `agent` DOOR, as the web card's press does when the
 * chat is idle: the same acceptor and lock (`acceptUiResponseAtDoor`), the
 * text and marker composed by the runtime, directive parsing off, the
 * `__playerOne.uiResponse` stamp on the user row and the press key as its
 * client message id, so the append watcher answers the card from the row. It
 * runs in-process on a connection of its own (`cardPressClient`): role
 * operator with the write scope, which is every backend caller's and never
 * owner authority by itself, plus a server-internal mark naming the one card
 * the press may answer, set only here and only after the `crd` path checked
 * the presser against the card's allowed senders and its delivery. The reply
 * goes back to the chat the card was sent to, as a turn on that channel. A
 * presser who is not the operator answers as who they are: the turn declares
 * an external user, which never inherits the session's owner authority.
 *
 * Its own module so the press's connection and parameters are tested without
 * booting a gateway; the gateway hands it the dispatch.
 */

import { type ChannelId, getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveMessageActionDiscoveryForPlugin } from "../../channels/plugins/message-action-discovery.js";
import { dispatchChannelMessageAction } from "../../channels/plugins/message-action-dispatch.js";
import type { PlayerOneConfig } from "../../config/types.player-one.js";
import { getPublicBaseUrl } from "../../flowdown/runtime/capabilities.js";
import { isExecApprovalChatOperatorSender } from "../../infra/exec-approval-chat-approver.js";
import type { CardChannelHost, CardPressTurn } from "../../ui-cards/channels/channels.js";
import { WRITE_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { PROTOCOL_VERSION } from "../protocol/index.js";
import type { GatewayClient } from "../server-methods/types.js";

/** The connection a channel press is dispatched on; see the module comment. */
export function cardPressClient(turn: Pick<CardPressTurn, "uiId" | "channel" | "senderId">): GatewayClient {
  return {
    connect: {
      minProtocol: PROTOCOL_VERSION,
      maxProtocol: PROTOCOL_VERSION,
      client: {
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        displayName: turn.channel,
        version: "internal",
        platform: "node",
        mode: GATEWAY_CLIENT_MODES.BACKEND,
      },
      role: "operator",
      scopes: [WRITE_SCOPE],
    },
    internal: { uiCardChannelPress: { uiId: turn.uiId, channel: turn.channel, senderId: turn.senderId } },
  } as GatewayClient;
}

/** The `agent` request a channel press becomes. */
export function cardPressAgentParams(turn: CardPressTurn): Record<string, unknown> {
  return {
    sessionKey: turn.sessionKey,
    // The door replaces it with the text the acceptor composes; the schema asks for one.
    message: turn.action,
    idempotencyKey: turn.pressKey,
    uiResponse: {
      uiId: turn.uiId,
      round: turn.round,
      revision: turn.revision,
      action: turn.action,
      values: turn.values,
    },
    // The reply goes to the chat the card was sent to, as a turn on that channel.
    deliver: true,
    channel: turn.channel,
    to: turn.to,
    ...(turn.accountId ? { accountId: turn.accountId } : {}),
    ...(turn.threadId ? { threadId: turn.threadId } : {}),
    ...(turn.operator ? {} : { inputProvenance: { kind: "external_user", sourceChannel: turn.channel } }),
  };
}

/** The web card's address: the chat on the instance's public URL, when it has one. */
export function cardWebLink(sessionKey: string, publicBaseUrl: string | null = getPublicBaseUrl()): string | undefined {
  if (!publicBaseUrl || !sessionKey.trim()) {
    return undefined;
  }
  return `${publicBaseUrl}/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

export type GatewayDispatchResult = {
  ok: boolean;
  error?: { message?: string; details?: unknown };
};

export function createCardChannelGatewayHost(params: {
  getConfig: () => PlayerOneConfig;
  channelHasButtons: (channel: string, accountId?: string | null) => boolean;
  /** Runs one gateway method on this connection as a WebSocket request runs; resolves with its first answer. */
  dispatch: (method: string, params: Record<string, unknown>, client: GatewayClient) => Promise<GatewayDispatchResult>;
  warn: (message: string) => void;
  info?: (message: string) => void;
}): CardChannelHost {
  return {
    channelHasButtons: (channel, accountId) => params.channelHasButtons(channel, accountId ?? null),
    textLimit: (channel) => {
      const limit = getChannelPlugin(channel as ChannelId)?.outbound?.textChunkLimit;
      return typeof limit === "number" && limit > 0 ? limit : undefined;
    },
    deliver: async ({ channel, to, accountId, threadId, text, interactive }) => {
      const { deliverOutboundPayloads } = await import("../../infra/outbound/deliver.js");
      const results = await deliverOutboundPayloads({
        cfg: params.getConfig(),
        channel: channel as Parameters<typeof deliverOutboundPayloads>[0]["channel"],
        to,
        ...(accountId ? { accountId } : {}),
        ...(threadId ? { threadId } : {}),
        payloads: [{ text, ...(interactive ? { interactive } : {}) }],
        // A card replayed after a restart would be one its chat has moved past.
        skipQueue: true,
      });
      return results
        .filter((result) => Boolean(result.messageId))
        .map((result) => ({
          messageId: result.messageId,
          conversationId: result.chatId ?? result.channelId ?? result.roomId ?? result.conversationId ?? to,
        }));
    },
    // Through the channel's own `edit` message action, the one the message
    // tool and the operator channel's settle use.
    editMessage: async ({ channel, accountId, conversationId, messageId, text, interactive }) => {
      const plugin = getChannelPlugin(channel as ChannelId);
      const cfg = params.getConfig();
      if (
        !plugin ||
        !resolveMessageActionDiscoveryForPlugin({
          pluginId: plugin.id,
          actions: plugin.actions,
          context: { cfg, accountId: accountId ?? null },
          includeActions: true,
        }).actions.includes("edit")
      ) {
        return false;
      }
      const result = await dispatchChannelMessageAction({
        channel: channel as ChannelId,
        action: "edit",
        cfg,
        accountId: accountId ?? null,
        params: { to: conversationId, messageId, message: text, ...(interactive ? { interactive } : {}) },
      });
      return result !== null;
    },
    isOperatorSender: ({ channel, accountId, senderId, isGroup }) =>
      isExecApprovalChatOperatorSender({
        cfg: params.getConfig(),
        channel,
        ...(accountId ? { accountId } : {}),
        senderId,
        isGroup,
      }),
    pressAsTurn: async (turn) => {
      const result = await params.dispatch("agent", cardPressAgentParams(turn), cardPressClient(turn));
      if (result.ok) {
        return { ok: true };
      }
      const details = result.error?.details;
      const reason =
        details && typeof details === "object" && typeof (details as { reason?: unknown }).reason === "string"
          ? (details as { reason: string }).reason
          : undefined;
      return { ok: false, ...(reason ? { reason } : {}), message: result.error?.message ?? "refused" };
    },
    webLink: (sessionKey) => cardWebLink(sessionKey),
    warn: params.warn,
    ...(params.info ? { info: params.info } : {}),
  };
}
