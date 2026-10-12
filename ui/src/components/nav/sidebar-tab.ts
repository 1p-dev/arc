/**
 * The edge toggle tab that collapses and expands a sidebar. Shared so the main
 * menu and the Admin menu are the same control in the same place.
 *
 * It wears the floating surface (planning/ui-shell B34), as the assist panel's
 * edge tab does: opaque bg-card on the raised tier, a muted glyph, no coloured
 * ring, and the Hover tone with the text colour on hover. The hover must stay
 * opaque: the tab straddles the Admin seam, where the dark menu meets the
 * light page, and a translucent hover split it down the middle. `--accent` is
 * an opaque tone, so it simply replaces the card fill.
 */
export const SIDEBAR_TAB_CLASSES =
  "fixed z-40 hidden md:flex h-10 w-5 items-center justify-center rounded-lg bg-card text-muted-foreground shadow-raised cursor-pointer transition-all [transition-duration:90ms] hover:bg-accent hover:text-foreground";

/** Collapsed rail width, and the x the tab sits on when collapsed. */
export const SIDEBAR_RAIL_WIDTH = 54;
