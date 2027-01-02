/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AppWindow } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { requestChatProjectAdoption, resetChatProjectAdoptionForTests } from "@/lib/chat-project-adoption";
import { appRailGroups, type AppRailInput } from "./app-rail-entries";
import { orderAppRail, type SavedRailEntry } from "./app-rail-order";
import { AppRail, type AppRailProps } from "./AppRail";
import { holdRailZone, holdRailZones } from "./rail-hold";

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "mouse";
  }
}

const OriginalPointerEvent = window.PointerEvent;
beforeAll(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
});
afterAll(() => {
  window.PointerEvent = OriginalPointerEvent;
});

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");
const NOTES = { key: "page-notes", label: "Notes", icon: AppWindow, to: "/pages/notes" };
const LOG = { key: "page-log", label: "Log", icon: AppWindow, to: "/pages/log" };

function groups(over: Partial<AppRailInput> = {}, saved?: readonly SavedRailEntry[]) {
  const built = appRailGroups({
    nav: filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false }),
    ownPages: [NOTES],
    pathname: "/",
    chatsTo: "/",
    projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    unreadChats: null,
    inboxBadge: null,
    trashCount: 0,
    ...over,
  });
  return saved ? orderAppRail(built, saved) : built;
}

const zoneKeys = (zone: "top" | "bottom") =>
  [...document.querySelectorAll(`[data-app-rail-zone="${zone}"] [data-app-rail-entry]`)]
    .map((el) => el.getAttribute("data-app-rail-entry"))
    .filter((key) => key !== "builtin:settings");

const onPress = vi.fn();

function rail(props: Partial<AppRailProps> = {}) {
  return (
    <MemoryRouter>
      <AppRail groups={groups()} onPress={onPress} {...props} />
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  onPress.mockClear();
  resetChatProjectAdoptionForTests();
  delete document.documentElement.dataset.appRailHoldShield;
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.appRailHoldShield;
  vi.useRealTimers();
});

describe("holdRailZone and holdRailZones", () => {
  const SAVED_TOP: SavedRailEntry[] = [
    { kind: "builtin", ref: "inbox", zone: "top" },
    { kind: "page", ref: "notes", zone: "top" },
    { kind: "builtin", ref: "chats", zone: "top" },
    { kind: "project", ref: "p-harbour", zone: "top" },
    { kind: "builtin", ref: "dashboard", zone: "bottom" },
  ];
  const SAVED_BOTTOM: SavedRailEntry[] = [
    { kind: "builtin", ref: "inbox", zone: "top" },
    { kind: "builtin", ref: "chats", zone: "top" },
    { kind: "builtin", ref: "dashboard", zone: "bottom" },
    { kind: "page", ref: "notes", zone: "bottom" },
    { kind: "project", ref: "p-harbour", zone: "bottom" },
  ];

  it("holds a departing project-scoped page unlit in the top zone so entries below never jump up", () => {
    const withPage = groups({ ownPages: [NOTES] }, SAVED_TOP).top;
    const withoutPage = groups({ ownPages: [] }, SAVED_TOP).top;
    const held = holdRailZone(withPage, withoutPage, false);
    expect(held.map((e) => e.ref)).toEqual(["inbox", "notes", "chats", "p-harbour"]);
    expect(held[1]).toMatchObject({ kind: "page", ref: "notes", here: false, current: false });
  });

  it("defers a project-scoped page appearing above existing entries in top, and shows one appended at the end", () => {
    const withoutPage = groups({ ownPages: [] }, SAVED_TOP).top;
    const withPage = groups({ ownPages: [NOTES] }, SAVED_TOP).top;
    expect(holdRailZone(withoutPage, withPage, false).map((e) => e.ref)).toEqual(["inbox", "chats", "p-harbour"]);

    const appended = groups({ ownPages: [LOG] }, [...SAVED_TOP, { kind: "page", ref: "log", zone: "top" }]).top;
    expect(holdRailZone(withoutPage, appended, false).map((e) => e.ref)).toEqual(["inbox", "chats", "p-harbour", "log"]);
  });

  it("holds a departing project-scoped page in the bottom zone and defers one that would push entries above it up", () => {
    const withPage = groups({ ownPages: [NOTES] }, SAVED_BOTTOM).bottom;
    const withoutPage = groups({ ownPages: [] }, SAVED_BOTTOM).bottom;
    const held = holdRailZone(withPage, withoutPage, true);
    expect(held.map((e) => e.ref)).toEqual(["dashboard", "notes", "p-harbour"]);
    expect(held[1]).toMatchObject({ kind: "page", ref: "notes", here: false, current: false });

    // Re-appearing between Dashboard and Harbour would push Dashboard up: deferred.
    expect(holdRailZone(withoutPage, withPage, true).map((e) => e.ref)).toEqual(["dashboard", "p-harbour"]);
  });

  it("applies pure reorders (within a zone or across zones) immediately", () => {
    const before = groups({ ownPages: [NOTES] }, SAVED_TOP);
    const movedAcross = {
      top: before.top.filter((e) => e.ref !== "notes"),
      bottom: [before.top.find((e) => e.ref === "notes")!, ...before.bottom],
    };
    expect(holdRailZones(before, movedAcross)).toBe(movedAcross);
  });
});

describe("AppRail pointer hold for project-scoped pages", () => {
  const SAVED_TOP: SavedRailEntry[] = [
    { kind: "builtin", ref: "inbox", zone: "top" },
    { kind: "page", ref: "notes", zone: "top" },
    { kind: "builtin", ref: "chats", zone: "top" },
    { kind: "builtin", ref: "dashboard", zone: "bottom" },
  ];
  const SAVED_BOTTOM: SavedRailEntry[] = [
    { kind: "builtin", ref: "inbox", zone: "top" },
    { kind: "builtin", ref: "chats", zone: "top" },
    { kind: "page", ref: "notes", zone: "bottom" },
    { kind: "builtin", ref: "dashboard", zone: "bottom" },
  ];

  it("holds a departing project page in top while the mouse rests on the ribbon, and settles when the pointer leaves", () => {
    const withPage = groups({ ownPages: [NOTES] }, SAVED_TOP);
    const withoutPage = groups({ ownPages: [] }, SAVED_TOP);
    const view = render(
      <div>
        {rail({ groups: withPage })}
        <div data-testid="outside">Outside</div>
      </div>,
    );
    const nav = screen.getByRole("navigation", { name: "Main" });
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 32, clientY: 200 });
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();

    view.rerender(
      <div>
        {rail({ groups: withoutPage })}
        <div data-testid="outside">Outside</div>
      </div>,
    );
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "page:notes", "builtin:chats"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBe("true");

    fireEvent.pointerMove(screen.getByTestId("outside"), { pointerType: "mouse", clientX: 300, clientY: 200 });
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "builtin:chats"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();
  });

  it("holds a departing project page in the bottom zone too, and settles on iframe exit, Escape, or blur", () => {
    const withPage = groups({ ownPages: [NOTES] }, SAVED_BOTTOM);
    const withoutPage = groups({ ownPages: [] }, SAVED_BOTTOM);
    const view = render(
      <div>
        {rail({ groups: withPage })}
        <iframe title="Tab frame" data-testid="tab-frame" />
      </div>,
    );
    const nav = screen.getByRole("navigation", { name: "Main" });
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 32, clientY: 700 });
    view.rerender(
      <div>
        {rail({ groups: withoutPage })}
        <iframe title="Tab frame" data-testid="tab-frame" />
      </div>,
    );
    expect(zoneKeys("bottom")).toEqual(["page:notes", "builtin:dashboard"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBe("true");

    fireEvent.pointerOut(nav, { pointerType: "mouse", relatedTarget: screen.getByTestId("tab-frame") });
    expect(zoneKeys("bottom")).toEqual(["builtin:dashboard"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();

    // Hold again, then Escape settles immediately.
    view.rerender(
      <div>
        {rail({ groups: withPage })}
        <iframe title="Tab frame" data-testid="tab-frame" />
      </div>,
    );
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 32, clientY: 700 });
    view.rerender(
      <div>
        {rail({ groups: withoutPage })}
        <iframe title="Tab frame" data-testid="tab-frame" />
      </div>,
    );
    expect(zoneKeys("bottom")).toContain("page:notes");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(zoneKeys("bottom")).toEqual(["builtin:dashboard"]);

    // Hold again, then blur settles immediately.
    view.rerender(
      <div>
        {rail({ groups: withPage })}
        <iframe title="Tab frame" data-testid="tab-frame" />
      </div>,
    );
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 32, clientY: 700 });
    view.rerender(
      <div>
        {rail({ groups: withoutPage })}
        <iframe title="Tab frame" data-testid="tab-frame" />
      </div>,
    );
    expect(zoneKeys("bottom")).toContain("page:notes");
    fireEvent.blur(window);
    expect(zoneKeys("bottom")).toEqual(["builtin:dashboard"]);
  });

  it("holds while the mouse moves leftward toward the rail after a chat press, and settles when idle or moving right", () => {
    const withPage = groups({ ownPages: [NOTES] }, SAVED_TOP);
    const withoutPage = groups({ ownPages: [] }, SAVED_TOP);
    const view = render(
      <div>
        {rail({ groups: withPage })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    const list = screen.getByTestId("chat-list");
    const row = screen.getByTestId("chat-row");
    fireEvent.pointerDown(row, { pointerType: "mouse", clientX: 220, clientY: 200 });
    fireEvent.pointerUp(row, { pointerType: "mouse", clientX: 220, clientY: 200 });
    fireEvent.click(row, { clientX: 220, clientY: 200 });
    act(() => requestChatProjectAdoption("agent:main:aa:chat-1"));
    fireEvent.pointerOver(list, { pointerType: "mouse", clientX: 180, clientY: 220 });
    fireEvent.pointerMove(list, { pointerType: "mouse", clientX: 180, clientY: 220 });

    view.rerender(
      <div>
        {rail({ groups: withoutPage })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "page:notes", "builtin:chats"]);

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "builtin:chats"]);

    // Moving right settles immediately.
    view.rerender(
      <div>
        {rail({ groups: withPage })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    fireEvent.pointerMove(list, { pointerType: "mouse", clientX: 150, clientY: 220 });
    view.rerender(
      <div>
        {rail({ groups: withoutPage })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    expect(zoneKeys("top")).toContain("page:notes");
    fireEvent.pointerMove(list, { pointerType: "mouse", clientX: 240, clientY: 220 });
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "builtin:chats"]);
  });

  it("draws everything that arrives while still loading under a resting pointer, and holds from then on", () => {
    const pageOnly = groups({ projects: null, ownPages: [NOTES] }, SAVED_TOP);
    const whole = groups({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] }, ownPages: [NOTES] }, SAVED_TOP);
    const withoutPage = groups({ projects: { current: ORCHARD, pinned: [HARBOUR, ORCHARD] }, ownPages: [] }, SAVED_TOP);

    const view = render(rail({ groups: pageOnly, loaded: false }));
    fireEvent.pointerOver(screen.getByRole("navigation", { name: "Main" }), { pointerType: "mouse", clientX: 32, clientY: 200 });
    view.rerender(rail({ groups: whole, loaded: true }));
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "page:notes", "builtin:chats"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();

    view.rerender(rail({ groups: withoutPage, loaded: true }));
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "page:notes", "builtin:chats"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBe("true");
  });

  it("does not hold on touch pointers or in the phone drawer", () => {
    const withPage = groups({ ownPages: [NOTES] }, SAVED_TOP);
    const withoutPage = groups({ ownPages: [] }, SAVED_TOP);
    const desktop = render(rail({ groups: withPage, presentation: "desktop" }));
    fireEvent.pointerMove(screen.getByRole("navigation", { name: "Main" }), { pointerType: "touch", clientX: 32, clientY: 200 });
    desktop.rerender(rail({ groups: withoutPage, presentation: "desktop" }));
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "builtin:chats"]);
    cleanup();

    const drawer = render(rail({ groups: withPage, presentation: "drawer" }));
    fireEvent.pointerMove(screen.getByRole("navigation", { name: "Main" }), { pointerType: "mouse", clientX: 32, clientY: 200 });
    drawer.rerender(rail({ groups: withoutPage, presentation: "drawer" }));
    expect(zoneKeys("top")).toEqual(["builtin:inbox", "builtin:chats"]);
  });
});
