/**
 * The protocol allow-list for anything a card can open is the canon's
 * (`LINK_PROTOCOLS`, `https:`, `mailto:` and `tel:`;
 * private-repo/1p/plans/ui-cards/sections/03-tools-and-the-round-trip.md section 1: `openUrl` is not registered and links
 * go only through a Player One `Link`). A literal href is refused by the validator
 * before storage; a bound one reaches the renderer, which asks here before
 * drawing an anchor, trimmed and held to the 2048-character cap for an href. The check is `lib/link-allow-list.ts`, a
 * copy of the canon's with no imports held to it by a parity test, so a page that draws a link outside a card does not
 * load the cards' catalogue.
 */
export { isAllowedLinkHref, MAX_HREF_CHARS } from "@/lib/link-allow-list";

/**
 * Where an allowed address opens, for a Link and for a Card that opens its page (DECISIONS 74): a page in Player One in
 * the same tab, anything else (`https:`, `mailto:`, `tel:`) in a new one that cannot reach back to Player One.
 */
export function linkOpens(address: string): { target?: "_blank"; rel?: "noopener noreferrer" } {
  return address.startsWith("/") ? {} : { target: "_blank", rel: "noopener noreferrer" };
}
