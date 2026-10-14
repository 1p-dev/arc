import { usePresentation } from "@/contexts/PresentationContext";
import { useIsNarrowViewport } from "@/hooks/use-viewport";

/**
 * Whether this document is a PHONE: a narrow viewport that is not the Player One
 * Sidekick side panel.
 *
 * It used to be the viewport width alone, and the side panel (460 px by
 * default, 320 at its narrowest) fell on the phone side of every branch that
 * asked: the composer's phone arrangement, the bottom-sheet pickers, the
 * hidden effort zone, the thumb-sized buttons. The panel is a desktop area
 * with a mouse and a keyboard (operator, 2026-09-13: "this panel chat-input is
 * a copy of mobile, that's not correct, it's still a desktop area"), so the
 * one place the width becomes a verdict is here, and the panel is excluded
 * here. Nothing else should look at the width for this question; `useSurface`
 * is the three-way form for a component that treats the panel differently
 * from both a phone and the desktop.
 */
export function useIsMobile(): boolean {
  const narrow = useIsNarrowViewport();
  const { sidebar: sidekickPanel } = usePresentation();
  return narrow && !sidekickPanel;
}
