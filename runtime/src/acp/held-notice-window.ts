/**
 * How often a harness's lead hears that the harness is held (`harness-held-notice.ts`).
 *
 * Every input queued for a held harness fails on its own: a run's result, an ended wait, a message. A lead that sent
 * none of them needs to know once that its harness is held, not once per input, since each notice wakes it. So the
 * first one opens a window for that harness, lead and reason, and the next is told after the window, or as soon as the
 * harness has worked again in between.
 */

/** One notice per harness, lead and reason in this window. */
export const HELD_NOTICE_WINDOW_MS = 10 * 60_000;

/** When each window opened, by harness and then by lead and reason. In memory: a restart tells a lead once more. */
const windows = new Map<string, Map<string, number>>();

function slot(key: string): string {
  return key.trim().toLowerCase();
}

function forgetClosedWindows(now: number): void {
  for (const [harness, opened] of windows) {
    for (const [key, at] of opened) {
      if (now - at >= HELD_NOTICE_WINDOW_MS) {
        opened.delete(key);
      }
    }
    if (opened.size === 0) {
      windows.delete(harness);
    }
  }
}

export type HeldNoticeSlot = { harness: string; target: string; reason: string };

function windowKey(notice: HeldNoticeSlot): string {
  return `${slot(notice.target)}\n${notice.reason}`;
}

/** Whether this target was told of this harness, for this reason, inside the window. */
export function heldNoticeIsRecent(notice: HeldNoticeSlot, now: number): boolean {
  forgetClosedWindows(now);
  return windows.get(slot(notice.harness))?.has(windowKey(notice)) === true;
}

/** Open the window as a notice goes out. Returns how to close it again when the notice could not be delivered. */
export function openHeldNoticeWindow(notice: HeldNoticeSlot, now: number): () => void {
  const harness = slot(notice.harness);
  const key = windowKey(notice);
  const opened = windows.get(harness) ?? new Map<string, number>();
  const before = opened.get(key);
  opened.set(key, now);
  windows.set(harness, opened);
  return () => {
    if (windows.get(harness) !== opened || opened.get(key) !== now) {
      return;
    }
    if (before === undefined) {
      opened.delete(key);
    } else {
      opened.set(key, before);
    }
  };
}

/** The harness worked again: the next time it is held is news. */
export function forgetHeldNotices(harness: string): void {
  windows.delete(slot(harness));
}

/** Test seam: forget every window. */
export function resetHeldNoticeWindows(): void {
  windows.clear();
}
