import { readSourceSessionOrigin } from "../agents/turn-origin.js";
import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { MessageOrigin } from "../sessions/message-origin.js";
import { cronJobOrigin } from "./origin-migration.js";
import type { CronJob, CronJobCreatedBy } from "./types.js";

/**
 * Is a job's recorded creator (`createdBy`: a channel provider and its sender)
 * on that channel's owner list? Asked through the check a live message from
 * that sender takes (`resolveCommandAuthorization`, which `get-reply-run.ts`
 * hands the run as `senderIsOwner` and `ownerAuthoritySource`): a direct
 * message from that sender, on that account. A live owner's message is
 * stamped as the operator's (`sessions/message-origin.ts`,
 * `resolveEntryOrigin`), so the job is too. A sender the check does not find
 * on the list, or a check that fails, is not the owner. It needs the channel
 * plugins loaded (they spell the owner list's entries), so only a run asks it.
 */
export function isCronCreatorChannelOwner(cfg: PlayerOneConfig, createdBy: CronJobCreatedBy): boolean {
  try {
    const ctx = {
      Provider: createdBy.provider,
      Surface: createdBy.provider,
      SenderId: createdBy.senderId,
      From: `${createdBy.provider}:${createdBy.senderId}`,
      // A creator with no account recorded is read on the channel's default account.
      ...(createdBy.accountId ? { AccountId: createdBy.accountId } : {}),
      ChatType: "direct",
    } as MsgContext;
    const auth = resolveCommandAuthorization({ ctx, cfg, commandAuthorized: true });
    return auth.senderIsOwner === true && auth.ownerAuthoritySource !== "none";
  } catch {
    return false;
  }
}

/**
 * The origin a scheduled job's run acts as when the job carries no stamp: the
 * one `cronJobOrigin` gives, the function every migration asks too, here with
 * the owner check the channel plugins make possible. None when nothing shows
 * one, which the run reads as a scheduled job's own origin, outside.
 */
export function scheduledRunOrigin(job: CronJob, cfg: PlayerOneConfig): MessageOrigin | undefined {
  const answer = cronJobOrigin(job, {
    sourceOrigin: readSourceSessionOrigin,
    isChannelOwner: (createdBy) => isCronCreatorChannelOwner(cfg, createdBy),
  });
  return answer.decided ? answer.origin : undefined;
}
