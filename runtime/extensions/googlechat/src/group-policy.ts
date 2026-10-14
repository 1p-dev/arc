import { resolveChannelGroupRequireMention } from "player-one/plugin-sdk/channel-policy";
import type { PlayerOneConfig } from "player-one/plugin-sdk/core";

type GoogleChatGroupContext = {
  cfg: PlayerOneConfig;
  accountId?: string | null;
  groupId?: string | null;
};

export function resolveGoogleChatGroupRequireMention(params: GoogleChatGroupContext): boolean {
  return resolveChannelGroupRequireMention({
    cfg: params.cfg,
    channel: "googlechat",
    groupId: params.groupId,
    accountId: params.accountId,
  });
}
