/**
 * Link: an `https:`, `mailto:` or `tel:` href opens in a new tab (or through the
 * host's `openLink` when it provides one); any other href renders its label as
 * plain text, with the address in the title so nothing is silently hidden.
 * Opened on click, never on render.
 */
import { useContext, type MouseEvent } from "react";
import { ExternalLink } from "lucide-react";
import { iconFor } from "./icons";
import { isAllowedLinkHref, isWorkspaceHref, linkOpens, workspaceHrefRoute, workspaceIdOfHref, WorkspaceLinkContext } from "./link-policy";
import { weightStyle, type ComponentProps } from "./types";

export interface LinkProps {
  href: string;
  label?: string;
  icon?: string;
}

export default function Link({ href, label, icon, openLink, accessibility, weight }: ComponentProps<LinkProps>) {
  const wsHost = useContext(WorkspaceLinkContext);
  const address = typeof href === "string" ? href.trim() : "";
  const text = typeof label === "string" && label.length > 0 ? label : address;
  const Glyph = typeof icon === "string" ? iconFor(icon) : null;
  // A row bound to a link only some items carry draws nothing for the others, whatever its words: a hotel's row in the
  // rows-that-open recipe drew a dead "Menu" and "Call" for the restaurant's links it has no address for (lane
  // cards-recipe-fixes). A bound value that is missing draws nothing (DECISIONS 68).
  if (!address) return null;
  const isWorkspace = isWorkspaceHref(address);
  const wsId = isWorkspace ? workspaceIdOfHref(address) : null;
  const wsAllowed = !isWorkspace || (wsId !== null && wsHost.canOpen?.(wsId) === true);
  const domHref = isWorkspace ? workspaceHrefRoute(address) : address;
  if (!isAllowedLinkHref(address) || !wsAllowed || !domHref) {
    return (
      <span className="uc-link-text" data-view="Link" style={weightStyle(weight)} title={isWorkspace ? undefined : address || undefined}>
        {Glyph ? <Glyph className="uc-icon" aria-hidden="true" strokeWidth={2} /> : null}
        {text}
      </span>
    );
  }
  const WorkspaceGlyph = !Glyph && isWorkspace ? iconFor("file-text") : null;
  const opener = isWorkspace ? (wsHost.open ?? openLink) : openLink;
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!opener) return;
    event.preventDefault();
    opener(address);
  };
  return (
    <a
      className="uc-link"
      data-view="Link"
      href={domHref}
      {...(isWorkspace ? { target: "_blank", rel: "noopener noreferrer" } : linkOpens(address))}
      onClick={onClick}
      style={weightStyle(weight)}
      aria-label={accessibility?.label}
      title={accessibility?.description}
    >
      {Glyph ? <Glyph className="uc-icon" aria-hidden="true" strokeWidth={2} /> : WorkspaceGlyph ? <WorkspaceGlyph className="uc-icon" aria-hidden="true" strokeWidth={2} /> : null}
      {text}
      {!Glyph && address.toLowerCase().startsWith("https://") ? <ExternalLink className="uc-icon" aria-hidden="true" strokeWidth={2} /> : null}
    </a>
  );
}
