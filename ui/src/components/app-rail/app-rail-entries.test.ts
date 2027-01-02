import { AppWindow } from "lucide-react";
import { describe, expect, it } from "vitest";
import { inboxBadgeOf } from "@/components/inbox-unified/inbox-badge";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { appRailGroups, appRailLitKey, appRailProjectEntry, type AppRailInput } from "./app-rail-entries";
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
    projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    unreadChats: null,
    inboxBadge: null,
    trashCount: 0,
    ...over,
  });
}

const names = (entries: AppRailEntry[]) => entries.map((entry) => entry.name);
const every = (over?: Partial<AppRailInput>) => [...groups(over).top, ...groups(over).bottom];
const named = (name: string, over?: Partial<AppRailInput>) => every(over).find((entry) => entry.name === name);

describe("the rail's two zones", () => {
  it("puts Chats, Inbox, projects and own pages in top, and Dashboard and Trash in bottom, without Search, All or Manage", () => {
    const ownPages = [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }];
    const { top, bottom } = groups({ ownPages, trashCount: 2 });
    expect(names(top)).toEqual(["Chats", "Inbox", "Harbour Works", "Orchard", "Tide Tables"]);
    expect(names(bottom)).toEqual(["Dashboard", "Trash"]);
  });

  it("has no projects while projects are switched off, and no Trash while it is empty", () => {
    const { top, bottom } = groups({ nav: nav(false), projects: null });
    expect(names(top)).toEqual(["Chats", "Inbox"]);
    expect(names(bottom)).toEqual(["Dashboard"]);
  });
});

describe("the project the person is in", () => {
  it("marks a pinned project when selected and never injects an unpinned passing entry", () => {
    const inFirst = groups().top;
    const inSecond = groups({ projects: { current: ORCHARD, pinned: [HARBOUR, ORCHARD] } }).top;
    expect(names(inSecond)).toEqual(names(inFirst));
    expect(inFirst.filter((entry) => entry.here).map((entry) => entry.name)).toEqual(["Harbour Works"]);
    expect(inSecond.filter((entry) => entry.here).map((entry) => entry.name)).toEqual(["Orchard"]);

    const unpinned = groups({ projects: { current: QUAY, pinned: [HARBOUR, ORCHARD] } }).top;
    expect(names(unpinned)).toEqual(["Chats", "Inbox", "Harbour Works", "Orchard"]);
    expect(unpinned.filter((entry) => entry.here)).toEqual([]);
  });
});

describe("the page the person is on", () => {
  it.each([
    ["/", ["Chats"]],
    ["/chat/agent/main/aa/0f6d", ["Chats"]],
    ["/new-chat", ["Chats"]],
    ["/inbox", ["Inbox"]],
    ["/inbox/entry-1", ["Inbox"]],
    ["/dashboard", ["Dashboard"]],
    ["/jobs/job-1", []],
    ["/trash", ["Trash"]],
    ["/pages/tides", ["Tide Tables"]],
  ])("%s marks %j", (pathname, expected) => {
    const ownPages = [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }];
    expect(every({ pathname, ownPages, trashCount: 1 }).filter((entry) => entry.current).map((entry) => entry.name)).toEqual(expected);
  });
});

describe("a chat and an agent on the rail", () => {
  const chats = [
    { sessionKey: "agent:marlow:aa:fair-1", title: "Summer fair plans", picture: { kind: "letters" as const }, unread: 3, needsYou: true },
    { sessionKey: "agent:wren:aa:tides-2", title: "Tide tables", picture: { kind: "letters" as const }, unread: 1, needsYou: false },
  ];
  const agents = [{ id: "marlow", name: "Marlow" }, { id: "wren" }];

  it("stand at the end of top until the saved order gives them a place, and are round", () => {
    const { top } = groups({ chats, agents });
    expect(names(top).slice(-4)).toEqual(["Summer fair plans", "Tide tables", "Marlow", "wren"]);
    for (const entry of top.slice(-4)) expect(entry.look).toMatchObject({ kind: "picture", shape: "round" });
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

describe("the counts", () => {
  const unreadChats = { all: 9, byProject: { "p-harbour": 1, "p-orchard": 4 } };

  it("on Chats are the project's, and everybody's under All", () => {
    expect(named("Chats", { unreadChats })?.count?.value).toBe(1);
    expect(named("Chats", { unreadChats, projects: { current: null, pinned: [] } })?.count?.value).toBe(9);
    expect(named("Chats", { unreadChats, projects: null })?.count?.value).toBe(9);
  });

  it("on the projects are each their own, and none while unknown", () => {
    expect(named("Orchard", { unreadChats })?.count?.value).toBe(4);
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

  it("uses one set of lit rules (including DASHBOARD_LIGHTS_PROJECT) across routes", () => {
    const cases: Array<[string, typeof HARBOUR | null, string]> = [
      ["/", null, "builtin:chats"],
      ["/chat/wren", HARBOUR, "builtin:chats"],
      ["/chat/agent/marlow/aa/fair-1", null, "chat:agent:marlow:aa:fair-1"],
      ["/dashboard", null, "builtin:dashboard"],
      ["/dashboard", HARBOUR, "builtin:dashboard"],
      ["/jobs/job-1", HARBOUR, "builtin:project"],
      ["/agents", null, "builtin:project"],
      ["/manage/teams", HARBOUR, "builtin:project"],
      ["/inbox", HARBOUR, "builtin:inbox"],
      ["/trash", HARBOUR, "builtin:trash"],
      ["/pages/tides", HARBOUR, "page:tides"],
    ];
    for (const [pathname, currentProject, expected] of cases) {
      const built = groups({
        pathname,
        ownPages,
        chats,
        trashCount: 1,
        projects: { current: currentProject, pinned: [HARBOUR, ORCHARD] },
      });
      const projectEntry = appRailProjectEntry({ projects: { current: currentProject, pinned: [HARBOUR, ORCHARD] }, unreadChats: null });
      expect(appRailLitKey(built, { project: projectEntry }), pathname).toBe(expected);
    }
  });

  it("lights only the open panel's icon while a panel or sheet is open", () => {
    const built = groups({
      pathname: "/chat/agent/marlow/aa/fair-1",
      chats,
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    });
    const projectEntry = appRailProjectEntry({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] }, unreadChats: null });
    expect(appRailLitKey(built, { project: projectEntry, activePanel: "projects" })).toBe("builtin:project");
    expect(appRailLitKey(built, { project: projectEntry, activePanel: "settings" })).toBe("builtin:settings");
    expect(appRailLitKey(built, { project: projectEntry, activePanel: "account" })).toBe("builtin:account");
  });

  it("builds the project entry for a project, All projects, or null when projects are off", () => {
    const inProject = appRailProjectEntry({
      projects: { current: QUAY, pinned: [HARBOUR] },
      unreadChats: { all: 9, byProject: { "p-quay": 3, "p-harbour": 1 } },
    });
    expect(inProject).toMatchObject({ kind: "builtin", ref: "project", name: "Quay Side", here: true, count: { value: 3 } });

    const underAll = appRailProjectEntry({
      projects: { current: null, pinned: [HARBOUR] },
      unreadChats: { all: 9, byProject: { "p-harbour": 1 } },
    });
    expect(underAll).toMatchObject({
      kind: "builtin",
      ref: "project",
      name: "All projects",
      here: true,
      count: { value: 9 },
      look: { kind: "picture", iconTone: "text" },
    });

    expect(appRailProjectEntry({ projects: null, unreadChats: null })).toBeNull();
    // With projects off, Dashboard still lights Dashboard itself.
    expect(appRailLitKey(groups({ pathname: "/dashboard", projects: null }))).toBe("builtin:dashboard");
  });
});
