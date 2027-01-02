/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresentationProvider } from "@/contexts/PresentationContext";
import { SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { ShellListProvider } from "@/components/shell/shell-list";
import { SidebarFrame, RAIL_TIGHT_MAX_PX } from "@/components/sidebar/SidebarFrame";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { SidekickWindowBridge } from "@/components/sidekick/SidekickWindowBridge";
import { ShellCorner } from "@/components/shell/ShellCorner";
import { GatewayContext } from "@/gateway/store";
import { PEEK_CLOSE_MS, PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";
import {
  SIDEKICK_FULLSCREEN_ATTR,
  SIDEKICK_NO_DRAG_ATTR,
  SIDEKICK_PEEKING_ATTR,
  SIDEKICK_THEME_ATTR,
  SIDEKICK_TIGHT_ATTR,
  SIDEKICK_TITLEBAR_ATTR,
  SIDEKICK_WINDOW_ATTR,
  SIDEKICK_WINDOW_STATE_EVENT,
  SIDEKICK_WINDOWS_CAPTION_RIGHT_FALLBACK_PX,
  clipRectToBand,
  collectSidekickRegions,
  isInMacCaptionCorner,
  pruneContainedRects,
  readSidekickCaptionRightPx,
  shellCornerRightInsetPx,
  type SidekickHostWindow,
} from "@/lib/sidekick-desktop-window";

const stubs = vi.hoisted(() => ({
  isMobile: false,
  provider: {
    accounts: [] as unknown,
    chips: [],
    alertCount: 0,
    hasProviderAlert: false,
    shouldAnimateProviderAlert: false,
    providerAttentionKey: "",
    handleOpenChange: () => {},
  },
  resources: { data: null as unknown },
}));

vi.mock("@/components/OperatorInbox", () => ({
  default: () => <button type="button" data-testid="item-bell" data-shell-bell="">bell</button>,
}));
vi.mock("@/components/shell/provider-status/useProviderStatus", () => ({
  useProviderStatus: () => stubs.provider,
}));
vi.mock("@/components/shell/provider-status/ProviderStatusIndicator", () => ({
  ProviderStatusIndicator: () => <button type="button" data-testid="item-providers">providers</button>,
}));
vi.mock("@/components/system-resources/SystemResourcesChip", () => ({
  SystemResourcesChip: () => <button type="button" data-testid="item-resources">resources</button>,
  compactBytes: (bytes: number) => `${Math.round(bytes / 1024 ** 2)}M`,
  segmentBytes: (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MB`,
}));
vi.mock("@/components/notes/NotesButton", () => ({
  NotesButton: () => <button type="button" data-testid="item-notes">notes</button>,
}));
vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => stubs.resources,
}));
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => stubs.isMobile,
}));

function makeDomRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

class MockGateway {
  status = "connected";
  error: string | null = null;
  request = vi.fn(async () => ({ ok: true, payload: { prefs: {} } }));
  onStatus() {
    return () => undefined;
  }
  on() {
    return () => undefined;
  }
}

const originalInnerWidth = window.innerWidth;

function resetRoot() {
  const root = document.documentElement;
  root.classList.remove("dark");
  for (const attr of [
    SIDEKICK_TITLEBAR_ATTR,
    SIDEKICK_THEME_ATTR,
    SIDEKICK_WINDOW_ATTR,
    SIDEKICK_FULLSCREEN_ATTR,
    SIDEKICK_TIGHT_ATTR,
    SIDEKICK_PEEKING_ATTR,
  ]) {
    root.removeAttribute(attr);
  }
  root.style.removeProperty("--sidekick-caption-left");
  root.style.removeProperty("--sidekick-caption-right");
  root.style.removeProperty("--sidekick-titlebar-h");
  const hostWin = window as SidekickHostWindow;
  delete hostWin.chrome;
  delete hostWin.webkit;
  delete hostWin.__sidekickRegionsOwned;
}

beforeEach(() => {
  resetRoot();
  localStorage.clear();
  window.innerWidth = 1280;
});

afterEach(() => {
  cleanup();
  resetRoot();
  vi.useRealTimers();
  window.innerWidth = originalInnerWidth;
});

describe("normal browser is completely untouched", () => {
  it("sets no attributes, installs no ownership flag, and posts nothing without presentation=desktop", () => {
    const winPost = vi.fn();
    const macRegions = vi.fn();
    const macChrome = vi.fn();
    const hostWin = window as SidekickHostWindow;
    hostWin.chrome = { webview: { postMessage: winPost } };
    hostWin.webkit = {
      messageHandlers: {
        sidekickRegions: { postMessage: macRegions },
        sidekickChrome: { postMessage: macChrome },
      },
    };

    render(
      <MemoryRouter initialEntries={["/chat/main"]}>
        <PresentationProvider>
          <SidekickWindowBridge />
          <SidebarCollapseProvider>
            <ShellListProvider>
              <SidebarFrame rail={{ width: RAIL_STRIP_PX.desktop, content: <div>rail</div> }} hidden={false} onClickCapture={() => {}}>
                <div>chats</div>
              </SidebarFrame>
            </ShellListProvider>
          </SidebarCollapseProvider>
        </PresentationProvider>
      </MemoryRouter>,
    );

    const root = document.documentElement;
    expect(root.hasAttribute(SIDEKICK_TITLEBAR_ATTR)).toBe(false);
    expect(root.hasAttribute(SIDEKICK_THEME_ATTR)).toBe(false);
    expect(root.hasAttribute(SIDEKICK_TIGHT_ATTR)).toBe(false);
    expect(root.hasAttribute(SIDEKICK_PEEKING_ATTR)).toBe(false);
    expect(hostWin.__sidekickRegionsOwned).toBeUndefined();
    expect(document.querySelector("[data-sidekick-drag]")).toBeNull();
    expect(document.querySelector("[data-sidekick-no-drag]")).toBeNull();
    expect(winPost).not.toHaveBeenCalled();
    expect(macRegions).not.toHaveBeenCalled();
    expect(macChrome).not.toHaveBeenCalled();
    expect(readSidekickCaptionRightPx(document)).toBe(0);
    expect(shellCornerRightInsetPx(12, document)).toBe(12);
    expect(isInMacCaptionCorner(document, 22, 24)).toBe(false);
  });

  it("scopes every CSS rule in sidekick-window.css under html[data-sidekick-titlebar='1']", () => {
    const css = readFileSync(path.resolve(__dirname, "../styles/sidekick-window.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const selectors = Array.from(stripped.matchAll(/([^{}]+)\{/g)).map((m) => m[1].trim());
    expect(selectors.length).toBeGreaterThan(10);
    for (const selector of selectors) {
      expect(selector).toMatch(/^html(?:\[[^\]]+\])*\[data-sidekick-titlebar="1"\]/);
    }
    expect(css).toContain("--subtab-height: 47px;");
    expect(css).toContain("--shell-bell-top: 8px;");
    expect(css).toContain("var(--sidekick-caption-right, 144px)");
    expect(css).toContain("linear-gradient(to bottom, hsl(var(--background)) 52px, hsl(var(--background) / 0))");
    expect(css).toContain('data-chat-top-fade="full"');
    expect(css).toContain('data-chat-top-fade="squeezed"');
    // Windows 9px offset leaves out the 32px floating pill beside tabs (which uses --shell-bell-top: 8px).
    expect(css).toContain('[data-sidebar-toggle-holder]:not([data-sidebar-toggle-floating])');
    // Mac Compact Sidebar (no desktop app rail): title row starts at 123px (not gated on tight), hidden-list chat
    // controls start at 127px (vs 63px past the 64px ribbon), and squeezed chat header clears 122px.
    expect(css).toMatch(/aside:not\(\[data-mobile-sidebar-drawer\]\) \[data-sidebar-title-row\]\s*\{\s*padding-left:\s*123px;/);
    expect(css).not.toMatch(/\[data-sidekick-tight="1"\] \[data-sidebar-title-row\]/);
    expect(css).toMatch(/:has\(\[data-app-rail="desktop"\]\) \[data-thread-top-left\]\[data-clears-sidebar-icon\]\s*\{\s*left:\s*63px;/);
    expect(css).toMatch(/:not\(:has\(\[data-app-rail="desktop"\]\)\) \[data-thread-top-left\]\[data-clears-sidebar-icon\]\s*\{\s*left:\s*127px;/);
    expect(css).toMatch(/:not\(:has\(\[data-app-rail="desktop"\]\)\) \[data-thread-corner-band\]\s*\{\s*padding-left:\s*122px;/);
    // Mac panel head clears traffic lights (84 x 48): beside the 64px ribbon by left padding, in Compact Sidebar (left: 0) below 48px.
    expect(css).toMatch(/:has\(\[data-app-rail="desktop"\]\) \[data-sidebar-panel-head\]\s*\{\s*padding-left:\s*28px;/);
    expect(css).toMatch(/:not\(:has\(\[data-app-rail="desktop"\]\)\) \[data-sidebar-panel-head\]\s*\{\s*padding-top:\s*56px;/);
  });
});

describe("Mac Compact Sidebar (no ribbon) in Sidekick desktop window", () => {
  it("never sets tight mode without a rail, leaves [data-app-rail='desktop'] absent, and marks the floating toggle beside tabs", () => {
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "macos");
    function CompactHarness() {
      const { hidden, overrideHidden, requestHide, setPreviewActive } = useSidebarCollapse();
      return (
        <>
          <SidebarFrame hidden={hidden || overrideHidden} onClickCapture={() => {}}>
            <div data-sidebar-title-row>title</div>
          </SidebarFrame>
          <button
            type="button"
            onClick={() => {
              requestHide();
              setPreviewActive(true);
            }}
          >
            open tabs
          </button>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={["/chat/agent/main/aa/one?presentation=desktop&surface=sidekick-desktop&os=macOS"]}>
        <PresentationProvider>
          <SidekickWindowBridge />
          <SidebarCollapseProvider>
            <ShellListProvider>
              <CompactHarness />
            </ShellListProvider>
          </SidebarCollapseProvider>
        </PresentationProvider>
      </MemoryRouter>,
    );
    expect(document.querySelector('[data-app-rail="desktop"]')).toBeNull();
    expect(document.documentElement.getAttribute(SIDEKICK_TIGHT_ATTR)).toBe("0");
    const holder = document.querySelector<HTMLElement>("[data-sidebar-toggle-holder]")!;
    expect(holder).not.toHaveAttribute("data-sidebar-toggle-floating");

    fireEvent.click(screen.getByRole("button", { name: "open tabs" }));
    expect(document.documentElement.getAttribute(SIDEKICK_TIGHT_ATTR)).toBe("0");
    expect(holder).toHaveAttribute("data-sidebar-toggle-floating");
  });
});

describe("host bridge messages and region clipping", () => {
  it("clips rects to y 0..48 and prunes contained duplicates", () => {
    expect(clipRectToBand({ left: -10, top: 10, right: 120, bottom: 90 }, 1280, 48)).toEqual({
      x: 0,
      y: 10,
      w: 120,
      h: 38,
    });
    expect(clipRectToBand({ left: 10, top: 48, right: 100, bottom: 96 }, 1280, 48)).toBeNull();
    expect(
      pruneContainedRects([
        { x: 0, y: 0, w: 400, h: 48 },
        { x: 10, y: 8, w: 50, h: 32 },
        { x: 0, y: 0, w: 400, h: 48 },
      ]),
    ).toEqual([{ x: 0, y: 0, w: 400, h: 48 }]);
  });

  it("posts Windows theme v2 and clipped regions v2 as plain objects and syncs live theme changes", async () => {
    const winPost = vi.fn();
    const hostWin = window as SidekickHostWindow;
    hostWin.chrome = { webview: { postMessage: winPost } };
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "windows");
    document.documentElement.style.setProperty("--sidekick-titlebar-h", "48px");

    const drag = document.createElement("div");
    drag.setAttribute("data-sidekick-drag", "");
    drag.getBoundingClientRect = () => makeDomRect(84, 0, 320, 48);
    const btn = document.createElement("button");
    btn.setAttribute("data-sidekick-no-drag", "");
    btn.getBoundingClientRect = () => makeDomRect(92, 8, 154, 32);
    const popover = document.createElement("div");
    popover.setAttribute("data-radix-popper-content-wrapper", "");
    popover.getBoundingClientRect = () => makeDomRect(800, 20, 200, 120);
    const belowBand = document.createElement("button");
    belowBand.getBoundingClientRect = () => makeDomRect(100, 60, 80, 32);
    document.body.append(drag, btn, popover, belowBand);

    render(
      <MemoryRouter initialEntries={["/?presentation=desktop&surface=sidekick-desktop&os=Windows"]}>
        <PresentationProvider>
          <SidekickWindowBridge />
        </PresentationProvider>
      </MemoryRouter>,
    );

    expect(document.documentElement.getAttribute(SIDEKICK_TITLEBAR_ATTR)).toBe("1");
    expect(document.documentElement.getAttribute(SIDEKICK_THEME_ATTR)).toBe("light");
    expect(hostWin.__sidekickRegionsOwned).toBe(true);
    expect(popover.getAttribute(SIDEKICK_NO_DRAG_ATTR)).toBe("1");

    expect(winPost).toHaveBeenCalledWith({ sidekick: "theme", v: 2, theme: "light" });
    expect(winPost).toHaveBeenCalledWith({
      sidekick: "regions",
      v: 2,
      drag: [{ x: 84, y: 0, w: 320, h: 48 }],
      noDrag: [
        { x: 92, y: 8, w: 154, h: 32 },
        { x: 800, y: 20, w: 200, h: 28 },
      ],
    });

    await act(async () => {
      document.documentElement.classList.add("dark");
      await Promise.resolve();
    });

    expect(document.documentElement.getAttribute(SIDEKICK_THEME_ATTR)).toBe("dark");
    expect(winPost).toHaveBeenCalledWith({ sidekick: "theme", v: 2, theme: "dark" });

    drag.remove();
    btn.remove();
    popover.remove();
    belowBand.remove();
  });

  it("posts Mac sidekickChrome v1 (titlebar: true) and sidekickRegions v2", () => {
    const macRegions = vi.fn();
    const macChrome = vi.fn();
    const hostWin = window as SidekickHostWindow;
    hostWin.webkit = {
      messageHandlers: {
        sidekickRegions: { postMessage: macRegions },
        sidekickChrome: { postMessage: macChrome },
      },
    };
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "macos");
    document.documentElement.classList.add("dark");

    render(
      <MemoryRouter initialEntries={["/chat/main?presentation=desktop&surface=sidekick-desktop&os=macOS"]}>
        <PresentationProvider>
          <SidekickWindowBridge />
        </PresentationProvider>
      </MemoryRouter>,
    );

    expect(macChrome).toHaveBeenCalledWith({ sidekick: "chrome", v: 1, titlebar: true, theme: "dark" });
    expect(macRegions).toHaveBeenCalledWith(expect.objectContaining({ sidekick: "regions", v: 2 }));
  });

  it("ignores inert or hidden containers when collecting drag and noDrag rects", () => {
    document.documentElement.setAttribute(SIDEKICK_TITLEBAR_ATTR, "1");
    const hiddenAside = document.createElement("aside");
    hiddenAside.setAttribute("inert", "");
    const hiddenDrag = document.createElement("div");
    hiddenDrag.setAttribute("data-sidekick-drag", "");
    hiddenDrag.getBoundingClientRect = () => makeDomRect(0, 0, 320, 48);
    const hiddenBtn = document.createElement("button");
    hiddenBtn.getBoundingClientRect = () => makeDomRect(10, 8, 100, 32);
    hiddenAside.append(hiddenDrag, hiddenBtn);
    document.body.append(hiddenAside);

    const regions = collectSidekickRegions(document, window);
    expect(regions.drag).toEqual([]);
    expect(regions.noDrag).toEqual([]);
    hiddenAside.remove();
  });
});

describe("Windows caption right inset and corner-room", () => {
  it("reads --sidekick-caption-right dynamically, falls back to 144px, and zeros in fullscreen", () => {
    document.documentElement.setAttribute(SIDEKICK_TITLEBAR_ATTR, "1");
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "windows");
    expect(readSidekickCaptionRightPx(document)).toBe(SIDEKICK_WINDOWS_CAPTION_RIGHT_FALLBACK_PX);
    expect(shellCornerRightInsetPx(12, document)).toBe(152);

    document.documentElement.style.setProperty("--sidekick-caption-right", "138px");
    expect(readSidekickCaptionRightPx(document)).toBe(138);
    expect(shellCornerRightInsetPx(12, document)).toBe(146);

    document.documentElement.setAttribute(SIDEKICK_FULLSCREEN_ATTR, "1");
    expect(readSidekickCaptionRightPx(document)).toBe(0);
    expect(shellCornerRightInsetPx(12, document)).toBe(12);
  });

  it("updates ShellCorner --shell-corner-w and corner-room collapse on Windows fullscreen toggle", () => {
    document.documentElement.setAttribute(SIDEKICK_TITLEBAR_ATTR, "1");
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "windows");
    document.documentElement.style.setProperty("--sidekick-caption-right", "144px");
    const gateway = new MockGateway();

    const { container } = render(
      <GatewayContext.Provider value={gateway as never}>
        <MemoryRouter initialEntries={["/?presentation=desktop&surface=sidekick-desktop&os=Windows"]}>
          <PresentationProvider>
            <SidebarCollapseProvider>
              <div data-shell-page-column>
                <ShellCorner activeJobs={0} scheduledTasks={0} onSearch={() => {}} />
              </div>
            </SidebarCollapseProvider>
          </PresentationProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const column = container.querySelector<HTMLElement>("[data-shell-page-column]")!;
    const cornerRoot = container.querySelector<HTMLElement>("[data-shell-corner-root]")!;
    Object.defineProperty(column, "clientWidth", { value: 580, configurable: true });
    Object.defineProperty(cornerRoot, "offsetWidth", { value: 200, configurable: true });

    act(() => {
      window.dispatchEvent(new Event(SIDEKICK_WINDOW_STATE_EVENT));
    });
    // 580 - 144 = 436 < default full corner need (~570+), so corner collapses to bell mode.
    expect(cornerRoot.getAttribute("data-shell-corner-mode")).toBe("bell");
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("352px");

    // In fullscreen, caption right becomes 0 -> --shell-corner-w drops back to offsetWidth + 12.
    document.documentElement.setAttribute(SIDEKICK_FULLSCREEN_ATTR, "1");
    document.documentElement.style.setProperty("--sidekick-caption-right", "0px");
    act(() => {
      window.dispatchEvent(new Event(SIDEKICK_WINDOW_STATE_EVENT));
    });
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("212px");
  });
});

describe("Mac Way 1 tight/peek attributes and traffic-light hover stability", () => {
  function MacPeekHarness(): ReactNode {
    const { hidden, overrideHidden, requestHide, setPreviewActive } = useSidebarCollapse();
    return (
      <>
        <SidebarFrame
          rail={{ width: RAIL_STRIP_PX.desktop, content: <div data-app-rail="desktop">rail</div> }}
          hidden={hidden || overrideHidden}
          onClickCapture={() => {}}
        >
          <div data-testid="chat-list">chats</div>
        </SidebarFrame>
        <button
          type="button"
          onClick={() => {
            requestHide();
            setPreviewActive(true);
          }}
        >
          open tabs
        </button>
      </>
    );
  }

  function dispatchPointer(type: "pointermove" | "pointerout", x: number, y: number, relatedTarget: EventTarget | null = null) {
    const event = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true, relatedTarget });
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    act(() => {
      document.dispatchEvent(event);
    });
  }

  it("keeps the floating sidebar open while the pointer is on the Mac traffic lights (22/42/62, y=24)", () => {
    vi.useFakeTimers();
    window.innerWidth = RAIL_TIGHT_MAX_PX;
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "macos");
    document.documentElement.style.setProperty("--sidekick-caption-left", "84px");
    document.documentElement.style.setProperty("--sidekick-titlebar-h", "48px");

    render(
      <MemoryRouter initialEntries={["/chat/agent/main/aa/one?presentation=desktop&surface=sidekick-desktop&os=macOS"]}>
        <PresentationProvider>
          <SidekickWindowBridge />
          <SidebarCollapseProvider>
            <ShellListProvider>
              <MacPeekHarness />
            </ShellListProvider>
          </SidebarCollapseProvider>
        </PresentationProvider>
      </MemoryRouter>,
    );

    const railEl = document.querySelector<HTMLElement>("[data-shell-rail-place]")!;
    const asideEl = document.querySelector<HTMLElement>("aside[data-sidebar-navigation-scope]")!;
    const toggleEl = document.querySelector<HTMLButtonElement>("[data-sidebar-toggle]")!;
    const setBox = (el: HTMLElement, left: number, width: number) =>
      Object.defineProperties(el, {
        offsetLeft: { value: left, configurable: true },
        offsetTop: { value: 0, configurable: true },
        offsetWidth: { value: width, configurable: true },
        offsetHeight: { value: 800, configurable: true },
      });
    setBox(railEl, 0, RAIL_STRIP_PX.desktop);
    setBox(asideEl, RAIL_STRIP_PX.desktop, 320);
    toggleEl.getBoundingClientRect = () => makeDomRect(87, 8, 32, 32);

    fireEvent.click(screen.getByRole("button", { name: "open tabs" }));
    expect(document.documentElement.getAttribute(SIDEKICK_TIGHT_ATTR)).toBe("1");
    expect(document.documentElement.getAttribute(SIDEKICK_PEEKING_ATTR)).toBe("0");
    expect(document.querySelector<HTMLElement>("[data-sidebar-toggle-holder]")!.style.getPropertyValue("--tw-translate-x")).toBe("");

    // Rest on the tight toggle at (100, 24) to open the floating sidebar.
    dispatchPointer("pointermove", 100, 24);
    act(() => {
      vi.advanceTimersByTime(PEEK_OPEN_MS);
    });
    expect(asideEl.getAttribute("data-sidebar-state")).toBe("peek");
    expect(document.documentElement.getAttribute(SIDEKICK_PEEKING_ATTR)).toBe("1");

    // Moving onto each Mac traffic light (22, 42, 62 at y=24) -- including WKWebView pointerout -- must NOT close it.
    for (const x of [22, 42, 62]) {
      dispatchPointer("pointermove", x, 24);
      dispatchPointer("pointerout", x, 24, null);
      act(() => {
        vi.advanceTimersByTime(PEEK_CLOSE_MS * 3);
      });
      expect(asideEl.getAttribute("data-sidebar-state"), `x=${x}`).toBe("peek");
      expect(document.documentElement.getAttribute(SIDEKICK_PEEKING_ATTR)).toBe("1");
    }

    // Moving clear of the sidebar and traffic lights closes it after PEEK_CLOSE_MS.
    dispatchPointer("pointermove", 520, 240);
    act(() => {
      vi.advanceTimersByTime(PEEK_CLOSE_MS);
    });
    expect(asideEl.getAttribute("data-sidebar-state")).toBe("hidden");
    expect(document.documentElement.getAttribute(SIDEKICK_PEEKING_ATTR)).toBe("0");

    // In Mac fullscreen, traffic lights are gone so pointerout at (22, 24) closes the float normally.
    document.documentElement.setAttribute(SIDEKICK_FULLSCREEN_ATTR, "1");
    dispatchPointer("pointermove", 100, 24);
    act(() => {
      vi.advanceTimersByTime(PEEK_OPEN_MS);
    });
    expect(asideEl.getAttribute("data-sidebar-state")).toBe("peek");
    dispatchPointer("pointerout", 22, 24, null);
    act(() => {
      vi.advanceTimersByTime(PEEK_CLOSE_MS);
    });
    expect(asideEl.getAttribute("data-sidebar-state")).toBe("hidden");
  });
});
