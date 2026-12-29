/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useEffect, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";
import {
  PEEK_CLOSE_MS,
  PEEK_OPEN_MS,
  sidebarRestingBox,
  useSidebarPeek,
} from "@/hooks/useSidebarPeek";

/**
 * The mock's geometry (private-repo/1p/plans/ui-shell/details/shell-mock.html, single column): the
 * icon 30px square at (12, 9), inside a 272px wide sidebar whose row starts
 * at the viewport origin. jsdom lays nothing out, so the boxes are stubbed.
 */
const ICON = { left: 12, top: 9, right: 42, bottom: 39 };
const SIDE = { width: 272, height: 800 };

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function layoutBox(el: HTMLElement, box: { left: number; top: number; width: number; height: number }) {
  Object.defineProperties(el, {
    offsetLeft: { value: box.left, configurable: true },
    offsetTop: { value: box.top, configurable: true },
    offsetWidth: { value: box.width, configurable: true },
    offsetHeight: { value: box.height, configurable: true },
  });
}

// jsdom 20 has no PointerEvent; the hook reads only pointerType and the
// client coordinates, which a MouseEvent carries.
function pointerMove(x: number, y: number, pointerType = "mouse") {
  const event = new MouseEvent("pointermove", { clientX: x, clientY: y, bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  act(() => {
    document.dispatchEvent(event);
  });
}

function pointerOut(target: EventTarget, relatedTarget: EventTarget | null, pointerType = "mouse") {
  const event = new MouseEvent("pointerout", { bubbles: true, relatedTarget });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  act(() => {
    target.dispatchEvent(event);
  });
}

function pointerDown(
  target: Element,
  { pointerType = "mouse", ctrlKey = false, metaKey = false }: { pointerType?: string; ctrlKey?: boolean; metaKey?: boolean } = {},
) {
  const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, ctrlKey, metaKey });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  act(() => {
    target.dispatchEvent(event);
  });
}

const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

const wrapper = ({ children }: { children: ReactNode }) => (
  <SidebarCollapseProvider>{children}</SidebarCollapseProvider>
);

function mountPeek() {
  const icon = document.createElement("button");
  icon.getBoundingClientRect = () => rect(ICON.left, ICON.top, 30, 30);
  const aside = document.createElement("aside");
  layoutBox(aside, { left: 0, top: 0, ...SIDE });
  // Off the page, as the hidden sidebar's transformed rect is: a controller
  // that measured it would read every pointer as outside and close at once.
  aside.getBoundingClientRect = () => rect(-SIDE.width, 0, SIDE.width, SIDE.height);
  document.body.append(icon, aside);
  const iconRef = { current: icon };
  const asideRef = { current: aside };
  const hook = renderHook(
    () => {
      useSidebarPeek({ iconRef, asideRef });
      return useSidebarCollapse();
    },
    { wrapper },
  );
  return { ...hook, icon, aside };
}

function openByDwell(): void {
  pointerMove(20, 20);
  advance(PEEK_OPEN_MS);
}

describe("useSidebarPeek", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
    delete document.documentElement.dataset.sidebarPeekShield;
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it("carries the mock's timings", () => {
    expect(PEEK_OPEN_MS).toBe(250);
    expect(PEEK_CLOSE_MS).toBe(150);
  });

  it("does nothing when the pointer only passes over the icon", () => {
    const { result } = mountPeek();

    pointerMove(20, 20);
    advance(PEEK_OPEN_MS - 1);
    pointerMove(400, 300);
    advance(1000);

    expect(result.current.peeking).toBe(false);
  });

  it("opens once the pointer has rested on the icon for the dwell", () => {
    const { result } = mountPeek();

    pointerMove(20, 20);
    advance(PEEK_OPEN_MS - 1);
    expect(result.current.peeking).toBe(false);

    // Moving within the icon is still resting on it: the dwell keeps counting.
    pointerMove(30, 25);
    advance(1);
    expect(result.current.peeking).toBe(true);
  });

  it("does not flap when the sidebar arrives under the pointer", () => {
    const { result } = mountPeek();
    openByDwell();
    expect(result.current.peeking).toBe(true);

    // The sidebar slid in under the pointer, which has not moved off the icon,
    // and the icon sits inside the sidebar's box: no leave, no close.
    pointerMove(20, 20);
    advance(1000);
    expect(result.current.peeking).toBe(true);

    // Anywhere over the sidebar keeps it, not only the icon.
    pointerMove(200, 500);
    advance(1000);
    expect(result.current.peeking).toBe(true);
  });

  it("measures the sidebar's box from layout, never from its sliding rect", () => {
    const row = document.createElement("div");
    row.getBoundingClientRect = () => rect(0, 40, 1200, 800);
    const aside = document.createElement("aside");
    layoutBox(aside, { left: 0, top: 0, ...SIDE });
    Object.defineProperty(aside, "offsetParent", { value: row, configurable: true });
    aside.getBoundingClientRect = () => rect(-SIDE.width, 40, SIDE.width, SIDE.height);

    // The row (with something above it, like the debug panel) places the box.
    expect(sidebarRestingBox(aside)).toEqual({ left: 0, top: 40, right: 272, bottom: 840 });

    const { result, aside: mounted } = mountPeek();
    Object.defineProperty(mounted, "offsetParent", { value: row, configurable: true });
    openByDwell();

    pointerMove(100, 60);
    advance(1000);
    expect(result.current.peeking).toBe(true);

    // Above the row is outside the box, whatever the transformed rect says.
    pointerMove(100, 20);
    advance(PEEK_CLOSE_MS);
    expect(result.current.peeking).toBe(false);
  });

  it("closes a grace after the pointer leaves, and a return within it keeps it open", () => {
    const { result } = mountPeek();
    openByDwell();

    pointerMove(600, 300);
    advance(PEEK_CLOSE_MS - 1);
    expect(result.current.peeking).toBe(true);

    pointerMove(100, 300);
    advance(1000);
    expect(result.current.peeking).toBe(true);

    pointerMove(600, 300);
    advance(PEEK_CLOSE_MS);
    expect(result.current.peeking).toBe(false);
  });

  it("closes after the grace when the pointer leaves into an open tab frame, unless it returns, focus is inside, or a menu holds it", () => {
    const { result, aside, icon } = mountPeek();
    const button = document.createElement("button");
    button.setAttribute("aria-haspopup", "menu");
    aside.append(button);
    const iframe = document.createElement("iframe");
    document.body.append(iframe);

    // Leaving directly onto an iframe or out of the document closes after PEEK_CLOSE_MS.
    for (const next of [null, iframe]) {
      openByDwell();
      pointerMove(200, 300);
      pointerOut(aside, next);
      advance(PEEK_CLOSE_MS - 1);
      expect(result.current.peeking).toBe(true);
      advance(1);
      expect(result.current.peeking).toBe(false);
    }

    // Returning within PEEK_CLOSE_MS cancels the close.
    openByDwell();
    pointerOut(aside, null);
    advance(PEEK_CLOSE_MS - 1);
    pointerMove(200, 300);
    advance(1000);
    expect(result.current.peeking).toBe(true);

    // Keyboard focus inside holds the float open even when the pointer enters a tab frame.
    button.focus();
    pointerOut(aside, iframe);
    advance(1000);
    expect(result.current.peeking).toBe(true);
    button.blur();

    // A menu press in float-only mode holds it open even when the pointer enters a tab frame.
    act(() => result.current.requestHide());
    pointerDown(button);
    pointerOut(aside, null);
    advance(1000);
    expect(result.current.peeking).toBe(true);

    // Leaving the icon straight into a frame before PEEK_OPEN_MS cancels the dwell.
    act(() => result.current.setPeeking(false));
    pointerMove(20, 20);
    advance(PEEK_OPEN_MS - 1);
    pointerOut(icon, iframe);
    advance(1000);
    expect(result.current.peeking).toBe(false);

    // Touch pointerout is ignored.
    openByDwell();
    pointerOut(aside, null, "touch");
    advance(1000);
    expect(result.current.peeking).toBe(true);
  });

  it("shields iframes while watching for leave, lifts the shield immediately when leaving or holding, and stays open over a portalled menu", () => {
    const css = readFileSync(path.resolve(__dirname, "../index.css"), "utf8");
    expect(css).toMatch(/html\[data-sidebar-peek-shield\]\s+iframe\s*\{[^}]*pointer-events:\s*none\s*!important/);

    const { result, aside, unmount } = mountPeek();
    const button = document.createElement("button");
    button.setAttribute("aria-haspopup", "menu");
    aside.append(button);
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const menuItem = document.createElement("div");
    menu.append(menuItem);
    document.body.append(menu);

    const shielded = () => document.documentElement.hasAttribute("data-sidebar-peek-shield");
    expect(shielded()).toBe(false);

    // Resting on the icon arms the shield during the dwell so leaving straight onto an OOPIF cancels it.
    pointerMove(20, 20);
    expect(shielded()).toBe(true);
    pointerMove(600, 300);
    expect(shielded()).toBe(false);
    advance(PEEK_OPEN_MS + 100);
    expect(result.current.peeking).toBe(false);

    // Once open, the shield is on so moving onto any out-of-process iframe reaches the parent document.
    openByDwell();
    expect(shielded()).toBe(true);

    // Moving onto a portalled menu opened from the sidebar/ribbon keeps the float open and keeps the shield armed.
    const moveOverMenu = new MouseEvent("pointermove", { clientX: 500, clientY: 200, bubbles: true });
    Object.defineProperty(moveOverMenu, "pointerType", { value: "mouse" });
    act(() => {
      menuItem.dispatchEvent(moveOverMenu);
    });
    advance(PEEK_CLOSE_MS + 100);
    expect(result.current.peeking).toBe(true);
    expect(shielded()).toBe(true);

    // The very first move off the sidebar/menu arms the close timer and lifts the shield immediately so clicks in the frame work.
    pointerMove(600, 300);
    expect(shielded()).toBe(false);
    advance(PEEK_CLOSE_MS - 1);
    expect(result.current.peeking).toBe(true);

    // Returning in time cancels the close and re-arms the shield.
    pointerMove(100, 300);
    expect(shielded()).toBe(true);
    advance(1000);
    expect(result.current.peeking).toBe(true);

    // Keyboard focus inside lifts the shield so the user can click straight into a tab frame.
    act(() => {
      button.focus();
      button.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    expect(shielded()).toBe(false);
    act(() => {
      button.blur();
    });
    pointerMove(100, 300);
    expect(shielded()).toBe(true);

    // Holding the float open for a menu in float-only mode lifts the shield too.
    act(() => result.current.requestHide());
    pointerDown(button);
    expect(shielded()).toBe(false);

    // Closing externally and opening externally (e.g. SidebarToggle click) stay in sync; unmount clears the shield.
    act(() => result.current.setPeeking(false));
    expect(shielded()).toBe(false);
    act(() => result.current.setPeeking(true));
    expect(shielded()).toBe(true);
    unmount();
    expect(shielded()).toBe(false);
  });

  it("changes state exactly once each way per cycle: no flap", () => {
    const transitions: boolean[] = [];
    function Recorder() {
      const { peeking } = useSidebarCollapse();
      useEffect(() => {
        transitions.push(peeking);
      }, [peeking]);
      return null;
    }
    const icon = document.createElement("button");
    icon.getBoundingClientRect = () => rect(ICON.left, ICON.top, 30, 30);
    const aside = document.createElement("aside");
    layoutBox(aside, { left: 0, top: 0, ...SIDE });
    document.body.append(icon, aside);
    const refs = { iconRef: { current: icon }, asideRef: { current: aside } };
    function PeekHost() {
      useSidebarPeek(refs);
      return null;
    }
    render(
      <SidebarCollapseProvider>
        <PeekHost />
        <Recorder />
      </SidebarCollapseProvider>,
    );
    transitions.length = 0;

    // A pass, a dwell, a wander inside, a short step out and back, a leave.
    pointerMove(20, 20);
    advance(100);
    pointerMove(600, 300);
    advance(1000);
    pointerMove(20, 20);
    advance(PEEK_OPEN_MS);
    for (const [x, y] of [[20, 20], [60, 200], [200, 700], [271, 10]]) {
      pointerMove(x, y);
      advance(40);
    }
    pointerMove(600, 300);
    advance(PEEK_CLOSE_MS - 1);
    pointerMove(100, 300);
    advance(500);
    pointerMove(600, 300);
    advance(PEEK_CLOSE_MS);
    advance(1000);

    expect(transitions).toEqual([true, false]);
  });

  it("ignores touch pointers", () => {
    const { result } = mountPeek();

    pointerMove(20, 20, "touch");
    advance(1000);
    expect(result.current.peeking).toBe(false);
  });

  it("closes when the window loses focus or the tab hides", () => {
    const { result } = mountPeek();

    openByDwell();
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(result.current.peeking).toBe(false);

    openByDwell();
    expect(result.current.peeking).toBe(true);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current.peeking).toBe(false);
  });

  it("drops a pending dwell and an open peek the moment the sidebar pins", () => {
    const { result } = mountPeek();

    pointerMove(20, 20);
    advance(100);
    act(() => result.current.setHidden(false));
    advance(1000);
    expect(result.current.peeking).toBe(false);
    expect(result.current.hidden).toBe(false);

    act(() => result.current.setHidden(true));
    openByDwell();
    expect(result.current.peeking).toBe(true);
    act(() => result.current.setHidden(false));
    expect(result.current.peeking).toBe(false);
  });

  describe("a menu opened from inside the peek pins the sidebar first", () => {
    // Shell audit: Radix opens a dropdown on pointerdown and blocks pointer
    // events on body, so no click reached the aside's pin, and a right-click
    // raises no click at all. Moving onto the menu then closed the peek under
    // it, leaving the menu over a hidden, inert sidebar.
    function mountWithControls() {
      const peek = mountPeek();
      const trigger = document.createElement("button");
      trigger.setAttribute("aria-haspopup", "menu");
      const glyph = document.createElement("span");
      trigger.append(glyph);
      const link = document.createElement("a");
      link.href = "/dashboard";
      const row = document.createElement("div");
      peek.aside.append(trigger, link, row);
      return { ...peek, trigger, glyph, link, row };
    }

    it("pins on a press on a popup trigger, the account menu's or a row's dots, from any part of it", () => {
      const { result, glyph } = mountWithControls();
      openByDwell();
      expect(result.current.peeking).toBe(true);

      pointerDown(glyph);
      expect(result.current.hidden).toBe(false);
      expect(result.current.peeking).toBe(false);
      expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
      // Pinned, the pointer may go anywhere: the menu stays with the sidebar.
      pointerMove(700, 300);
      advance(1000);
      expect(result.current.hidden).toBe(false);
    });

    it("pins on a right-click anywhere inside it", () => {
      const { result, row } = mountWithControls();
      openByDwell();

      act(() => {
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
      });
      expect(result.current.hidden).toBe(false);
      expect(result.current.peeking).toBe(false);
    });

    it("pins on a Ctrl or Cmd press, which starts selection on a chat row (B40)", () => {
      for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
        const { result, row, unmount } = mountWithControls();
        openByDwell();
        pointerDown(row, modifier);
        expect(result.current.hidden, JSON.stringify(modifier)).toBe(false);
        unmount();
        document.body.replaceChildren();
        localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
      }
    });

    it("leaves a plain press to the aside's own click pin, and ignores presses outside it and touch", () => {
      const { result, link, trigger } = mountWithControls();
      openByDwell();

      // A plain press on a link: the click that follows pins and defers the
      // navigation (useSidebarRailState); pinning here would skip that.
      pointerDown(link);
      expect(result.current.hidden).toBe(true);
      expect(result.current.peeking).toBe(true);

      const outsideTrigger = document.createElement("button");
      outsideTrigger.setAttribute("aria-haspopup", "menu");
      document.body.append(outsideTrigger);
      pointerDown(outsideTrigger);
      act(() => {
        outsideTrigger.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      pointerDown(trigger, { pointerType: "touch" });
      expect(result.current.hidden).toBe(true);
      expect(result.current.peeking).toBe(true);
    });

    it("does nothing while the sidebar is hidden and not peeking", () => {
      const { result, trigger, row } = mountWithControls();

      pointerDown(trigger);
      act(() => {
        row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      });
      expect(result.current.hidden).toBe(true);
      expect(result.current.peeking).toBe(false);
    });
  });

  it("listens to nothing while the sidebar is pinned", () => {
    localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
    const { result } = mountPeek();

    pointerMove(20, 20);
    advance(1000);
    expect(result.current.peeking).toBe(false);
  });

  it("floats the sidebar while a wide preview (tabs) has its room, and never pins it there (private-repo/1p/plans/panels/)", () => {
    const { result } = mountPeek();
    act(() => result.current.requestHide());

    pointerMove(20, 20);
    advance(PEEK_OPEN_MS);
    expect(result.current.peeking).toBe(true);
    expect(result.current.overrideHidden).toBe(true);
  });

  it("clears its timers on unmount", () => {
    const icon = document.createElement("button");
    icon.getBoundingClientRect = () => rect(ICON.left, ICON.top, 30, 30);
    const aside = document.createElement("aside");
    layoutBox(aside, { left: 0, top: 0, ...SIDE });
    document.body.append(icon, aside);
    const refs = { iconRef: { current: icon }, asideRef: { current: aside } };

    function PeekHost() {
      useSidebarPeek(refs);
      return null;
    }
    function Harness() {
      const [mounted, setMounted] = useState(true);
      const { peeking } = useSidebarCollapse();
      return (
        <>
          {mounted ? <PeekHost /> : null}
          <output data-testid="peeking">{String(peeking)}</output>
          <button type="button" onClick={() => setMounted(false)}>Unmount</button>
        </>
      );
    }
    render(
      <SidebarCollapseProvider>
        <Harness />
      </SidebarCollapseProvider>,
    );

    // The dwell is counting when the host goes; its timer must go with it.
    pointerMove(20, 20);
    fireEvent.click(screen.getByRole("button", { name: "Unmount" }));
    advance(1000);
    expect(screen.getByTestId("peeking").textContent).toBe("false");
  });
});
