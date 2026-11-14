/**
 * The window guard of `input_steps`: what `windows.list` says about the window a list of steps acts on, read
 * before every step.
 *
 * Two things stop a list. Another window of the same app in front of the target, which may be a dialog over it:
 * text typed while a modal is up can land in the field behind it, and a second list sent to the main window
 * while a dialog stood open put an email address into the wrong field (the bench on the operator's PC,
 * 2026-11-14). And a window of that app that was not there when the list began, which is how a "Session
 * expiring" prompt arrives in the middle of a form.
 */

import { asNumber, asRecord, asString } from "../../cli/nodes-media-utils.js";
import { asId } from "./nodes-screen-capture.js";

/** A row of `windows.list`, in the companion's order: front to back. */
export type SidekickWindowRow = { id: string; title?: string; process?: string; pid?: number };

/** The rows with what tells one app from another, which the `windows` action's compact view leaves out. */
export function readWindowRows(payload: unknown): SidekickWindowRow[] {
  const rows = asRecord(payload).windows;
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.flatMap((row) => {
    const entry = asRecord(row);
    const id = asId(entry.id);
    if (!id) {
      return [];
    }
    const title = asString(entry.title)?.trim();
    const process = asString(entry.process)?.trim();
    const pid = asNumber(entry.pid);
    return [
      { id, ...(title ? { title } : {}), ...(process ? { process } : {}), ...(pid === undefined ? {} : { pid }) },
    ];
  });
}

/** Two windows of one running app: by process id when both carry one, otherwise by the program's name. */
function sameApp(a: SidekickWindowRow, b: SidekickWindowRow): boolean {
  if (a.pid !== undefined && b.pid !== undefined) {
    return a.pid === b.pid;
  }
  return a.process !== undefined && b.process !== undefined && a.process.toLowerCase() === b.process.toLowerCase();
}

/**
 * The window of the target's own app listed in front of it, or null: the one test of whether a list may act on
 * this window now.
 *
 * Conservative on purpose. The driver says nothing that tells a modal from an ordinary second window: no owner and
 * no enabled state on a listed window, and every element of the window behind a dialog still reads enabled (the
 * bench, 2026-11-14). So any window of that app in front counts, and an ordinary tool window open in front stops
 * a list until it is closed or the list is sent to it. When `windows.list` carries each window's owner and enabled
 * state, this function is where the exact signal goes. A target the list does not show cannot be judged, and is
 * left to the computer's own answer.
 */
export function windowInFront(windows: readonly SidekickWindowRow[], targetId: string): SidekickWindowRow | null {
  const at = windows.findIndex((window) => window.id === targetId);
  if (at <= 0) {
    return null;
  }
  const target = windows[at];
  return windows.slice(0, at).find((window) => sameApp(window, target)) ?? null;
}

/** A window of the target's app that was not open when the list began, or null. */
export function newWindowOfApp(
  windows: readonly SidekickWindowRow[],
  target: SidekickWindowRow,
  before: ReadonlySet<string>,
): SidekickWindowRow | null {
  return windows.find((window) => !before.has(window.id) && sameApp(window, target)) ?? null;
}

/** A window as a stop line names it: `"Session expiring" (window 5678)`. */
export function describeWindowRow(window: SidekickWindowRow): string {
  return window.title ? `"${window.title}" (window ${window.id})` : `window ${window.id}`;
}
