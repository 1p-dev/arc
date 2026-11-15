// Creation-time settlement of where a scheduled task's answers go. The failure
// it prevents is invisible at the moment it is made: a task whose delivery
// cannot resolve runs on time, produces its answer, and has it thrown away at
// dispatch, with nobody told (#482).
//
// A task that NAMED a destination which cannot resolve is refused, quoting the
// resolver, while the person who asked for it is still present to correct it.
// A task that named none is never refused: it delivers to the conversation it
// belongs to when that conversation can receive a channel delivery, and
// otherwise its answers are kept in its run history (delivery "none"), the way
// a task bound to a chat keeps its answer in that chat. It never borrows
// whichever conversation the agent spoke in last (#532).
//
// It reuses resolveDeliveryTarget -- the exact resolver the dispatch path uses,
// with the same implicit-target rule -- so there is no second, weaker judgement
// of what is deliverable. gateway/webhook-create.ts guards agent-created
// webhooks the same way.

import type { PlayerOneConfig } from "../config/config.js";
import { resolveCronDeliveryPlan } from "./delivery-plan.js";
import { resolveDeliveryTarget } from "./isolated-agent/delivery-target.js";
import type { CronDelivery, CronJob } from "./types.js";

export type CronDeliveryPreflightJob = Pick<CronJob, "payload" | "delivery"> &
  Partial<Pick<CronJob, "sessionKey" | "sessionTarget">>;

export type CronDeliveryPreflight =
  | {
      ok: true;
      /**
       * The delivery to store in place of the one asked for: set only when the
       * task named no destination and the conversation it belongs to cannot
       * receive a channel delivery, so its answers stay in its run history.
       */
      delivery?: CronDelivery;
    }
  | { ok: false; reason: string };

/** Did the job itself name where its output goes? "last" is not a name. */
function namesATarget(plan: { channel?: string; to?: string }): boolean {
  if (typeof plan.to === "string" && plan.to.trim()) {
    return true;
  }
  const channel = typeof plan.channel === "string" ? plan.channel.trim() : "";
  return Boolean(channel) && channel !== "last";
}

/**
 * The delivery a task that named no destination is given when its own
 * conversation cannot receive one: nothing is sent and each run's answer is
 * kept in the run log. A failure destination the task set still applies.
 */
function keptInRunHistory(delivery: CronDelivery | undefined): CronDelivery {
  return {
    mode: "none",
    ...(delivery?.failureDestination ? { failureDestination: delivery.failureDestination } : {}),
  };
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
  const named = namesATarget(plan);
  const resolveTarget = params.resolveTarget ?? resolveDeliveryTarget;
  const resolved = await resolveTarget(params.cfg, params.agentId, {
    channel: plan.channel ?? "last",
    to: plan.to,
    accountId: plan.accountId,
    sessionKey: params.job.sessionKey,
    implicitTargetScope: named ? "any-recent-conversation" : "bound-session",
  });
  if (resolved.ok) {
    return { ok: true };
  }
  if (!named) {
    return { ok: true, delivery: keptInRunHistory(params.job.delivery) };
  }
  return {
    ok: false,
    reason: `this task has nowhere to deliver: ${resolved.error.message}`,
  };
}
