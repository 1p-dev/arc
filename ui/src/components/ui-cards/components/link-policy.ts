/**
 * The protocol allow-list for anything a card can open is the canon's
 * (`LINK_PROTOCOLS`, `https:`, `mailto:` and `tel:`, reached through `host/canon`;
 * private-repo/1p/plans/ui-cards/sections/03-tools-and-the-round-trip.md section 1: `openUrl` is not registered and links
 * go only through a Player One `Link`). A literal href is refused by the validator
 * before storage; a bound one reaches the renderer, which asks here before
 * drawing an anchor. This wrapper adds only the renderer's hygiene: the value
 * is trimmed and held to the canon's 2048-character cap for an href.
 */
import { isAllowedLinkHref as canonAllows } from "../host/canon";

/** The longest href drawn, and the longest outside address an app may open (`app-open.ts`). */
export const MAX_HREF_CHARS = 2048;

/** True for a trimmed `https:`, `mailto:` or `tel:` URL within the href cap that the canon accepts. */
export function isAllowedLinkHref(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_HREF_CHARS) return false;
  return canonAllows(trimmed);
}

/**
 * Where an allowed address opens, for a Link and for a Card that opens its page (DECISIONS 74): a page in Player One in
 * the same tab, anything else (`https:`, `mailto:`, `tel:`) in a new one that cannot reach back to Player One.
 */
export function linkOpens(address: string): { target?: "_blank"; rel?: "noopener noreferrer" } {
  return address.startsWith("/") ? {} : { target: "_blank", rel: "noopener noreferrer" };
}
