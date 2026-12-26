import type { SettingsRefusalRetry } from "../owner-notice.js";
import { locked } from "./locked.js";
import type { CronServiceState } from "./state.js";
import { ensureLoaded } from "./store.js";

/**
 * What Arc does next about a job refused because its agent's settings could not be read, from the stored job as it is
 * now. `sinceMs` names the stretch of refusals asked about (`state.settingsUnreadableSinceMs`).
 *
 * Null when there is nothing to tell of it: the job is gone, has run or was turned on afresh since, or its next try is
 * running at this moment and will say for itself. `unknown` whenever another try cannot be promised for certain.
 */
export async function readSettingsRefusalRetry(
  state: CronServiceState,
  jobId: string,
  sinceMs: number,
): Promise<SettingsRefusalRetry | null> {
  try {
    return await locked(state, async () => {
      await ensureLoaded(state, { forceReload: true, skipRecompute: true });
      const job = state.store?.jobs.find((entry) => entry.id === jobId);
      if (!job || job.state.settingsUnreadableSinceMs !== sinceMs || typeof job.state.runningAtMs === "number") {
        return null;
      }
      if (!job.enabled) {
        return "switched-off";
      }
      if (state.stopped) {
        // The scheduler that takes over reads its own settings, and may be switched off by them.
        return "unknown";
      }
      if (!state.deps.cronEnabled) {
        return "scheduler-off";
      }
      return typeof job.state.nextRunAtMs === "number" ? "scheduled" : "unknown";
    });
  } catch (err) {
    state.deps.log.warn({ jobId, err: String(err) }, "cron: could not read what happens next to a refused job");
    return "unknown";
  }
}
