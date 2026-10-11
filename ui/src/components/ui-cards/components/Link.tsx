/**
 * Link: an `https:`, `mailto:` or `tel:` href opens in a new tab (or through the
 * host's `openLink` when it provides one); any other href renders its label as
 * plain text, with the address in the title so nothing is silently hidden.
 * Opened on click, never on render.
 */
import type { MouseEvent } from "react";
import { ExternalLink } from "lucide-react";
import { iconFor } from "./icons";
import { isAllowedLinkHref, linkOpens } from "./link-policy";
import { weightStyle, type ComponentProps } from "./types";

export interface LinkProps {
  href: string;
  label?: string;
  icon?: string;
}

export default function Link({ href, label, icon, openLink, accessibility, weight }: ComponentProps<LinkProps>) {
  const address = typeof href === "string" ? href.trim() : "";
  const text = typeof label === "string" && label.length > 0 ? label : address;
  const Glyph = typeof icon === "string" ? iconFor(icon) : null;
  // A row bound to a link only some items carry draws nothing for the others, whatever its words: a hotel's row in the
  // rows-that-open recipe drew a dead "Menu" and "Call" for the restaurant's links it has no address for (lane
  // cards-recipe-fixes). A bound value that is missing draws nothing (DECISIONS 68).
  if (!address) return null;
  if (!isAllowedLinkHref(address)) {
    return (
      <span className="uc-link-text" data-view="Link" style={weightStyle(weight)} title={address || undefined}>
        {Glyph ? <Glyph className="uc-icon" aria-hidden="true" strokeWidth={2} /> : null}
        {text}
      </span>
    );
  }
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!openLink) return;
    event.preventDefault();
    openLink(address);
  };
  return (
    <a
      className="uc-link"
      data-view="Link"
      href={address}
      {...linkOpens(address)}
      onClick={onClick}
      style={weightStyle(weight)}
      aria-label={accessibility?.label}
      title={accessibility?.description}
    >
      {Glyph ? <Glyph className="uc-icon" aria-hidden="true" strokeWidth={2} /> : null}
      {text}
      {!Glyph && address.startsWith("https:") ? <ExternalLink className="uc-icon" aria-hidden="true" strokeWidth={2} /> : null}
    </a>
  );
}
