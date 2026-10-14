// Creation-time check that a scheduled task can reach the destination it
// claims. The failure it prevents is invisible at the moment it is made: a task
// whose delivery cannot resolve runs on time, produces its answer, and has it
// thrown away at dispatch, with nobody told (#482). Refusing while the person
// who asked for the task is still present turns that into one sentence they can
// act on.
//
// It reuses resolveDeliveryTarget -- the exact resolver the dispatch path uses,
// with the same implicit-target rule -- so there is no second, weaker judgement
// of what is deliverable. gateway/webhook-create.ts guards agent-created
// webhooks the same way.

import type { PlayerOneConfig } from "../config/config.js";
import { resolveCronDeliveryPlan } from "./delivery.js";
import { resolveDeliveryTarget } from "./isolated-agent/delivery-target.js";
import type { CronJob } from "./types.js";

export type CronDeliveryPreflightJob = Pick<CronJob, "payload" | "delivery"> &
  Partial<Pick<CronJob, "sessionKey" | "sessionTarget">>;

export type CronDeliveryPreflight = { ok: true } | { ok: false; reason: string };

/** Did the job itself name where its output goes? "last" is not a name. */
function namesATarget(plan: { channel?: string; to?: string }): boolean {
  if (typeof plan.to === "string" && plan.to.trim()) {
    return true;
  }
  const channel = typeof plan.channel === "string" ? plan.channel.trim() : "";
  return Boolean(channel) && channel !== "last";
}

export async function checkCronDeliveryResolvable(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  job: CronDeliveryPreflightJob;
  resolveTarget?: typeof resolveDeliveryTarget;
}): Promise<CronDeliveryPreflight> {
  const plan = resolveCronDeliveryPlan(params.job as CronJob);
  // Webhook delivery is validated by its own URL check, and a task with no
  // channel delivery has nothing to resolve.
  if (plan.mode !== "announce" || !plan.requested) {
    return { ok: true };
  }
  const resolveTarget = params.resolveTarget ?? resolveDeliveryTarget;
  const resolved = await resolveTarget(params.cfg, params.agentId, {
    channel: plan.channel ?? "last",
    to: plan.to,
    accountId: plan.accountId,
    sessionKey: params.job.sessionKey,
    implicitTargetScope: namesATarget(plan) ? "any-recent-conversation" : "bound-session",
  });
  if (resolved.ok) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `this task has nowhere to deliver: ${resolved.error.message}`,
  };
}
