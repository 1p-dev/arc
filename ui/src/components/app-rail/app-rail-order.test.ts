import { AppWindow } from "lucide-react";
import { describe, expect, it } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { appRailGroups } from "./app-rail-entries";
import {
  SETTINGS_ENTRY_ID,
  canMoveEntry,
  canRemoveEntry,
  moveChange,
  orderAppRail,
  stepChange,
  withMove,
  zoneChange,
  type SavedRailEntry,
} from "./app-rail-order";
import type { AppRailEntry, AppRailEntryId, AppRailZone } from "./app-rail-types";

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");

/** Built in: top [Chats, Inbox, Harbour Works, Orchard, Tide Tables]; bottom [Dashboard, Trash]. */
const builtIn = (trashCount = 1) =>
  appRailGroups({
    nav: filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false }),
    ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }],
    pathname: "/",
    chatsTo: "/",
    projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    unreadChats: null,
    inboxBadge: null,
    trashCount,
  });

const id = (kind: AppRailEntryId["kind"], ref: string): AppRailEntryId => ({ kind, ref });
const INBOX_ID = id("builtin", "inbox");
const CHATS_ID = id("builtin", "chats");
const DASHBOARD_ID = id("builtin", "dashboard");
const ORCHARD_ID = id("project", "p-orchard");
const HARBOUR_ID = id("project", "p-harbour");
const TIDES_ID = id("page", "tides");
const atZone = (entry: AppRailEntryId, zone: AppRailZone): SavedRailEntry => ({ ...entry, zone });
const hidden = (entry: AppRailEntryId, zone?: AppRailZone): SavedRailEntry => ({ ...entry, ...(zone ? { zone } : {}), hidden: true });
const names = (entries: AppRailEntry[]) => entries.map((entry) => entry.name);
const find = (entry: AppRailEntryId) =>
  [...builtIn().top, ...builtIn().bottom].find((candidate) => candidate.kind === entry.kind && candidate.ref === entry.ref)!;

describe("the saved order over the built-in two zones", () => {
  it("draws top Chats, Inbox and bottom Dashboard (plus Trash) when nothing is saved", () => {
    const { top, bottom } = orderAppRail(builtIn(), []);
    expect(names(top)).toEqual(["Chats", "Inbox"]);
    expect(names(bottom)).toEqual(["Dashboard", "Trash"]);
  });

  it("keeps Inbox before Chats when a saved ribbon has Inbox first", () => {
    const saved: SavedRailEntry[] = [atZone(INBOX_ID, "top"), atZone(CHATS_ID, "top"), atZone(DASHBOARD_ID, "bottom")];
    const { top, bottom } = orderAppRail(builtIn(), saved);
    expect(names(top)).toEqual(["Inbox", "Chats"]);
    expect(names(bottom)).toEqual(["Dashboard", "Trash"]);
  });

  it("places entries in their saved zones and order, keeping Trash fixed at the foot", () => {
    const saved: SavedRailEntry[] = [
      atZone(TIDES_ID, "top"),
      atZone(CHATS_ID, "top"),
      atZone(DASHBOARD_ID, "top"),
      atZone(INBOX_ID, "bottom"),
      atZone(ORCHARD_ID, "bottom"),
    ];
    const { top, bottom } = orderAppRail(builtIn(), saved);
    expect(names(top)).toEqual(["Tide Tables", "Chats", "Dashboard"]);
    expect(names(bottom)).toEqual(["Inbox", "Orchard", "Trash"]);
  });

  it("places Dashboard in bottom and everything else in top for an answer without zones, dropping retired built-ins", () => {
    const legacy: SavedRailEntry[] = [
      CHATS_ID,
      INBOX_ID,
      DASHBOARD_ID,
      id("builtin", "manage"),
      id("builtin", "search"),
      id("builtin", "all"),
      ORCHARD_ID,
      TIDES_ID,
    ];
    const { top, bottom } = orderAppRail(builtIn(), legacy);
    expect(names(top)).toEqual(["Chats", "Inbox", "Orchard", "Tide Tables"]);
    expect(names(bottom)).toEqual(["Dashboard", "Trash"]);
  });

  it("draws nothing for lines whose target is gone or unknown", () => {
    const saved: SavedRailEntry[] = [
      atZone(id("project", "p-gone"), "top"),
      atZone(id("chat", "agent:main:aa:gone"), "bottom"),
      atZone(id("builtin", "future-panel"), "top"),
      atZone(ORCHARD_ID, "top"),
    ];
    const { top, bottom } = orderAppRail(builtIn(0), saved);
    expect(names(top)).toEqual(["Orchard", "Chats", "Inbox"]);
    expect(names(bottom)).toEqual(["Dashboard"]);
  });

  it("takes off Dashboard when hidden, and never hides Inbox, Chats or Trash", () => {
    const saved: SavedRailEntry[] = [
      hidden(DASHBOARD_ID, "bottom"),
      hidden(CHATS_ID, "top"),
      hidden(INBOX_ID, "top"),
      hidden(id("builtin", "trash"), "bottom"),
      atZone(HARBOUR_ID, "top"),
    ];
    const { top, bottom } = orderAppRail(builtIn(), saved);
    expect(names(top)).toEqual(["Chats", "Inbox", "Harbour Works"]);
    expect(names(bottom)).toEqual(["Trash"]);
  });
});

describe("what may be done with an entry", () => {
  it.each([
    ["Inbox", INBOX_ID, true, false],
    ["Chats", CHATS_ID, true, false],
    ["Dashboard", DASHBOARD_ID, true, true],
    ["a pinned project", ORCHARD_ID, true, true],
    ["an own page", TIDES_ID, true, true],
    ["Trash", id("builtin", "trash"), false, false],
  ] as const)("%s", (_, entry, move, remove) => {
    expect(canMoveEntry(find(entry))).toBe(move);
    expect(canRemoveEntry(find(entry))).toBe(remove);
  });
});

describe("a move within and across zones", () => {
  const arranged = (trashCount = 1) =>
    orderAppRail(builtIn(trashCount), [
      atZone(INBOX_ID, "top"),
      atZone(CHATS_ID, "top"),
      atZone(HARBOUR_ID, "top"),
      atZone(DASHBOARD_ID, "bottom"),
      atZone(ORCHARD_ID, "bottom"),
    ]);

  it("names before in top, omits before at end of top, omits before at start of bottom, and uses builtin/settings at end of bottom", () => {
    const g = arranged();
    expect(moveChange(g, HARBOUR_ID, "top", 0)).toEqual({ op: "move", entry: HARBOUR_ID, zone: "top", before: INBOX_ID });
    expect(moveChange(g, INBOX_ID, "top", 2)).toEqual({ op: "move", entry: INBOX_ID, zone: "top" });
    expect(moveChange(g, ORCHARD_ID, "bottom", 0)).toEqual({ op: "move", entry: ORCHARD_ID, zone: "bottom" });
    expect(moveChange(g, DASHBOARD_ID, "bottom", 1)).toEqual({ op: "move", entry: DASHBOARD_ID, zone: "bottom", before: SETTINGS_ENTRY_ID });
    expect(moveChange(g, INBOX_ID, "bottom", 0)).toEqual({ op: "move", entry: INBOX_ID, zone: "bottom" });
    expect(moveChange(g, INBOX_ID, "bottom", 1)).toEqual({ op: "move", entry: INBOX_ID, zone: "bottom", before: ORCHARD_ID });
    expect(moveChange(g, INBOX_ID, "bottom", 2)).toEqual({ op: "move", entry: INBOX_ID, zone: "bottom", before: SETTINGS_ENTRY_ID });
  });

  it("omits before when moving into an empty bottom zone (only Settings / Trash)", () => {
    const emptyBottom = orderAppRail(builtIn(1), [atZone(INBOX_ID, "top"), atZone(CHATS_ID, "top"), hidden(DASHBOARD_ID, "bottom")]);
    expect(moveChange(emptyBottom, INBOX_ID, "bottom", 0)).toEqual({ op: "move", entry: INBOX_ID, zone: "bottom" });
    const drawn = withMove(emptyBottom, moveChange(emptyBottom, INBOX_ID, "bottom", 0)!);
    expect(names(drawn.top)).toEqual(["Chats"]);
    expect(names(drawn.bottom)).toEqual(["Inbox", "Trash"]);
  });

  it("is null where the entry already stands or for fixed Trash", () => {
    const g = arranged();
    expect(moveChange(g, CHATS_ID, "top", 1)).toBeNull();
    expect(moveChange(g, DASHBOARD_ID, "bottom", 0)).toBeNull();
    expect(moveChange(g, id("builtin", "trash"), "top", 0)).toBeNull();
  });

  it("steps up and down inside each zone, stops at ends, and moves cleanly between zones", () => {
    const g = arranged();
    expect(stepChange(g, INBOX_ID, -1)).toBeNull();
    expect(stepChange(g, HARBOUR_ID, 1)).toBeNull();
    expect(stepChange(g, CHATS_ID, -1)).toEqual({ op: "move", entry: CHATS_ID, zone: "top", before: INBOX_ID });
    expect(stepChange(g, CHATS_ID, 1)).toEqual({ op: "move", entry: CHATS_ID, zone: "top" });
    expect(stepChange(g, DASHBOARD_ID, -1)).toBeNull();
    expect(stepChange(g, DASHBOARD_ID, 1)).toEqual({ op: "move", entry: DASHBOARD_ID, zone: "bottom", before: SETTINGS_ENTRY_ID });
    expect(stepChange(g, ORCHARD_ID, -1)).toEqual({ op: "move", entry: ORCHARD_ID, zone: "bottom" });
    expect(stepChange(g, ORCHARD_ID, 1)).toBeNull();

    expect(zoneChange(g, INBOX_ID, "bottom")).toEqual({ op: "move", entry: INBOX_ID, zone: "bottom" });
    expect(zoneChange(g, INBOX_ID, "top")).toBeNull();
    expect(zoneChange(g, DASHBOARD_ID, "top")).toEqual({ op: "move", entry: DASHBOARD_ID, zone: "top" });
    expect(zoneChange(g, DASHBOARD_ID, "bottom")).toBeNull();
  });

  it("draws every place in both zones identically before and after saving, with or without Trash", () => {
    for (const trashCount of [0, 1]) {
      const g = arranged(trashCount);
      for (const entry of [INBOX_ID, ORCHARD_ID]) {
        for (const zone of ["top", "bottom"] as const) {
          for (const index of [0, 1, 2, 3]) {
            const change = moveChange(g, entry, zone, index);
            if (!change) continue;
            const drawn = withMove(g, change);
            const savedAfter: SavedRailEntry[] = [
              ...drawn.top.filter(canMoveEntry).map((e) => ({ kind: e.kind, ref: e.ref, zone: "top" as const })),
              ...drawn.bottom.filter(canMoveEntry).map((e) => ({ kind: e.kind, ref: e.ref, zone: "bottom" as const })),
            ];
            expect(orderAppRail(builtIn(trashCount), savedAfter)).toEqual(drawn);
            if (trashCount > 0) expect(drawn.bottom.at(-1)?.ref).toBe("trash");
          }
        }
      }
    }
  });
});
