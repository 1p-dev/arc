import type { ExecElevatedDefaults } from "../../agents/bash-tools.exec-types.js";
/**
 * What elevation a scheduled run carries, and who granted it.
 *
 * Elevation is a per-run decision (`ExecToolDefaults.elevated`). A scheduled run
 * resolves it from the job's OWNER through the one shared resolver every entry
 * point uses (`agents/exec-elevation-owner.ts`): the same pure function of the
 * config, the agent and the owner identity that a chat turn and a spawned child
 * resolve through. So a scheduled run gets exactly what the owner gets typing
 * the same command in their own chat, and the thing that grants it is the
 * `tools.elevated.allowFrom.<provider>` entry the operator already wrote. There
 * is no cron-shaped provider key, because inventing one would be a grant nobody
 * asked for.
 *
 * The owner is read most-specific-first (`resolveSessionOwnerIdentity`):
 * `job.createdBy` (the channel identity stamped by the creating turn, the only
 * thing that identifies the owner of a task made in a dashboard chat), then the
 * direct peer in `job.sessionKey` (a task made in a channel DM), then a
 * dashboard or main session key, which is a webchat identity with no sender and
 * so resolves only against a `tools.elevated.allowFrom.webchat` wildcard.
 *
 * The level the owner resolves at travels with the run, and what it MEANS is the
 * exec table's business (`agents/bash-tools.exec-elevation.ts`): an inherited
 * level is availability, so only `full` elevates a command that did not ask, and
 * a scheduled run that does ask at `on` or `ask` is refused by name instead of
 * being held for an approval nobody can answer.
 *
 * Fails closed on every uncertainty: a job whose owner is none of those (a group
 * or channel room, a subagent key, no session key at all) resolves nothing and
 * stays exactly as it was, and so does a job whose payload says
 * `elevated: "off"`.
 */
import {
  isSenderlessDashboardOwner,
  operatorCreatedBy,
  operatorOwner,
  resolveOwnerExecElevation,
  resolveSessionOwnerIdentity,
} from "../../agents/exec-elevation-owner.js";
import type { ElevatedLevel } from "../../auto-reply/thinking.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import type { CronJob } from "../types.js";

export type CronRunElevation = {
  /** What the run passes to the embedded runner. `undefined` = resolved none. */
  defaults?: ExecElevatedDefaults;
  /** One phrase for the run's start log line. */
  decision: string;
  /**
   * Set when the job named no owner and the operator was assumed for this
   * run: the stamp the runner writes onto the job so every later run reads
   * the same owner instead of assuming it again (operator ruling 2026-09-11).
   */
  ownerAssumed?: { provider: string; senderId: string };
};

export function resolveCronRunElevation(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  job: Pick<CronJob, "createdBy" | "sessionKey" | "payload">;
  /** A bound job's conversation may carry a level the operator set in chat. */
  sessionElevatedLevel?: string;
  /** `agents.defaults.elevatedDefault`, merged with the agent's own override. */
  agentElevatedDefault?: ElevatedLevel;
}): CronRunElevation {
  const jobMode = params.job.payload.kind === "agentTurn" ? params.job.payload.elevated : undefined;
  if (jobMode === "off") {
    return { decision: 'unresolved (job elevated="off")' };
  }
  const readOwner = resolveSessionOwnerIdentity({ sessionKey: params.job.sessionKey, createdBy: params.job.createdBy });
  // A job that names no owner (a subagent or room key, no createdBy: every job
  // created before 0.3.205, and any created through a route that stamps none)
  // is the operator's. It used to resolve nothing, which since 0.3.205 meant
  // every allowlist miss was refused with "nobody to ask" (mai, 2026-09-11).
  const owner = readOwner ?? operatorOwner();
  const ownerAssumed = readOwner ? undefined : operatorCreatedBy();
  const resolved = resolveOwnerExecElevation({
    cfg: params.cfg,
    agentId: params.agentId,
    owner,
    sessionElevatedLevel: params.sessionElevatedLevel,
    agentElevatedDefault: params.agentElevatedDefault,
    // A scheduled run is unattended: "on" would ask an approval nobody can
    // answer, so the operator's own sender-less identity runs at "full" when
    // nothing named a level (a person on a channel keeps their own level).
    fallbackLevel: isSenderlessDashboardOwner(owner) ? "full" : undefined,
  });
  if (resolved.defaults?.allowed) {
    return ownerAssumed
      ? { ...resolved, ownerAssumed, decision: `${resolved.decision} [job named no owner: operator assumed, stamped]` }
      : resolved;
  }
  // A dashboard identity has no sender, so a refusal here is not a refusal of
  // anybody: there was no person to put in front of the allow-list. Report it as
  // the absence it is, which is also what every scheduled run did before.
  if (isSenderlessDashboardOwner(owner)) {
    return { decision: `unresolved (dashboard job: no sender and no ${INTERNAL_MESSAGE_CHANNEL} wildcard)` };
  }
  return resolved;
}
