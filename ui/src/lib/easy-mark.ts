/**
 * The Easy mark: amber bracket plus the /// swoosh, in the easy-loader palette.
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
 */
const EASY_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 220" fill="none">
  <path d="M44 116 V72 Q44 52 64 52 H106" stroke="#d9a14a" stroke-width="8" stroke-linecap="round" fill="none"/>
  <g transform="translate(70 0) skewX(-24)">
    <rect x="58" y="78" width="23" height="94" rx="3" fill="#d9a14a"/>
    <rect x="91" y="78" width="23" height="94" rx="3" fill="#c42a87"/>
    <rect x="124" y="78" width="23" height="94" rx="3" fill="#7b3f8e"/>
  </g>
</svg>`;

/** Drop-in for any `src` that used to point at `/easy-mark.svg`. */
export const EASY_MARK_DATA_URI = `data:image/svg+xml,${encodeURIComponent(EASY_MARK_SVG)}`;
