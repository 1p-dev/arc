/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AppWindow, Trash2 } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inboxBadgeOf } from "@/components/inbox-unified/inbox-badge";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import type { RowAction } from "@/components/RowActionsMenu";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";
import { appRailGroups, appRailProjectEntry, type AppRailInput } from "./app-rail-entries";
import { appRailEntryActions } from "./app-rail-entry-actions";
import { RAIL_ANCHOR, RAIL_ENTRY_PX, RAIL_GAP, RAIL_ICON_PX, RAIL_LABEL_OFFSET_PX, RAIL_MENU_OFFSET_PX, RAIL_STEP_PX, RAIL_STRIP_PX } from "./app-rail-measures";
import { SETTINGS_ENTRY_ID, canMoveEntry, orderAppRail, withMove, type AppRailChange, type SavedRailEntry } from "./app-rail-order";
import type { AppRailGroups } from "./app-rail-types";
import { AppRail, type AppRailProps } from "./AppRail";
import { AppRailScroller } from "./AppRailScroller";
import { AppRailTile } from "./AppRailTile";
import { railDragPreview, type RailDragGeometry } from "./useRailDrag";

/** jsdom has no PointerEvent, so `pointerType` would be lost; a mouse unless the test says otherwise. */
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
const OriginalDOMRect = globalThis.DOMRect;
beforeAll(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  // Nor has it DOMRect, which a right-click menu is placed by.
  globalThis.DOMRect = {
    fromRect: ({ x = 0, y = 0, width = 0, height = 0 }: DOMRectInit = {}) => ({ x, y, width, height, top: y, left: x, right: x + width, bottom: y + height }),
  } as unknown as typeof DOMRect;
});
afterAll(() => {
  window.PointerEvent = OriginalPointerEvent;
  globalThis.DOMRect = OriginalDOMRect;
});

const project = (id: string, name: string) => ({ id, name, avatar: { kind: "initials" as const } });
const HARBOUR = project("p-harbour", "Harbour Works");
const ORCHARD = project("p-orchard", "Orchard");

/** What waits in the Inbox: so many unread, and so many read. */
const waiting = (unread: number, read: number) => Array.from({ length: unread + read }, (_, i) => ({ unread: i < unread }));

function groups(over: Partial<AppRailInput> = {}) {
  return appRailGroups({
    nav: filterNavTree(MAIN_NAV, { projects: true, concreteProject: true, advanced: false, development: false, promptCapture: false }),
    ownPages: [{ key: "page-tides", label: "Tide Tables", icon: AppWindow, to: "/pages/tides" }],
    pathname: "/",
    chatsTo: "/",
    projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    unreadChats: { all: 120, byProject: { "p-harbour": 1 } },
    inboxBadge: inboxBadgeOf(waiting(2, 3)),
    trashCount: 1,
    ...over,
  });
}

const onPress = vi.fn();

function rail(props: Partial<AppRailProps> = {}) {
  return (
    <MemoryRouter>
      <AppRail groups={groups()} onPress={onPress} {...props} />
    </MemoryRouter>
  );
}

const entry = (name: string | RegExp) => {
  const strip = within(screen.getByRole("navigation", { name: "Main" }));
  return strip.queryByRole("link", { name }) ?? strip.getByRole("button", { name });
};
const pressed = () => onPress.mock.calls.map(([target]) => target.name);
const menuRows = () => within(screen.getByRole("menu")).getAllByRole("menuitem").map((row) => row.textContent?.trim());
const pass = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

function press(el: HTMLElement, pointerType: "mouse" | "touch" = "mouse") {
  fireEvent.pointerDown(el, { pointerType, button: 0 });
  fireEvent.pointerUp(el, { pointerType, button: 0 });
  fireEvent.click(el, { button: 0 });
}

beforeEach(() => {
  vi.useFakeTimers();
  onPress.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the rail", () => {
  it("says each entry's name with its count, has no divider between the two zones, and is walked top to bottom", () => {
    render(rail({ plusItems: [{ key: "new-page", label: "New page" }], card: <button type="button">Robin</button> }));
    const nav = screen.getByRole("navigation", { name: "Main" });
    const stops = [...nav.querySelectorAll<HTMLElement>("a[href], button")];
    expect(stops.map((el) => el.getAttribute("aria-label") ?? el.textContent)).toEqual([
      "Chats, 1 chat with unread replies",
      "Inbox, 2 unread, 5 waiting for you",
      "Harbour Works, 1 chat with unread replies",
      "Orchard",
      "Tide Tables",
      "Add",
      "Dashboard",
      "Settings",
      "Trash, 1 chat",
      "Robin",
    ]);
    expect(stops.filter((el) => el.tabIndex < 0)).toEqual([]);
    expect(nav.querySelector(".h-px")).toBeNull();
  });

  it("draws 99+ past 99, nothing at zero, soft circles for regular counts, and red for the Inbox alone", () => {
    render(rail({ groups: groups({ unreadChats: { all: 120, byProject: { "p-harbour": 120 } } }) }));
    const chatsPill = entry(/^Chats/).querySelector("[data-app-rail-count]");
    expect(chatsPill).toHaveTextContent("99+");
    expect(chatsPill).toHaveClass(...COUNT_CIRCLE_FILL.split(" "));
    expect(chatsPill).not.toHaveClass("bg-primary");
    expect(entry("Orchard").querySelector("[data-app-rail-count]")).toBeNull();
    expect([...document.querySelectorAll("[data-app-rail-count].bg-destructive")].map((el) => el.textContent)).toEqual(["2"]);
  });

  const softFill = COUNT_CIRCLE_FILL.split(" ")[0];
  it.each([
    { state: "unread", items: waiting(2, 3), shown: ["2", "bg-destructive"], name: "Inbox, 2 unread, 5 waiting for you" },
    { state: "more than nine unread", items: waiting(12, 1), shown: ["9+", "bg-destructive"], name: "Inbox, 12 unread, 13 waiting for you" },
    { state: "waiting, all read", items: waiting(0, 10), shown: ["9+", softFill], name: "Inbox, 10 waiting for you" },
    { state: "nothing waiting", items: [], shown: null, name: "Inbox" },
  ])("draws the Inbox's shared badge: $state", ({ items, shown, name }) => {
    render(rail({ groups: groups({ inboxBadge: inboxBadgeOf(items) }) }));
    const pill = entry(name).querySelector("[data-app-rail-count]");
    expect(pill && [pill.textContent, ["bg-destructive", softFill].filter((fill) => pill.classList.contains(fill)).join()]).toEqual(shown);
  });

  it("lights only the chat entry on a chat while keeping the project's scope marker and aria-current", () => {
    render(rail());
    expect(entry(/^Chats/)).toHaveAttribute("aria-current", "page");
    expect(entry(/^Chats/)).toHaveAttribute("data-app-rail-chosen");
    expect(entry(/^Chats/)).not.toHaveClass("bg-sidebar-primary");
    expect(entry(/^Harbour/)).toHaveAttribute("aria-current", "true");
    expect(entry(/^Harbour/)).not.toHaveAttribute("data-app-rail-chosen");
    const filled = [...document.querySelectorAll("nav [data-app-rail-entry] [data-sidebar-touch-target][data-app-rail-chosen]")].map(
      (el) => el.getAttribute("aria-label"),
    );
    expect(filled).toEqual([expect.stringMatching(/^Chats/)]);
    expect(document.querySelectorAll("[data-app-rail-here]")).toHaveLength(1);
  });

  it("is 64px wide with 44x44 targets on the desktop, and keeps 68px and 64px entries in the drawer", () => {
    const view = render(rail());
    const strip = () => screen.getByRole("navigation", { name: "Main" });
    expect(strip()).toHaveStyle({ width: "64px" });
    expect(entry("Orchard")).toHaveClass("mx-auto", "w-[44px]");
    expect(entry("Orchard")).toHaveStyle({ height: `${RAIL_ENTRY_PX.desktop}px` });
    expect(RAIL_STEP_PX).toEqual({ desktop: 54, drawer: 68 });
    expect(RAIL_ENTRY_PX).toEqual({ desktop: 44, drawer: 64 });
    expect(RAIL_ICON_PX).toEqual({ desktop: { page: 20, other: 20 }, drawer: { page: 20, other: 18 } });
    view.rerender(rail({ presentation: "drawer" }));
    expect(strip()).toHaveStyle({ width: "68px" });
    expect(entry("Orchard")).toHaveClass("mx-auto", "w-16");
    expect(entry("Orchard")).toHaveStyle({ height: `${RAIL_ENTRY_PX.drawer}px` });
  });

  it("balances the hairline with 1px left padding and 10px top padding on desktop and drawer so entries land on whole pixels", () => {
    const view = render(rail());
    const strip = () => screen.getByRole("navigation", { name: "Main" });
    expect(strip()).toHaveClass("border-r", "pl-px", "pt-2.5");
    view.rerender(rail({ presentation: "drawer" }));
    expect(strip()).toHaveClass("border-r", "pl-px", "pt-2.5");
  });

  it("hangs an entry's menus from the entry and not from the wider strip", () => {
    render(rail({ actionsFor: () => [{ key: "a", label: "A" }] }));
    for (const anchor of [entry("Orchard").parentElement!, entry("Dashboard").parentElement!]) {
      expect(anchor).toHaveClass(...RAIL_ANCHOR.split(" "));
    }
  });

  it("omits names under desktop icons and keeps 12px one-line names in the drawer", () => {
    const view = render(rail());
    const name = () => entry("Orchard").querySelector("[data-app-rail-name]");
    expect(name()).toBeNull();
    view.rerender(rail({ presentation: "drawer" }));
    expect(name()).toHaveClass("text-[11px]", "leading-3");
  });

  it("leaves room for a drawer name's low and high letters, which its cut would clip, and moves nothing for it", () => {
    render(rail({ presentation: "drawer" }));
    const name = entry("Orchard").querySelector("[data-app-rail-name]");
    expect(name).toHaveClass("truncate", "py-0.5", "-my-0.5");
  });

  it("uses 20px icons at stroke 1.75 on every desktop icon, chosen or not", () => {
    render(rail({ plusItems: [{ key: "new-page", label: "New page" }] }));
    for (const target of [entry(/^Inbox/), entry(/^Chats/), entry("Dashboard"), entry("Settings"), entry("Add")]) {
      const svg = target.querySelector("[data-entry-picture='icon'] svg");
      expect(svg).not.toBeNull();
      expect(svg).toHaveStyle({ width: "20px", height: "20px" });
      expect(svg).toHaveAttribute("stroke-width", "1.75");
    }
  });

  it("has a picture as large as the others on every entry, a page's icon too, and none that stands free", () => {
    render(rail({ plusItems: [{ key: "new-page", label: "New page" }] }));
    const pictures = [...document.querySelectorAll("nav [data-app-rail-picture]")].map((el) => el.querySelector("[data-entry-picture]"));
    expect(pictures).toHaveLength(9);
    for (const picture of pictures) expect(picture).toHaveClass("h-9", "w-9");
  });

  it("hands a plain press on, and leaves Ctrl and Cmd to the browser", () => {
    render(rail());
    press(entry(/^Inbox/));
    press(entry("Orchard"));
    expect(pressed()).toEqual(["Inbox", "Orchard"]);
    const inbox = entry(/^Inbox/);
    inbox.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(inbox, { ctrlKey: true });
    fireEvent.click(inbox, { metaKey: true });
    expect(pressed()).toEqual(["Inbox", "Orchard"]);
  });

  it("has a plus only while there is something to add", () => {
    const view = render(rail());
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
    view.rerender(rail({ plusItems: [{ key: "new-page", label: "New page" }] }));
    expect(entry("Add")).toBeInTheDocument();
  });
});

describe("Dashboard and Settings on the desktop rail", () => {
  it("opens Dashboard directly on mouse or touch press with no hover menu", async () => {
    render(rail({ groups: groups() }));
    const dashboard = entry("Dashboard");
    expect(dashboard).not.toHaveAttribute("aria-haspopup");
    fireEvent.pointerEnter(dashboard);
    await pass(PEEK_OPEN_MS * 2);
    expect(screen.queryByRole("menu")).toBeNull();
    press(dashboard);
    expect(pressed()).toEqual(["Dashboard"]);
    press(dashboard, "touch");
    expect(pressed()).toEqual(["Dashboard", "Dashboard"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("places Dashboard above Settings and Settings above Trash on both desktop and drawer, and opens via onSettingsPress", () => {
    const onSettingsPress = vi.fn();
    const view = render(rail({ onSettingsPress }));
    const dashboard = entry("Dashboard");
    const settings = entry("Settings");
    const trash = entry(/^Trash/);
    expect(dashboard.compareDocumentPosition(settings)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(settings.compareDocumentPosition(trash)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(settings).toHaveAttribute("aria-haspopup", "dialog");
    expect(settings).toHaveAttribute("aria-expanded", "false");
    expect(settings).not.toHaveAttribute("data-app-rail-chosen");
    press(settings);
    expect(onSettingsPress).toHaveBeenCalledOnce();
    expect(onPress).not.toHaveBeenCalled();

    view.rerender(rail({ onSettingsPress, settingsOpen: true, activePanel: "settings" }));
    expect(entry("Settings")).toHaveAttribute("aria-expanded", "true");
    expect(entry("Settings")).toHaveAttribute("data-app-rail-chosen");

    view.rerender(rail({ presentation: "drawer", onSettingsPress }));
    const drawerSettings = entry("Settings");
    expect(document.querySelector("[data-app-rail-settings]")).not.toBeNull();
    expect(drawerSettings.querySelector("[data-app-rail-name]")).toHaveTextContent(/^Settings$/);
    press(drawerSettings, "touch");
    expect(onSettingsPress).toHaveBeenCalledTimes(2);
  });
});

describe("an entry's right-click menu", () => {
  const actionsFor: AppRailProps["actionsFor"] = (target): RowAction[] =>
    target.ref === "trash" || target.ref === "dashboard"
      ? [{ key: "empty", label: "Empty Trash now", icon: Trash2, destructive: true, onSelect: () => onPress({ name: "emptied" }) }]
      : [];

  it("offers what it was given, for that entry alone", async () => {
    render(rail({ actionsFor }));
    fireEvent.contextMenu(entry(/^Inbox/));
    await pass(0);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(entry(/^Trash/));
    await pass(0);
    fireEvent.click(screen.getByRole("menuitem", { name: "Empty Trash now" }));
    expect(pressed()).toEqual(["emptied"]);
  });

  it.each([/^Trash/, "Dashboard"])("opens on a long press, and lifting the finger is not a press on the entry: %s", async (name) => {
    render(rail({ actionsFor }));
    const target = entry(name);
    fireEvent.pointerDown(target, { pointerType: "touch", button: 0 });
    await pass(1000);
    expect(menuRows()).toEqual(["Empty Trash now"]);
    fireEvent.pointerUp(target, { pointerType: "touch", button: 0 });
    fireEvent.click(target, { button: 0 });
    await pass(0);
    expect(menuRows()).toEqual(["Empty Trash now"]);
    expect(onPress).not.toHaveBeenCalled();
  });

  it("does not open under a finger that moves on, as in a scroll", async () => {
    render(rail({ actionsFor }));
    const trash = entry(/^Trash/);
    fireEvent.pointerDown(trash, { pointerType: "touch", button: 0, clientX: 30, clientY: 300 });
    await pass(300);
    fireEvent.pointerMove(trash, { pointerType: "touch", clientX: 30, clientY: 320 });
    await pass(1000);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens with the keyboard's menu key, and gives the focus back to the entry when it closes", async () => {
    render(rail({ actionsFor }));
    const dashboard = entry("Dashboard");
    dashboard.focus();
    fireEvent.contextMenu(dashboard, { button: 0 });
    await pass(0);
    const menu = screen.getByRole("menu");
    expect(menu).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await pass(0);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(dashboard);
  });

  it("keeps focus on the moved icon after a move by the menu, both within a zone and across zones", async () => {
    function StatefulRail() {
      const [current, setCurrent] = useState<AppRailGroups>(() => groups());
      const move = (change: AppRailChange) => setCurrent((prev) => withMove(prev, change));
      return (
        <MemoryRouter>
          <AppRail
            groups={current}
            onPress={onPress}
            onMove={move}
            actionsFor={(item) =>
              appRailEntryActions(item, current, {
                change: move,
                editPage: vi.fn(),
                deletePage: vi.fn(),
                emptyTrash: vi.fn(),
              })
            }
          />
        </MemoryRouter>
      );
    }

    render(<StatefulRail />);

    // Move within top zone: Inbox down past Harbour Works.
    const inboxBefore = entry(/^Inbox/);
    fireEvent.keyDown(document, { key: "Tab" });
    act(() => inboxBefore.focus());
    fireEvent.contextMenu(inboxBefore, { button: 0 });
    await pass(0);
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
    await pass(1);
    expect(document.activeElement).toBe(entry(/^Inbox/));

    // Move across zones: Inbox from top to bottom (remounts in bottom zone).
    fireEvent.contextMenu(entry(/^Inbox/), { button: 0 });
    await pass(0);
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to bottom" }));
    await pass(1);
    const inboxInBottom = entry(/^Inbox/);
    expect(document.querySelector('[data-app-rail-zone="bottom"]')!.contains(inboxInBottom)).toBe(true);
    expect(document.activeElement).toBe(inboxInBottom);

    // Move across zones back: Dashboard from bottom to top (remounts in top zone) and lets focus scroll it into view.
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      const dashboardBefore = entry("Dashboard");
      act(() => dashboardBefore.focus());
      fireEvent.contextMenu(dashboardBefore, { button: 0 });
      await pass(0);
      fireEvent.click(screen.getByRole("menuitem", { name: "Move to top" }));
      await pass(1);
      const dashboardInTop = entry("Dashboard");
      expect(document.querySelector('[data-app-rail-zone="top"]')!.contains(dashboardInTop)).toBe(true);
      expect(document.activeElement).toBe(dashboardInTop);
      const focusCalls = focusSpy.mock.calls.filter((_, i) => focusSpy.mock.contexts[i] === dashboardInTop);
      expect(focusCalls).toEqual([[]]);
    } finally {
      focusSpy.mockRestore();
    }
  });
});

describe("every menu that opens from the rail", () => {
  const items: RowAction[] = [{ key: "one", label: "One" }];
  it.each([
    ["the plus's", () => fireEvent.keyDown(entry("Add"), { key: "Enter" })],
    ["an entry's own", () => fireEvent.contextMenu(entry("Orchard"))],
  ])("has the nub: %s", async (_, open) => {
    render(rail({ actionsFor: () => items, plusItems: items }));
    open();
    await pass(0);
    expect(screen.getByRole("menu").querySelector("[data-popup-arrow]")).not.toBeNull();
  });

  const popperX = () => {
    const wrapper = document.querySelector<HTMLElement>("[data-radix-popper-content-wrapper]");
    const match = /translate3d\(([^,]+)px,|translate\(([^,]+)px,/.exec(wrapper?.style.transform ?? "");
    return match ? Number.parseFloat(match[1] ?? match[2] ?? "NaN") : Number.NaN;
  };

  const mockPopperLayout = (entryRect: { left: number; right: number; width: number; height?: number }) => {
    const h = entryRect.height ?? 44;
    const spies = [
      vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1600),
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(1000),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this === document.documentElement) {
          return { x: 0, y: 0, left: 0, top: 0, right: 1600, bottom: 1000, width: 1600, height: 1000, toJSON: () => ({}) } as DOMRect;
        }
        if (this.closest("nav[data-app-rail]")) {
          return { x: entryRect.left, y: 100, left: entryRect.left, top: 100, right: entryRect.right, bottom: 100 + h, width: entryRect.width, height: h, toJSON: () => ({}) } as DOMRect;
        }
        return { x: 0, y: 0, left: 0, top: 0, right: 200, bottom: 160, width: 200, height: 160, toJSON: () => ({}) } as DOMRect;
      }),
    ];
    return () => spies.forEach((spy) => spy.mockRestore());
  };

  it.each([
    ["the plus's", () => fireEvent.keyDown(entry("Add"), { key: "Enter" })],
    ["an entry's own", () => fireEvent.contextMenu(entry("Orchard"))],
  ])("clears the desktop rail edge by RAIL_MENU_OFFSET_PX: %s", async (_, open) => {
    const restore = mockPopperLayout({ left: 10, right: 54, width: 44, height: 44 });
    try {
      render(rail({ actionsFor: () => items, plusItems: items }));
      open();
      await pass(1);
      expect(popperX()).toBe(54 + RAIL_MENU_OFFSET_PX);
    } finally {
      restore();
    }
  });

  it("keeps drawer menus flush with their entries rather than adding the desktop offset", async () => {
    const restore = mockPopperLayout({ left: 2, right: 66, width: 64, height: 64 });
    try {
      render(rail({ presentation: "drawer", actionsFor: () => items, plusItems: items }));
      fireEvent.keyDown(entry("Add"), { key: "Enter" });
      await pass(1);
      expect(popperX()).toBe(66);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
      await pass(1);
      fireEvent.contextMenu(entry("Orchard"));
      await pass(1);
      expect(popperX()).toBe(66);
    } finally {
      restore();
    }
  });
});

describe("the top zone scroller and the three room cases", () => {
  const scroller = () => document.querySelector<HTMLElement>("[data-app-rail-scroller]")!;
  const fade = (edge: string) => document.querySelector(`[data-app-rail-fade="${edge}"]`);

  it("fades only the edge that has more beyond it", () => {
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200),
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(500),
    ];
    try {
      render(rail({ groups: groups({ projects: null }) }));
      expect(fade("above")).toHaveClass("opacity-0");
      expect(fade("below")).toHaveClass("opacity-100");
      scroller().scrollTop = 300;
      fireEvent.scroll(scroller());
      expect(fade("above")).toHaveClass("opacity-100");
      expect(fade("below")).toHaveClass("opacity-0");
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  function mountIn(room: number, topHeight: number, bottomHeight: number) {
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(room),
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("data-app-rail-zone") === "bottom") return bottomHeight;
        return topHeight;
      }),
    ];
    try {
      render(
        rail({
          project: appRailProjectEntry({ projects: { current: HARBOUR, pinned: [HARBOUR] }, unreadChats: null }),
          plusItems: [{ key: "new-page", label: "New page" }],
          card: <button type="button">Robin</button>,
        }),
      );
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    const scrollers = document.querySelectorAll("[data-app-rail-scroller]");
    expect(scrollers).toHaveLength(1);
    return { holds: (name: string | RegExp) => scrollers[0].contains(entry(name)) };
  }

  it.each([
    // Case 1: plenty of room — top zone fits, bottom zone and card stay outside scroller.
    ["plenty of room", 900, 200, 152, { Inbox: true, Orchard: true, Add: true, Dashboard: false, Settings: false, Trash: false, Robin: false }],
    // Case 2: top zone overflows — top zone scrolls under a whole bottom zone.
    ["top overflows", 400, 500, 152, { Inbox: true, Orchard: true, Add: true, Dashboard: false, Settings: false, Trash: false, Robin: false }],
    // Case 3: window too low — everything between project entry and his picture scrolls; his picture stays at the foot.
    ["too low", 220, 500, 152, { Inbox: true, Orchard: true, Add: true, Dashboard: true, Settings: true, Trash: true, Robin: false }],
  ])("handles %s (%ipx room)", (_, room, topHeight, bottomHeight, scrolling) => {
    const { holds } = mountIn(room, topHeight, bottomHeight);
    expect(
      Object.fromEntries(Object.keys(scrolling).map((name) => [name, holds(new RegExp(`^${name}(?:,|$)`))])),
    ).toEqual(scrolling);
    // Project entry at the top never scrolls.
    expect(document.querySelector("[data-app-rail-scroller]")!.contains(document.querySelector("[data-app-rail-project]")!)).toBe(false);
  });
});

describe("in the phone's drawer", () => {
  it("hands a press on Dashboard on, and opens no small menu", async () => {
    render(rail({ presentation: "drawer" }));
    press(entry("Dashboard"), "touch");
    await pass(PEEK_OPEN_MS * 2);
    expect(pressed()).toEqual(["Dashboard"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("uses the same white chosen tile (no darker box) in the phone drawer", () => {
    render(rail({ presentation: "drawer", activePanel: "settings", settingsOpen: true }));
    const filled = [...document.querySelectorAll("nav [data-app-rail-entry] [data-sidebar-touch-target][data-app-rail-chosen]")].map(
      (el) => el.getAttribute("aria-label"),
    );
    expect(filled).toEqual(["Settings"]);
    expect(entry("Settings")).not.toHaveClass("bg-sidebar-primary");
    expect(entry("Settings")).toHaveClass("[--entry-tile:var(--rail-tile-chosen)]");
    expect(entry(/^Chats/)).not.toHaveClass("bg-sidebar-primary");
  });

  it("gives the plus menu 36px rows in the phone drawer and keeps 32px rows on a computer", async () => {
    const plusItems: RowAction[] = [
      { key: "add-project", label: "Add a project", submenu: () => <div>picker</div> },
      { key: "new-page", label: "New page" },
    ];
    const view = render(rail({ presentation: "drawer", plusItems }));
    fireEvent.keyDown(entry("Add"), { key: "Enter" });
    await pass(0);
    for (const row of within(screen.getByRole("menu")).getAllByRole("menuitem")) {
      expect(row).toHaveClass(DRAWER_ROW);
      expect(row).not.toHaveClass("min-h-8");
    }
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await pass(0);

    view.rerender(rail({ presentation: "desktop", plusItems }));
    fireEvent.keyDown(entry("Add"), { key: "Enter" });
    await pass(0);
    for (const row of within(screen.getByRole("menu")).getAllByRole("menuitem")) {
      expect(row).toHaveClass("min-h-8");
      expect(row).not.toHaveClass(DRAWER_ROW);
    }
  });
});

describe("the logo and fixed project entry on the desktop and phone drawer rail", () => {
  const KILN = project("p-kiln", "Kiln");
  const projectEntry = appRailProjectEntry({
    projects: { current: KILN, pinned: [HARBOUR] },
    unreadChats: { all: 5, byProject: { "p-kiln": 2, "p-harbour": 1 } },
  });
  const allEntry = appRailProjectEntry({
    projects: { current: null, pinned: [HARBOUR] },
    unreadChats: { all: 5, byProject: { "p-harbour": 1 } },
  });

  it("renders the logo first above the fixed project entry on both desktop and phone drawer (with the project name in the drawer)", () => {
    const { unmount } = render(
      rail({
        logo: <div data-testid="rail-logo" />,
        project: projectEntry,
        onProjectPress: vi.fn(),
      }),
    );
    const logo = screen.getByTestId("rail-logo");
    const projectBtn = entry(/^Kiln/);
    expect(logo.compareDocumentPosition(projectBtn)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(projectBtn).toHaveAttribute("aria-haspopup", "dialog");
    expect(projectBtn).toHaveAttribute("aria-expanded", "false");
    expect(projectBtn.textContent).toContain("2");
    unmount();

    render(
      rail({
        presentation: "drawer",
        logo: <div data-testid="rail-logo" />,
        project: projectEntry,
        onProjectPress: vi.fn(),
      }),
    );
    const drawerLogo = screen.getByTestId("rail-logo");
    const drawerProject = entry(/^Kiln/);
    expect(drawerLogo.compareDocumentPosition(drawerProject)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(drawerProject.querySelector("[data-app-rail-name]")).toHaveTextContent(/^Kiln$/);
    expect(drawerProject).toHaveAttribute("aria-haspopup", "dialog");
  });

  it("calls onProjectPress on click, suppresses hover tooltip while open, and renders All projects in ordinary tone", () => {
    const onProjectPress = vi.fn();
    const view = render(rail({ project: allEntry, onProjectPress }));
    const btn = entry(/^All projects/);
    expect(btn.querySelector("svg")).not.toHaveClass("text-destructive");
    expect(btn.textContent).toContain("5");
    press(btn);
    expect(onProjectPress).toHaveBeenCalledOnce();
    expect(onPress).not.toHaveBeenCalled();

    view.rerender(rail({ project: allEntry, projectOpen: true, activePanel: "projects", onProjectPress }));
    expect(entry(/^All projects/)).toHaveAttribute("aria-expanded", "true");
    expect(entry(/^All projects/)).toHaveAttribute("data-app-rail-chosen");
    fireEvent.mouseEnter(entry(/^All projects/));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("dragging an entry within and across the two zones", () => {
  const onMove = vi.fn();
  const place = (name: string | RegExp) => entry(name).closest("li")!;
  const shift = (name: string | RegExp) => Number(/translateY\((-?\d+)px\)/.exec(place(name).style.transform)?.[1] ?? 0);
  const move = (el: Element, clientY: number, pointerType = "mouse") =>
    fireEvent.pointerMove(el, { pointerType, buttons: 1, clientY });

  const rect = (top: number, height: number): DOMRect =>
    ({ x: 0, y: top, left: 0, right: RAIL_STRIP_PX.desktop, top, bottom: top + height, width: RAIL_STRIP_PX.desktop, height, toJSON: () => ({}) }) as DOMRect;

  /** Lays out a 900px desktop ribbon: head 0..118, top list starting at 118, empty room, bottom list anchored above Settings + card. */
  function layOutTwoZones(opts: { topCount: number; bottomCount: number; hasPlus?: boolean; bottomStart?: number; topScrollBottom?: number }) {
    const S = RAIL_STEP_PX.desktop;
    const E = RAIL_ENTRY_PX.desktop;
    const G = S - E;
    const topStart = 118;
    const topItems = opts.topCount + (opts.hasPlus ? 1 : 0);
    const topListHeight = topItems > 0 ? topItems * S - G : 0;
    const bottomStart = opts.bottomStart ?? 680;
    const bottomHeight = (opts.bottomCount + 1) * S - G;
    const topScrollBottom = opts.topScrollBottom ?? bottomStart - G;

    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.hasAttribute("data-app-rail")) return rect(0, 900);
      if (this.getAttribute("data-app-rail-zone") === "top") return rect(topStart, topListHeight);
      if (this.getAttribute("data-app-rail-zone") === "bottom") return rect(bottomStart, bottomHeight);
      if (this.hasAttribute("data-app-rail-scroller")) return rect(topStart, topScrollBottom - topStart);
      if (this.hasAttribute("data-app-rail-entry")) {
        const list = this.parentElement;
        const idx = list ? [...list.children].indexOf(this) : 0;
        const base = list?.getAttribute("data-app-rail-zone") === "bottom" ? bottomStart : topStart;
        return rect(base + idx * S, E);
      }
      return rect(topStart, 900 - topStart - 52);
    });
    return { spy, topStart, topEnd: Math.min(topStart + topListHeight, topScrollBottom), bottomStart };
  }

  beforeEach(() => onMove.mockClear());

  it("makes room at once, draws an unclipped overlay above both zones, saves the change, and swallows the post-drop click", async () => {
    render(rail({ onMove, plusItems: [{ key: "new-page", label: "New page" }] }));
    const orchard = place("Orchard");
    fireEvent.pointerDown(entry("Orchard"), { button: 0, buttons: 1, clientY: 400 });
    move(orchard, 400 - RAIL_STEP_PX.desktop);
    expect(orchard).toHaveAttribute("data-lifted");
    expect(orchard).toHaveClass("opacity-0");
    // Unclipped lifted overlay stands directly under <nav>, outside any [data-app-rail-scroller].
    const overlay = document.querySelector<HTMLElement>("[data-app-rail-drag-overlay]")!;
    expect(overlay).not.toBeNull();
    expect(overlay.parentElement).toBe(screen.getByRole("navigation", { name: "Main" }));
    expect(document.querySelector("[data-app-rail-scroller]")!.contains(overlay)).toBe(false);
    expect([shift(/^Harbour/), shift(/^Chats/)]).toEqual([RAIL_STEP_PX.desktop, 0]);
    fireEvent.pointerUp(orchard, { button: 0 });
    fireEvent.click(entry("Orchard"), { button: 0 });
    expect(onMove.mock.calls).toEqual([
      [{ op: "move", entry: { kind: "project", ref: "p-orchard" }, zone: "top", before: { kind: "project", ref: "p-harbour" } }],
    ]);
    expect(onPress).not.toHaveBeenCalled();
    expect(orchard).not.toHaveAttribute("data-lifted");
    expect(document.querySelector("[data-app-rail-drag-overlay]")).toBeNull();
    await pass(1);
    press(entry("Orchard"));
    expect(pressed()).toEqual(["Orchard"]);
  });

  it("stays a press while the mouse hardly moves", () => {
    render(rail({ onMove }));
    fireEvent.pointerDown(entry("Orchard"), { button: 0, buttons: 1, clientY: 400 });
    move(place("Orchard"), 403);
    fireEvent.pointerUp(place("Orchard"), { button: 0 });
    fireEvent.click(entry("Orchard"), { button: 0 });
    expect(pressed()).toEqual(["Orchard"]);
    expect(onMove).not.toHaveBeenCalled();
  });

  it("is given up with Escape", () => {
    render(rail({ onMove }));
    fireEvent.pointerDown(entry("Orchard"), { button: 0, buttons: 1, clientY: 400 });
    move(place("Orchard"), 300);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(place("Orchard")).not.toHaveAttribute("data-lifted");
    expect(document.querySelector("[data-app-rail-drag-overlay]")).toBeNull();
    fireEvent.pointerUp(place("Orchard"), { button: 0 });
    fireEvent.click(entry("Orchard"), { button: 0 });
    expect(onMove).not.toHaveBeenCalled();
    expect(onPress).not.toHaveBeenCalled();
  });

  it.each([
    ["a finger", "Orchard", "touch"],
    ["Trash", /^Trash/, "mouse"],
    ["Settings", "Settings", "mouse"],
  ])("does nothing with %s", (_, name, pointerType) => {
    render(rail({ onMove }));
    fireEvent.pointerDown(entry(name), { pointerType, button: 0, buttons: 1, clientY: 400 });
    move(place(name), 300, pointerType);
    expect(document.querySelector("[data-lifted]")).toBeNull();
    expect(document.querySelector("[data-app-rail-drag-overlay]")).toBeNull();
    fireEvent.pointerUp(place(name), { pointerType, button: 0 });
    expect(onMove).not.toHaveBeenCalled();
  });

  it("drops at every place of both zones, in the empty room's two halves, and with Trash present or absent — drawn, sent and saved agree", () => {
    const S = RAIL_STEP_PX.desktop;
    const E = RAIL_ENTRY_PX.desktop;
    for (const trashCount of [0, 1]) {
      const baseBuilt = groups({ trashCount });
      const arranged = orderAppRail(baseBuilt, [
        { kind: "builtin", ref: "inbox", zone: "top" },
        { kind: "builtin", ref: "chats", zone: "top" },
        { kind: "project", ref: "p-harbour", zone: "top" },
        { kind: "builtin", ref: "dashboard", zone: "bottom" },
        { kind: "project", ref: "p-orchard", zone: "bottom" },
      ]);
      // Top: [Inbox (118..162), Chats (172..216), Harbour (226..270), Plus (280..324)] -> topEnd = 324.
      // Empty room: 324..680 -> midpoint = 502.
      // Bottom: [Dashboard (680..724), Orchard (734..778)], Settings (788..832).
      const geom: RailDragGeometry = { topStart: 118, topEnd: 324, bottomStart: 680, startY: 140 };
      const inbox = arranged.top[0]!;
      const dashboard = arranged.bottom[0]!;

      const cases: Array<{
        label: string;
        dragged: typeof inbox;
        startY: number;
        pointerY: number;
        expectedChange: AppRailChange | null;
        expectedTop: string[];
        expectedBottom: string[];
        expectedShifts: Record<string, number>;
        expectedPlusShift: number;
        expectedBottomGrowing: boolean;
      }> = [
        {
          label: "top[0] -> upper half of empty room (end of top)",
          dragged: inbox,
          startY: 140,
          pointerY: 450,
          expectedChange: { op: "move", entry: { kind: "builtin", ref: "inbox" }, zone: "top" },
          expectedTop: ["Chats", "Harbour Works", "Inbox"],
          expectedBottom: ["Dashboard", "Orchard"],
          expectedShifts: { "builtin:chats": -S, "project:p-harbour": -S, "builtin:dashboard": 0, "project:p-orchard": 0 },
          expectedPlusShift: 0,
          expectedBottomGrowing: false,
        },
        {
          label: "top[0] -> lower half of empty room (first place of bottom)",
          dragged: inbox,
          startY: 140,
          pointerY: 550,
          expectedChange: { op: "move", entry: { kind: "builtin", ref: "inbox" }, zone: "bottom" },
          expectedTop: ["Chats", "Harbour Works"],
          expectedBottom: ["Inbox", "Dashboard", "Orchard"],
          expectedShifts: { "builtin:chats": -S, "project:p-harbour": -S, "builtin:dashboard": 0, "project:p-orchard": 0 },
          expectedPlusShift: -S,
          expectedBottomGrowing: true,
        },
        {
          label: "top[0] -> between Dashboard and Orchard in bottom (pushes Dashboard up, Orchard stays on Settings)",
          dragged: inbox,
          startY: 140,
          pointerY: 680 + E / 2 + 10,
          expectedChange: { op: "move", entry: { kind: "builtin", ref: "inbox" }, zone: "bottom", before: { kind: "project", ref: "p-orchard" } },
          expectedTop: ["Chats", "Harbour Works"],
          expectedBottom: ["Dashboard", "Inbox", "Orchard"],
          expectedShifts: { "builtin:chats": -S, "project:p-harbour": -S, "builtin:dashboard": -S, "project:p-orchard": 0 },
          expectedPlusShift: -S,
          expectedBottomGrowing: true,
        },
        {
          label: "top[0] -> last place of bottom above Settings (pushes both Dashboard and Orchard up)",
          dragged: inbox,
          startY: 140,
          pointerY: 734 + E / 2 + 10,
          expectedChange: { op: "move", entry: { kind: "builtin", ref: "inbox" }, zone: "bottom", before: SETTINGS_ENTRY_ID },
          expectedTop: ["Chats", "Harbour Works"],
          expectedBottom: ["Dashboard", "Orchard", "Inbox"],
          expectedShifts: { "builtin:chats": -S, "project:p-harbour": -S, "builtin:dashboard": -S, "project:p-orchard": -S },
          expectedPlusShift: -S,
          expectedBottomGrowing: true,
        },
        {
          label: "bottom[0] -> top[0] (pushes top down, plus down, Orchard stays on Settings)",
          dragged: dashboard,
          startY: 702,
          pointerY: 118 + 5,
          expectedChange: { op: "move", entry: { kind: "builtin", ref: "dashboard" }, zone: "top", before: { kind: "builtin", ref: "inbox" } },
          expectedTop: ["Dashboard", "Inbox", "Chats", "Harbour Works"],
          expectedBottom: ["Orchard"],
          expectedShifts: { "builtin:inbox": S, "builtin:chats": S, "project:p-harbour": S, "project:p-orchard": 0 },
          expectedPlusShift: S,
          expectedBottomGrowing: false,
        },
        {
          label: "bottom[0] -> upper half of empty room (end of top, plus shifts down)",
          dragged: dashboard,
          startY: 702,
          pointerY: 450,
          expectedChange: { op: "move", entry: { kind: "builtin", ref: "dashboard" }, zone: "top" },
          expectedTop: ["Inbox", "Chats", "Harbour Works", "Dashboard"],
          expectedBottom: ["Orchard"],
          expectedShifts: { "builtin:inbox": 0, "builtin:chats": 0, "project:p-harbour": 0, "project:p-orchard": 0 },
          expectedPlusShift: S,
          expectedBottomGrowing: false,
        },
        {
          label: "bottom[0] -> bottom[1] (above Settings)",
          dragged: dashboard,
          startY: 702,
          pointerY: 702 + S,
          expectedChange: { op: "move", entry: { kind: "builtin", ref: "dashboard" }, zone: "bottom", before: SETTINGS_ENTRY_ID },
          expectedTop: ["Inbox", "Chats", "Harbour Works"],
          expectedBottom: ["Orchard", "Dashboard"],
          expectedShifts: { "builtin:inbox": 0, "builtin:chats": 0, "project:p-harbour": 0, "project:p-orchard": -S },
          expectedPlusShift: 0,
          expectedBottomGrowing: false,
        },
      ];

      for (const tc of cases) {
        const preview = railDragPreview(arranged, tc.dragged, tc.pointerY, { ...geom, startY: tc.startY }, "desktop");
        expect(preview.change, `${tc.label} (trash=${trashCount})`).toEqual(tc.expectedChange);
        expect(preview.plusShift, `${tc.label} plusShift`).toBe(tc.expectedPlusShift);
        expect(preview.bottomGrowing, `${tc.label} bottomGrowing`).toBe(tc.expectedBottomGrowing);
        for (const [k, v] of Object.entries(tc.expectedShifts)) {
          expect(preview.shifts.get(k), `${tc.label} shift ${k}`).toBe(v);
        }
        const drawn = tc.expectedChange ? withMove(arranged, tc.expectedChange) : arranged;
        expect(drawn.top.map((e) => e.name), tc.label).toEqual(tc.expectedTop);
        expect(drawn.bottom.filter(canMoveEntry).map((e) => e.name), tc.label).toEqual(tc.expectedBottom);
        const savedAfter: SavedRailEntry[] = [
          ...drawn.top.filter(canMoveEntry).map((e) => ({ kind: e.kind, ref: e.ref, zone: "top" as const })),
          ...drawn.bottom.filter(canMoveEntry).map((e) => ({ kind: e.kind, ref: e.ref, zone: "bottom" as const })),
        ];
        expect(orderAppRail(baseBuilt, savedAfter), `${tc.label} after save`).toEqual(drawn);
      }
    }
  });

  it("drops into an empty bottom zone (only Settings present) from the lower half of the empty room and clamps the overlay above Settings", () => {
    const emptyBottom = orderAppRail(groups({ trashCount: 0 }), [
      { kind: "builtin", ref: "inbox", zone: "top" },
      { kind: "builtin", ref: "chats", zone: "top" },
      { kind: "builtin", ref: "dashboard", zone: "bottom", hidden: true },
    ]);
    const layout = layOutTwoZones({ topCount: 2, bottomCount: 0, hasPlus: true, bottomStart: 788 });
    try {
      render(rail({ groups: emptyBottom, onMove, plusItems: [{ key: "new-page", label: "New page" }] }));
      const inboxItem = place(/^Inbox/);
      fireEvent.pointerDown(entry(/^Inbox/), { button: 0, buttons: 1, clientY: 140 });
      // Lower half of empty room (topEnd=270, bottomStart=788 -> midpoint=529).
      move(inboxItem, 600);
      const plusSlot = document.querySelector<HTMLElement>("[data-app-rail-plus-slot]")!;
      expect(plusSlot.style.transform).toBe(`translateY(-${RAIL_STEP_PX.desktop}px)`);
      // Dragging further down over Settings clamps the lifted overlay above Settings (788 - 54 = 734).
      move(inboxItem, 850);
      expect(document.querySelector<HTMLElement>("[data-app-rail-drag-overlay]")!.style.top).toBe(`${788 - RAIL_STEP_PX.desktop}px`);
      fireEvent.pointerUp(inboxItem, { button: 0 });
      expect(onMove.mock.calls).toEqual([[{ op: "move", entry: { kind: "builtin", ref: "inbox" }, zone: "bottom" }]]);
    } finally {
      layout.spy.mockRestore();
    }
  });

  it("does not scroll the top zone away while dragging straight through its lower edge toward the bottom zone", () => {
    const layout = layOutTwoZones({ topCount: 5, bottomCount: 1, hasPlus: true, bottomStart: 680, topScrollBottom: 300 });
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(182),
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(500),
    ];
    try {
      render(rail({ onMove, plusItems: [{ key: "new-page", label: "New page" }] }));
      const scroller = document.querySelector<HTMLElement>("[data-app-rail-scroller]")!;
      scroller.scrollTop = 0;
      const inboxItem = place(/^Inbox/);
      fireEvent.pointerDown(entry(/^Inbox/), { button: 0, buttons: 1, clientY: 140 });
      // Pass through the lower edge (280 is within 40px of 300) and into the bottom zone (700) within 80ms.
      move(inboxItem, 280);
      act(() => { vi.advanceTimersByTime(50); });
      move(inboxItem, 700);
      act(() => { vi.advanceTimersByTime(300); });
      expect(scroller.scrollTop).toBe(0);
      fireEvent.pointerUp(inboxItem, { button: 0 });
    } finally {
      spies.forEach((s) => s.mockRestore());
      layout.spy.mockRestore();
    }
  });

  it("clips the lowest step of the top zone's box while the bottom zone grows upward during a drag", () => {
    const layout = layOutTwoZones({ topCount: 5, bottomCount: 1, hasPlus: true, bottomStart: 680, topScrollBottom: 670 });
    try {
      render(rail({ onMove, plusItems: [{ key: "new-page", label: "New page" }] }));
      const topBox = document.querySelector<HTMLElement>("[data-app-rail-scroller]")!.parentElement!;
      const inboxItem = place(/^Inbox/);
      expect(topBox.style.clipPath).toBe("");

      fireEvent.pointerDown(entry(/^Inbox/), { button: 0, buttons: 1, clientY: 140 });
      move(inboxItem, 200);
      expect(topBox.style.clipPath).toBe("");

      // Drag into bottom zone: bottom grows by one step, clipping the lowest step of the top zone's box.
      move(inboxItem, 710);
      expect(topBox.style.clipPath).toMatch(new RegExp(`inset\\(0(?:px)? 0(?:px)? ${RAIL_STEP_PX.desktop}px 0(?:px)?\\)`));

      // Moving back into top clears the clip.
      move(inboxItem, 200);
      expect(topBox.style.clipPath).toBe("");

      // Moving into bottom again and releasing clears the clip.
      move(inboxItem, 710);
      expect(topBox.style.clipPath).toMatch(new RegExp(`inset\\(0(?:px)? 0(?:px)? ${RAIL_STEP_PX.desktop}px 0(?:px)?\\)`));
      fireEvent.pointerUp(inboxItem, { button: 0 });
      expect(topBox.style.clipPath).toBe("");
    } finally {
      layout.spy.mockRestore();
    }
  });

  it("ends an active drag if onMove disappears (connection drop)", () => {
    const view = render(rail({ onMove }));
    const orchard = place("Orchard");
    fireEvent.pointerDown(entry("Orchard"), { button: 0, buttons: 1, clientY: 400 });
    move(orchard, 400 - RAIL_STEP_PX.desktop);
    expect(orchard).toHaveAttribute("data-lifted");
    expect(document.querySelector("[data-app-rail-drag-overlay]")).not.toBeNull();
    expect(shift(/^Harbour/)).toBe(RAIL_STEP_PX.desktop);

    view.rerender(rail({ onMove: undefined }));
    expect(place("Orchard")).not.toHaveAttribute("data-lifted");
    expect(place("Orchard")).not.toHaveClass("opacity-0");
    expect(document.querySelector("[data-app-rail-drag-overlay]")).toBeNull();
    expect(shift(/^Harbour/)).toBe(0);

    // Reconnecting and releasing does not commit the cancelled drag.
    view.rerender(rail({ onMove }));
    fireEvent.pointerUp(place("Orchard"), { button: 0 });
    expect(onMove).not.toHaveBeenCalled();
  });

  it("ends an active drag if the lifted entry is removed from the rail", () => {
    const initial = groups({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] } });
    const view = render(rail({ groups: initial, onMove }));
    const orchard = place("Orchard");
    fireEvent.pointerDown(entry("Orchard"), { button: 0, buttons: 1, clientY: 400 });
    move(orchard, 400 - RAIL_STEP_PX.desktop);
    expect(document.querySelector("[data-app-rail-drag-overlay]")).not.toBeNull();

    view.rerender(rail({ groups: groups({ projects: { current: HARBOUR, pinned: [HARBOUR] } }), onMove }));
    expect(document.querySelector("[data-lifted]")).toBeNull();
    expect(document.querySelector("[data-app-rail-drag-overlay]")).toBeNull();
    expect(shift(/^Harbour/)).toBe(0);
    expect(onMove).not.toHaveBeenCalled();
  });

  it("ends an active drag if the lifted entry is moved to the other zone", () => {
    const initial = groups({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] } });
    const view = render(rail({ groups: initial, onMove }));
    const orchard = place("Orchard");
    fireEvent.pointerDown(entry("Orchard"), { button: 0, buttons: 1, clientY: 400 });
    move(orchard, 400 - RAIL_STEP_PX.desktop);
    expect(orchard).toHaveAttribute("data-lifted");
    expect(document.querySelector("[data-app-rail-drag-overlay]")).not.toBeNull();

    const movedToBottom = orderAppRail(initial, [
      { kind: "builtin", ref: "inbox", zone: "top" },
      { kind: "builtin", ref: "chats", zone: "top" },
      { kind: "project", ref: "p-harbour", zone: "top" },
      { kind: "page", ref: "tides", zone: "top" },
      { kind: "project", ref: "p-orchard", zone: "bottom" },
      { kind: "builtin", ref: "dashboard", zone: "bottom" },
    ]);
    view.rerender(rail({ groups: movedToBottom, onMove }));
    expect(document.querySelector('[data-app-rail-zone="bottom"]')!.contains(place("Orchard"))).toBe(true);
    expect(place("Orchard")).not.toHaveAttribute("data-lifted");
    expect(place("Orchard")).not.toHaveClass("opacity-0");
    expect(document.querySelector("[data-app-rail-drag-overlay]")).toBeNull();
    expect(shift(/^Harbour/)).toBe(0);
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe("every entry's place", () => {
  const everyKind = (presentation: AppRailProps["presentation"]) => {
    const built = groups({ projects: { current: ORCHARD, pinned: [HARBOUR, ORCHARD, project("p-long", "The Winter Night Market")] } });
    return rail({
      presentation,
      groups: built,
      plusItems: [{ key: "new-page", label: "New page" }],
      card: <AppRailTile presentation={presentation} entry={{ name: "Robin", current: false, here: false, look: { kind: "face", face: <span>R</span> } }} />,
    });
  };
  const styles = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].map((el) => el.getAttribute("style"));

  it.each(["desktop", "drawer"] as const)("is equally tall, chosen or not, whatever its picture, name and count: %s", (presentation) => {
    render(everyKind(presentation));
    const expected = 11;
    const tiles = styles("nav [data-sidebar-touch-target]");
    expect(tiles).toHaveLength(expected);
    expect(new Set(tiles).size).toBe(1);
    expect(tiles[0]).toBe(`height: ${RAIL_ENTRY_PX[presentation]}px;`);
    const pictures = styles("nav [data-app-rail-picture]");
    expect(pictures).toHaveLength(expected);
    expect(new Set(pictures).size).toBe(1);
    expect(pictures[0]).toMatch(/height: 36px;/);
    // Two zones: top and bottom lists use the same gap, and the plus sits in the top list.
    const lists = [...document.querySelectorAll("nav ul")];
    expect(lists).toHaveLength(2);
    for (const list of lists) expect(list).toHaveClass("flex", "flex-col", RAIL_GAP[presentation]);
  });

  it("keeps its name to one line in the drawer, and says the whole of a cut one on resting", () => {
    const widths = { scrollWidth: 90, clientWidth: 64 };
    const spies = Object.entries(widths).map(([key, value]) =>
      vi.spyOn(Element.prototype, key as keyof typeof widths, "get").mockImplementation(function (this: Element) {
        return this.textContent === "Harbour Works" ? value : 64;
      }));
    try {
      render(rail({ presentation: "drawer" }));
      expect(entry(/^Harbour/).querySelector("[data-app-rail-name]")).toHaveClass("truncate");
      fireEvent.pointerEnter(entry(/^Harbour/));
      fireEvent.pointerEnter(entry("Orchard"));
      expect(entry(/^Harbour/)).toHaveAttribute("title", "Harbour Works");
      expect(entry("Orchard")).not.toHaveAttribute("title");
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});

describe("only one entry is lit at a time", () => {
  const pinnedChat = {
    sessionKey: "agent:marlow:aa:fair-1",
    title: "Summer fair plans",
    picture: { kind: "letters" as const },
    unread: 2,
    needsYou: false,
  };
  const litNames = () =>
    [...document.querySelectorAll("nav [data-app-rail-entry] [data-sidebar-touch-target][data-app-rail-chosen]")].map(
      (el) => el.querySelector("[data-app-rail-name]")?.textContent?.trim() ?? el.getAttribute("aria-label")?.split(",")[0]?.trim(),
    );

  it("lights exactly one entry across every kind of route on desktop, both under All projects and in a project", () => {
    const cases: Array<{ pathname: string; underAll: string; inHarbour: string }> = [
      { pathname: "/", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/chat", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/chat/wren", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/new-chat", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/chat/agent/researcher/aa/cap-2", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/chat/agent/marlow/aa/fair-1", underAll: "Summer fair plans", inHarbour: "Summer fair plans" },
      { pathname: "/dashboard", underAll: "Dashboard", inHarbour: "Dashboard" },
      { pathname: "/manage/flows", underAll: "All projects", inHarbour: "Harbour Works" },
      { pathname: "/jobs", underAll: "All projects", inHarbour: "Harbour Works" },
      { pathname: "/jobs/job-1", underAll: "All projects", inHarbour: "Harbour Works" },
      { pathname: "/cron", underAll: "All projects", inHarbour: "Harbour Works" },
      { pathname: "/agents", underAll: "All projects", inHarbour: "Harbour Works" },
      { pathname: "/manage/teams", underAll: "All projects", inHarbour: "Harbour Works" },
      { pathname: "/apps", underAll: "All projects", inHarbour: "Harbour Works" },
      { pathname: "/inbox", underAll: "Inbox", inHarbour: "Inbox" },
      { pathname: "/inbox/entry-1", underAll: "Inbox", inHarbour: "Inbox" },
      { pathname: "/trash", underAll: "Trash", inHarbour: "Trash" },
      { pathname: "/pages/tides", underAll: "Tide Tables", inHarbour: "Tide Tables" },
    ];

    const allProjectEntry = appRailProjectEntry({ projects: { current: null, pinned: [HARBOUR, ORCHARD] }, unreadChats: null });
    const harbourProjectEntry = appRailProjectEntry({ projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] }, unreadChats: null });

    for (const { pathname, underAll, inHarbour } of cases) {
      const view = render(
        rail({
          project: allProjectEntry,
          groups: groups({
            pathname,
            chats: [pinnedChat],
            projects: { current: null, pinned: [HARBOUR, ORCHARD] },
          }),
        }),
      );
      expect(litNames(), `${pathname} under All projects`).toEqual([underAll]);

      view.rerender(
        rail({
          project: harbourProjectEntry,
          groups: groups({
            pathname,
            chats: [pinnedChat],
            projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
          }),
        }),
      );
      expect(litNames(), `${pathname} in Harbour`).toEqual([inHarbour]);
      view.unmount();
    }
  });

  it("lights Dashboard on /dashboard when projects are switched off", () => {
    render(rail({ groups: groups({ pathname: "/dashboard", projects: null }) }));
    expect(litNames()).toEqual(["Dashboard"]);
  });

  it("lights only the fixed project entry while the Projects panel is open, and returns to the route when it closes", () => {
    const projectEntry = appRailProjectEntry({
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
      unreadChats: null,
    });
    const chatGroups = groups({
      pathname: "/chat/agent/marlow/aa/fair-1",
      chats: [pinnedChat],
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    });
    const view = render(
      rail({
        groups: chatGroups,
        project: projectEntry,
        projectOpen: true,
        activePanel: "projects",
      }),
    );
    expect(litNames()).toEqual(["Harbour Works"]);
    expect(entry("Harbour Works")).toHaveAttribute("aria-haspopup", "dialog");
    expect(entry("Harbour Works")).toHaveAttribute("aria-expanded", "true");

    view.rerender(
      rail({
        groups: chatGroups,
        project: projectEntry,
        projectOpen: false,
        activePanel: null,
      }),
    );
    expect(litNames()).toEqual(["Summer fair plans"]);
  });

  it("keeps a single lit entry in the phone drawer across routes and open panels", () => {
    const chatGroups = groups({
      pathname: "/chat/agent/marlow/aa/fair-1",
      chats: [pinnedChat],
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    });
    const projectEntry = appRailProjectEntry({
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
      unreadChats: null,
    });
    const view = render(rail({ presentation: "drawer", groups: chatGroups, project: projectEntry }));
    expect(litNames()).toEqual(["Summer fair plans"]);

    view.rerender(rail({ presentation: "drawer", groups: chatGroups, project: projectEntry, activePanel: "settings", settingsOpen: true }));
    expect(litNames()).toEqual(["Settings"]);

    view.rerender(rail({ presentation: "drawer", groups: chatGroups, project: projectEntry, activePanel: "projects", projectOpen: true }));
    expect(litNames()).toEqual(["Harbour Works"]);
  });
});

describe("AppRailTile", () => {
  it("gives both desktop and phone drawer icons the same lighter rail tiles, bordered chosen tile, and ribbon-toned count rims", () => {
    const view = render(rail());
    expect(entry(/^Chats/).querySelector("[data-entry-picture]")).toHaveClass("bg-[hsl(var(--entry-tile,var(--tile-chip)))]");
    expect(entry(/^Chats/)).toHaveClass("[--entry-tile:var(--rail-tile-chosen)]");
    expect(entry(/^Chats/)).not.toHaveClass("bg-sidebar-primary");
    expect(entry(/^Inbox/)).toHaveClass("[--entry-tile:var(--rail-tile)]", "hover:[--entry-tile:var(--rail-tile-hover)]");
    const chatsCount = entry(/^Chats/).querySelector("[data-app-rail-count]");
    expect(chatsCount).toHaveClass("shadow-[0_0_0_2px_hsl(var(--sidebar-background))]");

    view.rerender(rail({ presentation: "drawer" }));
    expect(entry(/^Chats/)).toHaveClass("[--entry-tile:var(--rail-tile-chosen)]");
    expect(entry(/^Chats/)).not.toHaveClass("bg-sidebar-primary");
    expect(entry(/^Inbox/)).toHaveClass("[--entry-tile:var(--rail-tile)]", "hover:[--entry-tile:var(--rail-tile-hover)]");
    expect(entry(/^Chats/).querySelector("[data-app-rail-count]")).toHaveClass("shadow-[0_0_0_2px_hsl(var(--sidebar-background))]");
  });

  it("draws the mark of a chat that needs the person in place of its count", () => {
    const { container } = render(
      <MemoryRouter>
        <AppRailTile
          entry={{
            name: "Inbox",
            current: false,
            here: false,
            look: { kind: "glyph", icon: MAIN_NAV.find((node) => node.key === "inbox")!.icon },
          }}
        />
        <AppRailTile
          entry={{
            name: "Summer fair plans",
            current: false,
            here: false,
            needsYou: true,
            count: { value: 3, words: "3 unread replies" },
            look: { kind: "picture", source: { kind: "letters" }, seed: "c", fallbackIcon: AppWindow, shape: "round" },
          }}
        />
      </MemoryRouter>,
    );
    const inboxSvg = container.querySelector('[aria-label="Inbox"] [data-entry-picture] svg');
    const chat = screen.getByRole("button", { name: "Summer fair plans, needs you" });
    const mark = chat.querySelector("[data-app-rail-mark]");
    expect(mark).not.toBeNull();
    expect(mark).not.toHaveTextContent("!");
    expect(mark?.querySelector("svg")?.innerHTML).toBe(inboxSvg?.innerHTML);
    expect(chat.querySelector("[data-app-rail-count]")).toBeNull();
    expect(chat.querySelector("[data-entry-picture]")).toHaveClass("rounded-full");
    expect(chat.querySelector("[data-app-rail-picture]")).toHaveAttribute("data-app-rail-shape", "round");
    expect(chat.querySelector("[data-app-rail-picture]")).toHaveClass("rounded-full");
  });

  it("draws the person's card with the face it is given", () => {
    render(
      <MemoryRouter>
        <AppRailTile entry={{ name: "Robin", current: false, here: false, look: { kind: "face", face: <span data-testid="face">R</span> } }} />
      </MemoryRouter>,
    );
    expect(within(screen.getByRole("button", { name: "Robin" })).getByTestId("face")).toBeInTheDocument();
  });

  it("keeps drawer title and name, and shows only the hover label on the desktop", async () => {
    const view = render(
      <MemoryRouter>
        <AppRailTile
          presentation="drawer"
          title="Account and Admin"
          aria-label="Robin, account and Admin"
          entry={{ name: "Robin", current: false, here: false, look: { kind: "face", face: <span>R</span> } }}
        />
      </MemoryRouter>,
    );
    const card = screen.getByRole("button", { name: "Robin, account and Admin" });
    fireEvent.pointerEnter(card);
    expect(card).toHaveAttribute("title", "Account and Admin");
    expect(card.querySelector("[data-app-rail-name]")).toHaveTextContent(/^Robin$/);

    view.rerender(
      <MemoryRouter>
        <AppRailTile
          presentation="desktop"
          tooltipLabel="Robin Example"
          aria-label="Robin, account and Admin"
          entry={{ name: "Robin", current: false, here: false, look: { kind: "face", face: <span>R</span> } }}
        />
      </MemoryRouter>,
    );
    const desktopCard = screen.getByRole("button", { name: "Robin, account and Admin" });
    expect(desktopCard).not.toHaveAttribute("title");
    expect(desktopCard.querySelector("[data-app-rail-name]")).toBeNull();
    fireEvent.keyDown(document, { key: "Tab" });
    act(() => desktopCard.focus());
    expect(document.querySelector("[data-app-rail-label-text]")).toHaveTextContent(/^Robin Example$/);
  });
});

describe("desktop hover labels and ribbon tone", () => {
  const label = () => document.querySelector<HTMLElement>("[data-app-rail-label]");
  const labelText = () => document.querySelector<HTMLElement>("[data-app-rail-label-text]");
  const keyFocus = (el: HTMLElement) => {
    fireEvent.keyDown(document, { key: "Tab" });
    act(() => el.focus());
  };

  it("shows the entry's name without count after 250ms on hover, at once on keyboard focus, and cuts long names at 40ch", async () => {
    const longTitle = "A very long project name that stretches past forty characters cleanly";
    render(rail({ groups: groups({ projects: { current: HARBOUR, pinned: [HARBOUR, project("p-long", longTitle)] } }) }));
    const chats = entry(/^Chats/);
    fireEvent.pointerEnter(chats);
    fireEvent.pointerMove(chats);
    await pass(PEEK_OPEN_MS - 1);
    expect(label()).toBeNull();
    await pass(1);
    expect(labelText()).toHaveTextContent(/^Chats$/);
    expect(label()?.querySelector("[data-popup-arrow]")).not.toBeNull();
    fireEvent.pointerLeave(chats);
    await pass(0);

    // Keyboard focus opens immediately with no 250ms wait.
    const longEntry = entry(longTitle);
    keyFocus(longEntry);
    expect(labelText()).toHaveTextContent(longTitle);
    expect(labelText()).toHaveClass("max-w-[40ch]", "truncate");

    // Typing puts the open hover label away immediately.
    fireEvent.keyDown(document.body, { key: "a" });
    expect(label()).toBeNull();
  });

  it("shows Dashboard's hover label on desktop, and suppresses labels while Settings is open, an entry's menu is open, or dragging", async () => {
    const actionsFor: AppRailProps["actionsFor"] = () => [{ key: "pin", label: "Pin" }];
    const view = render(rail({ actionsFor, onMove: vi.fn() }));

    // Dashboard has no hover menu anymore and shows its own name on hover/focus.
    const dashboard = entry("Dashboard");
    keyFocus(dashboard);
    expect(labelText()).toHaveTextContent(/^Dashboard$/);
    fireEvent.keyDown(document.body, { key: "a" });
    expect(label()).toBeNull();
    act(() => dashboard.blur());
    fireEvent.pointerEnter(dashboard);
    fireEvent.pointerMove(dashboard);
    await pass(PEEK_OPEN_MS);
    expect(labelText()).toHaveTextContent(/^Dashboard$/);
    fireEvent.pointerLeave(dashboard);
    await pass(0);

    // Settings suppresses its label while its panel is open.
    view.rerender(rail({ actionsFor, onMove: vi.fn(), settingsOpen: true, activePanel: "settings" }));
    keyFocus(entry("Settings"));
    expect(label()).toBeNull();
    view.rerender(rail({ actionsFor, onMove: vi.fn(), settingsOpen: false, activePanel: null }));

    // Opening an entry's right-click menu hides and suppresses its label.
    const orchard = entry("Orchard");
    keyFocus(orchard);
    expect(labelText()).toHaveTextContent(/^Orchard$/);
    fireEvent.contextMenu(orchard);
    await pass(0);
    expect(label()).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await pass(0);

    // Dragging hides and suppresses hover labels across the rail.
    const orchardPlace = orchard.closest("li")!;
    fireEvent.pointerDown(orchard, { button: 0, buttons: 1, clientY: 400 });
    fireEvent.pointerMove(orchardPlace, { pointerType: "mouse", buttons: 1, clientY: 400 - RAIL_STEP_PX.desktop });
    expect(orchardPlace).toHaveAttribute("data-lifted");
    expect(label()).toBeNull();
    fireEvent.pointerEnter(entry(/^Chats/));
    fireEvent.pointerMove(entry(/^Chats/), { pointerType: "mouse", buttons: 1 });
    await pass(PEEK_OPEN_MS);
    expect(orchardPlace).toHaveAttribute("data-lifted");
    expect(label()).toBeNull();
    fireEvent.pointerLeave(entry(/^Chats/));
    fireEvent.pointerUp(orchardPlace, { button: 0 });
  });

  it("keeps the 250ms delay on the next icon after a menu opened over a shown label and closed", async () => {
    const actionsFor: AppRailProps["actionsFor"] = () => [{ key: "pin", label: "Pin" }];
    render(rail({ actionsFor }));
    const orchard = entry("Orchard");
    const chats = entry(/^Chats/);

    // Show Orchard's label by hover, then open its menu with the mouse over it and close the menu by mouse.
    fireEvent.pointerEnter(orchard);
    fireEvent.pointerMove(orchard);
    await pass(PEEK_OPEN_MS);
    expect(labelText()).toHaveTextContent(/^Orchard$/);
    fireEvent.pointerDown(orchard, { button: 2 });
    fireEvent.pointerUp(orchard, { button: 2 });
    fireEvent.contextMenu(orchard);
    await pass(0);
    expect(label()).toBeNull();
    fireEvent.pointerLeave(orchard);
    const pin = screen.getByRole("menuitem", { name: "Pin" });
    fireEvent.pointerDown(pin, { button: 0 });
    fireEvent.pointerUp(pin, { button: 0 });
    fireEvent.click(pin, { button: 0 });
    await pass(0);
    expect(label()).toBeNull();

    // Past the provider's short skip-delay grace, the next icon must still wait the full 250ms.
    await pass(1000);
    fireEvent.pointerEnter(chats);
    fireEvent.pointerMove(chats);
    await pass(PEEK_OPEN_MS - 1);
    expect(label()).toBeNull();
    await pass(1);
    expect(labelText()).toHaveTextContent(/^Chats$/);
  });

  it("shows no label when focus returns after closing a menu by mouse, and allows it after Escape by keyboard", async () => {
    const actionsFor: AppRailProps["actionsFor"] = () => [{ key: "pin", label: "Pin" }];
    render(rail({ actionsFor }));
    const orchard = entry("Orchard");

    // Mouse-closed menu returns focus to the icon, but must not pop the label back up.
    fireEvent.pointerDown(orchard, { button: 2 });
    fireEvent.pointerUp(orchard, { button: 2 });
    fireEvent.contextMenu(orchard);
    await pass(0);
    const pin = screen.getByRole("menuitem", { name: "Pin" });
    fireEvent.pointerDown(pin, { button: 0 });
    fireEvent.pointerUp(pin, { button: 0 });
    fireEvent.click(pin, { button: 0 });
    await pass(0);
    expect(document.activeElement).toBe(orchard);
    expect(label()).toBeNull();

    // Keyboard-opened menu closed with Escape returns focus with keyboard as last input, so the label may show.
    fireEvent.contextMenu(orchard, { button: 0 });
    await pass(0);
    expect(label()).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await pass(0);
    expect(document.activeElement).toBe(orchard);
    expect(labelText()).toHaveTextContent(/^Orchard$/);
  });

  it("keeps the top scroller's content padding identical whether it scrolls or lies, so useRailRoom cannot flicker", () => {
    const scrolling = render(
      <AppRailScroller mode="scrolls" className={RAIL_GAP.desktop}>
        <div>Entry</div>
      </AppRailScroller>,
    );
    const scrollingClass = scrolling.getByText("Entry").parentElement!.className;
    scrolling.unmount();

    const lying = render(
      <AppRailScroller mode="lies" className={RAIL_GAP.desktop}>
        <div>Entry</div>
      </AppRailScroller>,
    );
    const lyingClass = lying.getByText("Entry").parentElement!.className;
    expect(scrollingClass).toBe(lyingClass);
    expect(scrollingClass).not.toMatch(/\bp[tb]-/);
  });

  it("gives desktop square icon, letter and image tiles and their frames 12px corners, leaving round tiles and the phone drawer unchanged", () => {
    const entries = [
      { kind: "icon", name: "Page icon", look: { kind: "glyph" as const, icon: AppWindow } },
      { kind: "letters", name: "Harbour Works", look: { kind: "picture" as const, source: { kind: "letters" as const }, seed: "p-harbour", fallbackIcon: AppWindow } },
      { kind: "image", name: "Project photo", look: { kind: "picture" as const, source: { kind: "image" as const, src: "https://example.test/project.png" }, seed: "p-img", fallbackIcon: AppWindow } },
    ] as const;

    const view = render(
      <MemoryRouter>
        {entries.map(({ name, look }) => (
          <AppRailTile key={name} presentation="desktop" entry={{ name, current: false, here: false, look }} />
        ))}
        <AppRailTile
          presentation="desktop"
          entry={{
            name: "Round chat",
            current: false,
            here: false,
            look: { kind: "picture", source: { kind: "letters" }, seed: "c-round", fallbackIcon: AppWindow, shape: "round" },
          }}
        />
      </MemoryRouter>,
    );

    for (const { kind, name } of entries) {
      const tile = screen.getByRole("button", { name });
      const frame = tile.querySelector("[data-app-rail-picture]");
      const picture = tile.querySelector("[data-entry-picture]");
      expect(frame, `${name} frame`).toHaveAttribute("data-app-rail-shape", "square");
      expect(frame, `${name} frame`).toHaveClass("rounded-[12px]");
      expect(frame, `${name} frame`).not.toHaveClass("rounded-xl");
      expect(frame, `${name} frame`).not.toHaveClass("[corner-shape:round]");
      expect(picture, `${name} picture`).toHaveAttribute("data-entry-picture", kind);
      expect(picture, `${name} picture`).toHaveClass("rounded-[12px]");
      expect(picture, `${name} picture`).not.toHaveClass("rounded-xl");
      expect(picture, `${name} picture`).not.toHaveClass("[corner-shape:round]");
    }

    const roundTile = screen.getByRole("button", { name: "Round chat" });
    expect(roundTile.querySelector("[data-app-rail-picture]")).toHaveClass("rounded-full", "[corner-shape:round]");
    expect(roundTile.querySelector("[data-app-rail-picture]")).not.toHaveClass("rounded-[12px]");
    expect(roundTile.querySelector("[data-entry-picture]")).toHaveClass("rounded-full", "[corner-shape:round]");
    expect(roundTile.querySelector("[data-entry-picture]")).not.toHaveClass("rounded-[12px]");

    view.rerender(
      <MemoryRouter>
        {entries.map(({ name, look }) => (
          <AppRailTile key={name} presentation="drawer" entry={{ name, current: false, here: false, look }} />
        ))}
      </MemoryRouter>,
    );

    for (const { kind, name } of entries) {
      const tile = screen.getByRole("button", { name });
      const frame = tile.querySelector("[data-app-rail-picture]");
      const picture = tile.querySelector("[data-entry-picture]");
      expect(frame, `${name} drawer frame`).not.toHaveClass("rounded-[12px]");
      expect(picture, `${name} drawer picture`).toHaveAttribute("data-entry-picture", kind);
      expect(picture, `${name} drawer picture`).toHaveClass("rounded-xl");
      expect(picture, `${name} drawer picture`).not.toHaveClass("rounded-[12px]");
    }
  });

  it("applies the ribbon's three tones to [data-app-rail] so both desktop and phone drawer share one set of values", () => {
    const css = readFileSync(path.resolve(__dirname, "../../index.css"), "utf8");
    expect(css).toMatch(/\[data-app-rail\]\s*\{\s*--sidebar-background:\s*var\(--rail-surface\);/);
    expect(css).toContain("--rail-surface: var(--admin-surface);");
    expect(css).toContain("--rail-surface: 60 5% 7%;");
    expect(css).toContain("--rail-tooltip: 45 3% 25%;");
    expect(css).not.toMatch(/\[data-app-rail="drawer"\]\s*\{[^}]*--sidebar-background/);
    expect(RAIL_LABEL_OFFSET_PX).toBe(10);
  });
});
