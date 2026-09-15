/**
 * The sidebar's chat filter: two axes behind one cog.
 *
 * A chat spawned by another chat is a **helper chat**; the chat it was spawned
 * from is its **lead**. Helpers stay out of the default view, which is why the
 * Chats axis defaults to Lead rather than All.
 *
 * One owner for the two axes, their defaults, the scope key the sidebar caches
 * by, and the request they compile to, so the control, the two paging hooks and
 * the cache cannot drift apart on what "the current filter" means.
 */

/** All: no filtering at all. Lead: the default view. Helpers: only helpers. */
export type ChatsFilter = "all" | "lead" | "helpers";
export type StatusFilter = "any" | "unread" | "read";

export type SidebarFilter = {
  chats: ChatsFilter;
  status: StatusFilter;
};

export const DEFAULT_SIDEBAR_FILTER: SidebarFilter = { chats: "lead", status: "any" };

/** Wording for the menu. Kept here so the control and the tooltip agree. */
export const CHATS_FILTER_LABELS: Record<ChatsFilter, string> = {
  all: "All",
  lead: "Lead",
  helpers: "Helpers",
};

export const STATUS_FILTER_LABELS: Record<StatusFilter, string> = {
  any: "Any",
  unread: "Unread",
  read: "Read",
};

/**
 * True when All is chosen, which means no filtering at all.
 *
 * The Status axis is greyed and inert in that state rather than hidden: an
 * option that vanishes reads as a bug, one that greys reads as a consequence.
 */
export function isStatusAxisDisabled(filter: SidebarFilter): boolean {
  return filter.chats === "all";
}

export function isDefaultSidebarFilter(filter: SidebarFilter): boolean {
  return filter.chats === DEFAULT_SIDEBAR_FILTER.chats && filter.status === DEFAULT_SIDEBAR_FILTER.status;
}

/**
 * The effective filter, after All has suppressed the Status axis.
 *
 * The chosen status is deliberately NOT cleared in state: a user who picks
 * Unread, looks at All, then goes back to Lead gets their Unread back. Only the
 * request and the summary read through this.
 */
export function effectiveSidebarFilter(filter: SidebarFilter): SidebarFilter {
  return isStatusAxisDisabled(filter) ? { chats: filter.chats, status: "any" } : filter;
}

/** Cache scope key. Two filters that fetch the same rows must key the same. */
export function sidebarFilterScopeKey(filter: SidebarFilter): string {
  const effective = effectiveSidebarFilter(filter);
  return `${effective.chats}:${effective.status}`;
}

/**
 * Words for the cog's tooltip, e.g. "Lead · Unread".
 *
 * The default reads as one word rather than "Lead · Any", which would suggest
 * something is filtered when nothing the user chose is.
 */
export function sidebarFilterSummary(filter: SidebarFilter): string {
  const effective = effectiveSidebarFilter(filter);
  if (isDefaultSidebarFilter(effective)) {
    return CHATS_FILTER_LABELS[effective.chats];
  }
  const parts = [CHATS_FILTER_LABELS[effective.chats]];
  if (effective.status !== "any") {
    parts.push(STATUS_FILTER_LABELS[effective.status]);
  }
  return parts.join(" · ");
}

export type SidebarFilterRequest = {
  /** Maps onto session_index.list's helpers axis over the depth column. */
  helpers?: "exclude" | "only" | "include";
  /** Maps onto session_index.list's existing unread axis. */
  unread?: boolean;
};

export function sidebarFilterRequest(filter: SidebarFilter): SidebarFilterRequest {
  const effective = effectiveSidebarFilter(filter);
  const request: SidebarFilterRequest = {};
  if (effective.chats === "lead") {
    request.helpers = "exclude";
  } else if (effective.chats === "helpers") {
    request.helpers = "only";
  } else {
    request.helpers = "include";
  }
  if (effective.status === "unread") {
    request.unread = true;
  } else if (effective.status === "read") {
    request.unread = false;
  }
  return request;
}

/** Empty-state wording, which differs per axis and should not be invented twice. */
export function sidebarEmptyStateText(filter: SidebarFilter): string {
  const effective = effectiveSidebarFilter(filter);
  if (effective.status === "unread") {
    return "No unread chats";
  }
  if (effective.status === "read") {
    return "No read chats";
  }
  if (effective.chats === "helpers") {
    return "No helper chats";
  }
  return "No chats yet";
}
