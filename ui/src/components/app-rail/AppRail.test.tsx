/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { AppWindow, Trash2 } from "lucide-react";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inboxBadgeOf } from "@/components/inbox-unified/inbox-badge";
import { MAIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import type { RowAction } from "@/components/RowActionsMenu";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { PEEK_CLOSE_MS, PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";
import { appRailGroups, type AppRailInput } from "./app-rail-entries";
import { AppRail, type AppRailProps } from "./AppRail";
import { AppRailScroller } from "./AppRailScroller";
import { appRailEntryKey } from "./app-rail-types";
import { railDragPreview } from "./useRailDrag";
import { RAIL_ANCHOR, RAIL_GAP, RAIL_MENU_OFFSET_PX, RAIL_STEP_PX, RAIL_STRIP_PX } from "./app-rail-measures";
import { AppRailPageList } from "./AppRailPageList";
import { AppRailTile } from "./AppRailTile";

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
    searchTo: "/search",
    projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    unreadChats: { all: 120, byProject: { "p-harbour": 1 } },
    inboxBadge: inboxBadgeOf(waiting(2, 3)),
    trashCount: 1,
    ...over,
  });
}

const onPress = vi.fn();
const onOpenPage = vi.fn();

function rail(props: Partial<AppRailProps> = {}) {
  return (
    <MemoryRouter>
      <AppRail groups={groups()} onPress={onPress} onOpenPage={onOpenPage} {...props} />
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
  onOpenPage.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the rail", () => {
  it("says each entry's name with its count, and is walked top to bottom", () => {
    render(rail({ plusItems: [{ key: "new-page", label: "New page" }], card: <button type="button">Robin</button> }));
    const stops = [...screen.getByRole("navigation", { name: "Main" }).querySelectorAll<HTMLElement>("a[href], button")];
    expect(stops.map((el) => el.getAttribute("aria-label") ?? el.textContent)).toEqual([
      "Chats, 1 chat with unread replies",
      "Inbox, 2 unread, 5 waiting for you",
      "Dashboard",
      "Manage",
      "Search",
      "All, 120 chats with unread replies",
      "Harbour Works, 1 chat with unread replies",
      "Orchard",
      "Tide Tables",
      "Add",
      "Trash, 1 chat",
      "Robin",
    ]);
    expect(stops.filter((el) => el.tabIndex < 0)).toEqual([]);
  });

  it("draws 99+ past 99, nothing at zero, soft circles for regular counts, and red for the Inbox alone", () => {
    render(rail());
    const allPill = entry(/^All/).querySelector("[data-app-rail-count]");
    expect(allPill).toHaveTextContent("99+");
    expect(allPill).toHaveClass(...COUNT_CIRCLE_FILL.split(" "));
    expect(allPill).not.toHaveClass("bg-primary");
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
    expect(entry(/^Chats/)).toHaveClass("bg-sidebar-primary");
    expect(entry(/^Harbour/)).toHaveAttribute("aria-current", "true");
    expect(entry(/^Harbour/)).not.toHaveClass("bg-sidebar-primary");
    const filled = [...document.querySelectorAll("nav [data-app-rail-entry] [data-sidebar-touch-target].bg-sidebar-primary")].map(
      (el) => el.getAttribute("aria-label"),
    );
    expect(filled).toEqual([expect.stringMatching(/^Chats/)]);
    expect(document.querySelectorAll("[data-app-rail-here]")).toHaveLength(1);
  });

  it("is 84px wide on the desktop and 68px in the drawer, with entries as wide as before", () => {
    const view = render(rail());
    const strip = () => screen.getByRole("navigation", { name: "Main" });
    expect(strip()).toHaveStyle({ width: "84px" });
    expect(entry("Orchard")).toHaveClass("mx-auto", "w-[60px]");
    view.rerender(rail({ presentation: "drawer" }));
    expect(strip()).toHaveStyle({ width: "68px" });
    expect(entry("Orchard")).toHaveClass("mx-auto", "w-16");
  });

  it("balances the desktop hairline with 1px left padding so entries land on whole pixels at 12..72", () => {
    const view = render(rail());
    const strip = () => screen.getByRole("navigation", { name: "Main" });
    expect(strip()).toHaveClass("border-r", "pl-px");
    view.rerender(rail({ presentation: "drawer" }));
    expect(strip()).not.toHaveClass("pl-px");
  });

  it("hangs an entry's menus from the entry and not from the wider strip", () => {
    render(rail({ actionsFor: () => [{ key: "a", label: "A" }] }));
    // Its right-click menu, and round that its small menu of pages.
    for (const anchor of [entry("Orchard").parentElement!, entry("Dashboard").parentElement!, entry("Dashboard").parentElement!.parentElement!]) {
      expect(anchor).toHaveClass(...RAIL_ANCHOR.split(" "));
    }
  });

  it("gives a name's line 12px, whatever its size", () => {
    const view = render(rail());
    const name = () => entry("Orchard").querySelector("[data-app-rail-name]");
    expect(name()).toHaveClass("text-[10px]", "leading-3");
    view.rerender(rail({ presentation: "drawer" }));
    expect(name()).toHaveClass("text-[11px]", "leading-3");
  });

  it("leaves room for a name's low and high letters, which its cut would clip, and moves nothing for it", () => {
    const view = render(rail());
    const name = () => entry("Orchard").querySelector("[data-app-rail-name]");
    expect(name()).toHaveClass("truncate", "py-0.5", "-my-0.5");
    view.rerender(rail({ presentation: "drawer" }));
    expect(name()).toHaveClass("truncate", "py-0.5", "-my-0.5");
  });

  it("has a picture as large as the others on every entry, a page's icon too, and none that stands free", () => {
    render(rail({ plusItems: [{ key: "new-page", label: "New page" }] }));
    const pictures = [...document.querySelectorAll("nav [data-app-rail-picture]")].map((el) => el.querySelector("[data-entry-picture]"));
    expect(pictures).toHaveLength(11);
    for (const picture of pictures) expect(picture).toHaveClass("h-9", "w-9");
  });

  it("hands a plain press on, and leaves Ctrl and Cmd to the browser", () => {
    render(rail());
    press(entry("Search"));
    press(entry("Orchard"));
    expect(pressed()).toEqual(["Search", "Orchard"]);
    const search = entry("Search");
    search.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(search, { ctrlKey: true });
    fireEvent.click(search, { metaKey: true });
    expect(pressed()).toEqual(["Search", "Orchard"]);
  });

  it("has a plus only while there is something to add", () => {
    const view = render(rail());
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
    view.rerender(rail({ plusItems: [{ key: "new-page", label: "New page" }] }));
    expect(entry("Add")).toBeInTheDocument();
  });
});

describe("an entry's small menu, with a mouse", () => {
  it("opens after a rest, takes no focus, and closes after the pointer has left both", async () => {
    render(<><input aria-label="Field" />{rail()}</>);
    const field = screen.getByLabelText("Field");
    field.focus();
    const dashboard = entry("Dashboard");
    fireEvent.pointerEnter(dashboard);
    await pass(PEEK_OPEN_MS - 1);
    expect(screen.queryByRole("menu")).toBeNull();
    await pass(1);
    expect(menuRows()).toEqual(["Dashboard", "Flows", "Jobs", "Scheduled", "Active Agents"]);
    expect(document.activeElement).toBe(field);
    fireEvent.pointerLeave(dashboard);
    fireEvent.pointerEnter(screen.getByRole("menu"));
    await pass(PEEK_CLOSE_MS * 2);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.pointerLeave(screen.getByRole("menu"));
    await pass(PEEK_CLOSE_MS);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("leaves the caret in the field while the pointer goes over its rows and away", async () => {
    render(<><input aria-label="Field" />{rail()}</>);
    const field = screen.getByLabelText("Field");
    field.focus();
    fireEvent.pointerEnter(entry("Dashboard"));
    await pass(PEEK_OPEN_MS);
    const menu = screen.getByRole("menu");
    const flows = screen.getByRole("menuitem", { name: "Flows" });
    fireEvent.pointerLeave(entry("Dashboard"));
    fireEvent.pointerEnter(menu);
    fireEvent.pointerMove(flows);
    expect(document.activeElement).toBe(field);
    fireEvent.pointerLeave(flows);
    expect(document.activeElement).toBe(field);
    expect(fireEvent.mouseDown(menu)).toBe(false);
    fireEvent.pointerLeave(menu);
    await pass(PEEK_CLOSE_MS);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("moves the focus with the pointer once it was asked for by a press", async () => {
    render(rail());
    press(entry("Manage"));
    await pass(0);
    const teams = screen.getByRole("menuitem", { name: "Teams" });
    fireEvent.pointerMove(teams);
    expect(document.activeElement).toBe(teams);
  });

  it("does not open when the pointer only passes over", async () => {
    render(rail());
    fireEvent.pointerEnter(entry("Dashboard"));
    await pass(PEEK_OPEN_MS - 50);
    fireEvent.pointerLeave(entry("Dashboard"));
    await pass(PEEK_OPEN_MS);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("gives way to the page on a press", async () => {
    render(rail());
    fireEvent.pointerEnter(entry("Dashboard"));
    await pass(100);
    press(entry("Dashboard"));
    await pass(PEEK_OPEN_MS * 2);
    expect(pressed()).toEqual(["Dashboard"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("is what a press on Manage opens, which has no page; one that resting opened stays", async () => {
    render(rail());
    press(entry("Manage"));
    await pass(0);
    expect(menuRows()[0]).toBe("Agents");
    press(entry("Manage"));
    await pass(0);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.pointerEnter(entry("Manage"));
    await pass(PEEK_OPEN_MS);
    press(entry("Manage"));
    await pass(PEEK_CLOSE_MS * 2);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(onPress).not.toHaveBeenCalled();
  });

  it("opens the page of the row that is pressed, and closes", async () => {
    render(rail());
    fireEvent.pointerEnter(entry("Dashboard"));
    await pass(PEEK_OPEN_MS);
    fireEvent.click(screen.getByRole("menuitem", { name: "Jobs" }), { button: 0 });
    await pass(0);
    expect(onOpenPage.mock.calls.map(([page]) => page.to)).toEqual(["/jobs"]);
    expect(onPress).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("draws no arrow beside the heading row, and pressing the heading still opens its page", async () => {
    render(rail());
    fireEvent.pointerEnter(entry("Dashboard"));
    await pass(PEEK_OPEN_MS);
    const heading = screen.getByRole("menuitem", { name: "Dashboard" });
    expect(heading.querySelector("svg")).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Jobs" }).querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("menu").querySelector("[data-popup-arrow]")).not.toBeNull();
    fireEvent.click(heading, { button: 0 });
    await pass(0);
    expect(onOpenPage.mock.calls.map(([page]) => page.to)).toEqual(["/dashboard"]);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("an entry's small menu, by touch and by keyboard", () => {
  it("opens on a finger's press, with the page itself first, and never by resting", async () => {
    render(rail());
    const dashboard = entry("Dashboard");
    fireEvent.pointerEnter(dashboard, { pointerType: "touch" });
    await pass(PEEK_OPEN_MS * 2);
    expect(screen.queryByRole("menu")).toBeNull();
    press(dashboard, "touch");
    await pass(0);
    expect(onPress).not.toHaveBeenCalled();
    expect(menuRows()[0]).toBe("Dashboard");
    fireEvent.click(screen.getByRole("menuitem", { name: "Dashboard" }), { button: 0 });
    expect(onOpenPage.mock.calls.map(([page]) => page.to)).toEqual(["/dashboard"]);
  });

  it("opens on the down arrow, and Enter opens the page", async () => {
    render(rail());
    const dashboard = entry("Dashboard");
    dashboard.focus();
    fireEvent.keyDown(dashboard, { key: "Enter" });
    await pass(0);
    expect(pressed()).toEqual(["Dashboard"]);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(dashboard, { key: "ArrowDown" });
    await pass(0);
    expect(screen.getByRole("menu", { name: "Dashboard" })).toBeInTheDocument();
    expect(dashboard).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await pass(0);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(dashboard);
  });

  it("opens on Enter for Manage, which has no page", async () => {
    render(rail());
    fireEvent.keyDown(entry("Manage"), { key: "Enter" });
    await pass(0);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(onPress).not.toHaveBeenCalled();
  });
});

describe("an entry's right-click menu", () => {
  const actionsFor: AppRailProps["actionsFor"] = (target): RowAction[] =>
    target.ref === "trash" || target.ref === "dashboard" ? [{ key: "empty", label: "Empty Trash now", icon: Trash2, destructive: true, onSelect: () => onPress({ name: "emptied" }) }] : [];

  it("offers what it was given, for that entry alone", async () => {
    render(rail({ actionsFor }));
    fireEvent.contextMenu(entry("Search"));
    await pass(0);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(entry(/^Trash/));
    await pass(0);
    fireEvent.click(screen.getByRole("menuitem", { name: "Empty Trash now" }));
    expect(pressed()).toEqual(["emptied"]);
  });

  it("is not opened by a long press on a page in the entry's small menu", async () => {
    render(rail({ actionsFor }));
    press(entry("Dashboard"), "touch");
    await pass(0);
    fireEvent.pointerDown(screen.getByRole("menuitem", { name: "Jobs" }), { pointerType: "touch", button: 0 });
    await pass(1000);
    expect(screen.queryByRole("menuitem", { name: "Empty Trash now" })).toBeNull();
    expect(menuRows()).toContain("Jobs");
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
    // The menu key arrives as a right-click on whatever has the focus.
    fireEvent.contextMenu(dashboard, { button: 0 });
    await pass(0);
    const menu = screen.getByRole("menu");
    expect(menu).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await pass(0);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(dashboard);
  });

  it.each(["rest", "press"])("takes the place of the entry's small menu, opened by a %s, and the two never stand together", async (how) => {
    render(rail({ actionsFor }));
    const dashboard = entry("Dashboard");
    if (how === "rest") fireEvent.pointerEnter(dashboard);
    else fireEvent.keyDown(dashboard, { key: "ArrowDown" });
    await pass(PEEK_OPEN_MS);
    expect(menuRows()).toContain("Jobs");
    fireEvent.contextMenu(dashboard);
    await pass(0);
    expect(menuRows()).toEqual(["Empty Trash now"]);
    expect(screen.getByRole("menu")).toContainElement(document.activeElement as HTMLElement);
    // Resting on the entry does not bring the other one back over it.
    fireEvent.pointerLeave(dashboard);
    fireEvent.pointerEnter(dashboard);
    await pass(PEEK_OPEN_MS * 2);
    expect(menuRows()).toEqual(["Empty Trash now"]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await pass(0);
    expect(document.activeElement).toBe(dashboard);
    fireEvent.pointerLeave(dashboard);
    fireEvent.pointerEnter(dashboard);
    await pass(PEEK_OPEN_MS);
    expect(menuRows()).toContain("Jobs");
  });
});

describe("every menu that opens from the rail", () => {
  const items: RowAction[] = [{ key: "one", label: "One" }];
  it.each([
    ["the plus's", () => fireEvent.keyDown(entry("Add"), { key: "Enter" })],
    ["an entry's pages", () => fireEvent.keyDown(entry("Dashboard"), { key: "ArrowDown" })],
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

  const mockPopperLayout = (entryRect: { left: number; right: number; width: number }) => {
    const spies = [
      vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1600),
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(1000),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this === document.documentElement) {
          return { x: 0, y: 0, left: 0, top: 0, right: 1600, bottom: 1000, width: 1600, height: 1000, toJSON: () => ({}) } as DOMRect;
        }
        if (this.closest("nav[data-app-rail]")) {
          return { x: entryRect.left, y: 100, left: entryRect.left, top: 100, right: entryRect.right, bottom: 164, width: entryRect.width, height: 64, toJSON: () => ({}) } as DOMRect;
        }
        return { x: 0, y: 0, left: 0, top: 0, right: 200, bottom: 160, width: 200, height: 160, toJSON: () => ({}) } as DOMRect;
      }),
    ];
    return () => spies.forEach((spy) => spy.mockRestore());
  };

  it.each([
    ["the plus's", () => fireEvent.keyDown(entry("Add"), { key: "Enter" }), undefined],
    ["an entry's pages", () => fireEvent.keyDown(entry("Dashboard"), { key: "ArrowDown" }), undefined],
    ["an entry's own", () => fireEvent.contextMenu(entry("Orchard")), undefined],
    ["switch project", () => press(entry(/^All/)), groups({ projects: { current: null, pinned: [HARBOUR, ORCHARD] } })],
  ])("clears the desktop rail edge by RAIL_MENU_OFFSET_PX: %s", async (_, open, customGroups) => {
    const restore = mockPopperLayout({ left: 12, right: 72, width: 60 });
    try {
      render(rail({ ...(customGroups ? { groups: customGroups } : {}), actionsFor: () => items, plusItems: items, switcher: () => <button type="button">All</button> }));
      open();
      await pass(1);
      expect(popperX()).toBe(72 + RAIL_MENU_OFFSET_PX);
    } finally {
      restore();
    }
  });

  it("keeps drawer menus flush with their entries rather than adding the desktop offset", async () => {
    const restore = mockPopperLayout({ left: 2, right: 66, width: 64 });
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

describe("the middle group", () => {
  const rect = (top: number, bottom: number) => ({ top, bottom, left: 0, right: RAIL_STRIP_PX.desktop, width: RAIL_STRIP_PX.desktop, height: bottom - top, x: 0, y: top, toJSON: () => ({}) });

  /** jsdom lays nothing out: a scroller 200px tall over 500px of entries, with the project at 300 to 370. */
  function layOut() {
    const heights = { clientHeight: 200, scrollHeight: 500 };
    const spies = Object.entries(heights).map(([key, value]) =>
      vi.spyOn(Element.prototype, key as keyof typeof heights, "get").mockReturnValue(value));
    const boxes = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return this.hasAttribute("data-app-rail-here") ? rect(300, 370) : rect(0, 200);
    });
    return () => [...spies, boxes].forEach((spy) => spy.mockRestore());
  }
  const scroller = () => document.querySelector<HTMLElement>("[data-app-rail-scroller]")!;
  const fade = (edge: string) => document.querySelector(`[data-app-rail-fade="${edge}"]`);

  it("brings the project into view once, and then leaves the scroll alone", () => {
    const restore = layOut();
    try {
      const view = render(rail());
      expect(scroller().scrollTop).toBe(194);
      scroller().scrollTop = 0;
      view.rerender(rail({ groups: groups({ projects: { current: ORCHARD, pinned: [HARBOUR, ORCHARD] } }) }));
      expect(scroller().scrollTop).toBe(0);
    } finally {
      restore();
    }
  });

  it("fades the edge that has more beyond it, and only that one", () => {
    const restore = layOut();
    try {
      render(rail({ groups: groups({ projects: null }) }));
      expect(fade("above")).toHaveClass("opacity-0");
      expect(fade("below")).toHaveClass("opacity-100");
      scroller().scrollTop = 300;
      fireEvent.scroll(scroller());
      expect(fade("above")).toHaveClass("opacity-100");
      expect(fade("below")).toHaveClass("opacity-0");
    } finally {
      restore();
    }
  });

  it("keeps All sticky at the top while the middle scrolls, clears All with the top fade and scroll padding, and unsticks in a low window", () => {
    const restore = layOut();
    try {
      const view = render(rail());
      const allItem = entry(/^All/).closest("li")!;
      expect(allItem).toHaveAttribute("data-app-rail-sticky");
      expect(allItem).toHaveClass("sticky", "top-0", "bg-sidebar");
      expect(scroller().style.scrollPaddingTop).toBe(`${RAIL_STEP_PX + 24}px`);
      scroller().scrollTop = 200;
      fireEvent.scroll(scroller());
      expect(fade("above")).toHaveClass("opacity-100");
      expect((fade("above") as HTMLElement).style.top).toBe(`${RAIL_STEP_PX}px`);

      // Phone drawer also keeps All sticky while the middle scrolls.
      view.rerender(rail({ presentation: "drawer" }));
      expect(entry(/^All/).closest("li")!).toHaveAttribute("data-app-rail-sticky");
      expect(entry(/^All/).closest("li")!).toHaveClass("sticky", "top-0", "bg-sidebar");
    } finally {
      restore();
    }
  });

  it("scrolls an entry hidden behind sticky All back below All on initial reveal", () => {
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(320),
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(700),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        return this.hasAttribute("data-app-rail-here") ? rect(20, 84) : rect(0, 320);
      }),
    ];
    try {
      const view = render(rail());
      // Start scrolled down so Harbour sits at top 20 (behind sticky All's 70px band).
      const el = scroller();
      el.scrollTop = 200;
      view.unmount();

      // Remount with initial scrollTop > 0 emulated by checking the delta subtracted from scrollTop.
      let topValue = 200;
      const topSpy = vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => topValue);
      const setSpy = vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((v: number) => {
        topValue = v;
      });
      try {
        render(rail());
        // Must clear sticky All (70px) plus the 24px top fade from box.top 20 -> 200 - (70 - 20 + 24) = 126.
        expect(topValue).toBe(126);
      } finally {
        topSpy.mockRestore();
        setSpy.mockRestore();
      }
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it("retries when [data-app-rail-here] mounts on a later render after hereKey is already set", () => {
    const restore = layOut();
    try {
      const view = render(
        <AppRailScroller mode="scrolls" hereKey="project:p-far" stickyAtPx={0}>
          <ul>
            <li data-app-rail-sticky="">All</li>
          </ul>
        </AppRailScroller>,
      );
      expect(scroller().scrollTop).toBe(0);

      view.rerender(
        <AppRailScroller mode="scrolls" hereKey="project:p-far" stickyAtPx={0}>
          <ul>
            <li data-app-rail-sticky="">All</li>
            <li data-app-rail-here="">Far</li>
          </ul>
        </AppRailScroller>,
      );
      expect(scroller().scrollTop).toBe(194);
    } finally {
      restore();
    }
  });

  it("scrolls a far-down project into view when the saved ribbon order arrives after the project list", () => {
    const FAR = project("p-far", "Far Away");
    const ABOVE = Array.from({ length: 7 }, (_, i) => project(`p-${i}`, `Project ${i}`));
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(240),
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(700),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this.hasAttribute("data-app-rail-here")) {
          const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
          const top = index * RAIL_STEP_PX - scroller().scrollTop;
          return rect(top, top + 64);
        }
        return rect(0, 240);
      }),
    ];
    try {
      // Render 1: project list arrived before apps.rail.get, so FAR renders as passing at index 1 (in view at scrollTop 0).
      const view = render(rail({ groups: groups({ projects: { current: FAR, pinned: [] } }) }));
      expect(scroller().scrollTop).toBe(0);

      // Render 2: apps.rail.get arrives and places FAR at index 8 (below the 240px viewport).
      view.rerender(rail({ groups: groups({ projects: { current: FAR, pinned: [...ABOVE, FAR] } }) }));
      // index 8 -> top 560, bottom 624; view bottom 240, edgePad 24 -> scrollTop = 624 - 240 + 24 = 408.
      expect(scroller().scrollTop).toBe(408);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it("retries once the scroller gets a real height and adjusts if the viewport shrinks before the person scrolls", () => {
    let viewHeight = 0;
    const observers: ResizeObserverCallback[] = [];
    const OriginalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        observers.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => viewHeight),
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(700),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this.hasAttribute("data-app-rail-here")) {
          const top = 560 - scroller().scrollTop;
          return rect(top, top + 64);
        }
        return rect(0, viewHeight);
      }),
    ];
    try {
      render(rail());
      expect(scroller().scrollTop).toBe(0);

      // First real layout (e.g. 1280x800).
      viewHeight = 240;
      act(() => {
        observers.forEach((cb) => cb([], {} as ResizeObserver));
      });
      expect(scroller().scrollTop).toBe(408);

      // Late Trash/Search shrinks scroller height (e.g. 1280x700 tight height 140px: room 70, edgePad 3).
      viewHeight = 140;
      act(() => {
        observers.forEach((cb) => cb([], {} as ResizeObserver));
      });
      // bottom at 624 - 408 = 216 > 140 - 3 (137) -> scrollTop += 79 -> 487.
      expect(scroller().scrollTop).toBe(487);
    } finally {
      globalThis.ResizeObserver = OriginalRO;
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it("never pulls the person's own scrolling back when entries above the open project arrive later", () => {
    const FAR = project("p-far", "Far Away");
    const ABOVE = Array.from({ length: 7 }, (_, i) => project(`p-${i}`, `Project ${i}`));
    const EXTRA = project("p-extra", "Extra");
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(240),
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(800),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this.hasAttribute("data-app-rail-here")) {
          const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
          const top = index * RAIL_STEP_PX - scroller().scrollTop;
          return rect(top, top + 64);
        }
        return rect(0, 240);
      }),
    ];
    try {
      const view = render(rail({ groups: groups({ projects: { current: FAR, pinned: [...ABOVE, FAR] } }) }));
      expect(scroller().scrollTop).toBe(408);

      // Person scrolls back to the top.
      scroller().scrollTop = 0;
      fireEvent.scroll(scroller());

      // A new entry appears above FAR; the person's scroll at 0 is never pulled back.
      view.rerender(rail({ groups: groups({ projects: { current: FAR, pinned: [EXTRA, ...ABOVE, FAR] } }) }));
      expect(scroller().scrollTop).toBe(0);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it("also respects a wheel gesture at scrollTop 0 so later order updates never yank the scroll", () => {
    const FAR = project("p-far", "Far Away");
    const ABOVE = Array.from({ length: 7 }, (_, i) => project(`p-${i}`, `Project ${i}`));
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(240),
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(800),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (this.hasAttribute("data-app-rail-here")) {
          const index = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
          const top = index * RAIL_STEP_PX - scroller().scrollTop;
          return rect(top, top + 64);
        }
        return rect(0, 240);
      }),
    ];
    try {
      const view = render(rail({ groups: groups({ projects: { current: FAR, pinned: [] } }) }));
      expect(scroller().scrollTop).toBe(0);

      // Person wheels inside the rail before late entries arrive.
      fireEvent.wheel(scroller(), { deltaY: -40 });

      view.rerender(rail({ groups: groups({ projects: { current: FAR, pinned: [...ABOVE, FAR] } }) }));
      expect(scroller().scrollTop).toBe(0);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});

describe("in a low window", () => {
  /** jsdom lays nothing out: every part of the rail 200px tall, in a rail with `room` for them, the project at 300 to 370. */
  function mountIn(room: number) {
    const spies = [
      vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(room),
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200),
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        const [top, bottom] = this.hasAttribute("data-app-rail-here") ? [300, 370] : [0, 200];
        return { top, bottom, left: 0, right: RAIL_STRIP_PX.desktop, width: RAIL_STRIP_PX.desktop, height: bottom - top, x: 0, y: top, toJSON: () => ({}) };
      }),
    ];
    try {
      render(rail({ card: <button type="button">Robin</button> }));
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    const scrollers = document.querySelectorAll("[data-app-rail-scroller]");
    expect(scrollers).toHaveLength(1);
    return { holds: (name: string | RegExp) => scrollers[0].contains(entry(name)), scrolled: scrollers[0].scrollTop };
  }

  it.each([
    [900, { Manage: false, Search: false, Orchard: true, Trash: false, Robin: false }],
    [500, { Manage: true, Search: true, Orchard: true, Trash: false, Robin: false }],
    [250, { Manage: true, Search: true, Orchard: true, Trash: true, Robin: true }],
  ])("scrolls the right entries, and never the person's card alone out of sight: %ipx", (room, scrolling) => {
    const { holds } = mountIn(room);
    expect(Object.fromEntries(Object.keys(scrolling).map((name) => [name, holds(new RegExp(`^${name}(?:,|$)`))]))).toEqual(scrolling);
  });

  it("starts at the top where the top scrolls too, and brings the project into view only in the middle alone", () => {
    for (const [room, scrolled] of [[900, 194], [500, 0], [250, 0]]) {
      expect(mountIn(room).scrolled, `${room}px`).toBe(scrolled);
      const allItem = entry(/^All/).closest("li")!;
      if (room === 900) expect(allItem).toHaveAttribute("data-app-rail-sticky");
      else expect(allItem).not.toHaveAttribute("data-app-rail-sticky");
      cleanup();
    }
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

  it("fills only the entry whose pages are listed, and neither the page behind the drawer nor a project", () => {
    render(rail({ presentation: "drawer", listed: "dashboard" }));
    const filled = [...document.querySelectorAll("nav [data-app-rail-entry] [data-sidebar-touch-target].bg-sidebar-primary")].map(
      (el) => el.getAttribute("aria-label"),
    );
    expect(filled).toEqual(["Dashboard"]);
    expect(entry(/^Chats/)).not.toHaveClass("bg-sidebar-primary");
    expect(entry(/^Harbour/)).not.toHaveClass("bg-sidebar-primary");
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

  it("lists the pages under an entry, its own first, the open one marked", () => {
    const dashboard = groups({ pathname: "/jobs" }).top.find((candidate) => candidate.ref === "dashboard")!;
    render(<MemoryRouter><AppRailPageList entry={dashboard} onOpenPage={onOpenPage} /></MemoryRouter>);
    const rows = within(screen.getByRole("navigation", { name: "Dashboard" })).getAllByRole("link");
    expect(rows.map((row) => row.textContent)).toEqual(["Dashboard", "Flows", "Jobs", "Scheduled", "Active Agents"]);
    expect(rows.filter((row) => row.getAttribute("aria-current") === "page").map((row) => row.textContent)).toEqual(["Jobs"]);
    fireEvent.click(rows[1], { button: 0 });
    expect(onOpenPage.mock.calls.map(([page]) => page.to)).toEqual(["/manage/flows"]);
  });
});

describe("the number of running flows", () => {
  const running = groups({ activeFlowRuns: 2 });

  it("stands beside Flows in the small menu, and is said with its name", async () => {
    render(rail({ groups: running }));
    fireEvent.pointerEnter(entry("Dashboard"), { pointerType: "mouse" });
    await pass(PEEK_OPEN_MS);
    expect(screen.getByRole("menuitem", { name: "Flows, 2 running" })).toHaveTextContent("Flows2");
    expect(screen.getByRole("menuitem", { name: "Jobs" })).toBeInTheDocument();
  });

  it("stands beside Flows in the drawer's list too", () => {
    const dashboard = running.top.find((candidate) => candidate.ref === "dashboard")!;
    render(<MemoryRouter><AppRailPageList entry={dashboard} onOpenPage={onOpenPage} /></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Flows, 2 running" })).toHaveTextContent("Flows2");
  });
});

describe("the list a press on All opens while already on all projects", () => {
  const KILN = project("p-kiln", "Kiln");
  const onAll = groups({ projects: { current: null, pinned: [HARBOUR] } });
  const inKiln = groups({ projects: { current: KILN, pinned: [HARBOUR] } });
  const inHarbour = groups({ projects: { current: HARBOUR, pinned: [HARBOUR] } });
  const switcher: AppRailProps["switcher"] = (close) => <button type="button" onClick={close}>Harbour it is</button>;

  it("opens only on All, never on the concrete project the person is already in", async () => {
    render(rail({ groups: inKiln, switcher }));
    const kiln = entry(/^Kiln/);
    expect(kiln).not.toHaveAttribute("aria-haspopup", "dialog");
    expect(kiln).not.toHaveAttribute("title", "Kiln, switch project");
    expect(entry(/^All/)).not.toHaveAttribute("title", "All, switch project");
    press(kiln);
    await pass(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(pressed()).toEqual(["Kiln"]);
  });

  it("gives the focus to the project gone to when switching from All", async () => {
    const view = render(rail({ groups: onAll, switcher }));
    expect(entry(/^All/)).toHaveAttribute("title", "All, switch project");
    press(entry(/^All/));
    await pass(0);
    fireEvent.click(screen.getByRole("button", { name: "Harbour it is" }));
    view.rerender(rail({ groups: inHarbour, switcher }));
    await pass(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(entry(/^Harbour/));
  });

  it("leaves the focus with what the page gone to gave it to, such as a message box, while still scrolling the chosen project into view", async () => {
    const scrollIntoView = vi.fn();
    const toChat: AppRailProps["switcher"] = (close) => (
      <button type="button" onClick={() => { close(); screen.getByLabelText("Message").focus(); }}>Harbour it is</button>
    );
    const page = (at: typeof onAll) => <><input aria-label="Message" />{rail({ groups: at, switcher: toChat })}</>;
    const view = render(page(onAll));
    entry(/^Harbour/).scrollIntoView = scrollIntoView;
    press(entry(/^All/));
    await pass(1);
    fireEvent.click(screen.getByRole("button", { name: "Harbour it is" }));
    view.rerender(page(inHarbour));
    entry(/^Harbour/).scrollIntoView = scrollIntoView;
    await pass(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText("Message"));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("stays closed on the second click of a double one that went to All", async () => {
    const view = render(rail({ groups: inKiln, switcher }));
    fireEvent.click(entry(/^All/), { button: 0, detail: 1 });
    expect(pressed()).toEqual(["All"]);
    view.rerender(rail({ groups: onAll, switcher }));
    fireEvent.click(entry(/^All/), { button: 0, detail: 2 });
    await pass(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves the focus where the person pressed beside it", async () => {
    render(<><input aria-label="Field" />{rail({ groups: onAll, switcher })}</>);
    press(entry(/^All/));
    await pass(1);
    const field = screen.getByLabelText("Field");
    fireEvent.pointerDown(field, { button: 0 });
    field.focus();
    fireEvent.click(field);
    await pass(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("gives way to the entry's right-click menu", async () => {
    render(rail({ groups: onAll, switcher, actionsFor: () => [{ key: "pin", label: "Pin project" }] }));
    press(entry(/^All/));
    await pass(1);
    fireEvent.contextMenu(entry(/^All/));
    await pass(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(menuRows()).toEqual(["Pin project"]);
  });

  it("is not dragged along with the entry by a mouse that moves in it", async () => {
    render(rail({ groups: onAll, switcher, onMove: vi.fn() }));
    press(entry(/^All/));
    await pass(1);
    const row = screen.getByRole("button", { name: "Harbour it is" });
    fireEvent.pointerDown(row, { button: 0, buttons: 1, clientY: 400 });
    fireEvent.pointerMove(row, { buttons: 1, clientY: 300 });
    expect(document.querySelector("[data-lifted]")).toBeNull();
  });
});

describe("dragging an entry", () => {
  const onMove = vi.fn();
  const place = (name: string | RegExp) => entry(name).closest("li")!;
  const shift = (name: string | RegExp) => Number(/translateY\((-?\d+)px\)/.exec(place(name).style.transform)?.[1] ?? 0);
  const move = (el: Element, clientY: number, pointerType = "mouse") => fireEvent.pointerMove(el, { pointerType, buttons: 1, clientY });

  beforeEach(() => onMove.mockClear());

  it("makes room at once, saves the one change on letting go, and is no press on the entry", async () => {
    render(rail({ onMove }));
    const orchard = place("Orchard");
    fireEvent.pointerDown(entry("Orchard"), { button: 0, buttons: 1, clientY: 400 });
    move(orchard, 400 - RAIL_STEP_PX);
    expect(orchard).toHaveAttribute("data-lifted");
    expect([shift("Orchard"), shift(/^Harbour/), shift(/^All/)]).toEqual([-RAIL_STEP_PX, RAIL_STEP_PX, 0]);
    fireEvent.pointerUp(orchard, { button: 0 });
    fireEvent.click(entry("Orchard"), { button: 0 });
    expect(onMove.mock.calls).toEqual([[{ op: "move", entry: { kind: "project", ref: "p-orchard" }, before: { kind: "project", ref: "p-harbour" } }]]);
    expect(onPress).not.toHaveBeenCalled();
    expect(orchard).not.toHaveAttribute("data-lifted");
    expect(shift(/^Harbour/)).toBe(0);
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
    fireEvent.pointerUp(place("Orchard"), { button: 0 });
    fireEvent.click(entry("Orchard"), { button: 0 });
    expect(onMove).not.toHaveBeenCalled();
    expect(onPress).not.toHaveBeenCalled();
  });

  it.each([["a finger", "Orchard", "touch"], ["an entry that has no place to move to", /^Trash/, "mouse"]])("does nothing with %s", (_, name, pointerType) => {
    render(rail({ onMove }));
    fireEvent.pointerDown(entry(name), { pointerType, button: 0, buttons: 1, clientY: 400 });
    move(place(name), 300, pointerType);
    expect(document.querySelector("[data-lifted]")).toBeNull();
    fireEvent.pointerUp(place(name), { pointerType, button: 0 });
    expect(onMove).not.toHaveBeenCalled();
  });

  it("never goes past the ends of its group, nor takes the place of the project passing through", () => {
    const { middle } = groups({ projects: { current: project("p-kiln", "Kiln"), pinned: [HARBOUR, ORCHARD] } });
    const [all, kiln, harbour] = middle;
    const far = railDragPreview(middle, harbour!, -10_000);
    expect(far.shifts.get("project:p-harbour")).toBe(-2 * RAIL_STEP_PX);
    expect(far.change).toMatchObject({ before: { kind: "builtin", ref: "all" } });
    // All goes down one, and the project passing through stays directly after it.
    expect([all, kiln].map((other) => far.shifts.get(appRailEntryKey(other!)))).toEqual([RAIL_STEP_PX, RAIL_STEP_PX]);
    expect(railDragPreview(middle, harbour!, -RAIL_STEP_PX).change).toBeNull();
  });

  it("resets scroll when starting a drag on sticky All and drops sticky while lifted, without scrolling on a plain click", () => {
    render(rail({ onMove }));
    const scroller = document.querySelector<HTMLElement>("[data-app-rail-scroller]")!;
    scroller.style.overflowY = "auto";
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 200 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 500 });
    scroller.scrollTop = 140;
    const allItem = place(/^All/);
    // A plain click leaves scrollTop alone.
    fireEvent.pointerDown(entry(/^All/), { button: 0, buttons: 1, clientY: 100 });
    fireEvent.pointerUp(allItem, { button: 0 });
    expect(scroller.scrollTop).toBe(140);

    // Dragging sticky All resets scrollTop to 0 and drops sticky/bg-sidebar while lifted.
    fireEvent.pointerDown(entry(/^All/), { button: 0, buttons: 1, clientY: 100 });
    move(allItem, 100 + RAIL_STEP_PX);
    expect(scroller.scrollTop).toBe(0);
    expect(allItem).toHaveAttribute("data-lifted");
    expect(allItem).not.toHaveClass("sticky");
    expect(allItem).not.toHaveClass("bg-sidebar");
    fireEvent.pointerUp(allItem, { button: 0 });
    expect(onMove.mock.calls).toEqual([[{ op: "move", entry: { kind: "builtin", ref: "all" }, before: { kind: "project", ref: "p-orchard" } }]]);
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
    const tiles = styles("nav [data-sidebar-touch-target]");
    expect(tiles).toHaveLength(13);
    expect(new Set(tiles).size).toBe(1);
    expect(tiles[0]).toMatch(/^height: \d+px;$/);
    const pictures = styles("nav [data-app-rail-picture]");
    expect(pictures).toHaveLength(13);
    expect(new Set(pictures).size).toBe(1);
    expect(pictures[0]).toMatch(/height: \d+px;/);
    // The same distance in all three groups, and before the plus.
    const lists = [...document.querySelectorAll("nav ul"), document.querySelector("[data-app-rail-scroller] > div")!];
    expect(lists).toHaveLength(4);
    for (const list of lists) expect(list).toHaveClass("flex", "flex-col", RAIL_GAP);
  });

  it("keeps its name to one line, and says the whole of a cut one on resting", () => {
    const widths = { scrollWidth: 90, clientWidth: 60 };
    const spies = Object.entries(widths).map(([key, value]) =>
      vi.spyOn(Element.prototype, key as keyof typeof widths, "get").mockImplementation(function (this: Element) {
        return this.textContent === "Harbour Works" ? value : 60;
      }));
    try {
      render(rail());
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
    [...document.querySelectorAll("nav [data-app-rail-entry] [data-sidebar-touch-target].bg-sidebar-primary")].map(
      (el) => el.querySelector("[data-app-rail-name]")?.textContent?.trim(),
    );

  it("lights exactly one entry across every kind of route, both under All and in a project", () => {
    const cases: Array<{ pathname: string; underAll: string; inHarbour: string }> = [
      // Chats (including new empty chats and /new-chat)
      { pathname: "/", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/chat", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/chat/wren", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/new-chat", underAll: "Chats", inHarbour: "Chats" },
      { pathname: "/chat/agent/researcher/aa/cap-2", underAll: "Chats", inHarbour: "Chats" },
      // Pinned chat on the rail
      { pathname: "/chat/agent/marlow/aa/fair-1", underAll: "Summer fair plans", inHarbour: "Summer fair plans" },
      // Dashboard and every Dashboard subpage light the project or All (never Dashboard itself)
      { pathname: "/dashboard", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/manage/flows", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/jobs", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/jobs/job-1", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/cron", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/manage/active-agents/by-project", underAll: "All", inHarbour: "Harbour Works" },
      // Manage and every Manage subpage light the project or All (never Manage itself)
      { pathname: "/agents", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/agents/wren", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/manage/teams", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/project", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/manage/memories", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/workspaces", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/manage/contacts", underAll: "All", inHarbour: "Harbour Works" },
      { pathname: "/apps", underAll: "All", inHarbour: "Harbour Works" },
      // Items belonging to no project light their own entry alone
      { pathname: "/inbox", underAll: "Inbox", inHarbour: "Inbox" },
      { pathname: "/inbox/entry-1", underAll: "Inbox", inHarbour: "Inbox" },
      { pathname: "/search", underAll: "Search", inHarbour: "Search" },
      { pathname: "/trash", underAll: "Trash", inHarbour: "Trash" },
      { pathname: "/pages/tides", underAll: "Tide Tables", inHarbour: "Tide Tables" },
    ];

    for (const { pathname, underAll, inHarbour } of cases) {
      const view = render(
        rail({
          groups: groups({
            pathname,
            chats: [pinnedChat],
            projects: { current: null, pinned: [HARBOUR, ORCHARD] },
          }),
        }),
      );
      expect(litNames(), `${pathname} under All`).toEqual([underAll]);

      view.rerender(
        rail({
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

  it("falls back to Dashboard or Manage when projects are switched off", () => {
    const view = render(rail({ groups: groups({ pathname: "/dashboard", projects: null }) }));
    expect(litNames()).toEqual(["Dashboard"]);
    view.rerender(rail({ groups: groups({ pathname: "/agents", projects: null }) }));
    expect(litNames()).toEqual(["Manage"]);
  });

  it("lights the clicked project or All on a chat when preferProject is set", () => {
    const view = render(
      rail({
        preferProject: true,
        groups: groups({
          pathname: "/chat/agent/marlow/aa/fair-1",
          chats: [pinnedChat],
          projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
        }),
      }),
    );
    expect(litNames()).toEqual(["Harbour Works"]);

    view.rerender(
      rail({
        preferProject: true,
        groups: groups({
          pathname: "/chat/agent/researcher/aa/cap-2",
          chats: [pinnedChat],
          projects: { current: null, pinned: [HARBOUR, ORCHARD] },
        }),
      }),
    );
    expect(litNames()).toEqual(["All"]);
  });

  it("keeps All able to open the project switcher on a chat even when Chats (not All) is lit", async () => {
    const switcher: AppRailProps["switcher"] = (close) => <button type="button" onClick={close}>Switch menu</button>;
    render(
      rail({
        switcher,
        groups: groups({ pathname: "/", projects: { current: null, pinned: [HARBOUR, ORCHARD] } }),
      }),
    );
    expect(litNames()).toEqual(["Chats"]);
    const all = entry(/^All/);
    expect(all).not.toHaveClass("bg-sidebar-primary");
    expect(all).toHaveAttribute("title", "All, switch project");
    expect(all).toHaveAttribute("aria-haspopup", "dialog");
    press(all);
    await pass(1);
    expect(screen.getByRole("dialog", { name: "Switch project" })).toBeInTheDocument();
  });

  it("keeps a single lit entry in the phone drawer across listed chats, sections, and project clicks", () => {
    const chatGroups = groups({
      pathname: "/chat/agent/marlow/aa/fair-1",
      chats: [pinnedChat],
      projects: { current: HARBOUR, pinned: [HARBOUR, ORCHARD] },
    });
    const view = render(rail({ presentation: "drawer", groups: chatGroups }));
    expect(litNames()).toEqual(["Summer fair plans"]);

    view.rerender(rail({ presentation: "drawer", groups: chatGroups, listed: "manage" }));
    expect(litNames()).toEqual(["Manage"]);

    view.rerender(rail({ presentation: "drawer", groups: chatGroups, listed: "chats", preferProject: true }));
    expect(litNames()).toEqual(["Harbour Works"]);

    view.rerender(rail({ presentation: "drawer", groups: chatGroups, listed: "chats", preferProject: false }));
    expect(litNames()).toEqual(["Summer fair plans"]);
  });
});

describe("AppRailTile", () => {
  it("gives an icon's tile the strip's own tone on a chosen and on a rested entry, where the quiet one would vanish", () => {
    render(rail());
    expect(entry(/^Chats/).querySelector("[data-entry-picture]")).toHaveClass("bg-[hsl(var(--entry-tile,var(--tile-chip)))]");
    expect(entry(/^Chats/)).toHaveClass("[--entry-tile:var(--sidebar-background)]");
    expect(entry("Search")).not.toHaveClass("[--entry-tile:var(--sidebar-background)]");
    expect(entry("Search")).toHaveClass("hover:[--entry-tile:var(--sidebar-background)]");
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
  });

  it("draws the person's card with the face it is given", () => {
    render(
      <MemoryRouter>
        <AppRailTile entry={{ name: "Robin", current: false, here: false, look: { kind: "face", face: <span data-testid="face">R</span> } }} />
      </MemoryRouter>,
    );
    expect(within(screen.getByRole("button", { name: "Robin" })).getByTestId("face")).toBeInTheDocument();
  });

  it("says what it is told to on resting and to a screen reader, before its own name", () => {
    render(
      <MemoryRouter>
        <AppRailTile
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
  });
});
