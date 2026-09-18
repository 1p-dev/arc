/**
 * Header action buttons are centred inside the bordered top bar. Radix can
 * therefore anchor their popovers on a half-pixel. A one-pixel overlap keeps
 * the panel visually locked to the header instead of exposing a thin seam.
 */
export const HEADER_POPOVER_SIDE_OFFSET = 11;

/**
 * Spread on every header popover's content. These panels open over
 * HeaderMenuScrim, a translucent full-viewport layer, so Chrome puts each one
 * on a compositor layer of its own, and on such a layer text keeps ClearType
 * only where it sits on a square-cornered opaque box painted with it. The
 * panel's own rounded background does not count. `index.css` gives the marked
 * panel's direct children the popover colour as that backing (measured on
 * Windows and Linux, 2026-09-18).
 */
export const HEADER_POPOVER_MARKER = { "data-header-popover": "" } as const;
