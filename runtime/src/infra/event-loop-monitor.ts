/**
 * The event-loop lag monitor: one interval per process, whatever happens next.
 *
 * SIGUSR1 is an in-process reload on this runtime (`cli/gateway-cli/run-loop.ts`
 * closes the server and calls `start()` again in the same process), and the
 * config-change route reaches the same signal through `emitGatewayRestart()`.
 * `startGatewayServer` runs `runEasyBootSequence` on every one of those passes,
 * so a boot step that creates a timer without a guard creates another one per
 * reload. This monitor was that step: after one reload the journal carried the
 * blocked warnings in pairs, and the count grew with the restarts
 * (https://github.com/agency-agent/agency-agent/issues/685).
 *
 * The guard is first-call-wins rather than dispose-and-restart, because the
 * monitor holds nothing that belongs to a particular boot -- the logger is the
 * gateway's module-scoped subsystem logger, the same object on every pass -- and
 * a restart would reset the lag baseline for no gain.
 *
 * The handle lives on a `resolveGlobalSingleton` slot rather than in module
 * scope, like every other boot-once registration in this tree
 * (`sessions/passthrough-reaper.ts`, `events/init.ts`,
 * `platform/component-versions.ts`): a module evaluated twice would otherwise
 * start a second interval that the first evaluation's guard cannot see.
 */

import type { PluginLogger } from "../plugins/types.js";
import { takeBusiestLaneSinceLastRead } from "../process/command-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { type LoopHolderActivity, takeBusiestLoopHolderSinceLastRead } from "./loop-holders.js";

/** How often the monitor samples the loop. */
export const EVENT_LOOP_CHECK_MS = 200;

/** Lag above this (beyond the sampling interval) is worth a line in the log. */
export const EVENT_LOOP_BLOCKED_THRESHOLD_MS = 200;

type EventLoopMonitorState = {
  handle: ReturnType<typeof setInterval> | null;
};

const state = resolveGlobalSingleton<EventLoopMonitorState>(
  Symbol.for("easy.infra.event-loop-monitor"),
  (): EventLoopMonitorState => ({ handle: null }),
);

/**
 * The busier of the queue's own per-lane accounting and everything outside it.
 *
 * Two windows rather than one shared map, because `process/command-queue.ts` is
 * a leaf that every entrypoint and every plugin seam pulls in, and it should not
 * take an import for a diagnostic it does not use. They are drained together and
 * compared here, which is the only place either is read.
 */
function pickBusier(lane: LoopHolderActivity | null, holder: LoopHolderActivity | null): LoopHolderActivity | null {
  if (!lane) {
    return holder;
  }
  if (!holder) {
    return lane;
  }
  return holder.ms > lane.ms ? holder : lane;
}

/**
 * Start the lag monitor. Idempotent: a second call while one is running is a
 * no-op, so a reload keeps the monitor it already has instead of adding one.
 */
export function startEventLoopMonitor(log: Pick<PluginLogger, "warn">): void {
  if (state.handle) {
    return;
  }
  let lastCheck = Date.now();
  const handle = setInterval(() => {
    const now = Date.now();
    const lag = now - lastCheck - EVENT_LOOP_CHECK_MS;
    lastCheck = now;
    // Both drained on every tick, warning or not: the record has to describe the
    // last sampling window, not everything since the last block -- and draining
    // only the one that would have won leaves the other accumulating.
    const busiestLane = takeBusiestLaneSinceLastRead();
    const busiestHolder = takeBusiestLoopHolderSinceLastRead();
    const busiest = pickBusier(
      busiestLane ? { name: busiestLane.lane, holds: busiestLane.tasks, ms: busiestLane.ms } : null,
      busiestHolder,
    );
    if (lag > EVENT_LOOP_BLOCKED_THRESHOLD_MS) {
      // Naming a suspect is the whole point. `[event-loop] blocked for 11023ms`
      // cost three releases on its own, because every other timing in the log is
      // wall time measured across awaits and inflates with the congestion --
      // a 244-file workspace crawl reported 12842ms in that window and had
      // contributed nothing to it. A holder's time is work that actually ran:
      // a queued lane task under its lane name, a synchronous section outside
      // the queue under its own call site and outcome.
      const suspect = busiest
        ? `; busiest holder in that window: ${busiest.name} (${busiest.holds} hold(s), ${busiest.ms}ms)`
        : "";
      log.warn(`[event-loop] blocked for ${lag}ms (check interval: ${EVENT_LOOP_CHECK_MS}ms${suspect})`);
    }
  }, EVENT_LOOP_CHECK_MS);
  // Never the reason a process stays alive.
  handle.unref?.();
  state.handle = handle;
}

/** Stop the monitor. Safe to call when none is running. */
export function stopEventLoopMonitor(): void {
  if (!state.handle) {
    return;
  }
  clearInterval(state.handle);
  state.handle = null;
}

/** Whether a monitor is currently running in this process. */
export function isEventLoopMonitorRunning(): boolean {
  return state.handle !== null;
}
