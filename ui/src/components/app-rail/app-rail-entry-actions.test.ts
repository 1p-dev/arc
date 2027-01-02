import { AppWindow } from "lucide-react";
import { describe, expect, it, vi } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { appRailGroups, appRailProjectEntry } from "./app-rail-entries";
import { appRailEntryActions } from "./app-rail-entry-actions";
import { SETTINGS_ENTRY_ID, orderAppRail } from "./app-rail-order";
import type { AppRailGroups } from "./app-rail-types";

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");

const CHAT = "agent:marlow:aa:fair-1";

const built = appRailGroups({
  nav: filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false }),
  ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }],
  pathname: "/",
  chatsTo: "/",
  projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
  chats: [{ sessionKey: CHAT, title: "Summer fair", agentName: "Marlow", picture: { kind: "letters" }, unread: 0, needsYou: false }],
  unreadChats: null,
  inboxBadge: null,
  trashCount: 2,
});

// Top: Inbox, Chats, Harbour Works, Summer fair, Tide Tables. Bottom: Dashboard, Orchard, Trash.
const groups = orderAppRail(built, [
  { kind: "builtin", ref: "inbox", zone: "top" },
  { kind: "builtin", ref: "chats", zone: "top" },
  { kind: "project", ref: "p-harbour", zone: "top" },
  { kind: "chat", ref: CHAT, zone: "top" },
  { kind: "page", ref: "tides", zone: "top" },
  { kind: "builtin", ref: "dashboard", zone: "bottom" },
  { kind: "project", ref: "p-orchard", zone: "bottom" },
]);

function menu(ref: string, current: AppRailGroups = groups) {
  const every = [...current.top, ...current.bottom];
  const on = { change: vi.fn(), editPage: vi.fn(), deletePage: vi.fn(), emptyTrash: vi.fn() };
  const actions = appRailEntryActions(every.find((entry) => entry.ref === ref)!, current, on);
  return {
    on,
    rows: actions.map((action) => (action.disabled ? `(${action.label})` : action.label)),
    pick: (label: string) => actions.find((action) => action.label === label)!.onSelect!(),
  };
}

describe("an entry's own menu", () => {
  it.each([
    ["inbox", ["(Move up)", "Move down", "Move to bottom"]],
    ["chats", ["Move up", "Move down", "Move to bottom"]],
    ["p-harbour", ["Move up", "Move down", "Move to bottom", "Unpin project"]],
    [CHAT, ["Move up", "Move down", "Move to bottom", "Remove from here"]],
    ["tides", ["Edit page", "Move up", "(Move down)", "Move to bottom", "Remove from here", "Delete page"]],
    ["dashboard", ["(Move up)", "Move down", "Move to top", "Remove from here"]],
    ["p-orchard", ["Move up", "(Move down)", "Move to top", "Unpin project"]],
    ["trash", ["Empty Trash now"]],
  ])("holds what can be done with it at each end of both zones: %s", (ref, rows) => {
    expect(menu(ref).rows).toEqual(rows);
  });

  it("greys both Move up and Move down when an entry stands alone in its zone, keeping Move to top/bottom active", () => {
    const soloBottom = orderAppRail(built, []);
    expect(menu("dashboard", soloBottom).rows).toEqual(["(Move up)", "(Move down)", "Move to top", "Remove from here"]);
  });

  it("sends the exact zone and before anchor for Move up, Move down, Move to bottom and Move to top", () => {
    const inbox = menu("inbox");
    inbox.pick("Move to bottom");
    expect(inbox.on.change.mock.calls).toEqual([[{ op: "move", entry: { kind: "builtin", ref: "inbox" }, zone: "bottom" }]]);

    const dashboard = menu("dashboard");
    dashboard.pick("Move to top");
    expect(dashboard.on.change.mock.calls).toEqual([[{ op: "move", entry: { kind: "builtin", ref: "dashboard" }, zone: "top" }]]);

    const dashboardDown = menu("dashboard");
    dashboardDown.pick("Move down");
    expect(dashboardDown.on.change.mock.calls).toEqual([
      [{ op: "move", entry: { kind: "builtin", ref: "dashboard" }, zone: "bottom", before: SETTINGS_ENTRY_ID }],
    ]);

    const orchardUp = menu("p-orchard");
    orchardUp.pick("Move up");
    expect(orchardUp.on.change.mock.calls).toEqual([[{ op: "move", entry: { kind: "project", ref: "p-orchard" }, zone: "bottom" }]]);
  });

  it("makes one change for unpinning and leaves the rest of it to the runtime", () => {
    const pinned = menu("p-orchard");
    pinned.pick("Unpin project");
    expect(pinned.on.change.mock.calls).toEqual([[{ op: "remove", entry: { kind: "project", ref: "p-orchard" } }]]);
  });

  it("deletes a page by asking for it, never by taking it off the rail", () => {
    const { on, pick } = menu("tides");
    pick("Delete page");
    expect(on.deletePage).toHaveBeenCalledWith("tides");
    expect(on.change).not.toHaveBeenCalled();
  });

  it("offers nothing that changes the order on a runtime that keeps none", () => {
    const every = [...groups.top, ...groups.bottom];
    const labels = (ref: string) =>
      appRailEntryActions(every.find((entry) => entry.ref === ref)!, groups, {
        change: null,
        editPage: vi.fn(),
        deletePage: vi.fn(),
        emptyTrash: vi.fn(),
      }).map((action) => action.label);
    expect(labels("tides")).toEqual(["Edit page", "Delete page"]);
    expect(["inbox", "chats", "dashboard", "p-orchard"].flatMap(labels)).toEqual([]);
  });

  it("puts Name and picture first for a pinned project or chat in both zones when supported, and never for built-in or fixed entries", () => {
    const every = [...groups.top, ...groups.bottom];
    const editPicture = vi.fn();
    const handlers = {
      change: vi.fn(),
      editPicture,
      editPage: vi.fn(),
      deletePage: vi.fn(),
      emptyTrash: vi.fn(),
    };
    const labels = (ref: string) => appRailEntryActions(every.find((entry) => entry.ref === ref)!, groups, handlers);
    expect(labels("p-harbour").map((action) => action.label)).toEqual([
      "Name and picture",
      "Move up",
      "Move down",
      "Move to bottom",
      "Unpin project",
    ]);
    labels("p-harbour")[0]!.onSelect!();
    expect(editPicture).toHaveBeenCalledWith(expect.objectContaining({ kind: "project", ref: "p-harbour" }));
    expect(labels("p-orchard").map((action) => action.label)).toEqual([
      "Name and picture",
      "Move up",
      "Move down",
      "Move to top",
      "Unpin project",
    ]);
    labels("p-orchard")[0]!.onSelect!();
    expect(editPicture).toHaveBeenCalledWith(expect.objectContaining({ kind: "project", ref: "p-orchard" }));
    expect(labels(CHAT).map((action) => action.label)).toEqual([
      "Name and picture",
      "Move up",
      "Move down",
      "Move to bottom",
      "Remove from here",
    ]);
    labels(CHAT)[0]!.onSelect!();
    expect(editPicture).toHaveBeenCalledWith(expect.objectContaining({ kind: "chat", ref: CHAT }));
    expect(labels("chats").map((action) => action.label)).toEqual(["Move up", "Move down", "Move to bottom"]);
    expect(labels("dashboard").map((action) => action.label)).toEqual(["Move up", "Move down", "Move to top", "Remove from here"]);
    expect(labels("trash").map((action) => action.label)).toEqual(["Empty Trash now"]);
    const fixedProject = appRailProjectEntry({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] }, unreadChats: null })!;
    expect(appRailEntryActions(fixedProject, groups, handlers)).toEqual([]);
  });
});
