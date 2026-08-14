/**
 * The edge toggle tab that collapses and expands a sidebar. Shared so the main
 * menu and the Admin menu are the same control in the same place.
 *
 * The hover tint is a background IMAGE, not a background colour. As a colour it
 * replaces `bg-card` outright, and at 10% alpha the tab turns near-transparent
 * -- which is invisible over a uniform page but obvious on the Admin seam,
 * where the tab straddles the dark menu and the light page and hovering split
 * it down the middle. A gradient layers over the card fill instead of
 * replacing it, so the tab stays opaque.
 */
export const SIDEBAR_TAB_CLASSES =
  "fixed z-40 hidden md:flex h-10 w-5 items-center justify-center rounded-lg bg-card border border-[hsl(var(--brand-icon))] text-[hsl(var(--brand-icon))] shadow-md cursor-pointer transition-all [transition-duration:90ms] hover:bg-[image:linear-gradient(hsl(var(--brand-icon)/0.1),hsl(var(--brand-icon)/0.1))]";

/** Collapsed rail width, and the x the tab sits on when collapsed. */
export const SIDEBAR_RAIL_WIDTH = 54;
