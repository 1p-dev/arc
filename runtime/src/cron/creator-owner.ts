import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { CronJobCreatedBy } from "./types.js";

/**
 * Is a job's recorded creator (`createdBy`: a channel provider and its sender)
 * on that channel's owner list? Asked through the check a live message from
 * that sender takes (`resolveCommandAuthorization`, which `get-reply-run.ts`
 * hands the run as `senderIsOwner` and `ownerAuthoritySource`): a direct
 * message from that sender, on that account. A live owner's message is
 * stamped as the operator's (`sessions/message-origin.ts`,
 * `resolveEntryOrigin`), so the job is too. A sender the check does not find
 * on the list, or a check that fails, is not the owner.
 */
export function isCronCreatorChannelOwner(cfg: PlayerOneConfig, createdBy: CronJobCreatedBy): boolean {
  try {
    const ctx = {
      Provider: createdBy.provider,
      Surface: createdBy.provider,
      SenderId: createdBy.senderId,
      From: `${createdBy.provider}:${createdBy.senderId}`,
      ...(createdBy.accountId ? { AccountId: createdBy.accountId } : {}),
      ChatType: "direct",
    } as MsgContext;
    const auth = resolveCommandAuthorization({ ctx, cfg, commandAuthorized: true });
    return auth.senderIsOwner === true && auth.ownerAuthoritySource !== "none";
  } catch {
    return false;
  }
}
