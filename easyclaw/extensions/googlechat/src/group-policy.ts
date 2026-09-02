import { resolveChannelGroupRequireMention } from "easy/plugin-sdk/channel-policy";
import type { EasyConfig } from "easy/plugin-sdk/core";

type GoogleChatGroupContext = {
  cfg: EasyConfig;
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
