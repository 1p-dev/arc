/**
 * Periodic ticker that fires cron-type flow trigger subscriptions on
 * their declared schedule. Without this, manifests that declare cron
 * triggers (`schedule: "0 9 * * 1-5"`, etc.) get registered in
 * `flow_trigger_state` but never actually run.
 *
 * Approach:
 *   - Every 30 seconds, list all active cron subscriptions.
 *   - For each, use `croner` to find the next fire time after the
 *     subscription's `lastFiredAt` (or `registeredAt`).
 *   - If that next-fire time is <= now, fire the trigger via
 *     `fireCompiledTrigger` and update `lastFiredAt` so we don't
 *     re-fire the same slot on the next tick.
 *   - Single fire per missed slot. We do not catch up multiple missed
 *     fires from a long downtime — if the runtime was down across a
 *     day's worth of slots, we fire the most recent due slot only.
 *
 * Runs single-instance via `_running` guard. Timer is unref'd so it
 * doesn't keep the process alive on its own.
 */

import { Cron } from "croner";
import { getAllFlowTriggerSubscriptions } from "../../flowdown/list.js";
import { fireCompiledTrigger } from "../../flowdown/runtime/trigger-fire.js";
import { flowScheduleFromDeclaration, setFlowTriggerState } from "../../flowdown/store/trigger-registry.js";
import type { FlowTriggerSubscription } from "../../flowdown/store/trigger-registry.js";
import { startPeriodicTask } from "../../infra/periodic-tasks.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";

const TICK_INTERVAL_MS = 30_000;

let _timer: NodeJS.Timeout | null = null;
let _running = false;

// One definition of "the expression this row fires on", shared with the
// registry: a row the registry lists without a schedule is a row this
// scheduler never reads.
function readSchedule(subscription: FlowTriggerSubscription): { expression: string; timezone?: string } | null {
  return flowScheduleFromDeclaration(subscription);
}

/** A parsed schedule, or the parse failure a compiled row carried. */
function parseSchedule(expression: string, timezone: string | undefined): { job: Cron } | { error: string } {
  try {
    return { job: new Cron(expression, timezone ? { timezone } : {}) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Return the next scheduled fire time strictly after `previousFireAt`
 * if it is already due (i.e. <= now). Otherwise return null.
 *
 * Croner's `nextRun(from)` returns the next scheduled fire strictly
 * after `from`. We use the subscription's lastFiredAt (or
 * registeredAt) as `from`, so the first overdue slot since the last
 * fire is what we return. Single fire per missed slot — we don't try
 * to catch up multiple missed fires from long downtime; the next tick
 * will pick up the slot after that.
 */
function findDueSlot(job: Cron, previousFireAt: number, now: number): Date | null {
  try {
    const fromDate = previousFireAt > 0 ? new Date(previousFireAt) : new Date(now - 60_000);
    const slot = job.nextRun(fromDate);
    if (!slot) {
      return null;
    }
    if (slot.getTime() > now) {
      return null;
    }
    return slot;
  } catch {
    return null;
  }
}

async function tick(api: PlayerOnePluginApi): Promise<void> {
  if (_running) {
    return;
  }
  _running = true;
  try {
    const all = await getAllFlowTriggerSubscriptions();
    const now = Date.now();

    for (const subscription of all) {
      if (subscription.type !== "cron") {
        continue;
      }
      if (subscription.state !== "active") {
        continue;
      }

      const schedule = readSchedule(subscription);
      if (!schedule) {
        continue;
      }

      const parsed = parseSchedule(schedule.expression, schedule.timezone);
      if ("error" in parsed) {
        // An expression Croner cannot read would be skipped on every tick
        // forever, silently. Disable the row once, with the reason, so the
        // list shows why it does not fire; a recompile re-registers it.
        const lastError = `unscheduled: the schedule "${schedule.expression}"${schedule.timezone ? ` (${schedule.timezone})` : ""} is not a valid cron expression (${parsed.error}), so the trigger was disabled. Recompile the flow with schedule: "<minute hour day month weekday>".`;
        setFlowTriggerState({ subscription: { ...subscription, lastError }, state: "disabled" });
        api.logger.warn(`[flow-cron] DISABLED trigger ${subscription.flowName}/${subscription.id}: ${lastError}`);
        continue;
      }
      const previousFireAt = subscription.lastFiredAt ?? subscription.registeredAt ?? 0;
      const slot = findDueSlot(parsed.job, previousFireAt, now);
      if (!slot) {
        continue;
      }

      api.logger.info(
        `[flow-cron] firing ${subscription.flowName} trigger ${subscription.id} (schedule="${schedule.expression}" tz=${schedule.timezone ?? "local"}, slot=${slot.toISOString()})`,
      );
      try {
        const outcome = await fireCompiledTrigger(subscription, {
          reason: "cron_tick",
          payload: { scheduledFor: slot.toISOString() },
          trigger: { scheduledFor: slot.toISOString() },
        });
        if (!outcome.ok) {
          api.logger.warn(
            `[flow-cron] fire failed for ${subscription.flowName}/${subscription.id}: ${outcome.error ?? "unknown"}`,
          );
          // A trigger whose flow has no accepted build (or whose artifact
          // vanished) can never succeed until someone recompiles. Left
          // active, it fires into the void on every slot forever (live
          // incident: support-ticket-hourly-response, hourly, silently).
          // Disable it with the failure recorded on its fire history;
          // accepting a new build re-registers the flow's trigger rows
          // active, so this self-heals on the next compile.
          if (
            outcome.code === "no_build" ||
            outcome.code === "artifact_missing" ||
            outcome.code === "execution_project_invalid"
          ) {
            setFlowTriggerState({ subscription, state: "disabled" });
            api.logger.warn(
              `[flow-cron] DISABLED trigger ${subscription.flowName}/${subscription.id} (${outcome.code}) -- it cannot succeed until the flow is recompiled and accepted; flow_build reactivates it`,
            );
          }
        }
      } catch (err) {
        api.logger.warn(
          `[flow-cron] fire threw for ${subscription.flowName}/${subscription.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } finally {
    _running = false;
  }
}

/** One scheduler pass, for tests that need the fire path without the timer. */
export async function runFlowCronTick(api: PlayerOnePluginApi): Promise<void> {
  await tick(api);
}

export function startFlowCronScheduler(api: PlayerOnePluginApi): void {
  if (_timer) {
    return;
  }
  // Run once shortly after startup so a freshly-restarted runtime
  // picks up missed slots without waiting for the first interval.
  setTimeout(() => {
    void tick(api);
  }, 5_000).unref?.();
  // Through the periodic seam, so a block on this scheduler's 30s cadence says
  // so. Its own synchronous work is in a continuation -- the subscription list
  // is awaited before a single cron expression is parsed -- so the prefix this
  // records is nothing and the evidence is the in-flight name.
  _timer = startPeriodicTask({
    name: "flow-cron-scan",
    intervalMs: TICK_INTERVAL_MS,
    run: () => tick(api),
  });
  if (typeof _timer.unref === "function") {
    _timer.unref();
  }
  api.logger.info(`[flow-cron] scheduler started (tick=${TICK_INTERVAL_MS}ms)`);
}

export function stopFlowCronScheduler(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
