import { resolveChannelEventOrigin, type ChannelEventOrigin } from "player-one/plugin-sdk/command-auth";
import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";

/** A Discord chat that is no direct message is a server channel or a group. */
export function resolveDiscordSystemEventOrigin(params: {
  cfg?: PlayerOneConfig;
  accountId?: string;
  isDirectMessage: boolean;
  senderId?: string;
  sessionKey: string;
}): ChannelEventOrigin {
  const { isDirectMessage, ...event } = params;
  return resolveChannelEventOrigin({
    ...event,
    channel: "discord",
    chatType: isDirectMessage ? "direct" : "group",
  });
}
