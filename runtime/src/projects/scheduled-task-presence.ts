import { registerProjectEntityPresenceCheck } from "./entity-presence.js";

/**
 * The part of the cron service this check needs, so the project store keeps no
 * dependency on the cron module itself.
 */
export type ScheduledTaskSource = {
  hasLoadedStore(): boolean;
  getJob(id: string): unknown;
};

/**
 * Teach the project store which scheduled tasks still exist.
 *
 * The cron service already holds its job store in memory, so this asks the
 * owner rather than re-reading `jobs.json` and inventing a second source of
 * truth. Pass a getter rather than the service: a config reload rebuilds it,
 * and a captured instance would go on answering from the stopped one.
 */
export function registerScheduledTaskProjectEntityPresenceCheck(
  readCronService: () => ScheduledTaskSource | null,
): void {
  registerProjectEntityPresenceCheck("scheduled_task", (entityId) => {
    const cron = readCronService();
    // Throwing reads as "unknown", which keeps membership writable. A service
    // that is disabled or has not loaded its store yet knows nothing about any
    // task, and must not be able to report every one of them as deleted.
    if (!cron?.hasLoadedStore()) {
      throw new Error("cron_store_unavailable");
    }
    return cron.getJob(entityId) !== undefined;
  });
}
