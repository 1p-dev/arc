import { useEffect } from "react";
import NoSleep from "@zakj/no-sleep";

/**
 * Screen wake lock backed by @zakj/no-sleep: the Screen Wake Lock API where it
 * genuinely works, and a hidden-video fallback elsewhere -- old browsers, and
 * iOS home-screen PWAs, where navigator.wakeLock exists but does not keep the
 * screen on before iOS 18.4 (the trap our previous native-only hook fell into).
 *
 * One module-level instance, ref-counted. The video fallback appends a <video>
 * to <body> per instance, and double-enabling the native path orphans a
 * still-held sentinel (the screen would then never sleep again), so
 * enable/disable must only fire on the 0<->1 holder transitions.
 */

type NoSleepInstance = InstanceType<typeof NoSleep>;

let noSleep: NoSleepInstance | null = null;
let refCount = 0;
let enabling = false;
let listenersAttached = false;

function instance(): NoSleepInstance {
  if (!noSleep) noSleep = new NoSleep();
  return noSleep;
}

/** The video-fallback flavour exposes its video node; the native one doesn't. */
function fallbackVideo(ns: NoSleepInstance): HTMLVideoElement | null {
  const video = (ns as { noSleepVideo?: unknown }).noSleepVideo;
  return video instanceof HTMLVideoElement ? video : null;
}

function sync() {
  if (enabling) return;
  const ns = instance();
  if (refCount > 0) {
    // Native path: `enabled` means the library holds a sentinel and
    // self-restores it on visibilitychange -- re-enabling would orphan it.
    // Video path: backgrounding pauses the video while `enabled` stays true,
    // so re-play whenever it is paused.
    const video = fallbackVideo(ns);
    if (!ns.enabled || video?.paused) {
      enabling = true;
      void Promise.resolve(ns.enable()).finally(() => {
        enabling = false;
        // Released (or backgrounded again) while the request was in flight.
        if (refCount === 0) sync();
      });
    }
  } else if (ns.enabled) {
    ns.disable();
  }
}

// Re-arm whenever the lock could not be taken or was lost: when our window
// becomes visible again, and on any tap/click -- the video fallback needs a
// user gesture for play(), so a failed enable heals on the next interaction.
function attachListeners() {
  if (listenersAttached) return;
  listenersAttached = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") sync();
  });
  document.addEventListener("click", sync, { capture: true, passive: true });
  document.addEventListener("touchend", sync, { capture: true, passive: true });
}

/** Hold the screen awake until the returned release fn is called. */
export function acquireWakeLock(): () => void {
  attachListeners();
  refCount += 1;
  sync();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    refCount -= 1;
    sync();
  };
}

/**
 * Holds a screen wake lock while `active` is true. Safe to use from several
 * components at once (voice call + running chat): the underlying lock is
 * shared and only released when the last holder goes inactive.
 */
export function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active) return;
    return acquireWakeLock();
  }, [active]);
}
