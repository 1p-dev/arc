import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { insideSessionPassesOn } from "../agents/tools/policy/inside-session.js";
import { isUnrecordedOperatorDashboardSession, readSourceSessionOrigin } from "../agents/turn-origin.js";
import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { type MessageOrigin, moreOutsideOrigin } from "../sessions/message-origin.js";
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

/** Where a job's text is sent, as `resolveDeliveryTarget` answers it. */
export type CronTextTarget = { channel: string; to?: string; accountId?: string };

/**
 * Whether a job's text goes to the owner's own chat: its target is a person on that channel's owner list, by the check
 * above. A target may carry the channel (`slack:U1`), the kind (`user:456`) or a topic beside the person's id. A group,
 * a channel and a target given by name are nobody's own chat.
 */
export function isCronTargetOwner(cfg: PlayerOneConfig, target: CronTextTarget): boolean {
  const { channel, accountId } = target;
  let id = target.to?.trim() ?? "";
  if (id.toLowerCase().startsWith(`${channel.toLowerCase()}:`)) {
    id = id.slice(channel.length + 1);
  }
  id = id.replace(/^(?:user|dm):/i, "").replace(/:topic:\d+$/i, "");
  return (
    Boolean(id) &&
    isCronCreatorChannelOwner(cfg, { provider: channel, senderId: id, ...(accountId ? { accountId } : {}) })
  );
}

/**
 * Normalize a channel target id for equality checks (strips channel prefix and user/dm prefix).
 * Keeps any `:topic:<n>` suffix intact so distinct topics of one group do not collapse.
 */
export function normalizeCronTargetId(channel: string | undefined, to: string | undefined): string {
  let id = to?.trim() ?? "";
  const normalizedChannel = channel?.trim().toLowerCase() ?? "";
  if (normalizedChannel && id.toLowerCase().startsWith(`${normalizedChannel}:`)) {
    id = id.slice(normalizedChannel.length + 1);
  }
  return id
    .replace(/^(?:user|dm):/i, "")
    .trim()
    .toLowerCase();
}

function splitCronTargetTopic(
  channel: string | undefined,
  to: string | undefined,
  threadId?: string | number,
): { id: string; topic: string } {
  const normalized = normalizeCronTargetId(channel, to);
  const topicMatch = /:topic:(\d+)$/i.exec(normalized);
  const id = topicMatch ? normalized.slice(0, topicMatch.index).trim() : normalized;
  const explicitThread = threadId !== undefined && threadId !== null ? String(threadId).trim().toLowerCase() : "";
  const topic = explicitThread || (topicMatch?.[1]?.toLowerCase() ?? "");
  return { id, topic };
}

/** Whether two resolved or configured cron targets refer to the same channel recipient and topic/thread. */
export function isSameNormalizedCronTarget(
  a: { channel?: string; to?: string; accountId?: string; threadId?: string | number },
  b: { channel?: string; to?: string; accountId?: string; threadId?: string | number },
): boolean {
  const channelA = a.channel?.trim().toLowerCase() || "last";
  const channelB = b.channel?.trim().toLowerCase() || "last";
  if (channelA !== channelB) {
    return false;
  }
  const targetA = splitCronTargetTopic(channelA === "last" ? undefined : channelA, a.to, a.threadId);
  const targetB = splitCronTargetTopic(channelB === "last" ? undefined : channelB, b.to, b.threadId);
  if (!targetA.id || !targetB.id || targetA.id !== targetB.id || targetA.topic !== targetB.topic) {
    return false;
  }
  const acctA = a.accountId?.trim().toLowerCase() ?? "";
  const acctB = b.accountId?.trim().toLowerCase() ?? "";
  return !acctA || !acctB || acctA === acctB;
}

/**
 * A failed job's words for whoever its target is: `reason` for the owner, `chosenPlaceText` where the target is a place
 * picked for failures, the fixed sentence for anyone else.
 */
export function cronFailureTextFor(
  cfg: PlayerOneConfig,
  target: CronTextTarget,
  reason: string,
  chosenPlaceText?: string,
): string {
  return isCronTargetOwner(cfg, target) ? reason : (chosenPlaceText ?? CONTACT_FAILURE_TEXT);
}

/**
 * Whether a job's recorded `makerSessionKey` belongs to an inside, non-sandboxed session
 * of this installation (local, non-shared, non-hosted). Fails closed on any error.
 */
export function isCronMakerSessionInside(sessionKey: string, cfg?: PlayerOneConfig): boolean {
  try {
    if (!insideSessionPassesOn(sessionKey)) {
      return false;
    }
    if (cfg && resolveSandboxRuntimeStatus({ cfg, sessionKey }).sandboxed) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function resolveRuntimeConfig(cfg?: PlayerOneConfig): PlayerOneConfig | undefined {
  if (cfg) {
    return cfg;
  }
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}

/**
 * The origin a scheduled job's run acts as when the job carries no stamp: the
 * one `cronJobOrigin` gives, with the channel-owner check enabled using `cfg`.
 * Structural `makerSessionIsInside` widening is reserved for the one-time upgrade
 * migration only (S3): at runtime, an unstamped `makerSessionKey` only grants
 * operator if its session row positively records `messageOrigin: "operator"`.
 */
export function scheduledRunOrigin(job: CronJob, cfg?: PlayerOneConfig): MessageOrigin | undefined {
  const effectiveCfg = resolveRuntimeConfig(cfg);
  const answer = cronJobOrigin(job, {
    sourceOrigin: readSourceSessionOrigin,
    isOperatorDashboardSession: (sessionKey) => {
      try {
        return isUnrecordedOperatorDashboardSession(sessionKey);
      } catch {
        return false;
      }
    },
    ...(effectiveCfg ? { isChannelOwner: (createdBy) => isCronCreatorChannelOwner(effectiveCfg, createdBy) } : {}),
  });
  return answer.decided ? answer.origin : undefined;
}

/**
 * The effective origin a scheduled job, timer (`sessionInput`), or `systemEvent` acts as
 * when it fires (Design Gate item 4 + B2/S3 rulings):
 * - A malformed job with no payload returns `undefined` (outside).
 * - A non-operator `payload.origin` stays outside (never widened).
 * - An `"operator"` `payload.origin` is kept unless the job's recorded maker/creator explicitly contradicts it as outside.
 * - An absent `payload.origin` falls back to `scheduledRunOrigin` (`writtenBy`, recorded `makerSessionKey` origin,
 *   channel-owner `createdBy`, `sessionKey`, `parentJobMakers`).
 * - No maker recorded -> `undefined` (outside).
 */
export function effectiveCronJobOrigin(job: CronJob, cfg?: PlayerOneConfig): MessageOrigin | undefined {
  if (!job?.payload || typeof job.payload !== "object") {
    return undefined;
  }
  const stamped = job.payload.origin;
  if (stamped !== undefined && stamped !== "operator") {
    return stamped;
  }
  const fromMaker = scheduledRunOrigin(job, cfg);
  if (stamped === "operator") {
    return fromMaker !== undefined && fromMaker !== "operator" ? moreOutsideOrigin(stamped, fromMaker) : "operator";
  }
  return fromMaker;
}
