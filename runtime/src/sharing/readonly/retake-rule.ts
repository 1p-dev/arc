/**
 * When a change to a read-only copy takes it again (roll 61, 2026-11-15:
 * changing who could open a frozen copy re-took it, 6 messages to 8).
 *
 * - **Update copy** (a change that names no setting) takes it again.
 * - **Copy or Live**: Copy to Live takes it at once; Live to Copy takes it
 *   once more, so it freezes as the chat is at that moment, not as the last
 *   refresh left it.
 * - **What readers see** (Include tool details, Show me as Operator, Include
 *   files and the picks): a Live copy takes it again at once, since it follows
 *   the chat anyway; a Copy keeps the snapshot it has, and the change waits for
 *   Update copy ("Update copy to apply"), so a frozen copy never takes in newer
 *   messages unasked.
 * - **Who can open it** and **how long its link works** never take it again:
 *   the route reads them from the row at each request.
 *
 * Pure: the arm (`arm.ts`) applies it.
 */

import type { ReadonlyAccess, ReadonlyContentSettings } from "./types.js";

/** A copy's settings as the update rule reads them. */
export type ReadonlySettingsState = ReadonlyContentSettings & { live: boolean; access: ReadonlyAccess };

/** What a copy holds beyond the chat, out of all its settings. */
export function readonlyContentOf(settings: ReadonlyContentSettings): ReadonlyContentSettings {
  return {
    includeToolDetails: settings.includeToolDetails,
    operatorLabel: settings.operatorLabel,
    includeFiles: settings.includeFiles,
    files: settings.files === null ? null : settings.files.map(({ workspaceId, path }) => ({ workspaceId, path })),
  };
}

function samePicks(a: ReadonlyContentSettings["files"], b: ReadonlyContentSettings["files"]): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    a.length === b.length && a.every((pick, i) => pick.workspaceId === b[i]?.workspaceId && pick.path === b[i]?.path)
  );
}

/** Whether two sets of settings make the same copy of the same chat. With files off, the picks are not read. */
export function sameReadonlyContent(a: ReadonlyContentSettings, b: ReadonlyContentSettings): boolean {
  return (
    a.includeToolDetails === b.includeToolDetails &&
    a.operatorLabel === b.operatorLabel &&
    a.includeFiles === b.includeFiles &&
    (!a.includeFiles || samePicks(a.files, b.files))
  );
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

/**
 * Whether the copy's settings say more than its snapshot holds: a Copy whose
 * reader-facing settings changed since it was taken. `taken` is null on a row
 * from before it was kept, whose snapshot was taken with the row's settings.
 */
export function readonlyUpdatePending(
  current: ReadonlyContentSettings,
  taken: ReadonlyContentSettings | null,
): boolean {
  return taken !== null && !sameReadonlyContent(current, taken);
}
