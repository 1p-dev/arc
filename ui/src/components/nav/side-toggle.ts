/**
 * The one look for a side panel's open and close control (planning/panels
 * ruling 31, the operator's "Claude style" toggle, 2026-10-13): a round item on
 * the floating row's surface (B34), 32px, the muted glyph, the Hover tone under
 * the pointer. The chat's tabs toggle, the side chat's and the Admin menu's
 * wear it, each in its top corner, so opening and closing a side is the same
 * control in the same place everywhere. The edge tabs it replaces sat on the
 * seam halfway down, over the page, and moved with the panel.
 */
export const SIDE_TOGGLE_CLASS =
  "shell-float relative hidden md:flex w-8 shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [corner-shape:round]";
