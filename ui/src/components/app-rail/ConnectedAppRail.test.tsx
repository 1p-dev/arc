/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({
    settings: { siteName: "Acme", siteDescription: "" },
    ready: true,
    siteIconUrl: undefined,
    siteLogoUrl: undefined,
    update: vi.fn(),
  }),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => held.project }));
vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [{ id: "robin", name: "Robin" }, { id: "marlow", name: "Marlow" }],
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/hooks/useChatsNeedingYou", () => ({ useChatsNeedingYou: () => held.waiting }));
vi.mock("./useRailPress", () => ({ useRailPress: () => ({ press: held.press, switchProject: held.switchProject, chatsTo: "/" }) }));

const CHAT = "agent:marlow:aa:fair-1";
const RAIL_METHODS = ["apps.rail.get", "apps.rail.update", "sidebar.chats.unread_summary"];
const onDeletePage = vi.fn();

const ARRANGED_RAIL = [
  { kind: "builtin", ref: "chats", zone: "top" },
  { kind: "builtin", ref: "inbox", zone: "top" },
  { kind: "agent", ref: "robin", zone: "top" },
  { kind: "chat", ref: CHAT, zone: "top" },
  { kind: "project", ref: "orchard", zone: "top" },
  { kind: "project", ref: "harbour", zone: "bottom" },
  { kind: "builtin", ref: "dashboard", zone: "bottom" },
  { kind: "page", ref: "tides", zone: "bottom" },
];

async function mount(
  methods = RAIL_METHODS,
  over: Partial<ConnectedAppRailProps> = {},
  savedEntries: unknown[] = ARRANGED_RAIL,
  capabilities: string[] = [],
) {
  let currentEntries = savedEntries;
  const answers: Record<string, unknown> = {
    "sidebar.chats.unread_summary": { all: 7, byProject: { orchard: 4 } },
    "sidebar.chats.get": { session: held.chat },
  };
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "apps.rail.get") return { ok: true, payload: { entries: currentEntries } };
    if (method === "apps.rail.update") {
      if (params?.op === "add" && params.kind === "builtin" && params.ref === "dashboard") {
        currentEntries = [...(currentEntries as Record<string, unknown>[]).filter((e) => e.ref !== "dashboard"), { kind: "builtin", ref: "dashboard", zone: "bottom" }];
      }
      return { ok: true, payload: { ok: true, entries: currentEntries } };
    }
    return method in answers ? { ok: true, payload: answers[method] } : { ok: false };
  });
  const statusListeners = new Set<(status: string, error?: string) => void>();
  const gateway = {
    status: "connected",
    error: null,
    features: { methods, events: [], capabilities } as { methods: string[]; events: string[]; capabilities: string[] } | null,
    onStatus: (listener: (status: string, error?: string) => void) => {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
    on: () => () => {},
    request,
  };
  const setStatus = (
    next: string,
    features: { methods: string[]; events: string[]; capabilities: string[] } | null = next === "connected" ? { methods, events: [], capabilities } : null,
  ) => {
    gateway.status = next;
    gateway.features = features;
    for (const listener of statusListeners) listener(next);
  };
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
          trashCount={0}
          card={null}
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
  const redraw = (props: Partial<ConnectedAppRailProps> = {}) => settle(() => view.rerender(tree(props)));
  return { request, redraw, setStatus };
}

async function settle(work: () => void) {
  await act(async () => work());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}
const names = () => [...document.querySelectorAll("[data-app-rail-entry]")].map((place) => place.querySelector("a, button")?.getAttribute("aria-label"));
const zoneNames = (zone: "top" | "bottom") =>
  [...document.querySelectorAll(`[data-app-rail-zone="${zone}"] [data-app-rail-entry]`)].map((place) =>
    place.querySelector("a, button")?.getAttribute("aria-label"),
  );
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
  it("lays the two-zone saved order over the app's projects, pages, chats and agents, with Settings at the foot", async () => {
    await mount();
    expect(names()).toEqual([
      "Kiln",
      "Chats", "Inbox", "Robin", "Summer fair plans, 2 unread replies", "Orchard, 4 chats with unread replies",
      "Harbour", "Dashboard", "Tide Tables", "Settings",
    ]);
    expect(zoneNames("top")).toEqual(["Chats", "Inbox", "Robin", "Summer fair plans, 2 unread replies", "Orchard, 4 chats with unread replies"]);
    expect(zoneNames("bottom")).toEqual(["Harbour", "Dashboard", "Tide Tables", "Settings"]);
    expect(document.querySelector('[data-app-rail-logo="mark"]')).not.toBeNull();
  });

  it("handles an older runtime answer without zones and unknown kinds cleanly", async () => {
    await mount(RAIL_METHODS, {}, [
      { kind: "builtin", ref: "chats" },
      { kind: "builtin", ref: "inbox" },
      { kind: "builtin", ref: "dashboard" },
      { kind: "builtin", ref: "manage" },
      { kind: "builtin", ref: "search" },
      { kind: "builtin", ref: "all" },
      { kind: "widget", ref: "future-1" },
      { kind: "project", ref: "orchard" },
    ]);
    expect(zoneNames("top")).toEqual(["Chats", "Inbox", "Orchard, 4 chats with unread replies"]);
    expect(zoneNames("bottom")).toEqual(["Dashboard", "Settings"]);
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

  it("starts a new ribbon with top Chats, Inbox and bottom Dashboard, and offers pages/projects in plus without Search or All", async () => {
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
    expect(names()).toEqual(["All projects, 7 chats with unread replies", "Chats, 7 chats with unread replies", "Inbox", "Dashboard", "Settings"]);
    expect(zoneNames("top")).toEqual(["Chats, 7 chats with unread replies", "Inbox"]);
    expect(zoneNames("bottom")).toEqual(["Dashboard", "Settings"]);

    await settle(() => fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" }));
    await settle(() => fireEvent.keyDown(screen.getByRole("menuitem", { name: "Add a project" }), { key: "ArrowRight" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["HAHarbour", "OROrchard", "KIKiln"]);
    await settle(() => fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" }));
    await settle(() => fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" }));
    await settle(() => fireEvent.keyDown(screen.getByRole("menuitem", { name: "Add a page" }), { key: "ArrowRight" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["LALive arc"]);
  });

  it("offers Dashboard in the plus after it was taken off, and returns it to the bottom zone when added", async () => {
    const { request } = await mount(
      RAIL_METHODS,
      { pages: [{ id: "arc-live", title: "Live arc", onMenu: false, items: [] }] },
      [
        { kind: "builtin", ref: "inbox", zone: "top" },
        { kind: "builtin", ref: "chats", zone: "top" },
        { kind: "builtin", ref: "dashboard", zone: "bottom", hidden: true },
      ],
    );
    expect(zoneNames("bottom")).toEqual(["Settings"]);

    await settle(() => fireEvent.keyDown(screen.getByRole("button", { name: "Add" }), { key: "Enter" }));
    await settle(() => fireEvent.keyDown(screen.getByRole("menuitem", { name: "Add a page" }), { key: "ArrowRight" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Dashboard", "LALive arc"]);
    await settle(() => fireEvent.click(screen.getByRole("option", { name: "Dashboard" })));

    expect(request).toHaveBeenCalledWith("apps.rail.update", { op: "add", kind: "builtin", ref: "dashboard" });
    expect(zoneNames("bottom")).toEqual(["Dashboard", "Settings"]);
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
        { kind: "builtin", ref: "inbox", zone: "top" },
        { kind: "builtin", ref: "chats", zone: "top" },
        { kind: "project", ref: "harbour", zone: "top" },
        { kind: "page", ref: "ops", zone: "bottom" },
        { kind: "builtin", ref: "dashboard", zone: "bottom" },
      ],
    );
    expect(zoneNames("top")).toEqual(["Inbox", "Chats, 7 chats with unread replies", "Harbour"]);
    expect(zoneNames("bottom")).toEqual(["Ops", "Dashboard", "Settings"]);
  });

  it("has no projects while they are switched off", async () => {
    held.project = { ...held.project, enabled: false, ready: true, projects: [], pinnedProjectIds: new Set(), selectedProject: null };
    await mount();
    expect(names().filter((name) => /^(All|Harbour|Orchard|Kiln)/.test(name ?? ""))).toEqual([]);
    expect(document.querySelector("[data-app-rail-project]")).toBeNull();
    expect(document.querySelector("[data-app-rail-project-placeholder]")).toBeNull();
  });

  it("keeps other projects' saved and menu pages off the ribbon when the connection drops with enabled false and scopeProjectId undefined", async () => {
    held.project = {
      enabled: true, ready: true, allProjects: false, selectedProject: KILN, scopeProjectId: "kiln",
      projects: [HARBOUR, ORCHARD, KILN], pinnedProjectIds: new Set(["harbour", "orchard"]),
    };
    const projectPage = (id: string, title: string, projectId: string, onMenu: boolean) => ({
      id,
      title,
      onMenu,
      items: [{ id: `${id}-app`, title, scope: "project" as const, what: { kind: "app" as const, ref: { source: "project" as const, projectId, name: id } } }],
    });
    const kilnPage = { key: "page-kiln-notes", label: "Kiln Notes", icon: AppWindow, to: "/pages/kiln-notes" };
    const harbourMenuPage = { key: "page-harbour-log", label: "Harbour Log", icon: AppWindow, to: "/pages/harbour-log" };
    const allPages = [
      projectPage("kiln-notes", "Kiln Notes", "kiln", true),
      projectPage("harbour-log", "Harbour Log", "harbour", true),
      projectPage("harbour-ops", "Harbour Ops", "harbour", false),
    ];
    const saved = [
      { kind: "builtin", ref: "inbox", zone: "top" },
      { kind: "builtin", ref: "chats", zone: "top" },
      { kind: "page", ref: "kiln-notes", zone: "top" },
      { kind: "page", ref: "harbour-log", zone: "top" },
      { kind: "page", ref: "harbour-ops", zone: "bottom" },
      { kind: "builtin", ref: "dashboard", zone: "bottom" },
    ];
    const { redraw, setStatus } = await mount(RAIL_METHODS, { ownPages: [kilnPage], pages: allPages }, saved);
    expect(zoneNames("top")).toEqual(["Inbox", "Chats", "Kiln Notes"]);
    expect(zoneNames("bottom")).toEqual(["Dashboard", "Settings"]);

    // On disconnect ProjectContext sets enabled=false and scopeProjectId=undefined, so sidebarPageNavNodes also passes
    // Harbour's onMenu page into ownPages; the ribbon must stay as it was.
    held.project = {
      enabled: false, ready: true, allProjects: false, selectedProject: null, scopeProjectId: undefined,
      projects: [], pinnedProjectIds: new Set(),
    };
    await settle(() => setStatus("disconnected"));
    await redraw({ ownPages: [kilnPage, harbourMenuPage], pages: allPages });

    expect(zoneNames("top")).toEqual(["Inbox", "Chats", "Kiln Notes"]);
    expect(zoneNames("bottom")).toEqual(["Dashboard", "Settings"]);
    expect(document.querySelector("[data-app-rail-project] button")).toHaveAttribute("aria-label", "Kiln");
  });

  it("reserves the fixed project entry's height while projects load and drops it only once projects are known to be off", async () => {
    held.project = { enabled: false, ready: false, allProjects: false, selectedProject: null, projects: [], pinnedProjectIds: new Set() };
    const { redraw } = await mount();
    const placeholder = document.querySelector<HTMLElement>("[data-app-rail-project-placeholder]");
    expect(placeholder).not.toBeNull();
    expect(placeholder!.style.height).toBe("44px");
    expect(document.querySelector("[data-app-rail-project]")).toBeNull();

    held.project = { enabled: true, ready: false, allProjects: false, selectedProject: null, projects: [], pinnedProjectIds: new Set() };
    await redraw();
    expect(document.querySelector("[data-app-rail-project-placeholder]")).not.toBeNull();

    held.project = { enabled: true, ready: true, allProjects: false, selectedProject: KILN, projects: [HARBOUR, ORCHARD, KILN], pinnedProjectIds: new Set() };
    await redraw();
    expect(document.querySelector("[data-app-rail-project-placeholder]")).toBeNull();
    expect(document.querySelector("[data-app-rail-project] button")).toHaveAttribute("aria-label", "Kiln");

    held.project = { enabled: false, ready: true, allProjects: false, selectedProject: null, projects: [], pinnedProjectIds: new Set() };
    await redraw();
    expect(document.querySelector("[data-app-rail-project-placeholder]")).toBeNull();
    expect(document.querySelector("[data-app-rail-project]")).toBeNull();
  });

  it("offers Name and picture first for a pinned project only when the runtime advertises avatar.initials, and returns focus on close", async () => {
    await mount([...RAIL_METHODS, "project.avatar.set"], {}, ARRANGED_RAIL, []);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Harbour" }));
    expect(rows()).not.toContain("Name and picture");
    cleanup();

    await mount([...RAIL_METHODS, "project.avatar.set"], {}, ARRANGED_RAIL, ["avatar.initials"]);
    const harbourButton = screen.getByRole("button", { name: "Harbour" });
    fireEvent.contextMenu(harbourButton);
    expect(rows()[0]).toBe("Name and picture");
    fireEvent.click(screen.getByRole("menuitem", { name: "Name and picture" }));

    expect(await screen.findByRole("heading", { name: "Name and picture" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(harbourButton));
  });

  it("closes the Name and picture window cleanly if its project disappears, so it does not reopen on reconnect", async () => {
    const { redraw } = await mount([...RAIL_METHODS, "project.avatar.set"], {}, ARRANGED_RAIL, ["avatar.initials"]);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Harbour" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Name and picture" }));
    expect(await screen.findByRole("heading", { name: "Name and picture" })).toBeInTheDocument();

    // Simulate disconnect / deletion clearing projects, then reconnecting with Harbour back.
    const original = held.project;
    held.project = { ...original, projects: [] };
    await redraw();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Name and picture" })).not.toBeInTheDocument());

    held.project = original;
    await redraw();
    expect(screen.queryByRole("heading", { name: "Name and picture" })).not.toBeInTheDocument();
  });

  it("offers Name and picture first for a pinned chat only when chat.avatar.initials is advertised, not on a step-1 runtime", async () => {
    // Step-1-only runtime: has avatar.initials and sidebar.chats.set_picture, but no chat.avatar.initials.
    await mount([...RAIL_METHODS, "project.avatar.set", "sidebar.chats.set_picture"], {}, ARRANGED_RAIL, ["avatar.initials"]);
    fireEvent.contextMenu(screen.getByRole("link", { name: /Summer fair plans/ }));
    expect(rows()).not.toContain("Name and picture");
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.contextMenu(screen.getByRole("button", { name: "Harbour" }));
    expect(rows()[0]).toBe("Name and picture");
    cleanup();

    // Step-2 runtime: advertises chat.avatar.initials and saves round-preview chat edits, returning focus on close.
    const { request } = await mount(
      [...RAIL_METHODS, "project.avatar.set", "sidebar.chats.set_picture"],
      {},
      ARRANGED_RAIL,
      ["avatar.initials", "chat.avatar.initials"],
    );
    const chatLink = screen.getByRole("link", { name: /Summer fair plans/ });
    fireEvent.contextMenu(chatLink);
    expect(rows()[0]).toBe("Name and picture");
    fireEvent.click(screen.getByRole("menuitem", { name: "Name and picture" }));

    const dialog = await screen.findByRole("dialog", { name: "Name and picture" });
    expect(dialog.querySelector("[data-entry-picture]")).toHaveClass("rounded-full");
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Summer fair plans");

    request.mockImplementation(async (method: string) => {
      if (method === "sessions.title.set" || method === "sidebar.chats.set_picture") return { ok: true, payload: { ok: true } };
      if (method === "sidebar.chats.get") return { ok: true, payload: { session: held.chat } };
      return { ok: true, payload: {} };
    });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Autumn fair plans" } });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Letters" }), { target: { value: "AF" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Teal" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Name and picture" })).not.toBeInTheDocument());
    expect(request).toHaveBeenCalledWith("sessions.title.set", { sessionKey: CHAT, title: "Autumn fair plans" });
    expect(request).toHaveBeenCalledWith("sidebar.chats.set_picture", {
      sessionKey: CHAT,
      picture: { kind: "initials", value: '{"text":"AF","color":"teal"}' },
    });
    await waitFor(() => expect(document.activeElement).toBe(chatLink));
  });

  it("opens on the Icons tab with the chosen icon selected for a pinned chat wearing an icon", async () => {
    held.chat = {
      sessionKey: CHAT,
      agentId: "marlow",
      title: "Summer fair plans",
      avatarKind: "icon",
      avatarValue: "lucide:brain",
      unreadAgentCount: 0,
    };
    await mount(
      [...RAIL_METHODS, "project.avatar.set", "sidebar.chats.set_picture"],
      {},
      ARRANGED_RAIL,
      ["avatar.initials", "chat.avatar.initials"],
    );
    fireEvent.contextMenu(screen.getByRole("link", { name: /Summer fair plans/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Name and picture" }));

    const dialog = await screen.findByRole("dialog", { name: "Name and picture" });
    expect(within(dialog).getByRole("tab", { name: "Icons" })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByRole("option", { name: "Brain" })).toHaveAttribute("aria-selected", "true");
  });
});

describe("a rail that loads under a resting pointer", () => {
  const restOnRail = () => act(async () => void fireEvent.pointerOver(screen.getByRole("navigation", { name: "Main" }), { pointerType: "mouse" }));
  const SAVED = [
    { kind: "builtin", ref: "inbox", zone: "top" },
    { kind: "builtin", ref: "chats", zone: "top" },
    { kind: "chat", ref: CHAT, zone: "top" },
    { kind: "agent", ref: "robin", zone: "top" },
    { kind: "project", ref: "harbour", zone: "top" },
    { kind: "page", ref: "tides", zone: "top" },
    { kind: "builtin", ref: "dashboard", zone: "bottom" },
  ];
  const topKeys = () => [...document.querySelectorAll('[data-app-rail-zone="top"] [data-app-rail-entry]')].map((place) => place.getAttribute("data-app-rail-entry"));
  const WHOLE = ["builtin:inbox", "builtin:chats", `chat:${CHAT}`, "agent:robin", "project:harbour", "page:tides"];

  it("draws the projects and chats that arrive after the page, and then holds a departing project page", async () => {
    const app = held.project;
    held.project = { enabled: true, ready: false, allProjects: false, selectedProject: null, projects: [], pinnedProjectIds: new Set() };
    const { redraw } = await mount(RAIL_METHODS, {}, SAVED);
    await restOnRail();

    held.project = app;
    await redraw();
    expect(topKeys()).toEqual(WHOLE);

    // Once loaded, a project-scoped page leaving under the resting pointer holds its slot.
    await redraw({ ownPages: [] });
    expect(topKeys()).toEqual(WHOLE);
  });

  it("holds nothing until the person's pages have been read", async () => {
    const { redraw } = await mount(RAIL_METHODS, { pagesRead: false, ownPages: [] }, [SAVED[5], ...SAVED.slice(0, 5), SAVED[6]]);
    await restOnRail();

    await redraw({ pagesRead: true, ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }] });
    expect(topKeys()).toEqual(["page:tides", "builtin:inbox", "builtin:chats", `chat:${CHAT}`, "agent:robin", "project:harbour"]);
  });
});

describe("the fixed project entry on desktop and two zones in the drawer", () => {
  const button = (name: string | RegExp) => screen.getByRole("button", { name });
  const press = (name: string | RegExp) => act(async () => void fireEvent.click(button(name)));

  it("opens the Projects panel via onProjectPress in a project and under All projects, and lights while activePanel is projects", async () => {
    const onProjectPress = vi.fn();
    held.project = { ...held.project, allProjects: true, selectedProject: null };
    const { redraw } = await mount(RAIL_METHODS, { onProjectPress, activePanel: null });
    const allEntry = button(/^All projects/);
    expect(allEntry).toHaveAttribute("aria-haspopup", "dialog");
    expect(allEntry).toHaveAttribute("aria-expanded", "false");
    await press(/^All projects/);
    expect(onProjectPress).toHaveBeenCalledOnce();

    await redraw({ onProjectPress, activePanel: "projects" });
    expect(allEntry).toHaveAttribute("aria-expanded", "true");
    expect(allEntry).toHaveAttribute("data-app-rail-chosen");
  });

  it("shows the current project on the fixed entry, sends pinned-project presses to onPress, and draws logo, project entry, two zones and Settings in the drawer", async () => {
    const onProjectPress = vi.fn();
    held.project = { ...held.project, allProjects: false, selectedProject: KILN };
    await mount(RAIL_METHODS, { onProjectPress });
    expect(button("Kiln")).toHaveAttribute("aria-haspopup", "dialog");
    await press("Kiln");
    expect(onProjectPress).toHaveBeenCalledOnce();
    expect(held.press).not.toHaveBeenCalled();

    await press("Harbour");
    expect(held.press.mock.calls[0][0]).toMatchObject({ kind: "project", ref: "harbour" });

    cleanup();
    held.press.mockClear();
    held.project = { ...held.project, allProjects: true, selectedProject: null };
    await mount(RAIL_METHODS, { presentation: "drawer", onProjectPress });
    expect(document.querySelector("[data-app-rail-logo]")).not.toBeNull();
    expect(document.querySelector("[data-app-rail-project]")).not.toBeNull();
    expect(button(/^All projects/)).toHaveAttribute("aria-haspopup", "dialog");
    expect(zoneNames("bottom")).toEqual(["Harbour", "Dashboard", "Tide Tables", "Settings"]);
  });
});

describe("the ring on the highlighted row of a list", () => {
  const options = () => screen.getAllByRole("option");
  const ringed = () => options().filter((option) => option.classList.contains("outline-2")).map((option) => option.textContent);
  const withMouse = (el: Element) => settle(() => {
    fireEvent.pointerDown(el);
    fireEvent.pointerUp(el);
    fireEvent.click(el, { detail: 1 });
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
