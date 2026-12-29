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

/**
 * The Chats axis, in menu order. Lead is the default view; All means no
 * filtering at all.
 *
 * Consumer words throughout. A person never reads "cron", "passthrough" or
 * "subagent" -- they read Scheduled runs, API chats and Helpers.
 */
export type ChatsFilter = "participated" | "lead" | "helpers" | "scheduled" | "flow" | "api" | "all";
export type StatusFilter = "any" | "unread" | "read";

/** Menu order, which is not the type's declaration order by accident. */
export const CHATS_FILTER_ORDER: readonly ChatsFilter[] = [
  "participated",
  "lead",
  "helpers",
  "scheduled",
  "flow",
  "api",
  "all",
];

/** The kinds each option asks session_index.list for. Participated and All ask for none. */
const CHATS_FILTER_KINDS: Record<ChatsFilter, readonly string[]> = {
  participated: [],
  lead: ["chat"],
  helpers: ["helper"],
  scheduled: ["scheduled"],
  flow: ["flow"],
  api: ["api"],
  all: [],
};

export type SidebarFilter = {
  chats: ChatsFilter;
  status: StatusFilter;
};

export const DEFAULT_SIDEBAR_FILTER: SidebarFilter = { chats: "participated", status: "any" };

export const SIDEBAR_FILTER_STORAGE_KEY = "aa:sidebarFilter";

const VALID_CHATS_FILTERS: ReadonlySet<string> = new Set(CHATS_FILTER_ORDER);
const VALID_STATUS_FILTERS: ReadonlySet<string> = new Set(["any", "unread", "read"]);

export function readPersistedSidebarFilter(
  storage: Pick<Storage, "getItem"> = localStorage,
): SidebarFilter {
  try {
    const raw = storage.getItem(SIDEBAR_FILTER_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_FILTER;
    const parsed = JSON.parse(raw) as { chats?: unknown; status?: unknown } | null;
    if (!parsed || typeof parsed !== "object") return DEFAULT_SIDEBAR_FILTER;
    const chats = typeof parsed.chats === "string" && VALID_CHATS_FILTERS.has(parsed.chats)
      ? (parsed.chats as ChatsFilter)
      : DEFAULT_SIDEBAR_FILTER.chats;
    const status = typeof parsed.status === "string" && VALID_STATUS_FILTERS.has(parsed.status)
      ? (parsed.status as StatusFilter)
      : DEFAULT_SIDEBAR_FILTER.status;
    return { chats, status };
  } catch {
    return DEFAULT_SIDEBAR_FILTER;
  }
}

export function writePersistedSidebarFilter(
  filter: SidebarFilter,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try {
    storage.setItem(SIDEBAR_FILTER_STORAGE_KEY, JSON.stringify(filter));
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
  }
}

/** Wording for the menu. Kept here so the control and the tooltip agree. */
export const CHATS_FILTER_LABELS: Record<ChatsFilter, string> = {
  participated: "My chats",
  lead: "Lead",
  helpers: "Helpers",
  scheduled: "Scheduled runs",
  flow: "Flow runs",
  api: "API chats",
  all: "All",
};

/**
 * Empty-state wording, spelt out rather than derived from the labels.
 *
 * Lowercasing a label reads badly the moment one is an initialism: "API chats"
 * becomes "No api chats". Seven short strings are cheaper than a rule with an
 * exception.
 */
export const CHATS_FILTER_EMPTY_TEXT: Record<ChatsFilter, string> = {
  participated: "No chats you've written in yet",
  lead: "No chats yet",
  helpers: "No helper chats",
  scheduled: "No scheduled runs",
  flow: "No flow runs",
  api: "No API chats",
  all: "No chats yet",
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

/**
 * True when the view shows only unread chats, so opening one takes it out.
 *
 * This is the only filter under which reading a chat removes its row. The
 * Chats options narrow by kind, which reading does not change, and All greys
 * the Status axis without clearing it, so this reads the effective filter
 * rather than the remembered one. Treating every narrowed view this way made
 * an opened chat vanish from its folder under the default Lead view (#779).
 */
export function isUnreadOnlySidebarFilter(filter: SidebarFilter): boolean {
  return effectiveSidebarFilter(filter).status === "unread";
}

/** The filters with a chip of their own above the list. */
export type QuickFilter = "mine" | "unread" | "all";

/** What pressing a chip chooses: both axes. */
export const QUICK_FILTERS: Record<QuickFilter, SidebarFilter> = {
  mine: { chats: "participated", status: "any" },
  unread: { chats: "participated", status: "unread" },
  all: { chats: "all", status: "any" },
};

/** The chip that says the whole filter, or null for one that only the menu can set. */
export function quickFilterOf(filter: SidebarFilter): QuickFilter | null {
  const key = sidebarFilterScopeKey(filter);
  return (Object.keys(QUICK_FILTERS) as QuickFilter[]).find((quick) => sidebarFilterScopeKey(QUICK_FILTERS[quick]) === key) ?? null;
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
  /** Maps onto session_index.list's kinds axis over the chatKind column. */
  kinds?: string[];
  /** Maps onto session_index.list's existing unread axis. */
  unread?: boolean;
  /** True when the list shows only chats the operator has written in, ordered by their last message. */
  participated?: boolean;
};

export function sidebarFilterRequest(filter: SidebarFilter): SidebarFilterRequest {
  const effective = effectiveSidebarFilter(filter);
  const request: SidebarFilterRequest = {};
  if (effective.chats === "participated") {
    request.participated = true;
  }
  const kinds = CHATS_FILTER_KINDS[effective.chats];
  // All sends no kinds at all rather than every kind: an absent filter and a
  // filter naming all five mean the same rows, and the absent one lets the
  // query planner pick a recency index instead of the kind index.
  if (kinds.length > 0) {
    request.kinds = [...kinds];
  }
  if (effective.status === "unread") {
    request.unread = true;
  } else if (effective.status === "read") {
    request.unread = false;
  }
  return request;
}

/**
 * The same two axes in the shape `sidebar.chats.list` takes.
 *
 * That RPC predates the Read option and spells its status axis differently, so
 * the mapping lives here beside the other one rather than being open-coded in
 * the paging hook. `session_index.list` uses `sidebarFilterRequest` above.
 */
export function sidebarChatsListFilter(filter: SidebarFilter): {
  kinds?: string[];
  unreadState?: "unread" | "read";
  participated?: boolean;
} {
  const request = sidebarFilterRequest(filter);
  return {
    ...(request.participated ? { participated: true } : {}),
    ...(request.kinds ? { kinds: request.kinds } : {}),
    ...(request.unread === true ? { unreadState: "unread" as const } : {}),
    ...(request.unread === false ? { unreadState: "read" as const } : {}),
  };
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
  return CHATS_FILTER_EMPTY_TEXT[effective.chats];
}
