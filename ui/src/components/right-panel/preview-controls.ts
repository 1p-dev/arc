/**
 * The draggable controls pill that floats over a preview (FilePreviewPane,
 * UrlPreviewPane). One owner, so the two panes cannot drift.
 *
 * It wears the floating row's surface (private-repo/1p/plans/ui-shell/ B34, `.shell-float`
 * in index.css): opaque bg-card on the raised tier with the inset square
 * backing, round ends, no frost and no border (ruling 4). It replaced a frosted
 * gray-900 pill with white glyphs, which ignored the theme. `.shell-float` is
 * in the components layer, so the caller's `absolute` and this `h-auto` win
 * over its `relative` and `h-8`: the pill keeps its 4px padding round 32px
 * buttons, concentric with its round ends.
 */
export const PREVIEW_CONTROLS_SURFACE =
  "shell-float h-auto flex select-none items-center gap-1 p-1 cursor-grab active:cursor-grabbing";

/** A round icon button in the pill: a muted glyph, the Hover tone and the text
 *  colour on hover. */
export const PREVIEW_CONTROL_BUTTON =
  "inline-flex h-8 w-8 items-center justify-center rounded-full [corner-shape:round] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";
