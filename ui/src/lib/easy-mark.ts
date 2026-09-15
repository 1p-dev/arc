/**
 * The Easy mark: the corner bracket and the three swooshes that trail the
 * wordmark, in the brand palette.
 *
 * THE one copy of this artwork. It is a data URI rather than a file under
 * public/ because the UI is served BY the gateway, so a fetched asset cannot
 * load in exactly the situations some of these surfaces exist to explain --
 * the reconnecting modal showed a broken-image icon every time it appeared.
 * Inlined here it needs no request and cannot fail.
 *
 * A data URI rather than an inline <svg> component because half the callers
 * need a URL string, not an element: the agent and project avatars feed it to
 * an <img> fallback chain. One form serves both.
 *
 * URL-encoded rather than base64 so the source stays readable and diffs
 * legibly when the mark is redrawn.
 *
 * The geometry is the master artwork (`dashboard/src/assets/easy-mark.svg` in
 * the Easy Admin repo), which draws to a 186.61 x 162.39 box. The viewBox pads
 * that to a square whose inscribed circle still contains every corner of the
 * artwork, so the mark sits whole in a square rail slot and in a round avatar
 * alike; the earlier hand-drawn approximation had the same clearance.
 */
const EASY_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-31 -43 248 248">
  <path fill="#dca458" d="m117.24,33.89s-56.98,106.58-60.07,111.59c-6.71,10.86-16.55,16.52-29.29,16.81-9.21.2-27.88.03-27.88.03v-.14c11.67-.87,20.75-6.49,27.07-16.71,3.02-4.89,57.49-106.75,60.12-111.66l30.06.07Z"/>
  <path fill="#b72586" d="m151.93,33.89s-56.98,106.58-60.07,111.59c-6.71,10.86-16.55,16.52-29.29,16.81-9.21.2-27.88.03-27.88.03v-.14c11.67-.87,20.75-6.49,27.07-16.71,3.02-4.89,57.49-106.75,60.12-111.66l30.06.07Z"/>
  <path fill="#623277" d="m186.61,33.89s-56.98,106.58-60.07,111.59c-6.71,10.86-16.55,16.52-29.29,16.81-9.21.2-27.88.03-27.88.03v-.14c11.67-.87,20.75-6.49,27.07-16.71,3.02-4.89,57.49-106.75,60.12-111.66l30.06.07Z"/>
  <path fill="#dca458" d="m6.8,91.84H1v-47.85C1,19.74,20.74,0,45,0h47.86v5.79h-47.86C23.94,5.79,6.8,22.93,6.8,44v47.85Z"/>
</svg>`;

/** Drop-in for any `src` that used to point at `/easy-mark.svg`. */
export const EASY_MARK_DATA_URI = `data:image/svg+xml,${encodeURIComponent(EASY_MARK_SVG)}`;
