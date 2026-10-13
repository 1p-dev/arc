import { useCallback, useSyncExternalStore } from "react";

/**
 * Whether the working animation (the cube swarm behind the chat input) plays
 * in this browser. On unless the person turned it off, from the pop-up over
 * the animation or on Admin > User (operator, 2026-10-13: "a little pop up
 * that appears when you hover over the animation that allows a user to turn
 * it off"). Browser-local like the theme: it changes nothing anyone else sees.
 */
export const WORKING_ANIMATION_STORAGE_KEY = "aa:workingAnimation";

const listeners = new Set<() => void>();

export function readWorkingAnimationOn(): boolean {
  try {
    return window.localStorage.getItem(WORKING_ANIMATION_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setWorkingAnimationOn(on: boolean): void {
  try {
    if (on) window.localStorage.removeItem(WORKING_ANIMATION_STORAGE_KEY);
    else window.localStorage.setItem(WORKING_ANIMATION_STORAGE_KEY, "off");
  } catch {
    // Storage refused (private mode, quota): the choice still holds for this page.
    fallback = on;
  }
  listeners.forEach((listener) => listener());
}

let fallback: boolean | null = null;

function snapshot(): boolean {
  return fallback ?? readWorkingAnimationOn();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab of this browser changed it.
  const onStorage = (event: StorageEvent) => {
    if (event.key === WORKING_ANIMATION_STORAGE_KEY || event.key === null) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/** The setting and its setter; every component using it updates together, in every tab. */
export function useWorkingAnimationOn(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, snapshot, () => true);
  const set = useCallback((next: boolean) => setWorkingAnimationOn(next), []);
  return [on, set];
}
