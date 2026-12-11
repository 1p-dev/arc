import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { insideSessionPassesOn } from "../agents/tools/policy/inside-session.js";
import { isUnrecordedOperatorDashboardSession, readSourceSessionOrigin } from "../agents/turn-origin.js";
import { resolveCommandAuthorization } from "../auto-reply/command-auth.js";
import type { MsgContext } from "../auto-reply/templating.js";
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
