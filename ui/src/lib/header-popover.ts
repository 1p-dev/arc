/**
 * Height of the global top bar, in pixels. The CSS owner is `--topbar-height`
 * in `styles/figma-tokens.css`, which the header, the header scrim, the mobile
 * drawer and the site-assist panel read; this copy exists only because Radix
 * takes its popover offset as a number. `header-geometry.test.ts` fails when
 * the two drift apart.
 */
export const TOPBAR_HEIGHT_PX = 52;

/** The header's icon buttons (Notes, alerts, status, resources) are 40px squares. */
export const HEADER_ICON_BUTTON_PX = 40;

/**
 * Header action buttons are centred inside the bordered top bar, so Radix can
 * anchor their popovers on a half-pixel. Dropping by the gutter between a 40px
 * icon and the bar's bottom edge lands the panel flush with that edge: it used
 * to sit a pixel higher and overlap the bar (operator, 2026-09-18).
 */
export const HEADER_POPOVER_SIDE_OFFSET = (TOPBAR_HEIGHT_PX - HEADER_ICON_BUTTON_PX) / 2;

/**
 * Height Radix adds to the offset for the shared popover nub (`<PopoverContent
 * arrow>`), measured in the browser: it reports the nub's box, not its drawn
 * triangle.
 */
export const HEADER_POPOVER_NUB_PX = 8;

/**
 * Offset for a header popover drawn with the nub, hanging off a trigger
 * `triggerPx` tall that is centred in the bar, so the panel lands on the bar's
 * bottom edge while the nub points up into the gutter. The project picker uses
 * it for its 40px desktop pill and its 44px phone pill.
 */
export function headerNubPopoverSideOffset(triggerPx: number): number {
  return (TOPBAR_HEIGHT_PX - triggerPx) / 2 - HEADER_POPOVER_NUB_PX;
}

/**
 * Spread on the content of every popup that hangs off the header. It marks the
 * popup as standing over the header overlay -- the dimmed page and the indigo
 * bar -- where `index.css` squares its corners: every popup is backed by an
 * opaque fill on its Radix wrapper so its text stays sharp on Windows, the
 * wrapper is square, and against that overlay the sliver of fill between a
 * rounded corner and the wrapper's square one would show. Popups elsewhere open
 * over the page, whose colour the fill already matches, and keep their rounding.
 */
export const HEADER_POPOVER_MARKER = { "data-header-popover": "" } as const;
