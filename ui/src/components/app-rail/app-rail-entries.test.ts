import { AppWindow } from "lucide-react";
import { describe, expect, it } from "vitest";
import { inboxBadgeOf } from "@/components/inbox-unified/inbox-badge";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { appRailGroups, appRailListedEntry, appRailLitKey, type AppRailInput } from "./app-rail-entries";
import type { AppRailEntry } from "./app-rail-types";

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");
const QUAY = project("p-quay", "Quay Side");

const nav = (projects: boolean, concreteProject = true) =>
  filterNavTree(MAIN_NAV, { projects, concreteProject, advanced: false, development: false, promptCapture: false });

function groups(over: Partial<AppRailInput> = {}) {
  return appRailGroups({
    nav: nav(true),
    ownPages: [],
    pathname: "/",
    chatsTo: "/",
    searchTo: "/search",
    projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    unreadChats: null,
    inboxBadge: null,
    trashCount: 0,
    ...over,
  });
}

const names = (entries: AppRailEntry[]) => entries.map((entry) => entry.name);
const every = (over?: Partial<AppRailInput>) => Object.values(groups(over)).flat() as AppRailEntry[];
const named = (name: string, over?: Partial<AppRailInput>) => every(over).find((entry) => entry.name === name);

describe("the rail's groups", () => {
  it("are the pages, then the projects and own pages, then the foot", () => {
    const ownPages = [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }];
    const { top, middle, bottom } = groups({ ownPages, trashCount: 2 });
    expect(names(top)).toEqual(["Chats", "Inbox", "Dashboard", "Manage", "Search"]);
    expect(names(middle)).toEqual(["All", "Harbour Works", "Orchard", "Tide Tables"]);
    expect(names(bottom)).toEqual(["Trash"]);
  });

  it("have no All and no projects while projects are switched off, and no Trash while it is empty", () => {
    const { top, middle, bottom } = groups({ nav: nav(false), projects: null });
    expect(names(top)).toEqual(["Chats", "Inbox", "Dashboard", "Manage", "Search"]);
    expect(middle).toEqual([]);
    expect(names(bottom)).toEqual([]);
  });

  it("take an entry's pages from the menu, less those the install hides", () => {
    expect(named("Dashboard")?.section?.own?.name).toBe("Dashboard");
    expect(named("Dashboard")?.section?.pages.map((page) => page.name)).toEqual(["Flows", "Jobs", "Scheduled", "Active Agents"]);
    expect(named("Manage")?.to).toBeUndefined();
    expect(named("Manage")?.section?.own).toBeUndefined();
    expect(named("Manage")?.section?.pages.map((page) => page.name)).toContain("Project");
    expect(named("Manage", { nav: nav(true, false) })?.section?.pages.map((page) => page.name)).not.toContain("Project");
  });
});

describe("the project the person is in", () => {
  it("keeps its place and is only marked when it is pinned", () => {
    const inFirst = groups().middle;
    const inSecond = groups({ projects: { current: ORCHARD, pinned: [HARBOUR, ORCHARD] } }).middle;
    expect(names(inSecond)).toEqual(names(inFirst));
    expect(inFirst.filter((entry) => entry.here).map((entry) => entry.name)).toEqual(["Harbour Works"]);
    expect(inSecond.filter((entry) => entry.here).map((entry) => entry.name)).toEqual(["Orchard"]);
  });

  it("stands directly after All when it is not pinned", () => {
    expect(names(groups({ projects: { current: QUAY, pinned: [HARBOUR, ORCHARD] } }).middle)).toEqual(["All", "Quay Side", "Harbour Works", "Orchard"]);
  });

  it("is All when every project is chosen", () => {
    const middle = groups({ projects: { current: null, pinned: [HARBOUR] } }).middle;
    expect(middle.filter((entry) => entry.here).map((entry) => entry.name)).toEqual(["All"]);
  });
});

describe("the page the person is on", () => {
  it.each([
    ["/", "Chats"],
    ["/chat/agent/main/aa/0f6d", "Chats"],
    ["/new-chat", "Chats"],
    ["/inbox", "Inbox"],
    ["/inbox/entry-1", "Inbox"],
    ["/dashboard", "Dashboard"],
    ["/jobs/job-1", "Dashboard"],
    ["/search", "Search"],
    ["/agents", "Manage"],
    ["/trash", "Trash"],
    ["/pages/tides", "Tide Tables"],
  ])("%s fills %s alone", (pathname, name) => {
    const ownPages = [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }];
    expect(every({ pathname, ownPages, trashCount: 1 }).filter((entry) => entry.current).map((entry) => entry.name)).toEqual([name]);
  });

  it("is marked among the entry's pages, and the entry's own page is not when it is another", () => {
    const section = named("Dashboard", { pathname: "/jobs/job-1" })?.section;
    expect(section?.own?.current).toBe(false);
    expect(section?.pages.filter((page) => page.current).map((page) => page.name)).toEqual(["Jobs"]);
  });
});

describe("a chat and an agent on the rail", () => {
  const chats = [
    { sessionKey: "agent:marlow:aa:fair-1", title: "Summer fair plans", picture: { kind: "letters" as const }, unread: 3, needsYou: true },
    { sessionKey: "agent:wren:aa:tides-2", title: "Tide tables", picture: { kind: "letters" as const }, unread: 1, needsYou: false },
  ];
  const agents = [{ id: "marlow", name: "Marlow" }, { id: "wren" }];

  it("stand after everything else until the saved order gives them a place, and are round", () => {
    const { middle } = groups({ chats, agents });
    expect(names(middle).slice(-4)).toEqual(["Summer fair plans", "Tide tables", "Marlow", "wren"]);
    for (const entry of middle.slice(-4)) expect(entry.look).toMatchObject({ kind: "picture", shape: "round" });
  });

  it("show the chat's own count and whether it needs the person", () => {
    expect(named("Summer fair plans", { chats })).toMatchObject({ needsYou: true, to: "/chat/agent/marlow/aa/fair-1" });
    expect(named("Tide tables", { chats })?.needsYou).toBeUndefined();
    expect(named("Tide tables", { chats })?.count).toEqual({ value: 1, words: "1 unread reply" });
  });

  it("fill the open chat's entry and not Chats, however its key is spelled in the address", () => {
    const current = (pathname: string) => every({ pathname, chats }).filter((entry) => entry.current).map((entry) => entry.name);
    expect(current("/chat/agent/marlow/aa/Fair-1")).toEqual(["Summer fair plans"]);
    expect(current("/chat/agent/marlow/aa/another")).toEqual(["Chats"]);
  });
});

describe("the drawer's list beside the rail", () => {
  const listed = (pathname: string, what: Parameters<typeof appRailListedEntry>[1]) =>
    appRailListedEntry({ nav: nav(true), pathname, activeFlowRuns: 0 }, what)?.ref ?? "the chat list";

  it("follows the page the person is on until they press an entry", () => {
    expect(listed("/jobs", null)).toBe("dashboard");
    expect(listed("/agents", null)).toBe("manage");
    expect(listed("/inbox", null)).toBe("the chat list");
    expect(listed("/jobs", "chats")).toBe("the chat list");
    expect(listed("/inbox", "manage")).toBe("manage");
  });
});

describe("the counts", () => {
  it("of running flows stands beside Flows and not on Dashboard", () => {
    const dashboard = named("Dashboard", { activeFlowRuns: 2 });
    expect(dashboard?.count).toBeUndefined();
    expect(dashboard?.section?.pages.filter((page) => page.count)).toMatchObject([{ name: "Flows", count: { value: 2, words: "2 running" } }]);
    expect(named("Dashboard", { activeFlowRuns: 0 })?.section?.pages.some((page) => page.count)).toBe(false);
  });

  const unreadChats = { all: 9, byProject: { "p-harbour": 1, "p-orchard": 4 } };

  it("on Chats are the project's, and everybody's under All", () => {
    expect(named("Chats", { unreadChats })?.count?.value).toBe(1);
    expect(named("Chats", { unreadChats, projects: { current: null, pinned: [] } })?.count?.value).toBe(9);
    expect(named("Chats", { unreadChats, projects: null })?.count?.value).toBe(9);
  });

  it("on All and the projects are each their own, and none where there is nothing unread", () => {
    expect(named("All", { unreadChats })?.count?.value).toBe(9);
    expect(named("Orchard", { unreadChats })?.count?.value).toBe(4);
    expect(named("Quay Side", { unreadChats, projects: { current: QUAY, pinned: [] } })?.count?.value).toBe(0);
  });

  it("are not drawn while unknown", () => {
    expect(named("All")?.count).toBeUndefined();
    expect(named("Orchard")?.count).toBeUndefined();
    expect(named("Chats")?.count?.value).toBe(0);
  });

  it("are the shared badge, untouched, on the Inbox alone, and nothing there without one", () => {
    const inboxBadge = inboxBadgeOf([{ unread: true }, {}]);
    const badged = every({ unreadChats, inboxBadge, trashCount: 3 }).filter((entry) => entry.badge);
    expect(badged.map((entry) => [entry.name, entry.badge, entry.count])).toEqual([["Inbox", inboxBadge, undefined]]);
    expect(named("Inbox")).not.toHaveProperty("badge");
    expect(named("Inbox")).not.toHaveProperty("count");
  });
});

describe("an own page's picture", () => {
  it("is letters whose tint is picked by the page's id, so a rename keeps it", () => {
    const page = (label: string) => ({ ownPages: [{ key: "page-tides", label, icon: AppWindow, to: "/pages/tides" }] });
    const before = named("Tide Tables", page("Tide Tables"));
    const after = named("Sea Levels", page("Sea Levels"));
    expect(before?.ref).toBe("tides");
    expect(before?.look).toMatchObject({ kind: "picture", source: { kind: "letters" }, seed: "tides" });
    expect(after?.look).toMatchObject({ seed: "tides" });
  });
});

describe("appRailLitKey", () => {
  const ownPages = [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }];
  const chats = [
    { sessionKey: "agent:marlow:aa:fair-1", title: "Summer fair plans", picture: { kind: "letters" as const }, unread: 1, needsYou: false },
  ];

  it.each([
    ["/", null, "builtin:chats"],
    ["/chat/wren", HARBOUR, "builtin:chats"],
    ["/chat/agent/marlow/aa/fair-1", null, "chat:agent:marlow:aa:fair-1"],
    ["/dashboard", null, "builtin:all"],
    ["/jobs/job-1", HARBOUR, "project:p-harbour"],
    ["/agents", null, "builtin:all"],
    ["/manage/teams", HARBOUR, "project:p-harbour"],
    ["/inbox", HARBOUR, "builtin:inbox"],
    ["/search", HARBOUR, "builtin:search"],
    ["/trash", HARBOUR, "builtin:trash"],
    ["/pages/tides", HARBOUR, "page:tides"],
  ])("picks %s -> %s", (pathname, currentProject, expected) => {
    const built = groups({
      pathname,
      ownPages,
      chats,
      trashCount: 1,
      projects: { current: currentProject, pinned: [HARBOUR, ORCHARD] },
    });
    expect(appRailLitKey(built)).toBe(expected);
  });

  it("prefers the clicked project on a chat when preferProject is true, and respects drawer listed sections", () => {
    const built = groups({
      pathname: "/chat/agent/marlow/aa/fair-1",
      chats,
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    });
    expect(appRailLitKey(built, { preferProject: true })).toBe("project:p-harbour");
    expect(appRailLitKey(built, { listed: "manage" })).toBe("builtin:manage");
    expect(appRailLitKey(built, { listed: "chats", preferProject: true })).toBe("project:p-harbour");
    expect(appRailLitKey(built, { listed: "chats", preferProject: false })).toBe("chat:agent:marlow:aa:fair-1");
  });
});
