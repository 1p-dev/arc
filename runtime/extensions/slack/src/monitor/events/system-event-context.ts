import { resolveChannelEventOrigin, type ChannelEventOrigin } from "player-one/plugin-sdk/command-auth";
import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import { logVerbose } from "player-one/plugin-sdk/runtime-env";
import { authorizeSlackSystemEventSender } from "../auth.js";
import { resolveSlackChannelLabel } from "../channel-config.js";
import type { SlackMonitorContext } from "../context.js";

const CHAT_TYPES: Record<string, "direct" | "group" | "channel"> = {
  im: "direct",
  mpim: "group",
  group: "group",
  channel: "channel",
};

export function resolveSlackSystemEventOrigin(params: {
  cfg?: PlayerOneConfig;
  accountId?: string;
  channelType?: string | null;
  senderId?: string;
  sessionKey: string;
}): ChannelEventOrigin {
  const { channelType, ...event } = params;
  return resolveChannelEventOrigin({
    ...event,
    channel: "slack",
    chatType: CHAT_TYPES[channelType?.trim().toLowerCase() ?? ""],
  });
}

export type SlackAuthorizedSystemEventContext = {
  channelLabel: string;
  sessionKey: string;
  origin: ChannelEventOrigin;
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
