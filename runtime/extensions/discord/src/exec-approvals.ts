import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import { getExecApprovalReplyMetadata } from "player-one/plugin-sdk/infra-runtime";
import type { ReplyPayload } from "player-one/plugin-sdk/reply-runtime";
import { resolveDiscordAccount } from "./accounts.js";

export function isDiscordExecApprovalClientEnabled(params: {
  cfg: PlayerOneConfig;
  accountId?: string | null;
}): boolean {
  const config = resolveDiscordAccount(params).config.execApprovals;
  return Boolean(config?.enabled && (config.approvers?.length ?? 0) > 0);
}

export function shouldSuppressLocalDiscordExecApprovalPrompt(params: {
  cfg: PlayerOneConfig;
  accountId?: string | null;
  payload: ReplyPayload;
}): boolean {
  return isDiscordExecApprovalClientEnabled(params) && getExecApprovalReplyMetadata(params.payload) !== null;
}
