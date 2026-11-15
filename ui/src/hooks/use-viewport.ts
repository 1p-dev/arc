import * as React from "react";

/** Below this width the viewport is narrow: a phone, or a desktop window
 *  squeezed down. It says nothing about what the window IS; see use-surface. */
export const NARROW_VIEWPORT_BREAKPOINT = 768;

/**
 * Whether the viewport is narrower than the tablet breakpoint. A fact about
 * width and nothing else: the Sidekick side panel is narrower than this and
 * is not a phone, which is why almost nothing should call this directly. Ask
 * `useIsMobile` (a phone) or `useSurface` (which of the three surfaces this
 * document is) instead.
 */
export function useIsNarrowViewport(): boolean {
  // Initialise synchronously from the current viewport so the FIRST render is
  // already correct. Starting at `undefined`/false meant every mount (and the
  // CAW remount on an agent switch) painted the desktop layout for one frame
  // before the effect flipped it -- on mobile that flashed the desktop
  // right-panel docking tab in and back out.
  const [narrow, setNarrow] = React.useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < NARROW_VIEWPORT_BREAKPOINT : false,
  );

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${NARROW_VIEWPORT_BREAKPOINT - 1}px)`);
    const onChange = () => {
      setNarrow(window.innerWidth < NARROW_VIEWPORT_BREAKPOINT);
    };
    mql.addEventListener("change", onChange);
    onChange();
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return narrow;
}

/**
 * From this width a side panel may open on its own beside a page and still
 * leave the page a readable column: about 780px beside the Admin rail and the
 * Help panel's default width. Below it the panel waits to be asked
 * (operator, 2026-11-15: at about 945px the Help panel left an Admin page
 * some 200px).
 */
export const WIDE_VIEWPORT_BREAKPOINT = 1280;

/**
 * Whether the window is that wide now. Read once, at the moment a panel would
 * open on its own, rather than tracked: a window widened later does not pop a
 * panel open.
 */
export function isWideViewport(): boolean {
  return typeof window !== "undefined" && window.innerWidth >= WIDE_VIEWPORT_BREAKPOINT;
}
