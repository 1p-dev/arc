import { AppWindow } from "lucide-react";
import { describe, expect, it } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { appRailGroups } from "./app-rail-entries";
import { canMoveEntry, canRemoveEntry, moveChange, orderAppRail, stepChange, withMove, type SavedRailEntry } from "./app-rail-order";
import type { AppRailEntry, AppRailEntryId } from "./app-rail-types";

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");
const KILN = project("p-kiln", "Kiln");

/** Built in: Chats, Inbox, Dashboard, Manage, Search; All, (Kiln), Harbour Works, Orchard, Tide Tables; Trash. */
const builtIn = (current: typeof KILN | null = HARBOUR) =>
  appRailGroups({
    nav: filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false }),
    ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }],
    pathname: "/",
    chatsTo: "/",
    searchTo: "/search",
    projects: { current, pinned: [HARBOUR, ORCHARD] },
    unreadChats: null,
    inboxBadge: null,
    trashCount: 1,
  });

const id = (kind: AppRailEntryId["kind"], ref: string): AppRailEntryId => ({ kind, ref });
const ALL = id("builtin", "all");
const ORCHARD_ID = id("project", "p-orchard");
const HARBOUR_ID = id("project", "p-harbour");
const TIDES_ID = id("page", "tides");
const hidden = (entry: AppRailEntryId): SavedRailEntry => ({ ...entry, hidden: true });
const names = (entries: AppRailEntry[]) => entries.map((entry) => entry.name);
const find = (entry: AppRailEntryId, current?: typeof KILN) =>
  Object.values(builtIn(current)).flat().find((candidate: AppRailEntry) => candidate.kind === entry.kind && candidate.ref === entry.ref) as AppRailEntry;

describe("the saved order over the built-in one", () => {
  it("shows only the essential built-ins when nothing is saved (no Search, projects or pages)", () => {
    const { top, middle, bottom } = orderAppRail(builtIn(null), []);
    expect(names(top)).toEqual(["Chats", "Inbox", "Dashboard", "Manage"]);
    expect(names(middle)).toEqual(["All"]);
    expect(names(bottom)).toEqual(["Trash"]);
  });

  it("keeps only the passing project on an empty saved order, never pinned projects or pages", () => {
    const { middle } = orderAppRail(builtIn(KILN), []);
    expect(names(middle)).toEqual(["All", "Kiln"]);
  });

  it("orders each group by itself, whatever the lines' order between groups", () => {
    const saved = [TIDES_ID, id("builtin", "search"), ORCHARD_ID, id("builtin", "chats"), ALL, HARBOUR_ID, id("builtin", "inbox"), id("builtin", "dashboard")];
    const { top, middle, bottom } = orderAppRail(builtIn(), saved);
    expect(names(top)).toEqual(["Search", "Chats", "Inbox", "Dashboard", "Manage"]);
    expect(names(middle)).toEqual(["Tide Tables", "Orchard", "All", "Harbour Works"]);
    expect(names(bottom)).toEqual(["Trash"]);
  });

  it("places Manage right after Dashboard in an older saved order that never named it", () => {
    const withSearch = ["chats", "inbox", "dashboard", "search"].map((ref) => id("builtin", ref));
    expect(names(orderAppRail(builtIn(), withSearch).top)).toEqual(["Chats", "Inbox", "Dashboard", "Manage", "Search"]);

    const searchHidden = [id("builtin", "chats"), id("builtin", "inbox"), id("builtin", "dashboard"), hidden(id("builtin", "search"))];
    expect(names(orderAppRail(builtIn(), searchHidden).top)).toEqual(["Chats", "Inbox", "Dashboard", "Manage"]);

    const dashboardHidden = [id("builtin", "chats"), id("builtin", "inbox"), hidden(id("builtin", "dashboard")), id("builtin", "search")];
    expect(names(orderAppRail(builtIn(), dashboardHidden).top)).toEqual(["Chats", "Inbox", "Manage", "Search"]);

    const moved = ["manage", "chats", "inbox", "dashboard", "search"].map((ref) => id("builtin", ref));
    expect(names(orderAppRail(builtIn(), moved).top)).toEqual(["Manage", "Chats", "Inbox", "Dashboard", "Search"]);
  });

  it("shows only the projects and pages named in the saved order, with unnamed All after them", () => {
    expect(names(orderAppRail(builtIn(), [TIDES_ID, ALL]).middle)).toEqual(["Tide Tables", "All"]);
  });

  it("draws nothing for a line whose thing is gone", () => {
    const saved = [id("project", "p-gone"), id("chat", "agent:main:aa:gone"), ORCHARD_ID];
    expect(names(orderAppRail(builtIn(), saved).middle)).toEqual(["Orchard", "All"]);
  });

  it("takes off what may be taken off, and never what must stay", () => {
    const saved = [
      ...["dashboard", "search", "all", "chats", "inbox", "manage", "trash"].map((ref) => hidden(id("builtin", ref))),
      HARBOUR_ID,
      ORCHARD_ID,
      TIDES_ID,
    ];
    const { top, middle, bottom } = orderAppRail(builtIn(), saved);
    expect(names(top)).toEqual(["Chats", "Inbox", "Manage"]);
    expect(names(middle)).toEqual(["Harbour Works", "Orchard", "Tide Tables"]);
    expect(names(bottom)).toEqual(["Trash"]);
  });

  it("keeps the project the person passes through directly after All, wherever All is, and first without All", () => {
    expect(names(orderAppRail(builtIn(KILN), [ORCHARD_ID, ALL, HARBOUR_ID]).middle)).toEqual(["Orchard", "All", "Kiln", "Harbour Works"]);
    expect(names(orderAppRail(builtIn(KILN), [ORCHARD_ID, hidden(ALL)]).middle)).toEqual(["Kiln", "Orchard"]);
    // An old line for a project that was unpinned since does not give it a place.
    expect(names(orderAppRail(builtIn(KILN), [id("project", "p-kiln"), ORCHARD_ID, ALL]).middle)).toEqual(["Orchard", "All", "Kiln"]);
  });
});

describe("what may be done with an entry", () => {
  it.each([
    ["Chats", id("builtin", "chats"), true, false],
    ["Inbox", id("builtin", "inbox"), true, false],
    ["Dashboard", id("builtin", "dashboard"), true, true],
    ["Search", id("builtin", "search"), true, true],
    ["All", ALL, true, true],
    ["a pinned project", ORCHARD_ID, true, true],
    ["an own page", TIDES_ID, true, true],
    ["Trash", id("builtin", "trash"), false, false],
    ["Manage", id("builtin", "manage"), true, false],
  ] as const)("%s", (_, entry, move, remove) => {
    expect(canMoveEntry(find(entry))).toBe(move);
    expect(canRemoveEntry(find(entry))).toBe(remove);
  });

  it("neither, for a project that is not pinned", () => {
    const kiln = find(id("project", "p-kiln"), KILN);
    expect([canMoveEntry(kiln), canRemoveEntry(kiln)]).toEqual([false, false]);
  });
});

describe("a move", () => {
  const { middle, top, bottom } = builtIn();

  it("names the entry it goes in front of, or none at the end", () => {
    expect(moveChange(middle, TIDES_ID, 1)).toEqual({ op: "move", entry: TIDES_ID, before: HARBOUR_ID });
    expect(moveChange(middle, HARBOUR_ID, 2)).toEqual({ op: "move", entry: HARBOUR_ID, before: TIDES_ID });
    expect(moveChange(middle, HARBOUR_ID, 99)).toEqual({ op: "move", entry: HARBOUR_ID });
  });

  it("is none where the entry already stands, for one that is fixed, and for one of another group", () => {
    expect(moveChange(middle, HARBOUR_ID, 1)).toBeNull();
    expect(moveChange(bottom, id("builtin", "trash"), 0)).toBeNull();
    expect(moveChange(top, HARBOUR_ID, 0)).toBeNull();
    expect(moveChange(top, id("builtin", "manage"), 0)).toEqual({ op: "move", entry: id("builtin", "manage"), before: id("builtin", "chats") });
  });

  it("steps up and down, and stops at the ends", () => {
    expect(stepChange(middle, ORCHARD_ID, -1)).toEqual({ op: "move", entry: ORCHARD_ID, before: HARBOUR_ID });
    expect(stepChange(middle, ORCHARD_ID, 1)).toEqual({ op: "move", entry: ORCHARD_ID });
    expect(stepChange(middle, ALL, -1)).toBeNull();
    expect(stepChange(middle, TIDES_ID, 1)).toBeNull();
  });

  it("steps past the project that has no place, and never names it", () => {
    const passing = builtIn(KILN).middle;
    expect(stepChange(passing, HARBOUR_ID, -1)).toEqual({ op: "move", entry: HARBOUR_ID, before: ALL });
    expect(stepChange(passing, ALL, 1)).toEqual({ op: "move", entry: ALL, before: ORCHARD_ID });
  });

  it.each([0, 1, 2, 3])("to place %i is drawn at once as it will be saved", (index) => {
    for (const current of [HARBOUR, KILN]) {
      const groups = builtIn(current);
      const change = moveChange(groups.middle, ORCHARD_ID, index);
      if (!change) continue;
      const drawn = withMove(groups, change);
      expect(drawn.middle.filter(canMoveEntry).findIndex((entry) => entry.ref === "p-orchard")).toBe(index);
      expect(orderAppRail(groups, [...drawn.top, ...drawn.middle.filter(canMoveEntry)])).toEqual(drawn);
      expect(drawn.top).toEqual(groups.top);
    }
  });
});
