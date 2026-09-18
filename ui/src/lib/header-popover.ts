/**
 * Header action buttons are centred inside the bordered top bar, so Radix can
 * anchor their popovers on a half-pixel. This lands the panel flush with the
 * header's bottom edge: it used to sit a pixel higher and overlap the bar
 * (operator, 2026-09-18).
 */
export const HEADER_POPOVER_SIDE_OFFSET = 12;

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
