import { usePresentation } from "@/contexts/PresentationContext";
import { useIsMobile } from "@/hooks/use-mobile";

/**
 * The three kinds of document the chat UI is drawn in. Exactly one is true at
 * a time, and every layout decision that used to hang on `isMobile` alone
 * picks from these three:
 *
 * - `desktop`: the ordinary app, or a compact chat window, at tablet width or
 *   wider.
 * - `mobile`: a phone, or the app squeezed below the tablet breakpoint. Thumb
 *   targets, bottom sheets, the flat edge-to-edge composer.
 * - `sidekick-panel`: the Sidekick side panel (`?presentation=sidebar`), which
 *   is narrower than a tablet and is not a phone. Desktop controls at
 *   desktop size, in a column the width of a phone: the flat composer frame
 *   of a phone with the model, effort, context and voice controls of the
 *   desktop.
 */
export type Surface = "desktop" | "mobile" | "sidekick-panel";

export interface SurfaceFacts {
  surface: Surface;
  desktop: boolean;
  mobile: boolean;
  sidekickPanel: boolean;
}

/**
 * Which surface this document is. THE one place to ask: a component that
 * reads `window.innerWidth` or `useIsNarrowViewport` for a layout decision
 * has confused width with kind, and the side panel will land on the wrong
 * side of it (that is what happened on 2026-09-13: the composer's flat frame,
 * its phone buttons and its bottom-sheet pickers all keyed on one `isMobile`
 * flag, so flipping the flag off for the panel to get the desktop controls
 * also took the flat frame away with it).
 *
 * Built on `useIsMobile` rather than beside it so a test that mocks that
 * hook, and every component that still calls it directly, agree with this.
 */
export function useSurface(): SurfaceFacts {
  const { sidebar: sidekickPanel } = usePresentation();
  const mobile = useIsMobile() && !sidekickPanel;
  const surface: Surface = sidekickPanel ? "sidekick-panel" : mobile ? "mobile" : "desktop";
  return { surface, desktop: surface === "desktop", mobile, sidekickPanel };
}
