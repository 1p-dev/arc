/**
 * Suppresses CSS animations and transitions while the document is hidden.
 *
 * In a truly hidden tab (such as a background Sidekick window), Chromium's
 * DocumentTimeline stops ticking. Any CSSAnimation or CSSTransition started
 * while hidden stays pending on the timeline even after React unmounts its
 * row, pinning the detached DOM subtree in Blink until the tab is shown again.
 *
 * Marking `<html>` with `data-page-hidden` activates the global rule in
 * `src/index.css` (`animation: none !important; transition: none !important;`
 * across elements and `::before`/`::after` pseudo-elements), so nothing starts
 * while hidden. When the page becomes visible again, finite CSS animations and
 * transitions that would otherwise restart from frame 0 on already-mounted
 * rows are settled synchronously via `document.getAnimations()` before the
 * first visible paint, while infinite spinners and live glows resume normally
 * and JS Web Animations are left untouched.
 */

/** The attribute on `<html>` that `src/index.css` keys hidden-tab motion suppression on. */
export const PAGE_HIDDEN_ATTR = "data-page-hidden";

interface InstalledPageHiddenGuard {
  sync: () => void;
  dispose: () => void;
}

const installedGuards = new WeakMap<Document, InstalledPageHiddenGuard>();

function isCssAnimationOrTransition(anim: Animation): boolean {
  return "animationName" in anim || "transitionProperty" in anim;
}

function readDocumentAnimations(doc: Document): Animation[] {
  if (typeof doc.getAnimations !== "function") return [];
  try {
    return doc.getAnimations();
  } catch {
    return [];
  }
}

/**
 * Forces a style flush after `data-page-hidden` is applied and cancels any
 * remaining CSS animations or transitions, leaving JS Web Animations untouched.
 */
function cancelCssAnimations(doc: Document): void {
  for (const anim of readDocumentAnimations(doc)) {
    if (!isCssAnimationOrTransition(anim)) continue;
    try {
      anim.cancel();
    } catch {
      // Ignore animations that cannot be cancelled in their current state.
    }
  }
}

/**
 * After `data-page-hidden` is removed on return to a visible tab, flushes style
 * and jumps every newly restarted finite CSS animation or transition straight
 * to its end state before paint so entrance animations do not replay across
 * already-mounted rows. Infinite animations (`endTime === Infinity`, such as
 * spinners and live border glows) and JS Web Animations are left untouched.
 */
function settleRestoredCssAnimations(doc: Document): void {
  for (const anim of readDocumentAnimations(doc)) {
    if (!isCssAnimationOrTransition(anim)) continue;
    if (anim.playState !== "running") continue;
    const timing = anim.effect?.getComputedTiming?.();
    if (!timing || typeof timing.endTime !== "number" || !Number.isFinite(timing.endTime)) continue;
    try {
      anim.finish();
    } catch {
      // Ignore InvalidStateError (for example zero playbackRate).
    }
  }
}

/**
 * Keeps `data-page-hidden` on `<html>` in sync with `document.hidden`.
 * Safe to call before the first render; installs at most one `visibilitychange`
 * listener per document and returns its cleanup function.
 */
export function markPageHidden(doc: Document = document): () => void {
  const existing = installedGuards.get(doc);
  if (existing) {
    existing.sync();
    return existing.dispose;
  }

  const sync = (): void => {
    const html = doc.documentElement;
    if (!html) return;
    const hidden = doc.hidden === true;
    const wasHidden = html.hasAttribute(PAGE_HIDDEN_ATTR);

    if (hidden) {
      if (!wasHidden) {
        html.setAttribute(PAGE_HIDDEN_ATTR, "");
        cancelCssAnimations(doc);
      }
      return;
    }

    if (wasHidden) {
      html.removeAttribute(PAGE_HIDDEN_ATTR);
      settleRestoredCssAnimations(doc);
    }
  };

  const dispose = (): void => {
    doc.removeEventListener("visibilitychange", sync);
    installedGuards.delete(doc);
  };

  installedGuards.set(doc, { sync, dispose });
  sync();
  doc.addEventListener("visibilitychange", sync);
  return dispose;
}
