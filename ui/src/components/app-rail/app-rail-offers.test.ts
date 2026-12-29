import { AppWindow } from "lucide-react";
import { describe, expect, it } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { appRailGroups } from "./app-rail-entries";
import { appRailOffers, type AppRailOffersInput } from "./app-rail-offers";

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");
const KILN = project("p-kiln", "Kiln");

const groups = (projects: Parameters<typeof appRailGroups>[0]["projects"]) =>
  appRailGroups({
    nav: filterNavTree(MAIN_NAV, { projects: projects !== null, concreteProject: true, advanced: false, development: false, promptCapture: false }),
    ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }],
    pathname: "/",
    chatsTo: "/",
    searchTo: "/search",
    projects,
    unreadChats: null,
    inboxBadge: null,
    trashCount: 0,
  });

const ARRANGED = [
  { kind: "builtin" as const, ref: "search" },
  { kind: "project" as const, ref: "p-harbour" },
  { kind: "page" as const, ref: "tides" },
  { kind: "page" as const, ref: "elsewhere" },
];

const offers = (over: Partial<AppRailOffersInput> = {}) =>
  appRailOffers({
    groups: groups({ current: HARBOUR, pinned: [HARBOUR] }),
    saved: ARRANGED,
    projects: [HARBOUR, ORCHARD, KILN],
    pages: [
      { id: "dashboard", title: "Dashboard", onMenu: false },
      { id: "tides", title: "Tide Tables", onMenu: true },
      { id: "elsewhere", title: "Another project's", onMenu: true },
      { id: "boats", title: "Boat Log", onMenu: false },
    ],
    agents: [{ id: "marlow", name: "Marlow" }, { id: "wren" }],
    openChat: { sessionKey: "agent:marlow:aa:Fair-1", title: "Summer fair plans" },
    ...over,
  });
const names = (list: { name: string }[]) => list.map((offer) => offer.name);
const off = (ref: string) => ({ kind: "builtin" as const, ref, hidden: true });

describe("what the plus offers", () => {
  it("is what is not on the rail", () => {
    const all = offers();
    expect(names(all.projects)).toEqual(["Orchard", "Kiln"]);
    expect(names(all.pages)).toEqual(["Boat Log"]);
    expect(names(all.agents)).toEqual(["Marlow", "wren"]);
    expect(all.chat).toMatchObject({ kind: "chat", ref: "agent:marlow:aa:Fair-1", name: "Summer fair plans" });
  });

  it("offers pre-ribbon pinned projects, already on-menu pages and Search on a new empty ribbon", () => {
    const fresh = offers({ saved: [] });
    expect(names(fresh.projects)).toEqual(["Harbour Works", "Orchard", "Kiln"]);
    expect(names(fresh.pages)).toEqual(["Search", "Tide Tables", "Another project's", "Boat Log"]);
  });

  it("lists first the built-in entries that were taken off, so they can come back", () => {
    const all = offers({ saved: [...ARRANGED.filter((e) => e.ref !== "search"), off("search"), off("dashboard"), off("all")] });
    expect(names(all.pages)).toEqual(["Dashboard", "Search", "Boat Log"]);
    expect(all.pages[0]).toMatchObject({ kind: "builtin", ref: "dashboard", look: { kind: "glyph" } });
    expect(names(all.projects)).toEqual(["All", "Orchard", "Kiln"]);
  });

  it("never lists Chats, Inbox or Manage, which cannot be taken off", () => {
    expect(names(offers({ saved: [...ARRANGED, off("chats"), off("inbox"), off("manage")] }).pages)).toEqual(["Boat Log"]);
  });

  it("offers the project the person is in while it is not pinned", () => {
    expect(names(offers({ groups: groups({ current: KILN, pinned: [HARBOUR] }) }).projects)).toEqual(["Orchard", "Kiln"]);
  });

  it("leaves out a chat and an agent already there, however their ids are spelled", () => {
    const all = offers({ saved: [...ARRANGED, { kind: "chat", ref: "agent:marlow:aa:fair-1" }, { kind: "agent", ref: "marlow" }] });
    expect(all.chat).toBeNull();
    expect(names(all.agents)).toEqual(["wren"]);
  });

  it("has no projects and no All while projects are switched off, and no chat while none is open", () => {
    const all = offers({ groups: groups(null), projects: null, saved: [...ARRANGED, off("all")], openChat: null });
    expect(all.projects).toEqual([]);
    expect(all.chat).toBeNull();
  });
});
