import { resolveCommandAuthorization } from "player-one/plugin-sdk/command-auth";
import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import { logVerbose } from "player-one/plugin-sdk/runtime-env";
import { authorizeSlackSystemEventSender } from "../auth.js";
import { resolveSlackChannelLabel } from "../channel-config.js";
import type { SlackMonitorContext } from "../context.js";

export type SlackSystemEventOrigin = "operator" | "contact" | "direct" | "group";

export function resolveSlackSystemEventOrigin(params: {
  cfg?: PlayerOneConfig;
  accountId?: string;
  channelType?: string | null;
  senderId?: string;
  sessionKey: string;
}): SlackSystemEventOrigin {
  const normalizedType = params.channelType?.trim().toLowerCase();
  if (normalizedType === "channel" || normalizedType === "group" || normalizedType === "mpim") {
    return "group";
  }
  const isDirect = normalizedType === "im";
  const senderId = params.senderId?.trim();
  if (isDirect && senderId && params.cfg) {
    try {
      const auth = resolveCommandAuthorization({
        ctx: {
          Provider: "slack",
          Surface: "slack",
          OriginatingChannel: "slack",
          AccountId: params.accountId,
          ChatType: "direct",
          From: `slack:${senderId}`,
          SenderId: senderId,
        },
        cfg: params.cfg,
        commandAuthorized: true,
      });
      if (auth.senderIsOwner === true && auth.ownerAuthoritySource !== "none") {
        return "operator";
      }
    } catch {
      // Fail closed to outside contact origin.
    }
  }
  const tokens = new Set(params.sessionKey.trim().toLowerCase().split(":").filter(Boolean));
  if (tokens.has("group") || tokens.has("channel")) {
    return "group";
  }
  if (isDirect && (tokens.has("direct") || tokens.has("dm"))) {
    return "direct";
  }
  return "contact";
}

export type SlackAuthorizedSystemEventContext = {
  channelLabel: string;
  sessionKey: string;
  origin: SlackSystemEventOrigin;
};

export async function authorizeAndResolveSlackSystemEventContext(params: {
  ctx: SlackMonitorContext;
  senderId?: string;
  channelId?: string;
  channelType?: string | null;
  eventKind: string;
}): Promise<SlackAuthorizedSystemEventContext | undefined> {
  const { ctx, senderId, channelId, channelType, eventKind } = params;
  const auth = await authorizeSlackSystemEventSender({
    ctx,
    senderId,
    channelId,
    channelType,
  });
  if (!auth.allowed) {
    logVerbose(
      `slack: drop ${eventKind} sender ${senderId ?? "unknown"} channel=${channelId ?? "unknown"} reason=${auth.reason ?? "unauthorized"}`,
    );
    return undefined;
  }

  const channelLabel = resolveSlackChannelLabel({
    channelId,
    channelName: auth.channelName,
  });
  const sessionKey = ctx.resolveSlackSystemEventSessionKey({
    channelId,
    channelType: auth.channelType,
    senderId,
  });
  const origin = resolveSlackSystemEventOrigin({
    cfg: ctx.cfg,
    accountId: ctx.accountId,
    channelType: auth.channelType ?? channelType,
    senderId,
    sessionKey,
  });
  return {
    channelLabel,
    sessionKey,
    origin,
  };
}
