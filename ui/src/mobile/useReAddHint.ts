import { useEffect } from "react";
import { toast } from "@/components/ui/sonner";
import { pageUnderTheClock, readFrameFacts } from "./frame-height";

/**
 * A one-time hint in an iPhone app added to the Home Screen under the old status-bar style, `black-translucent`, served
 * until 2026-11-15. iOS keeps the style an icon was added with, so such a copy keeps drawing the page under the clock
 * until it is removed and added again (mobile-shell plan, section 01). The frame is right under either style
 * (frame-height.ts); the hint is for the new look, iOS's own band under the clock.
 *
 * The copy is known by the page itself: drawn from the screen's top, which a copy added under `default` never is
 * (`pageUnderTheClock`). A copy that WebKit bug 301994 lays out below the clock reads as a new one and gets no hint, and
 * looks like one too. Dismissed (its close, its OK, or a swipe), it never shows again on this device: an icon has its own
 * storage, so a re-added copy starts clean and is not under the clock.
 */
export const RE_ADD_HINT_STORAGE_KEY = "aa:reAddToHomeScreenHint";

const HINT_ID = "re-add-to-home-screen";
/** After the app has settled, so the hint is not lost among what loads with it. */
const SHOW_AFTER_MS = 1500;

function dismissed(): boolean {
  try {
    return window.localStorage.getItem(RE_ADD_HINT_STORAGE_KEY) === "dismissed";
  } catch {
    return false;
  }
}

function rememberDismissed(): void {
  try {
    window.localStorage.setItem(RE_ADD_HINT_STORAGE_KEY, "dismissed");
  } catch {
    // Storage refused (private mode): the hint shows again next time, which is all that is lost.
  }
}

export function useReAddHint(): void {
  useEffect(() => {
    if (dismissed()) return;
    const timer = window.setTimeout(() => {
      if (!pageUnderTheClock(readFrameFacts())) return;
      toast("Re-add Player One to your Home Screen to get the latest look", {
        id: HINT_ID,
        description: "Remove this icon, then open Player One in Safari and choose Share, Add to Home Screen.",
        duration: Number.POSITIVE_INFINITY,
        action: { label: "OK", onClick: rememberDismissed },
        onDismiss: rememberDismissed,
      });
    }, SHOW_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, []);
}
