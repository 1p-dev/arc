import { LEGACY_DEFAULT_SITE_NAMES } from "../../../runtime/src/canon/legacy-names.js";

/**
 * The name a site carries until the operator names it: the product's own. A
 * copy of runtime/src/branding/defaults.ts `DEFAULT_SITE_NAME` (the UI image
 * copies only `legacy-names.ts` from the canon), pinned by
 * platform-tests/unit/product-icon-parity.test.ts.
 */
export const DEFAULT_SITE_NAME = "Arc";

/**
 * Site names that mean the operator never named the site
 * (runtime/src/branding/defaults.ts): the default, and the defaults before it
 * ("Easy", then "Player One"), which every Branding save on an older build
 * stored.
 */
const DEFAULT_SITE_NAMES: ReadonlySet<string> = new Set(["", DEFAULT_SITE_NAME, ...LEGACY_DEFAULT_SITE_NAMES]);

/** True when the site still carries the product's own (default) name. */
export function isDefaultSiteName(siteName: string | undefined): boolean {
  return DEFAULT_SITE_NAMES.has((siteName ?? "").trim());
}
