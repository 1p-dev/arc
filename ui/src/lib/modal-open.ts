/**
 * One signal for "a modal owns the keyboard and focus" (live check 2, fault 3). A modal that the thread does not
 * know about (the cards' full-screen picture viewer, the deck's fan) holds it while it is open; the thread reads it
 * before it takes focus or reacts to a key on its own, so a reply that starts while the viewer is open neither
 * pulls focus to the composer nor lets the next Esc stop the reply (the composer's run-start and scroll-to-bottom
 * focus and its Esc-to-stop, components/assistant-ui/thread/composer-input.tsx). Counted, so modals can stack.
 */
import { useLayoutEffect, useSyncExternalStore } from "react";

let held = 0;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

/** Hold the signal while a modal is open; the release returned may be called more than once. */
export function holdModal(): () => void {
  held += 1;
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held -= 1;
    notify();
  };
}

export function isModalOpen(): boolean {
  return held > 0;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether a modal is open, as React state. */
export function useModalOpen(): boolean {
  return useSyncExternalStore(subscribe, isModalOpen, () => false);
}

/** Holds the signal while the component is mounted and `open`, from before the browser paints. */
export function useHoldModal(open = true): void {
  useLayoutEffect(() => (open ? holdModal() : undefined), [open]);
}
