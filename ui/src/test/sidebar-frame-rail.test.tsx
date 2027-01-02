/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShellListProvider } from "@/components/shell/shell-list";
import { RAIL_TIGHT_MAX_PX, SidebarFrame } from "@/components/sidebar/SidebarFrame";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { pageHasChatList } from "@/components/sidebar/page-chat-list";
import { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_HIDDEN_STORAGE_KEY, SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { PEEK_CLOSE_MS, PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";

/** The page frame with an app rail in its place: which pages have the chat list, what floats, and tight space. */

const RAIL_PX = RAIL_STRIP_PX.desktop;
const LIST_PX = SIDEBAR_DEFAULT_WIDTH;
const HEIGHT = 800;

function Frame() {
  const { hidden, overrideHidden, setPeeking } = useSidebarCollapse();
  const rail = (
    <>
      <button type="button" aria-haspopup="menu">Dashboard</button>
      <button type="button" onClick={() => setPeeking(false)}>Chats</button>
    </>
  );
  return (
    <SidebarFrame
      rail={{ width: RAIL_PX, content: rail }}
      hidden={hidden || overrideHidden}
      onClickCapture={() => {}}
    >
      <p data-testid="chat-list">chats</p>
    </SidebarFrame>
  );
}

function Controls() {
  const navigate = useNavigate();
  const { requestHide, setPreviewActive } = useSidebarCollapse();
  return (
    <>
      <button type="button" onClick={() => navigate("/dashboard")}>to the dashboard</button>
      <button type="button" onClick={() => navigate("/chat/agent/main/aa/one")}>to a chat</button>
      <button type="button" onClick={() => { requestHide(); setPreviewActive(true); }}>open tabs</button>
      <button type="button" onClick={() => requestHide()}>open the side chat</button>
    </>
  );
}

const shell = (path: string, previewExpected = false): ReactNode => (
  <MemoryRouter initialEntries={[path]}>
    <SidebarCollapseProvider previewExpected={previewExpected}>
      <ShellListProvider>
        <Frame />
        <Controls />
      </ShellListProvider>
    </SidebarCollapseProvider>
  </MemoryRouter>
);

const aside = () => document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
const rail = () => document.querySelector<HTMLElement>("[data-shell-rail-place]")!;
const icon = () => document.querySelector<HTMLButtonElement>("[data-sidebar-toggle]");
const listState = () => aside().getAttribute("data-sidebar-state");
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

/** jsdom lays nothing out: the boxes the controller measures, as the frame's classes and styles place them. */
function layOut() {
  const box = (el: HTMLElement, left: number, width: number) =>
    Object.defineProperties(el, {
      offsetLeft: { value: left, configurable: true },
      offsetTop: { value: 0, configurable: true },
      offsetWidth: { value: width, configurable: true },
      offsetHeight: { value: HEIGHT, configurable: true },
    });
  box(rail(), 0, RAIL_PX);
  box(aside(), RAIL_PX, LIST_PX);
  if (icon()) icon()!.getBoundingClientRect = () => ({ left: 12, top: 9, right: 42, bottom: 39 }) as DOMRect;
}

function pointer(type: "pointermove" | "pointerdown", target: EventTarget, x = 0, y = 0) {
  const event = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  act(() => {
    target.dispatchEvent(event);
  });
}
const moveTo = (x: number, y: number) => pointer("pointermove", document, x, y);
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
function restOnIcon() {
  moveTo(20, 20);
  wait(PEEK_OPEN_MS);
}

const windowWidth = window.innerWidth;
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  window.innerWidth = 1600;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.innerWidth = windowWidth;
});

describe("which pages have the chat list", () => {
  it.each(["/", "/chat/main", "/chat/agent/main/aa/one", "/new-chat"])("%s has it", (path) => {
    expect(pageHasChatList(path)).toBe(true);
  });

  it.each(["/dashboard", "/inbox", "/jobs", "/jobs/one", "/search", "/agents/main", "/pages/tides", "/trash"])("%s has none", (path) => {
    expect(pageHasChatList(path)).toBe(false);
  });

  it("keeps the same list mounted, and the rail in place, from a chat to a page without one and back", () => {
    render(shell("/"));
    const list = screen.getByTestId("chat-list");
    expect(listState()).toBe("pinned");

    press("to the dashboard");
    expect(listState()).toBe("hidden");
    expect(aside()).toHaveAttribute("inert");
    expect(rail()).toHaveAttribute("data-shell-rail-place", "pinned");
    expect(icon()).toBeNull();

    press("to a chat");
    expect(listState()).toBe("pinned");
    expect(icon()).toBeEnabled();
    expect(screen.getByTestId("chat-list")).toBe(list);
    // Going to a page with no list is not the person hiding it.
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  it("does not float the list out on a page without one, and drops one that floats on the way there", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
    render(shell("/"));
    layOut();
    restOnIcon();
    expect(listState()).toBe("peek");
    press("to the dashboard");
    restOnIcon();
    wait(1000);
    expect(listState()).toBe("hidden");
    press("to a chat");
    expect(listState()).toBe("hidden");
  });
});

it("has the rail's hairline at the list's right edge while it is in place, and only its shadow while it floats", () => {
  render(shell("/"));
  layOut();
  expect(aside()).toHaveClass("border-r", "border-sidebar-border");
  fireEvent.click(icon()!);
  expect(aside()).not.toHaveClass("border-r");
  restOnIcon();
  expect(listState()).toBe("peek");
  expect(aside()).toHaveClass("shadow-floating");
  expect(aside()).not.toHaveClass("border-r");
});

describe("the float beside the rail", () => {
  beforeEach(() => localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1"));

  it("comes out beside the rail, from under its edge", () => {
    render(shell("/"));
    layOut();
    restOnIcon();
    expect(aside().style.left).toBe(`${RAIL_PX}px`);
    expect(aside()).toHaveClass("z-40");
    expect(rail()).toHaveClass("z-[45]");
  });

  it("stays out over the rail and the list as one box, the icon included, and closes past both", () => {
    render(shell("/"));
    layOut();
    restOnIcon();
    for (const [x, y] of [[20, 20], [30, 600], [RAIL_PX + 100, 400]]) {
      moveTo(x, y);
      wait(1000);
      expect(listState(), `${x},${y}`).toBe("peek");
    }
    moveTo(RAIL_PX + LIST_PX + 40, 400);
    wait(PEEK_CLOSE_MS);
    expect(listState()).toBe("hidden");
  });

  it("is not pinned by a menu opened from the rail, which stands still", () => {
    render(shell("/"));
    layOut();
    restOnIcon();
    pointer("pointerdown", screen.getByRole("button", { name: "Dashboard" }));
    expect(listState()).toBe("peek");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("1");
  });
});

describe("the icon's place", () => {
  /** How far the holder is moved from its 12px, and its left edge in the viewport. */
  const moved = () => document.querySelector<HTMLElement>("[data-sidebar-toggle-holder]")!.style.getPropertyValue("--tw-translate-x");
  const left = () => 12 + Number.parseFloat(moved());
  /** 10px past the ribbon's right edge. */
  const besideRibbon = () => expect(left()).toBe(RAIL_PX + 10);

  it("stands 10px past the ribbon with the list open, hidden and floating, and is not shown on a page with no list", () => {
    render(shell("/chat/agent/main/aa/one"));
    layOut();
    besideRibbon();
    const place = moved();
    fireEvent.click(icon()!);
    expect(listState()).toBe("hidden");
    expect(moved()).toBe(place);
    restOnIcon();
    expect(listState()).toBe("peek");
    expect(moved()).toBe(place);
    press("to the dashboard");
    expect(icon()).toBeNull();
  });

  it("floats at the far left in tight space while hidden, and moves past the ribbon when it slides out while staying open", () => {
    window.innerWidth = RAIL_TIGHT_MAX_PX;
    render(shell("/chat/agent/main/aa/one"));
    layOut();
    press("open tabs");
    expect(moved()).toBe("");
    restOnIcon();
    expect(rail()).toHaveAttribute("data-shell-rail-place", "peek");
    besideRibbon();
    // Pointer is still over the rail (20, 20), so moving the icon never closes the float.
    moveTo(20, 20);
    wait(PEEK_CLOSE_MS + 100);
    expect(rail()).toHaveAttribute("data-shell-rail-place", "peek");
  });
});

describe("tight space: tabs open in a narrow window", () => {
  function openTabsAt(width: number) {
    window.innerWidth = width;
    render(shell("/chat/agent/main/aa/one"));
    layOut();
    press("open tabs");
  }

  it("leaves the rail in place in a wider window, where only the list floats", () => {
    openTabsAt(RAIL_TIGHT_MAX_PX + 1);
    expect(rail()).toHaveAttribute("data-shell-rail-place", "pinned");
    expect(rail()).not.toHaveAttribute("inert");
    expect(listState()).toBe("hidden");
  });

  it("takes the rail off the page with the list, and floats the two out as one piece", () => {
    openTabsAt(RAIL_TIGHT_MAX_PX);
    const away = `${-(RAIL_PX + LIST_PX)}px`;
    expect(rail()).toHaveAttribute("data-shell-rail-place", "hidden");
    expect(rail()).toHaveAttribute("inert");
    expect(rail().style.getPropertyValue("--tw-translate-x")).toBe(away);
    expect(aside().style.getPropertyValue("--tw-translate-x")).toBe(away);

    restOnIcon();
    expect(rail()).toHaveAttribute("data-shell-rail-place", "peek");
    expect(rail()).not.toHaveAttribute("inert");
    expect(listState()).toBe("peek");
    expect(rail().style.getPropertyValue("--tw-translate-x")).toBe("");

    moveTo(700, 400);
    wait(PEEK_CLOSE_MS);
    expect(rail()).toHaveAttribute("data-shell-rail-place", "hidden");
    expect(listState()).toBe("hidden");
  });

  it("is there from the first render of a chat that had tabs, before the chat is drawn, on a load and on a move to it", () => {
    window.innerWidth = RAIL_TIGHT_MAX_PX;
    const loaded = render(shell("/chat/agent/main/aa/one", true));
    expect(rail()).toHaveAttribute("data-shell-rail-place", "hidden");
    loaded.unmount();

    const moved = render(shell("/chat/agent/main/aa/one"));
    expect(rail()).toHaveAttribute("data-shell-rail-place", "pinned");
    moved.rerender(shell("/chat/agent/main/aa/one", true));
    expect(rail()).toHaveAttribute("data-shell-rail-place", "hidden");
  });

  it("is not the side chat's: only the list floats there", () => {
    window.innerWidth = RAIL_TIGHT_MAX_PX;
    render(shell("/chat/agent/main/aa/one"));
    press("open the side chat");
    expect(rail()).toHaveAttribute("data-shell-rail-place", "pinned");
    expect(listState()).toBe("hidden");
  });

  it("floats out again from the icon after a menu held it and an entry on the rail closed it", () => {
    openTabsAt(RAIL_TIGHT_MAX_PX);
    restOnIcon();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Dashboard" }));
    press("Chats");
    expect(listState()).toBe("hidden");
    moveTo(700, 400);
    restOnIcon();
    expect(listState()).toBe("peek");
    // The old hold is gone too: the pointer leaving closes it.
    moveTo(700, 400);
    wait(PEEK_CLOSE_MS);
    expect(listState()).toBe("hidden");
  });

  it("closes both ribbon and list when the pointer leaves straight onto an open tab frame", () => {
    openTabsAt(RAIL_TIGHT_MAX_PX);
    restOnIcon();
    expect(rail()).toHaveAttribute("data-shell-rail-place", "peek");
    expect(listState()).toBe("peek");

    const leave = new MouseEvent("pointerout", { bubbles: true, relatedTarget: null });
    Object.defineProperty(leave, "pointerType", { value: "mouse" });
    act(() => {
      aside().dispatchEvent(leave);
    });
    wait(PEEK_CLOSE_MS - 1);
    expect(rail()).toHaveAttribute("data-shell-rail-place", "peek");
    wait(1);
    expect(rail()).toHaveAttribute("data-shell-rail-place", "hidden");
    expect(listState()).toBe("hidden");
  });

  it("holds the two out while a menu opened from the rail is up", () => {
    openTabsAt(RAIL_TIGHT_MAX_PX);
    restOnIcon();
    pointer("pointerdown", screen.getByRole("button", { name: "Dashboard" }));
    moveTo(700, 400);
    wait(1000);
    expect(rail()).toHaveAttribute("data-shell-rail-place", "peek");
  });

  it("shields tab iframes while floating in tight space and lifts the shield immediately on leave or external close", () => {
    openTabsAt(RAIL_TIGHT_MAX_PX);
    expect(document.documentElement.hasAttribute("data-sidebar-peek-shield")).toBe(false);

    restOnIcon();
    expect(rail()).toHaveAttribute("data-shell-rail-place", "peek");
    expect(document.documentElement.hasAttribute("data-sidebar-peek-shield")).toBe(true);

    moveTo(700, 400);
    expect(document.documentElement.hasAttribute("data-sidebar-peek-shield")).toBe(false);
    wait(PEEK_CLOSE_MS - 1);
    expect(listState()).toBe("peek");
    wait(1);
    expect(listState()).toBe("hidden");

    restOnIcon();
    expect(document.documentElement.hasAttribute("data-sidebar-peek-shield")).toBe(true);
    press("Chats");
    expect(listState()).toBe("hidden");
    expect(document.documentElement.hasAttribute("data-sidebar-peek-shield")).toBe(false);
  });
});
