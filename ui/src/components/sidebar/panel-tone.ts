/**
 * The recessed panel a sidebar picker opens on: the project picker and the
 * agent switcher's list (operator, 2026-10-27: "a bit darker ... so it's clear
 * its a different layout", then "make all agents panel darker (same as
 * projects)"). Each tone is a step from the sidebar towards its text colour,
 * so the panel reads as one in either theme: the panel itself, its hovered or
 * highlighted row a further step, and its hairlines a step beyond that.
 * Written out in full because Tailwind only builds class names it can read.
 */
export const SIDEBAR_PANEL_TONE =
  "bg-[color-mix(in_srgb,hsl(var(--sidebar-background))_96%,hsl(var(--sidebar-foreground)))]";
export const SIDEBAR_PANEL_ROW_HOVER =
  "hover:bg-[color-mix(in_srgb,hsl(var(--sidebar-background))_90%,hsl(var(--sidebar-foreground)))]";
/** The highlighted row of a cmdk list on the panel, as the keyboard or pointer moves through it. */
export const SIDEBAR_PANEL_CMDK_SELECTED =
  "[&_[cmdk-item][data-selected=true]]:bg-[color-mix(in_srgb,hsl(var(--sidebar-background))_90%,hsl(var(--sidebar-foreground)))] [&_[cmdk-item][data-selected=true]]:text-sidebar-foreground";
export const SIDEBAR_PANEL_HAIRLINE_TONE =
  "bg-[color-mix(in_srgb,hsl(var(--sidebar-background))_86%,hsl(var(--sidebar-foreground)))]";
/** The same hairline as a border's colour, for an edge an element draws with its own border. */
export const SIDEBAR_PANEL_HAIRLINE_BORDER =
  "border-[color:color-mix(in_srgb,hsl(var(--sidebar-background))_86%,hsl(var(--sidebar-foreground)))]";
