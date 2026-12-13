import { describe, expect, it } from "vitest";
import {
  CHATS_FILTER_LABELS,
  CHATS_FILTER_ORDER,
  DEFAULT_SIDEBAR_FILTER,
  effectiveSidebarFilter,
  isDefaultSidebarFilter,
  isStatusAxisDisabled,
  isUnreadOnlySidebarFilter,
  readPersistedSidebarFilter,
  SIDEBAR_FILTER_STORAGE_KEY,
  sidebarChatsListFilter,
  sidebarEmptyStateText,
  sidebarFilterRequest,
  sidebarFilterScopeKey,
  sidebarFilterSummary,
  writePersistedSidebarFilter,
  type SidebarFilter,
} from "@/lib/sidebarFilter";

const filter = (over: Partial<SidebarFilter> = {}): SidebarFilter => ({
  ...DEFAULT_SIDEBAR_FILTER,
  ...over,
});

describe("sidebar filter defaults", () => {
  it("defaults to My chats (participated) with any status", () => {
    expect(DEFAULT_SIDEBAR_FILTER).toEqual({ chats: "participated", status: "any" });
    expect(isDefaultSidebarFilter(DEFAULT_SIDEBAR_FILTER)).toBe(true);
  });

  it("knows when the selection is off default, which is what shows Reset and the badge", () => {
    expect(isDefaultSidebarFilter(filter({ chats: "lead" }))).toBe(false);
    expect(isDefaultSidebarFilter(filter({ chats: "helpers" }))).toBe(false);
    expect(isDefaultSidebarFilter(filter({ status: "unread" }))).toBe(false);
  });

  it("persists and restores a user's saved filter choice, falling back cleanly on corrupt data", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    expect(readPersistedSidebarFilter(storage)).toEqual(DEFAULT_SIDEBAR_FILTER);
    writePersistedSidebarFilter({ chats: "lead", status: "unread" }, storage);
    expect(readPersistedSidebarFilter(storage)).toEqual({ chats: "lead", status: "unread" });
    store.set(SIDEBAR_FILTER_STORAGE_KEY, "{bad-json");
    expect(readPersistedSidebarFilter(storage)).toEqual(DEFAULT_SIDEBAR_FILTER);
  });
});

describe("All suppresses the status axis", () => {
  it("greys the status axis when All is chosen", () => {
    expect(isStatusAxisDisabled(filter({ chats: "all" }))).toBe(true);
    expect(isStatusAxisDisabled(filter({ chats: "lead" }))).toBe(false);
    expect(isStatusAxisDisabled(filter({ chats: "helpers" }))).toBe(false);
  });

  it("ignores the chosen status while All is selected", () => {
    expect(effectiveSidebarFilter({ chats: "all", status: "unread" })).toEqual({
      chats: "all",
      status: "any",
    });
  });

  it("remembers the chosen status so leaving All restores it", () => {
    // Deliberately not cleared in state: only the request reads through the
    // suppression, so a round trip through All is not destructive.
    const chosen: SidebarFilter = { chats: "all", status: "unread" };
    expect(chosen.status).toBe("unread");
    expect(effectiveSidebarFilter({ ...chosen, chats: "lead" })).toEqual({
      chats: "lead",
      status: "unread",
    });
  });
});

describe("which views drop a chat once it is read", () => {
  it("drops it only from a view that shows unread chats alone (#779)", () => {
    expect(isUnreadOnlySidebarFilter(filter({ status: "unread" }))).toBe(true);
    expect(isUnreadOnlySidebarFilter(filter({ chats: "helpers", status: "unread" }))).toBe(true);
    // The default view is narrowed by kind, and reading a chat does not change its kind.
    expect(isUnreadOnlySidebarFilter(DEFAULT_SIDEBAR_FILTER)).toBe(false);
    expect(isUnreadOnlySidebarFilter(filter({ status: "read" }))).toBe(false);
  });

  it("reads the effective filter, so All with a remembered Unread keeps the chat", () => {
    expect(isUnreadOnlySidebarFilter({ chats: "all", status: "unread" })).toBe(false);
  });
});

describe("sidebarFilterRequest", () => {
  it("compiles participated onto the participated flag with no kind restriction", () => {
    expect(sidebarFilterRequest(filter({ chats: "participated" }))).toEqual({ participated: true });
    expect(sidebarChatsListFilter({ chats: "participated", status: "unread" })).toEqual({
      participated: true,
      unreadState: "unread",
    });
  });

  it("compiles each chat option onto the kinds axis", () => {
    expect(sidebarFilterRequest(filter({ chats: "lead" })).kinds).toEqual(["chat"]);
    expect(sidebarFilterRequest(filter({ chats: "helpers" })).kinds).toEqual(["helper"]);
    expect(sidebarFilterRequest(filter({ chats: "scheduled" })).kinds).toEqual(["scheduled"]);
    expect(sidebarFilterRequest(filter({ chats: "flow" })).kinds).toEqual(["flow"]);
    expect(sidebarFilterRequest(filter({ chats: "api" })).kinds).toEqual(["api"]);
  });

  it("sends no kinds at all for All, not a list of every kind", () => {
    // Same rows either way, but an absent filter lets the planner pick a
    // recency index rather than the kind index.
    expect(sidebarFilterRequest(filter({ chats: "all" })).kinds).toBeUndefined();
  });

  it("compiles the three status modes onto the unread axis", () => {
    expect(sidebarFilterRequest(filter({ status: "any" })).unread).toBeUndefined();
    expect(sidebarFilterRequest(filter({ status: "unread" })).unread).toBe(true);
    expect(sidebarFilterRequest(filter({ status: "read" })).unread).toBe(false);
  });

  it("sends no status filter at all under All", () => {
    expect(sidebarFilterRequest({ chats: "all", status: "unread" })).toEqual({});
  });
});

describe("scope key", () => {
  it("keys two filters that fetch the same rows identically", () => {
    // Under All the status is inert, so these two must share a cache scope or
    // the sidebar refetches identical rows and blanks between them.
    expect(sidebarFilterScopeKey({ chats: "all", status: "unread" })).toBe(
      sidebarFilterScopeKey({ chats: "all", status: "read" }),
    );
  });

  it("keys filters that fetch different rows differently", () => {
    expect(sidebarFilterScopeKey(filter({ chats: "lead" }))).not.toBe(
      sidebarFilterScopeKey(filter({ chats: "helpers" })),
    );
    expect(sidebarFilterScopeKey(filter({ status: "unread" }))).not.toBe(
      sidebarFilterScopeKey(filter({ status: "read" })),
    );
  });
});

describe("tooltip wording", () => {
  it("reads as 'My chats' on the default, not 'My chats · Any'", () => {
    expect(sidebarFilterSummary(DEFAULT_SIDEBAR_FILTER)).toBe("My chats");
  });

  it("joins both axes when both are chosen", () => {
    expect(sidebarFilterSummary({ chats: "participated", status: "unread" })).toBe("My chats · Unread");
    expect(sidebarFilterSummary({ chats: "lead", status: "unread" })).toBe("Lead · Unread");
    expect(sidebarFilterSummary({ chats: "helpers", status: "read" })).toBe("Helpers · Read");
  });

  it("drops the suppressed status under All", () => {
    expect(sidebarFilterSummary({ chats: "all", status: "unread" })).toBe("All");
  });
});

describe("empty states", () => {
  it("names the axis that emptied the list, in consumer words", () => {
    expect(sidebarEmptyStateText(DEFAULT_SIDEBAR_FILTER)).toBe("No chats you've written in yet");
    expect(sidebarEmptyStateText(filter({ chats: "lead" }))).toBe("No chats yet");
    expect(sidebarEmptyStateText(filter({ status: "unread" }))).toBe("No unread chats");
    expect(sidebarEmptyStateText(filter({ status: "read" }))).toBe("No read chats");
    expect(sidebarEmptyStateText(filter({ chats: "helpers" }))).toBe("No helper chats");
    expect(sidebarEmptyStateText(filter({ chats: "scheduled" }))).toBe("No scheduled runs");
    // Spelt out, not lowercased from the label, or this reads "No api chats".
    expect(sidebarEmptyStateText(filter({ chats: "api" }))).toBe("No API chats");
  });
});

describe("the cog's Chats options", () => {
  it("offers the seven options in menu order, My chats first and All last", () => {
    expect(CHATS_FILTER_ORDER).toEqual(["participated", "lead", "helpers", "scheduled", "flow", "api", "all"]);
  });

  it("labels every option in consumer words", () => {
    expect(CHATS_FILTER_ORDER.map((option) => CHATS_FILTER_LABELS[option])).toEqual([
      "My chats",
      "Lead",
      "Helpers",
      "Scheduled runs",
      "Flow runs",
      "API chats",
      "All",
    ]);
  });

  it("never shows a person an internal word", () => {
    // The operator's rule: never "cron", "passthrough" or "subagent" anywhere a
    // person reads.
    const wording = [
      ...Object.values(CHATS_FILTER_LABELS),
      ...CHATS_FILTER_ORDER.map((option) => sidebarEmptyStateText({ chats: option, status: "any" })),
      ...CHATS_FILTER_ORDER.map((option) =>
        sidebarFilterSummary({ chats: option, status: "unread" }),
      ),
    ]
      .join(" ")
      .toLowerCase();
    for (const forbidden of ["cron", "passthrough", "subagent", "flowdown"]) {
      expect(wording).not.toContain(forbidden);
    }
  });
});
