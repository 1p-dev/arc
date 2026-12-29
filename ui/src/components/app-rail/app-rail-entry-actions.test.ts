import { AppWindow } from "lucide-react";
import { describe, expect, it, vi } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { appRailGroups } from "./app-rail-entries";
import { appRailEntryActions } from "./app-rail-entry-actions";

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");
const KILN = project("p-kiln", "Kiln");

const groups = appRailGroups({
  nav: filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false }),
  ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }],
  pathname: "/",
  chatsTo: "/",
  searchTo: "/search",
  projects: { current: KILN, pinned: [HARBOUR, ORCHARD] },
  unreadChats: null,
  inboxBadge: null,
  trashCount: 2,
});
const every = [...groups.top, ...groups.middle, ...groups.bottom];

function menu(ref: string) {
  const on = { change: vi.fn(), editPage: vi.fn(), deletePage: vi.fn(), emptyTrash: vi.fn() };
  const actions = appRailEntryActions(every.find((entry) => entry.ref === ref)!, groups, on);
  return {
    on,
    rows: actions.map((action) => (action.disabled ? `(${action.label})` : action.label)),
    pick: (label: string) => actions.find((action) => action.label === label)!.onSelect!(),
  };
}

describe("an entry's own menu", () => {
  it.each([
    ["chats", ["(Move up)", "Move down"]],
    ["dashboard", ["Move up", "Move down", "Remove from here"]],
    ["search", ["Move up", "(Move down)", "Remove from here"]],
    ["all", ["(Move up)", "Move down", "Remove from here"]],
    ["p-harbour", ["Move up", "Move down", "Unpin project"]],
    ["tides", ["Edit page", "Move up", "(Move down)", "Remove from here", "Delete page"]],
    ["p-kiln", ["Pin project"]],
    ["trash", ["Empty Trash now"]],
    ["manage", ["Move up", "Move down"]],
  ])("holds what can be done with it: %s", (ref, rows) => {
    expect(menu(ref).rows).toEqual(rows);
  });

  it("steps over the project that is only passing through, which has no place", () => {
    const { on, pick } = menu("p-harbour");
    pick("Move up");
    expect(on.change).toHaveBeenCalledWith({ op: "move", entry: { kind: "project", ref: "p-harbour" }, before: { kind: "builtin", ref: "all" } });
  });

  it("makes one change for a pin or an unpin, and leaves the rest of it to the runtime", () => {
    const pinned = menu("p-orchard");
    pinned.pick("Unpin project");
    expect(pinned.on.change.mock.calls).toEqual([[{ op: "remove", entry: { kind: "project", ref: "p-orchard" } }]]);
    const passing = menu("p-kiln");
    passing.pick("Pin project");
    expect(passing.on.change.mock.calls).toEqual([[{ op: "add", entry: { kind: "project", ref: "p-kiln" } }]]);
  });

  it("deletes a page by asking for it, never by taking it off the rail", () => {
    const { on, pick } = menu("tides");
    pick("Delete page");
    expect(on.deletePage).toHaveBeenCalledWith("tides");
    expect(on.change).not.toHaveBeenCalled();
  });

  it("offers nothing that changes the order on a runtime that keeps none", () => {
    const labels = (ref: string) =>
      appRailEntryActions(every.find((entry) => entry.ref === ref)!, groups, { change: null, editPage: vi.fn(), deletePage: vi.fn(), emptyTrash: vi.fn() }).map((action) => action.label);
    expect(labels("tides")).toEqual(["Edit page", "Delete page"]);
    expect(["chats", "all", "p-orchard", "p-kiln"].flatMap(labels)).toEqual([]);
  });
});
