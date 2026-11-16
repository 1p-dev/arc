/**
 * When a change to a read-only copy takes it again, and what a Copy does with
 * a change it does not take (roll 61, 2026-11-15: changing who could open a
 * frozen copy re-took it, 6 messages to 8; the coordinator, for Frank, the same
 * day: what shows readers less applies at once, what shows them more waits).
 *
 * - **Update copy** (a change that names no setting) takes it again.
 * - **Copy or Live**: Copy to Live takes it at once; Live to Copy takes it
 *   once more, so it freezes as the chat is at that moment, not as the last
 *   refresh left it.
 * - **Show me as Operator** on a Live copy takes it again at once, since it
 *   follows the chat anyway. On a Copy, never taken again, so no newer message
 *   comes in: turning it on applies at once to the stored snapshot
 *   (`snapshot-narrow.ts`), and turning it off waits for Update copy, and the
 *   copy says so.
 * - **How long its link works** and **which files are not shared** never take
 *   it again: the route reads them from the row at each request.
 *
 * Pure: the arm (`arm.ts`) applies it.
 */

import type { ReadonlyContentSettings, ReadonlyWaitingPart } from "./types.js";

/** A copy's settings as the update rule reads them. */
export type ReadonlySettingsState = ReadonlyContentSettings & { live: boolean };

/** What a copy holds beyond the chat, out of all its settings. */
export function readonlyContentOf(settings: ReadonlyContentSettings): ReadonlyContentSettings {
  return { operatorLabel: settings.operatorLabel };
}

/** Whether two sets of settings make the same copy of the same chat. */
export function sameReadonlyContent(a: ReadonlyContentSettings, b: ReadonlyContentSettings): boolean {
  return a.operatorLabel === b.operatorLabel;
}

/** Whether a change from `before` to `after` takes the copy again now; `updateCopy` is Update copy. */
export function retakesOnUpdate(
  before: ReadonlySettingsState,
  after: ReadonlySettingsState,
  updateCopy: boolean,
): boolean {
  if (updateCopy || after.live !== before.live) {
    return true;
  }
  return after.live && !sameReadonlyContent(before, after);
}

/** What showing readers less does to a stored snapshot, and what the snapshot is taken with after. */
export type ReadonlyNarrowing = {
  taken: ReadonlyContentSettings;
  asOperator: boolean;
};

/**
 * The narrowing in a change from what the snapshot was `taken` with to the
 * `next` settings, or null when the change shows readers nothing less. A
 * widening part of the same change is left to wait (`readonlyWaitingFor`).
 */
export function narrowingOf(taken: ReadonlyContentSettings, next: ReadonlyContentSettings): ReadonlyNarrowing | null {
  const asOperator = taken.operatorLabel === "name" && next.operatorLabel === "operator";
  return asOperator ? { taken: { operatorLabel: "operator" }, asOperator } : null;
}

/**
 * What the copy's settings show that its snapshot does not yet, each waiting
 * for Update copy. `taken` is null on a row from before it was kept, whose
 * snapshot was taken with the row's settings.
 */
export function readonlyWaitingFor(
  current: ReadonlyContentSettings,
  taken: ReadonlyContentSettings | null,
): ReadonlyWaitingPart[] {
  if (taken === null) {
    return [];
  }
  return current.operatorLabel === "name" && taken.operatorLabel === "operator" ? ["operator_name"] : [];
}
