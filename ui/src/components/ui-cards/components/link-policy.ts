import { createContext } from "react";
import { isAllowedLinkHref, isWorkspaceHref, MAX_HREF_CHARS } from "@/lib/link-allow-list";
import { parseWorkspaceHref } from "@/lib/workspace-link";

/**
 * The protocol allow-list for anything a card can open is the canon's
 * (`LINK_PROTOCOLS`, `https:`, `mailto:`, `tel:`, `/…` and `workspace://`;
 * private-repo/1p/plans/ui-cards/sections/03-tools-and-the-round-trip.md section 1: `openUrl` is not registered and links
 * go only through a Player One `Link`). A literal href is refused by the validator
 * before storage; a bound one reaches the renderer, which asks here before
 * drawing an anchor, trimmed and held to the 2048-character cap for an href. The check is `lib/link-allow-list.ts`, a
 * copy of the canon's with no imports held to it by a parity test, so a page that draws a link outside a card does not
 * load the cards' catalogue.
 */
export { isAllowedLinkHref, isWorkspaceHref, MAX_HREF_CHARS };

/** Host hooks for `workspace://` links inside a card: viewer reachability (`workspace.get`) and panel-tab opening. */
export type WorkspaceLinkHost = {
  canOpen?: (workspaceId: string) => boolean;
  open?: (href: string) => void;
};

/** Default host fails closed: without an explicit verified host, `workspace://` links stay plain text with no route. */
export const DENY_WORKSPACE_LINKS: WorkspaceLinkHost = Object.freeze({ canOpen: () => false });

export const WorkspaceLinkContext = createContext<WorkspaceLinkHost>(DENY_WORKSPACE_LINKS);

/** The workspace id named by a validated `workspace://` href, or null for any other address. */
export function workspaceIdOfHref(address: string): string | null {
  if (!isWorkspaceHref(address)) return null;
  const { workspaceId } = parseWorkspaceHref(address.trim());
  return workspaceId || null;
}

/**
 * The browser route for a validated `workspace://` href (`/workspaces/<id>?file=<path>` or `?path=<dir>`), so no raw
 * `workspace://` scheme ever reaches an `<a href>`.
 */
export function workspaceHrefRoute(address: string): string | null {
  if (!isWorkspaceHref(address)) return null;
  const target = parseWorkspaceHref(address.trim());
  if (!target.workspaceId) return null;
  const base = `/workspaces/${encodeURIComponent(target.workspaceId)}`;
  const rawPath = target.path;
  if (!rawPath || rawPath === "/") return base;
  const isFolder = rawPath.endsWith("/");
  const clean = rawPath.replace(/\/+$/, "");
  if (!clean) return base;
  const param = isFolder ? "path" : "file";
  return `${base}?${new URLSearchParams({ [param]: clean }).toString()}`;
}

/**
 * Where an allowed address opens, for a Link and for a Card that opens its page (DECISIONS 74): a page in Player One in
 * the same tab, anything else (`https:`, `mailto:`, `tel:`, `workspace://` fallback route) in a new one that cannot
 * reach back to Player One.
 */
export function linkOpens(address: string): { target?: "_blank"; rel?: "noopener noreferrer" } {
  return address.startsWith("/") ? {} : { target: "_blank", rel: "noopener noreferrer" };
}
