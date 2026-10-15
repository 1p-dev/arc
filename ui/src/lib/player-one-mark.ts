/**
 * The brand mark: the Player One app icon, a navy rounded square with a white
 * "1P" and three bars.
 *
 * THE one copy of this artwork in the UI. It is a data URI rather than a file
 * under public/ because the UI is served BY the gateway, so a fetched asset
 * cannot load in exactly the situations some of these surfaces exist to
 * explain -- the reconnecting modal showed a broken-image icon every time it
 * appeared. Inlined here it needs no request and cannot fail.
 *
 * A data URI rather than an inline <svg> component because half the callers
 * need a URL string, not an element: the agent and project avatars feed it to
 * an <img> fallback chain. One form serves both.
 *
 * URL-encoded rather than base64 so the source stays readable and diffs
 * legibly when the mark is redrawn.
 *
 * Every use of the mark renders it under 32px, so it is drawn without the TM,
 * which at that size is a smudge that crowds the "1P".
 *
 * The icon draws to 512 x 512. The viewBox pads it to 652 so the inscribed
 * circle still contains the rounded corners, so the mark sits whole in a
 * square rail slot and in a round avatar alike. The same artwork is the
 * runtime's fallback icon for a default-named site (runtime/src/branding/
 * defaults.ts), pinned by platform-tests/unit/product-icon-parity.test.ts.
 *
 * The favicon, the app icons, the admin sidebar's head and the sign-in screen
 * use the operator's approved PNGs in ui/public instead (1p-logomark-*.png,
 * 1p-wordmark-light.png and the icons built from the red mark).
 *
 * In dark mode the navy square vanishes into the page. An <img> cannot see the
 * page's theme, so the padded copy carries class="brand-mark" and index.css
 * rings any image of it in --brand-mark-ring there.
 */
/** The icon's artwork inside its 512 x 512 box, without the TM. */
const ICON_ARTWORK = `<rect width="512" height="512" rx="88" fill="#121A2D"/><g fill="#F4F3EE"><path d="M50 82H190V318H104V168L50 146Z"/><path fill-rule="evenodd" d="M212 82H358A72 72 0 0 1 430 154V178A72 72 0 0 1 358 250H298V318H212ZM298 138V194H346A10 10 0 0 0 356 184V148A10 10 0 0 0 346 138Z"/><rect x="50" y="338" width="380" height="22"/><rect x="50" y="374" width="380" height="22"/><rect x="50" y="410" width="380" height="22"/></g>`;

/** The icon padded to sit whole inside a round avatar, tagged for the dark-mode ring. */
export const PLAYER_ONE_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" class="brand-mark" viewBox="-70 -70 652 652">${ICON_ARTWORK}</svg>`;

/** Drop-in for any `src` that used to point at `/player-one-mark.svg`. */
export const PLAYER_ONE_MARK_DATA_URI = `data:image/svg+xml,${encodeURIComponent(PLAYER_ONE_MARK_SVG)}`;
