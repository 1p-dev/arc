/**
 * The operator's approved Player One logo PNGs, as ui/public serves them. Used
 * as they are: scaled to a slot, never redrawn or recoloured. Both colourways
 * here are the light ones, because every place that shows them sits on a dark
 * ground: the sign-in and connect-approval screens' navy surface and the admin
 * menu's slate, in both themes.
 *
 * The favicon and the app icons are built from the red logomark
 * (ui/scripts/generate-icons.mjs, PRODUCT_FAVICON_URL in lib/generate-icon.ts).
 */

/** The 1P logomark in its light colourway (a cream rounded square, navy "1P"), 285 x 273. */
export const LOGOMARK_LIGHT = "/1p-logomark-light.png";

/** The PLAYER ONE wordmark in its light colourway, 925 x 284. */
export const WORDMARK_LIGHT = "/1p-wordmark-light.png";

/** The PLAYER ONE wordmark in navy, for a light page, 925 x 284. */
export const WORDMARK_NAVY = "/1p-wordmark-navy.svg";

/** The PLAYER ONE wordmark in cream, for a dark page, 925 x 284. */
export const WORDMARK_CREAM = "/1p-wordmark-cream.svg";
