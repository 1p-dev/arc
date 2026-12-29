/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AppWindow } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { ChatRowBody } from "@/components/sidebar/recent-chats/ChatRowBody";
import { chatPicture } from "@/components/sidebar/recent-chats/chat-picture";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { ConnectedAppRail, type ConnectedAppRailProps } from "./ConnectedAppRail";
import { resetAppRailOrderForTests } from "./useAppRailOrder";

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const [HARBOUR, ORCHARD, KILN] = [project("harbour", "Harbour"), project("orchard", "Orchard"), project("kiln", "Kiln")];
const held = vi.hoisted(() => ({
  project: {} as Record<string, unknown>,
  press: vi.fn(),
  switchProject: vi.fn(),
  waiting: new Set<string>(),
  chat: {} as Record<string, unknown>,
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => held.project }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "wren", name: "Wren" }, { id: "marlow", name: "Marlow" }] }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/hooks/useChatsNeedingYou", () => ({ useChatsNeedingYou: () => held.waiting }));
vi.mock("./useRailPress", () => ({ useRailPress: () => ({ press: held.press, switchProject: held.switchProject, openPage: vi.fn(), chatsTo: "/", preferProject: false }) }));

const CHAT = "agent:marlow:aa:fair-1";
const RAIL_METHODS = ["apps.rail.get", "apps.rail.update", "sidebar.chats.unread_summary"];
const onDeletePage = vi.fn();

const ARRANGED_RAIL = [
  { kind: "builtin", ref: "chats" },
  { kind: "builtin", ref: "inbox" },
  { kind: "builtin", ref: "dashboard" },
  { kind: "builtin", ref: "manage" },
  { kind: "builtin", ref: "search" },
  { kind: "agent", ref: "wren" },
  { kind: "chat", ref: CHAT },
  { kind: "project", ref: "orchard" },
  { kind: "builtin", ref: "all" },
  { kind: "project", ref: "harbour" },
  { kind: "page", ref: "tides" },
];

async function mount(methods = RAIL_METHODS, over: Partial<ConnectedAppRailProps> = {}, savedEntries: unknown[] = ARRANGED_RAIL) {
  const answers: Record<string, unknown> = {
    "apps.rail.get": { entries: savedEntries },
    "sidebar.chats.unread_summary": { all: 7, byProject: { orchard: 4 } },
    "sidebar.chats.get": { session: held.chat },
  };
  const request = vi.fn(async (method: string) => (method in answers ? { ok: true, payload: answers[method] } : { ok: false }));
  const gateway = { status: "connected", error: null, features: { methods, events: [] }, onStatus: () => () => {}, on: () => () => {}, request };
  const tree = (props: Partial<ConnectedAppRailProps>) => (
    <MemoryRouter initialEntries={["/dashboard"]}>
      <GatewayContext.Provider value={gateway as unknown as GatewayClient}>
        <ConnectedAppRail
          presentation="desktop"
          nav={filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false })}
          ownPages={[{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }]}
          pages={[]}
          pagesRead
          scopedAgentId={null}
          inboxBadge={null}
          activeFlowRuns={2}
          trashCount={0}
          card={null}
          listed={null}
          onListed={vi.fn()}
          onEditPage={vi.fn()}
          onDeletePage={onDeletePage}
          onEmptyTrash={vi.fn()}
          onNavigate={vi.fn()}
          {...over}
          {...props}
        />
      </GatewayContext.Provider>
    </MemoryRouter>
  );
  const view = render(tree({}));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  /** Draws the rail again, so that what changed in the app since reaches it. */
  const redraw = (props: Partial<ConnectedAppRailProps> = {}) => settle(() => view.rerender(tree(props)));
  return { request, redraw };
}
/**
 * Does it, and then waits. In two steps, because React draws what an `act` changed only as that ends, and a list that
 * closes gives the focus back a moment after it is gone.
 */
async function settle(work: () => void) {
  await act(async () => work());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}
const names = () => [...document.querySelectorAll("[data-app-rail-entry]")].map((place) => place.querySelector("a, button")?.getAttribute("aria-label"));
const openMenu = (name: RegExp) => fireEvent.contextMenu(screen.getByRole("link", { name }));
const rows = () => within(screen.getByRole("menu")).getAllByRole("menuitem").map((row) => row.textContent?.trim());

beforeEach(() => {
  localStorage.clear();
  writeSidebarProjectScope("project");
  vi.clearAllMocks();
  resetAppRailOrderForTests();
  held.waiting = new Set();
  held.chat = { sessionKey: CHAT, agentId: "marlow", title: "Summer fair plans", unreadAgentCount: 2 };
  held.project = {
    enabled: true, ready: true, allProjects: false, selectedProject: KILN,
    projects: [HARBOUR, ORCHARD, KILN], pinnedProjectIds: new Set(["harbour", "orchard"]),
  };
});
afterEach(cleanup);

describe("the rail in the app", () => {
  it("lays the saved order over the app's projects, pages, chats and agents, with their counts", async () => {
    await mount();
    expect(names()).toEqual([
      "Chats", "Inbox", "Dashboard", "Manage", "Search",
      "Wren", "Summer fair plans, 2 unread replies", "Orchard, 4 chats with unread replies",
      // Kiln isn't pinned, so it stands directly after All, wherever that is.
      "All, 7 chats with unread replies", "Kiln", "Harbour", "Tide Tables",
    ]);
  });

  it("marks a chat that waits for the person, in place of its count", async () => {
    held.waiting = new Set([CHAT]);
    await mount();
    expect(names()).toContain("Summer fair plans, needs you");
  });

  it.each([
    ["an image", { avatarKind: "image" as const, avatarValue: "fair-poster" }, "Summer fair plans"],
    ["an icon", { avatarKind: "icon" as const, avatarValue: "lucide:brain" }, "Summer fair plans"],
    ["its letters", { avatarKind: "initials" as const, avatarValue: null }, "Summer fair plans"],
    ["its agent's letters while nobody has named it", { avatarKind: "initials" as const, avatarValue: null }, null],
  ])("draws a chat as its row in the chat list does: %s", async (_what, stored, title) => {
    held.chat = { ...held.chat, ...stored, title };
    await mount();
    const drawn = (place: Element | null) => {
      const picture = place?.querySelector("[data-entry-picture]");
      const tint = [...(picture?.classList ?? [])].filter((name) => /^(bg|text|dark:bg|dark:text)-/.test(name) && !/^text-(sm|xs|base)$/.test(name));
      return { kind: picture?.getAttribute("data-entry-picture"), src: picture?.getAttribute("src"), letters: picture?.textContent, icon: picture?.querySelector("svg")?.innerHTML, tint };
    };
    const onRail = drawn(document.querySelector(`[data-app-rail-entry="chat:${CHAT}"]`));
    const row = render(<ChatRowBody sessionKey={CHAT} title={title ?? "New Chat"} agentName="Marlow" picture={chatPicture(stored)} />);
    expect(onRail.kind).toBeTruthy();
    expect(onRail).toEqual(drawn(row.container));
    if (!title) expect(onRail.letters).toBe("MA");
  });

  it("stands in the built-in order, and offers no change to it, on a runtime that keeps none", async () => {
    const { request } = await mount([]);
    expect(request.mock.calls.map(([method]) => method)).not.toContain("sidebar.chats.unread_summary");
    openMenu(/^Tide Tables/);
    expect(rows()).toEqual(["Edit page", "Delete page"]);
  });

  it("hands over the entry with the page to delete, for the focus to come back to", async () => {
    await mount();
    openMenu(/^Tide Tables/);
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete page" }));
    expect(onDeletePage).toHaveBeenCalledWith("tides", screen.getByRole("link", { name: "Tide Tables", hidden: true }));
  });

  it("starts a new ribbon with nothing pinned (no Search, pre-ribbon pinned projects, or on-menu pages) and offers them in the plus", async () => {
    held.project = {
      enabled: true, ready: true, allProjects: true, selectedProject: null,
      projects: [HARBOUR, ORCHARD, KILN], pinnedProjectIds: new Set(["harbour", "orchard"]),
    };
    await mount(
      RAIL_METHODS,
      {
        ownPages: [{ key: "page-arc-live", label: "Live arc", icon: AppWindow, to: "/pages/arc-live" }],
        pages: [{ id: "arc-live", title: "Live arc", onMenu: true, items: [] }],
      },
      [],
    );
    expect(names()).toEqual(["Chats, 7 chats with unread replies", "Inbox", "Dashboard", "Manage", "All, 7 chats with unread replies"]);

    await settle(() => fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" }));
    await settle(() => fireEvent.keyDown(screen.getByRole("menuitem", { name: "Add a project" }), { key: "ArrowRight" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["HAHarbour", "OROrchard", "KIKiln"]);
    await settle(() => fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" }));
    await settle(() => fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" }));
    await settle(() => fireEvent.keyDown(screen.getByRole("menuitem", { name: "Add a page" }), { key: "ArrowRight" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Search", "LALive arc"]);
  });

  it("treats a selected project that was pinned before the ribbon came as passing until added to the ribbon", async () => {
    held.project = {
      enabled: true, ready: true, allProjects: false, selectedProject: HARBOUR,
      projects: [HARBOUR, ORCHARD], pinnedProjectIds: new Set(["harbour"]),
    };
    await mount(RAIL_METHODS, {}, []);
    expect(names()).toEqual(["Chats", "Inbox", "Dashboard", "Manage", "All, 7 chats with unread replies", "Harbour"]);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Harbour" }));
    expect(rows()).toEqual(["Pin project"]);
  });

  it("shows stored ribbon projects and pages while they exist even when is_pinned is empty or onMenu is false", async () => {
    held.project = {
      enabled: true, ready: true, allProjects: true, selectedProject: null,
      projects: [HARBOUR, ORCHARD], pinnedProjectIds: new Set(),
    };
    await mount(
      RAIL_METHODS,
      {
        ownPages: [],
        pages: [{ id: "ops", title: "Ops", onMenu: false, items: [] }],
      },
      [
        { kind: "builtin", ref: "chats" },
        { kind: "builtin", ref: "inbox" },
        { kind: "builtin", ref: "dashboard" },
        { kind: "builtin", ref: "manage" },
        { kind: "builtin", ref: "all" },
        { kind: "project", ref: "harbour" },
        { kind: "page", ref: "ops" },
      ],
    );
    expect(names()).toEqual(["Chats, 7 chats with unread replies", "Inbox", "Dashboard", "Manage", "All, 7 chats with unread replies", "Harbour", "Ops"]);
  });

  it("has no projects while they are switched off", async () => {
    held.project = { ...held.project, enabled: false, projects: [], pinnedProjectIds: new Set(), selectedProject: null };
    await mount();
    expect(names().filter((name) => /^(All|Harbour|Orchard|Kiln)/.test(name ?? ""))).toEqual([]);
  });
});

describe("a rail that loads under a resting pointer", () => {
  const restOnRail = () => act(async () => void fireEvent.pointerOver(screen.getByRole("navigation", { name: "Main" }), { pointerType: "mouse" }));
  const SAVED = [
    { kind: "builtin", ref: "all" },
    { kind: "chat", ref: CHAT },
    { kind: "agent", ref: "wren" },
    { kind: "project", ref: "harbour" },
    { kind: "page", ref: "tides" },
  ];
  const middle = () => [...document.querySelectorAll("[data-app-rail-scroller] [data-app-rail-entry]")].map((place) => place.getAttribute("data-app-rail-entry"));
  const WHOLE = ["builtin:all", "project:kiln", `chat:${CHAT}`, "agent:wren", "project:harbour", "page:tides"];

  it("draws the projects and the chats that arrive after the page, and then holds what it has drawn", async () => {
    const app = held.project;
    held.project = { enabled: true, ready: false, allProjects: false, selectedProject: null, projects: [], pinnedProjectIds: new Set() };
    const { redraw } = await mount(RAIL_METHODS, {}, SAVED);
    await restOnRail();

    held.project = app;
    await redraw();
    expect(middle()).toEqual(WHOLE);

    held.project = { ...app, selectedProject: HARBOUR };
    await redraw();
    expect(middle()).toEqual(WHOLE);
  });

  it("holds nothing until the person's pages have been read", async () => {
    const { redraw } = await mount(RAIL_METHODS, { pagesRead: false, ownPages: [] }, [...SAVED.slice(0, 1), SAVED[4], ...SAVED.slice(1, 4)]);
    await restOnRail();

    await redraw({ pagesRead: true, ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }] });
    expect(middle()).toEqual(["builtin:all", "project:kiln", "page:tides", `chat:${CHAT}`, "agent:wren", "project:harbour"]);
  });
});

describe("switching to a project from All", () => {
  const button = (name: string | RegExp) => screen.getByRole("button", { name });
  const press = (name: string | RegExp) => act(async () => void fireEvent.click(button(name)));
  const list = () => screen.queryByRole("dialog", { name: "Switch project" });
  const field = () => screen.getByRole("combobox", { name: "Search projects" });
  const options = () => screen.getAllByRole("option");
  const key = (name: string) => settle(() => fireEvent.keyDown(field(), { key: name }));
  const highlighted = () => options().filter((option) => option.getAttribute("aria-selected") === "true").map((option) => option.textContent);

  beforeEach(() => {
    held.project = { ...held.project, allProjects: true, selectedProject: null };
  });

  it("lists every project, pinned or not, on a press on All while on all projects, and goes to the one that is picked", async () => {
    await mount();
    expect(button(/^All/)).toHaveAttribute("aria-haspopup", "dialog");
    expect(button(/^All/)).toHaveAttribute("title", "All, switch project");
    await press(/^All/);
    expect(list()).toBeInTheDocument();
    expect(button(/^All/)).toHaveAttribute("aria-expanded", "true");
    expect(options().map((option) => option.textContent)).toEqual(["All projects", "HAHarbour", "OROrchard", "KIKiln"]);
    expect(options().filter((option) => option.getAttribute("aria-current") === "true").map((option) => option.textContent)).toEqual(["All projects"]);
    expect(highlighted()).toEqual(["All projects"]);
    await act(async () => void fireEvent.click(screen.getByRole("option", { name: "Harbour" })));
    expect(held.switchProject.mock.calls).toEqual([[{ kind: "project", ref: "harbour", here: false }]]);
    expect(held.press).not.toHaveBeenCalled();
    expect(list()).toBeNull();
  });

  it("is worked with the keyboard: the caret in the field, the arrows and Enter, and Escape back to the entry", async () => {
    await mount();
    button(/^All/).focus();
    await press(/^All/);
    expect(document.activeElement).toBe(field());
    await key("ArrowDown");
    expect(highlighted()).toEqual(["HAHarbour"]);
    await key("Escape");
    expect(list()).toBeNull();
    expect(document.activeElement).toBe(button(/^All/));
    expect(held.switchProject).not.toHaveBeenCalled();
    await press(/^All/);
    await key("ArrowUp");
    await key("Enter");
    expect(held.switchProject.mock.calls).toEqual([[{ kind: "project", ref: "kiln", here: false }]]);
  });

  it("closes on a second press, and on picking All projects", async () => {
    await mount();
    await press(/^All/);
    fireEvent.pointerDown(button(/^All/));
    await press(/^All/);
    expect(list()).toBeNull();
    await press(/^All/);
    expect(held.switchProject).not.toHaveBeenCalled();
    await key("Enter");
    expect(list()).toBeNull();
    expect(held.switchProject.mock.calls).toEqual([[{ kind: "builtin", ref: "all", here: true }]]);
  });

  it("finds a project under another, says where it sits, and picks it and not the one above", async () => {
    held.project = { ...held.project, projects: [HARBOUR, ORCHARD, KILN, { ...project("cider", "Cider"), parentId: "orchard" }] };
    await mount();
    await press(/^All/);
    await act(async () => void fireEvent.change(field(), { target: { value: "cid" } }));
    expect(options().map((option) => option.textContent)).toEqual(["OROrchard", "CICider"]);
    expect(highlighted()).toEqual(["CICider"]);
    await key("ArrowDown");
    expect(highlighted()).toEqual(["CICider"]);
    await key("Enter");
    expect(held.switchProject.mock.calls).toEqual([[{ kind: "project", ref: "cider", here: false }]]);
  });

  it("starts a search on the first project found, with All projects after them", async () => {
    held.project = { ...held.project, projects: [HARBOUR, ORCHARD, KILN, project("prototype", "Prototype")] };
    await mount();
    await press(/^All/);
    await act(async () => void fireEvent.change(field(), { target: { value: "pro" } }));
    expect(options().map((option) => option.textContent)).toEqual(["PRPrototype", "All projects"]);
    expect(highlighted()).toEqual(["PRPrototype"]);
  });

  it("opens nothing on a concrete project the person is already in, and sends the first press on All straight to all projects", async () => {
    held.project = { ...held.project, allProjects: false, selectedProject: KILN };
    await mount();
    expect(button("Kiln")).not.toHaveAttribute("aria-haspopup", "dialog");
    expect(button("Kiln")).not.toHaveAttribute("title", "Kiln, switch project");
    expect(button(/^All/)).not.toHaveAttribute("aria-haspopup", "dialog");
    expect(button(/^All/)).not.toHaveAttribute("title", "All, switch project");
    await press("Kiln");
    expect(list()).toBeNull();
    expect(held.press.mock.calls[0][0]).toMatchObject({ kind: "project", ref: "kiln", here: true });
    held.press.mockClear();
    await press(/^All/);
    expect(list()).toBeNull();
    expect(held.press.mock.calls[0][0]).toMatchObject({ kind: "builtin", ref: "all", here: false });
  });

  it("leaves a press on any other project as it was, and the drawer, which has the project selector", async () => {
    await mount();
    await press("Harbour");
    expect(held.press.mock.calls[0][0]).toMatchObject({ kind: "project", ref: "harbour" });
    expect(list()).toBeNull();
    cleanup();
    held.press.mockClear();
    await mount(RAIL_METHODS, { presentation: "drawer" });
    await press(/^All/);
    expect(held.press.mock.calls[0][0]).toMatchObject({ kind: "builtin", ref: "all", here: true });
    expect(list()).toBeNull();
  });
});

describe("the ring on the highlighted row of a list", () => {
  const options = () => screen.getAllByRole("option");
  const ringed = () => options().filter((option) => option.classList.contains("outline-2")).map((option) => option.textContent);
  const field = () => screen.getByRole("combobox", { name: "Search projects" });
  const all = () => screen.getByRole("button", { name: /^All/ });
  const withMouse = (el: Element) => settle(() => { fireEvent.pointerDown(el); fireEvent.click(el, { detail: 1 }); });
  const withKey = (el: Element) => settle(() => { fireEvent.keyDown(el, { key: "Enter" }); fireEvent.click(el); });

  beforeEach(() => {
    held.project = { ...held.project, allProjects: true, selectedProject: null };
  });

  it("is there from the start when a key opened the list, and goes with the mouse", async () => {
    await mount();
    await withKey(all());
    expect(ringed()).toEqual(["All projects"]);
    await settle(() => fireEvent.pointerMove(options()[1]));
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    expect(ringed()).toEqual([]);
  });

  it("is not there when the mouse opened it, until a key moves the highlight", async () => {
    await mount();
    await withMouse(all());
    expect(ringed()).toEqual([]);
    await settle(() => fireEvent.keyDown(field(), { key: "ArrowDown" }));
    expect(ringed()).toEqual(["HAHarbour"]);
    await settle(() => fireEvent.pointerMove(options()[2]));
    expect(ringed()).toEqual([]);
    await settle(() => fireEvent.change(field(), { target: { value: "orch" } }));
    expect(ringed()).toEqual(["OROrchard"]);
  });

  it("is not there for the mouse after Escape gave the focus back to the entry", async () => {
    await mount();
    await withKey(all());
    await settle(() => fireEvent.keyDown(field(), { key: "Escape" }));
    expect(document.activeElement).toBe(all());
    await withMouse(all());
    expect(ringed()).toEqual([]);
  });

  it.each([["a key", true], ["the mouse", false]])("is the same in the plus's lists, opened with %s", async (_with, byKey) => {
    held.project = { ...held.project, allProjects: false, selectedProject: KILN };
    await mount();
    await settle(() => fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" }));
    const add = screen.getByRole("menuitem", { name: "Add a project" });
    if (byKey) await settle(() => fireEvent.keyDown(add, { key: "ArrowRight" }));
    else await withMouse(add);
    expect(options()).toHaveLength(1);
    expect(ringed()).toEqual(byKey ? ["KIKiln"] : []);
  });
});
