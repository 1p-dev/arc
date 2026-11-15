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
 * - **What readers see** on a Live copy: every change takes it again at once,
 *   since it follows the chat anyway.
 * - **What readers see** on a Copy, never taken again, so no newer message
 *   comes in:
 *   - narrowing applies at once to the stored snapshot (`snapshot-narrow.ts`):
 *     Include tool details off, Show me as Operator on, Include files off, and
 *     files taken off the picks;
 *   - widening waits for Update copy, and the copy says what waits: tool
 *     details or files on, the operator's name back, files added.
 * - **Who can open it** and **how long its link works** never take it again:
 *   the route reads them from the row at each request.
 *
 * Pure: the arm (`arm.ts`) applies it.
 */

import type { ReadonlyAccess, ReadonlyContentSettings, ReadonlyFilePick, ReadonlyWaitingPart } from "./types.js";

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

/** What showing readers less does to a stored snapshot, and what the snapshot is taken with after. */
export type ReadonlyNarrowing = {
  /** What the snapshot holds once narrowed; with `keepFiles`, its picks are those the snapshot had. */
  taken: ReadonlyContentSettings;
  stripToolDetails: boolean;
  asOperator: boolean;
  /** The picks whose files stay offered, in this order ([] for none), or null to leave them as they are. */
  keepFiles: ReadonlyFilePick[] | null;
};

/**
 * The narrowing in a change from what the snapshot was `taken` with to the
 * `next` settings, or null when the change shows readers nothing less. A
 * widening part of the same change is left to wait (`readonlyWaitingFor`).
 */
export function narrowingOf(taken: ReadonlyContentSettings, next: ReadonlyContentSettings): ReadonlyNarrowing | null {
  const stripToolDetails = taken.includeToolDetails && !next.includeToolDetails;
  const asOperator = taken.operatorLabel === "name" && next.operatorLabel === "operator";
  let keepFiles: ReadonlyFilePick[] | null = null;
  let files: Pick<ReadonlyContentSettings, "includeFiles" | "files"> = {
    includeFiles: taken.includeFiles,
    files: taken.files,
  };
  if (taken.includeFiles && !next.includeFiles) {
    keepFiles = [];
    files = { includeFiles: false, files: next.files };
  } else if (taken.includeFiles && next.includeFiles && next.files !== null && !samePicks(taken.files, next.files)) {
    // A list of picks in place of the tabs or another list: the files not on it go now, and one
    // on it that the snapshot lacks waits.
    keepFiles = next.files;
    files = { includeFiles: true, files: next.files };
  }
  if (!stripToolDetails && !asOperator && keepFiles === null) {
    return null;
  }
  return {
    taken: {
      includeToolDetails: stripToolDetails ? false : taken.includeToolDetails,
      operatorLabel: asOperator ? "operator" : taken.operatorLabel,
      ...files,
    },
    stripToolDetails,
    asOperator,
    keepFiles,
  };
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
  const waiting: ReadonlyWaitingPart[] = [];
  if (current.includeToolDetails && !taken.includeToolDetails) {
    waiting.push("tool_details");
  }
  if (current.operatorLabel === "name" && taken.operatorLabel === "operator") {
    waiting.push("operator_name");
  }
  if (current.includeFiles && (!taken.includeFiles || !samePicks(current.files, taken.files))) {
    waiting.push("files");
  }
  return waiting;
}
