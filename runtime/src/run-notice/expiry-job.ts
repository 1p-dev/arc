/**
 * Registers the run-notice expiry sweep (`expiry-sweep.ts`) on the gateway's
 * maintenance scheduler, with its real effects: the webhook registry's rows,
 * and the durable session-input queue a run's result goes through. Called once
 * at gateway start, after the session-input queue is bound, beside the lock
 * service, which delivers its wakes the same way.
 */

import { narrowNoticeOriginForSession } from "../agents/turn-origin.js";
import { registerMaintenanceJob } from "../gateway/maintenance-scheduler.js";
import { checkRunNoticeSessionLive } from "../gateway/run-notice-liveness.js";
import { listExpiredUnrevokedEndpoints, revokeEndpoint } from "../infra/webhook-endpoints.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { RUN_NOTICE_EXPIRY_SWEEP, sweepExpiredRunNotices, type RunNoticeExpiryDeps } from "./expiry-sweep.js";
import { SESSION_NOTICE_KIND } from "./mint.js";

const log = createSubsystemLogger("run-notice");

function liveDeps(): RunNoticeExpiryDeps {
  return {
    now: Date.now,
    listExpired: (before, limit) => listExpiredUnrevokedEndpoints(SESSION_NOTICE_KIND, before, limit),
    // The same delivery the dispatch uses for the result itself (`gateway/server-http.ts`).
    deliver: async (delivery) =>
      (await import("../agents/session-input/system-delivery.js")).deliverSystemSessionInput(delivery),
    revoke: (id, reason = "expired") => {
      revokeEndpoint(id, reason);
    },
    checkSessionLive: checkRunNoticeSessionLive,
    narrowOrigin: narrowNoticeOriginForSession,
    log,
  };
}

let unregister: (() => void) | null = null;

/**
 * Returns the call that unregisters the job. Idempotent: a registration
 * outlives a scheduler (it is handed to the next), so an in-process gateway
 * restart that calls this again keeps the one job instead of throwing on its
 * name.
 */
export function registerRunNoticeExpirySweep(): () => void {
  unregister ??= registerMaintenanceJob({
    name: "run-notice-expiry",
    label: "Run notice expiry",
    description:
      "Tells a chat when a result link it handed to a run on another machine expires without the run reporting back.",
    intervalMs: RUN_NOTICE_EXPIRY_SWEEP.intervalMs,
    run: async () => {
      await sweepExpiredRunNotices(liveDeps());
    },
    onError: (err) => log.warn(`evt=run-notice-expiry-sweep-failed error=${String(err)}`),
  });
  const registered = unregister;
  return () => {
    registered();
    if (unregister === registered) {
      unregister = null;
    }
  };
}
