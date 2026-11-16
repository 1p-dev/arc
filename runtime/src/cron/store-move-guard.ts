/**
 * Where the scheduler keeps its jobs (`cron.store`) is the operator's to
 * change. A job's `writtenBy`, `payload.origin` and `createdBy` say who wrote
 * it and whose turn it acts as, and the store is out of agents' file tools for
 * that reason (cron/protect-store.ts); a store moved onto a file an agent wrote
 * would load the jobs it stamped. The config writes (`config.set`, `patch`,
 * `apply`) refuse a move from any connection but the operator's own, as
 * `cron/written-by.ts` stamps a job, and `site_admin` refuses it outright. A
 * leaf, so those writers do not take on the file policy's imports.
 */

/** The config key the store's place is under. */
export const CRON_STORE_PATH = "cron.store";

export const CRON_STORE_MOVE_REFUSAL =
  "where the scheduler keeps its jobs is the operator's to change, from their own connection, as the jobs' stamps are";

/** Whether a config write sets, changes or clears `cron.store`. */
export function movesCronStore(before: unknown, after: unknown): boolean {
  return storeOf(before) !== storeOf(after);
}

function storeOf(config: unknown): unknown {
  const cron = config && typeof config === "object" ? (config as { cron?: unknown }).cron : undefined;
  return cron && typeof cron === "object" ? (cron as { store?: unknown }).store : undefined;
}
