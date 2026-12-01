/**
 * Player One AI plans (A-1201-11): what Arc tells the platform through the plan source's `notify`
 * (`plugin-sdk/player-one-plans.ts`), today only "an own account was connected, these plans were removed".
 *
 * An event is kept on the plan check's marker (`pendingEvents`) until the source takes it. A source with no `notify`,
 * one that throws, and one that does not answer within the deadline all leave the event kept, and the next check sends
 * it (`agents/providers/player-one-plans.ts`). Nothing retries by itself: there is no timer and no loop.
 */
import { isValidPlayerOnePlanId } from "../../canon/player-one-plans.js";
import { withTimeout } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PlayerOnePlanEvent, PlayerOnePlanSource } from "../../plugin-sdk/player-one-plans.js";

const log = createSubsystemLogger("agents/player-one-plans");

/** How long the source may take to take one event before it is kept for the next check. */
export const PLAYER_ONE_PLAN_NOTIFY_TIMEOUT_MS = 5_000;

/** The most events kept; the oldest go first (each names every plan it removed, so a later one says as much). */
export const MAX_PENDING_PLAN_EVENTS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** The events a stored marker keeps, checked: anything malformed is dropped. */
export function parsePendingPlanEvents(raw: unknown): PlayerOnePlanEvent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .flatMap((event): PlayerOnePlanEvent[] => {
      if (!isRecord(event) || event.type !== "own-account-connected" || typeof event.at !== "number") {
        return [];
      }
      const planIds = Array.isArray(event.planIds) ? event.planIds.filter(isValidPlayerOnePlanId) : [];
      return planIds.length > 0 ? [{ type: "own-account-connected", planIds, at: event.at }] : [];
    })
    .slice(-MAX_PENDING_PLAN_EVENTS);
}

/** `pending` with `event` added last, the oldest dropped past the cap. */
export function queuePlanEvent(
  pending: readonly PlayerOnePlanEvent[],
  event: PlayerOnePlanEvent,
): PlayerOnePlanEvent[] {
  return [...pending, event].slice(-MAX_PENDING_PLAN_EVENTS);
}

/**
 * Hand the kept events to the source, oldest first, once each. Returns the events still kept: none when the source
 * took them all, else the first it refused and every one after it, in order. Never throws.
 */
export async function sendPendingPlanEvents(
  source: PlayerOnePlanSource | undefined,
  pending: readonly PlayerOnePlanEvent[],
  timeoutMs: number,
): Promise<PlayerOnePlanEvent[]> {
  if (!source?.notify || pending.length === 0) {
    return [...pending];
  }
  // Called as the source's method: a source written as a class keeps its `this`.
  const notify = source.notify.bind(source);
  for (const [index, event] of pending.entries()) {
    try {
      await withTimeout(async () => await notify(event), { timeoutMs, label: "player-one-plan-notify" });
    } catch (err) {
      log.info(
        `evt=plan_event_kept source=${source.id} type=${event.type} kept=${pending.length - index} error=${err instanceof Error ? err.name : "unknown"}`,
      );
      return pending.slice(index);
    }
    log.info(`evt=plan_event_sent source=${source.id} type=${event.type} plans=${event.planIds.length}`);
  }
  return [];
}
