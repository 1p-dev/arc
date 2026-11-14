/**
 * The window guard of `input_steps`: what `windows.list` says about the window a list of steps acts on, read
 * before every step.
 *
 * Two things stop a list. A window in front of the target that may be a dialog over it: text typed while a modal
 * is up can land in the field behind it, and a second list sent to the main window while a dialog stood open put
 * an email address into the wrong field (the bench on the operator's PC, 2026-11-14). And a window of that app that
 * was not there when the list began, which is how a "Session expiring" prompt arrives in the middle of a form.
 *
 * A Windows companion that advertises `sidekick.windows:owner` (Sidekick 1.1.0) lists each window's `enabled`
 * state and its `owner`, which say exactly when a window is under a dialog. macOS leaves both out, and an older
 * companion does not advertise them; there the rule falls back to any window of the same app in front.
 */

import { asBoolean, asNumber, asRecord, asString } from "../../cli/nodes-media-utils.js";
import { asId } from "./nodes-screen-capture.js";

/**
 * A row of `windows.list`, in the companion's order: front to back. `enabled` and `owner` (the id of the listed
 * window that owns this one) come from Windows only.
 */
export type SidekickWindowRow = {
  id: string;
  title?: string;
  process?: string;
  pid?: number;
  enabled?: boolean;
  owner?: string;
};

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
    const enabled = asBoolean(entry.enabled);
    const owner = asId(entry.owner);
    return [
      {
        id,
        ...(title ? { title } : {}),
        ...(process ? { process } : {}),
        ...(pid === undefined ? {} : { pid }),
        ...(enabled === undefined ? {} : { enabled }),
        ...(owner ? { owner } : {}),
      },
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
 * Why a list may not act on its window now:
 *
 * - `dialog`: the target takes no input and a window it owns, or else an enabled window of its app, is in front:
 *   a modal over it;
 * - `owned`: the target takes input and a window it owns is in front, a tool window or a modeless dialog;
 * - `disabled`: the target takes no input and no window of its own or its app is listed in front (an untitled
 *   dialog);
 * - `same-app`: without `enabled` and `owner`, any window of the target's app in front of it.
 */
export type WindowStop =
  | { kind: "dialog" | "owned" | "same-app"; window: SidekickWindowRow }
  | { kind: "disabled"; window?: undefined };

/** Whether `target` owns `window`, through any chain of owners the list names. */
function owns(windows: readonly SidekickWindowRow[], target: SidekickWindowRow, window: SidekickWindowRow): boolean {
  const byId = new Map(windows.map((row) => [row.id, row]));
  const seen = new Set<string>();
  let owner = window.owner;
  while (owner !== undefined && !seen.has(owner)) {
    if (owner === target.id) {
      return true;
    }
    seen.add(owner);
    owner = byId.get(owner)?.owner;
  }
  return false;
}

/**
 * What stops a list acting on the target now, or null: the one test of whether a list may act on this window.
 *
 * When the computer advertises the owner fields (`owners`, Windows on Sidekick 1.1.0) and the listing carries the
 * target's `enabled` state, only the exact signal stops it: the target taking no input, which is how Windows marks
 * a window under a modal, or a window it owns in front of it. Another window of the same app in front, a second
 * document of a one-process editor, no longer does.
 *
 * Without them (macOS, an older companion, or fields a computer sends without advertising them) the rule is
 * conservative on purpose: nothing then tells a modal from an ordinary second window, and every element of the
 * window behind a dialog still reads enabled (the bench, 2026-11-14). So any window of that app in front counts,
 * and an ordinary tool window open in front stops a list until it is closed or the list is sent to it.
 *
 * A target the list does not show cannot be judged, and is left to the computer's own answer.
 */
export function windowInFront(
  windows: readonly SidekickWindowRow[],
  targetId: string,
  read: { owners: boolean },
): WindowStop | null {
  const at = windows.findIndex((window) => window.id === targetId);
  if (at < 0) {
    return null;
  }
  const target = windows[at];
  const inFront = windows.slice(0, at);
  if (read.owners && target.enabled !== undefined) {
    const owned = inFront.find((window) => owns(windows, target, window));
    if (target.enabled === false) {
      // A modal the target does not own (a dialog shown with no owner) is named the way the companion names it:
      // an enabled window of the same app in front.
      const shown = owned ?? inFront.find((window) => window.enabled !== false && sameApp(window, target));
      return shown ? { kind: "dialog", window: shown } : { kind: "disabled" };
    }
    return owned ? { kind: "owned", window: owned } : null;
  }
  const ofApp = inFront.find((window) => sameApp(window, target));
  return ofApp ? { kind: "same-app", window: ofApp } : null;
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
