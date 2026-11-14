/** Classes the provider panel's detail shares between its pieces. */

/** The alert red as text: red-700 in light, red-400 in dark (`--tone-danger-fg`). */
export const ALERT_TEXT = "text-[hsl(var(--tone-danger-fg))]";

/**
 * A quiet action on the popover: no fill until hovered, the hover tone in light and the Active tone in dark, where
 * the hover tone is the popover's own colour. 32px, reaching 44px on a touch screen through `ShellTouchReach`.
 */
export const QUIET_ACTION_CLASS =
  "relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-muted-foreground transition-colors "
  + "hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary "
  + "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover";
