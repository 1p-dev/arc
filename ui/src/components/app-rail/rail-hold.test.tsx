/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AppWindow } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import {
  requestChatProjectAdoption,
  resetChatProjectAdoptionForTests,
} from "@/lib/chat-project-adoption";
import { appRailGroups, type AppRailInput } from "./app-rail-entries";
import { AppRail, type AppRailProps } from "./AppRail";
import { holdRailMiddle } from "./rail-hold";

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
const KILN = project("p-kiln", "Kiln");
const MILL = project("p-mill", "Mill");

function groups(over: Partial<AppRailInput> = {}) {
  return appRailGroups({
    nav: filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false }),
    ownPages: [],
    pathname: "/",
    chatsTo: "/",
    searchTo: "/search",
    projects: { current: KILN, pinned: [HARBOUR, ORCHARD] },
    unreadChats: null,
    inboxBadge: null,
    trashCount: 0,
    ...over,
  });
}

const middleKeys = () =>
  [...document.querySelectorAll("[data-app-rail-scroller] [data-app-rail-entry]")].map((el) =>
    el.getAttribute("data-app-rail-entry"),
  );

const onPress = vi.fn();
const onOpenPage = vi.fn();

function rail(props: Partial<AppRailProps> = {}) {
  return (
    <MemoryRouter>
      <AppRail groups={groups()} onPress={onPress} onOpenPage={onOpenPage} {...props} />
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  onPress.mockClear();
  onOpenPage.mockClear();
  resetChatProjectAdoptionForTests();
  delete document.documentElement.dataset.appRailHoldShield;
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.appRailHoldShield;
  vi.useRealTimers();
});

describe("holdRailMiddle", () => {
  const inKiln = groups({ projects: { current: KILN, pinned: [HARBOUR, ORCHARD] } }).middle;
  const inHarbour = groups({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] } }).middle;
  const inMill = groups({ projects: { current: MILL, pinned: [HARBOUR, ORCHARD] } }).middle;

  it("keeps a departing passing project in its slot unlit so pinned projects below never jump up", () => {
    const held = holdRailMiddle(inKiln, inHarbour);
    expect(held.map((e) => e.ref)).toEqual(["all", "p-kiln", "p-harbour", "p-orchard"]);
    expect(held[1]).toMatchObject({ ref: "p-kiln", passing: true, here: false, current: false });
    expect(held[2]).toMatchObject({ ref: "p-harbour", here: true });
  });

  it("defers a newly appearing passing project so pinned projects below never jump down", () => {
    const held = holdRailMiddle(inHarbour, inKiln);
    expect(held.map((e) => e.ref)).toEqual(["all", "p-harbour", "p-orchard"]);
    expect(held[1]).toMatchObject({ ref: "p-harbour", here: false });
  });

  it("swaps one passing project for another in place with zero shift", () => {
    const held = holdRailMiddle(inKiln, inMill);
    expect(held.map((e) => e.ref)).toEqual(["all", "p-mill", "p-harbour", "p-orchard"]);
    expect(held[1]).toMatchObject({ ref: "p-mill", passing: true, here: true });
  });

  it("applies pure reorders immediately", () => {
    const reordered = [inHarbour[0]!, inHarbour[2]!, inHarbour[1]!];
    expect(holdRailMiddle(inHarbour, reordered)).toBe(reordered);
  });

  it("holds a project-scoped page that disappears during a project switch while keeping entries appended at the end", () => {
    const withPage = groups({
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
      ownPages: [{ key: "page-notes", label: "Notes", icon: AppWindow, to: "/pages/notes" }],
    }).middle;
    const withoutPage = groups({
      projects: { current: ORCHARD, pinned: [HARBOUR, ORCHARD] },
      ownPages: [],
    }).middle;
    const held = holdRailMiddle(withPage, withoutPage);
    expect(held.map((e) => e.ref)).toEqual(["all", "p-harbour", "p-orchard", "notes"]);
  });
});

describe("AppRail middle-group pointer hold", () => {
  const inKiln = groups({ projects: { current: KILN, pinned: [HARBOUR, ORCHARD] } });
  const inHarbour = groups({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] } });

  it("holds departing passing project while mouse is on the rail, presses still select it, and settles when pointer leaves", () => {
    const view = render(
      <div>
        {rail({ groups: inKiln })}
        <div data-testid="outside">Outside</div>
      </div>,
    );
    const nav = screen.getByRole("navigation", { name: "Main" });
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 42, clientY: 200 });
    // No deferred change yet: iframe shield stays off.
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();

    view.rerender(
      <div>
        {rail({ groups: inHarbour })}
        <div data-testid="outside">Outside</div>
      </div>,
    );
    expect(middleKeys()).toEqual(["builtin:all", "project:p-kiln", "project:p-harbour", "project:p-orchard"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBe("true");

    // The held departing entry is unlit and still selects Kiln when pressed.
    const kilnButton = screen.getByRole("button", { name: "Kiln" });
    expect(kilnButton).not.toHaveAttribute("aria-current");
    fireEvent.click(kilnButton, { button: 0 });
    expect(onPress).toHaveBeenCalledWith(expect.objectContaining({ kind: "project", ref: "p-kiln", here: false }), expect.anything());

    // Moving the pointer outside settles the rail and drops the iframe shield immediately.
    fireEvent.pointerMove(screen.getByTestId("outside"), { pointerType: "mouse", clientX: 300, clientY: 200 });
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();
  });

  it("settles immediately when the pointer leaves onto a tab iframe, a menu closes elsewhere, or the window blurs", () => {
    const view = render(
      <div>
        {rail({ groups: inKiln })}
        <div data-testid="frame-host">
          <iframe title="Tab frame" data-testid="tab-frame" />
        </div>
      </div>,
    );
    const nav = screen.getByRole("navigation", { name: "Main" });
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 42, clientY: 200 });
    view.rerender(
      <div>
        {rail({ groups: inHarbour })}
        <div data-testid="frame-host">
          <iframe title="Tab frame" data-testid="tab-frame" />
        </div>
      </div>,
    );
    expect(middleKeys()).toEqual(["builtin:all", "project:p-kiln", "project:p-harbour", "project:p-orchard"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBe("true");

    // Stepping straight from the rail onto an iframe (or its shielded host) settles immediately.
    fireEvent.pointerOut(nav, { pointerType: "mouse", relatedTarget: screen.getByTestId("tab-frame") });
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();

    // Hold again, then verify Escape (e.g. closing a menu elsewhere) settles immediately.
    view.rerender(
      <div>
        {rail({ groups: inKiln })}
        <div data-testid="frame-host">
          <iframe title="Tab frame" data-testid="tab-frame" />
        </div>
      </div>,
    );
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 42, clientY: 200 });
    view.rerender(
      <div>
        {rail({ groups: inHarbour })}
        <div data-testid="frame-host">
          <iframe title="Tab frame" data-testid="tab-frame" />
        </div>
      </div>,
    );
    expect(middleKeys()).toContain("project:p-kiln");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);

    // Hold again, then verify window blur also settles immediately.
    view.rerender(
      <div>
        {rail({ groups: inKiln })}
        <div data-testid="frame-host">
          <iframe title="Tab frame" data-testid="tab-frame" />
        </div>
      </div>,
    );
    fireEvent.pointerMove(nav, { pointerType: "mouse", clientX: 42, clientY: 200 });
    view.rerender(
      <div>
        {rail({ groups: inHarbour })}
        <div data-testid="frame-host">
          <iframe title="Tab frame" data-testid="tab-frame" />
        </div>
      </div>,
    );
    expect(middleKeys()).toContain("project:p-kiln");
    fireEvent.blur(window);
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();
  });

  it("holds while the mouse moves leftward toward the rail after a chat-list press (even across DOM boundaries), and settles when moving away or idle", () => {
    const view = render(
      <div>
        {rail({ groups: inKiln })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    const list = screen.getByTestId("chat-list");
    const row = screen.getByTestId("chat-row");
    fireEvent.pointerDown(row, { pointerType: "mouse", clientX: 220, clientY: 200 });
    fireEvent.click(row, { clientX: 220, clientY: 200 });
    act(() => requestChatProjectAdoption("agent:main:aa:chat-1"));
    // Simulate real browser order when crossing a DOM boundary moving left: pointerover then pointermove at the same X.
    fireEvent.pointerOver(list, { pointerType: "mouse", clientX: 180, clientY: 220 });
    fireEvent.pointerMove(list, { pointerType: "mouse", clientX: 180, clientY: 220 });

    // Adoption removes Kiln while the mouse is still in the chat list heading left toward the rail.
    view.rerender(
      <div>
        {rail({ groups: inHarbour })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    expect(middleKeys()).toEqual(["builtin:all", "project:p-kiln", "project:p-harbour", "project:p-orchard"]);

    // Stopping outside the rail settles once the short approach grace elapses.
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);

    // Moving left holds again; moving right (away from the rail) settles immediately.
    view.rerender(
      <div>
        {rail({ groups: inKiln })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    fireEvent.pointerMove(list, { pointerType: "mouse", clientX: 150, clientY: 220 });
    view.rerender(
      <div>
        {rail({ groups: inHarbour })}
        <div data-testid="chat-list">
          <button type="button" data-testid="chat-row">Row</button>
        </div>
      </div>,
    );
    expect(middleKeys()).toContain("project:p-kiln");
    fireEvent.pointerMove(list, { pointerType: "mouse", clientX: 240, clientY: 220 });
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);
  });

  it("draws everything that arrives while the ribbon is still being read, under a resting pointer, and holds from then on", () => {
    // As a reload shows it: the person's page is read first, then the projects, whose entries stand above it.
    const notes = [{ key: "page-notes", label: "Notes", icon: AppWindow, to: "/pages/notes" }];
    const pageOnly = groups({ projects: null, ownPages: notes });
    const whole = groups({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] }, ownPages: notes });
    const inMill = groups({ projects: { current: MILL, pinned: [HARBOUR, ORCHARD] }, ownPages: notes });
    const all = ["builtin:all", "project:p-harbour", "project:p-orchard", "page:notes"];

    const view = render(rail({ groups: pageOnly, loaded: false }));
    fireEvent.pointerOver(screen.getByRole("navigation", { name: "Main" }), { pointerType: "mouse", clientX: 42, clientY: 200 });
    // The last thing to arrive comes in the very draw that says everything is read.
    view.rerender(rail({ groups: whole, loaded: true }));
    expect(middleKeys()).toEqual(all);
    expect(document.documentElement.dataset.appRailHoldShield).toBeUndefined();

    // What the person has now seen stays put under the same resting pointer.
    view.rerender(rail({ groups: inMill, loaded: true }));
    expect(middleKeys()).toEqual(all);
    expect(document.documentElement.dataset.appRailHoldShield).toBe("true");
  });

  it("does not hold on touch pointers or in the phone drawer", () => {
    const desktop = render(rail({ groups: inKiln, presentation: "desktop" }));
    fireEvent.pointerMove(screen.getByRole("navigation", { name: "Main" }), { pointerType: "touch", clientX: 42, clientY: 200 });
    desktop.rerender(rail({ groups: inHarbour, presentation: "desktop" }));
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);
    cleanup();

    const drawer = render(rail({ groups: inKiln, presentation: "drawer" }));
    fireEvent.pointerMove(screen.getByRole("navigation", { name: "Main" }), { pointerType: "mouse", clientX: 42, clientY: 200 });
    drawer.rerender(rail({ groups: inHarbour, presentation: "drawer" }));
    expect(middleKeys()).toEqual(["builtin:all", "project:p-harbour", "project:p-orchard"]);
  });
});
