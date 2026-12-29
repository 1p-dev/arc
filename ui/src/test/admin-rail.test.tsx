/** @vitest-environment jsdom */

// The Admin menu's compact form (operator, 2026-11-15): it starts as the icon
// rail until the operator widens it, and that choice wins from then on; the
// rail has one icon per section. A section's icon is a link to its hub page,
// and its quick menu of pages opens when the pointer rests on it or from the
// down arrow, so a page is still one hop away.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import AdminSidebar from "@/components/sidebar/AdminSidebar";
import {
  ADMIN_SIDEBAR_COLLAPSED_KEY,
  AdminSidebarProvider,
  readAdminSidebarCollapsed,
} from "@/contexts/AdminSidebarContext";
import { SIDEBAR_HIDDEN_STORAGE_KEY } from "@/contexts/SidebarCollapseContext";
import { PEEK_CLOSE_MS, PEEK_OPEN_MS } from "@/hooks/useSidebarPeek";

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, ready: true, allProjects: false }),
}));

vi.mock("@/hooks/usePromptCaptureEnabled", () => ({
  usePromptCaptureEnabled: () => ({ enabled: false }),
}));

/** Where the router is, for a click or a key that should navigate. */
function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

function renderMenu(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AdminSidebarProvider>
        <AdminSidebar />
        <Where />
      </AdminSidebarProvider>
    </MemoryRouter>,
  );
}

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

beforeAll(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
});
afterAll(() => {
  window.PointerEvent = OriginalPointerEvent;
});
beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("the Admin menu's compact default", () => {
  it("starts compact when the browser holds no choice, and leaves the main sidebar's own setting alone", () => {
    expect(readAdminSidebarCollapsed()).toBe(true);
    renderMenu("/admin/accounts");
    expect(screen.getByRole("button", { name: "Expand menu" })).toBeInTheDocument();
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBeNull();
  });

  it("keeps the operator's choice once they widen it", () => {
    renderMenu("/admin/accounts");
    fireEvent.click(screen.getByRole("button", { name: "Expand menu" }));
    expect(localStorage.getItem(ADMIN_SIDEBAR_COLLAPSED_KEY)).toBe("0");
    cleanup();
    renderMenu("/admin/accounts");
    expect(screen.getByRole("button", { name: "Collapse menu" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Accounts & Pools" })).toBeInTheDocument();
  });

  it("reads a stored choice either way", () => {
    localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, "0");
    expect(readAdminSidebarCollapsed()).toBe(false);
    localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, "1");
    expect(readAdminSidebarCollapsed()).toBe(true);
  });
});

describe("the Admin rail", () => {
  it("has one named icon per section, after the way back, and titles only the icons with no menu", () => {
    renderMenu("/admin/accounts");
    const rail = screen.getByRole("navigation", { name: "Admin" });
    const icons = [...rail.querySelectorAll("a, button")];
    expect(icons.map((el) => el.getAttribute("aria-label"))).toEqual([
      "Return to app", "Overview", "AI Providers", "Communications", "Memory", "Security", "Installation",
    ]);
    // The way back and Overview are titled for the pointer; a section's quick menu names it instead.
    expect(icons.map((el) => el.getAttribute("title"))).toEqual(["Return to app", "Overview", null, null, null, null, null]);
    // No page's own row on the rail.
    expect(within(rail).queryByRole("link", { name: "Accounts" })).toBeNull();
  });

  it("makes each section's icon a link to its hub page", () => {
    renderMenu("/admin/accounts");
    expect(screen.getByRole("link", { name: "Installation" })).toHaveAttribute("href", "/admin/installation");
    expect(screen.getByRole("link", { name: "AI Providers" })).toHaveAttribute("href", "/admin/ai-providers");
    expect(screen.getByRole("link", { name: "Communications" })).toHaveAttribute("href", "/admin/communications");
    expect(screen.getByRole("link", { name: "Security" })).toHaveAttribute("href", "/admin/security");
    expect(screen.getByRole("link", { name: "Memory" })).toHaveAttribute("href", "/admin/memory");
  });

  it("goes to the hub page on a click, with no menu in the way", async () => {
    renderMenu("/admin/accounts");
    const security = screen.getByRole("link", { name: "Security" });
    fireEvent.pointerDown(security);
    fireEvent.click(security);
    expect(await screen.findByTestId("where")).toHaveTextContent("/admin/security");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("marks the section on its hub page and on its pages, and Overview as the page on /admin", () => {
    renderMenu("/admin/accounts");
    expect(screen.getByRole("link", { name: "AI Providers" })).toHaveAttribute("data-current", "true");
    expect(screen.getByRole("link", { name: "AI Providers" })).not.toHaveAttribute("aria-current");
    expect(screen.getByRole("link", { name: "Installation" })).not.toHaveAttribute("data-current");
    cleanup();
    renderMenu("/admin/ai-providers");
    expect(screen.getByRole("link", { name: "AI Providers" })).toHaveAttribute("data-current", "true");
    expect(screen.getByRole("link", { name: "AI Providers" })).toHaveAttribute("aria-current", "page");
    cleanup();
    renderMenu("/admin");
    expect(screen.getByRole("link", { name: "Overview" })).toHaveAttribute("aria-current", "page");
  });

  it("opens the quick menu from the down arrow: the section's name links to its hub, then its pages, the current one marked", async () => {
    renderMenu("/admin/accounts");
    const providers = screen.getByRole("link", { name: "AI Providers" });
    providers.focus();
    await act(async () => {
      fireEvent.keyDown(providers, { key: "ArrowDown" });
    });
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "AI Providers", "Accounts & Pools", "Routing & Models", "Voice", "Harnesses",
    ]);
    expect(items[0]).toHaveAttribute("href", "/admin/ai-providers");
    expect(items[1]).toHaveAttribute("aria-current", "page");
    expect(items[1]).toHaveAttribute("href", "/admin/accounts");
    await act(async () => {
      fireEvent.keyDown(menu, { key: "Escape" });
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("follows the link on Enter rather than opening the menu", async () => {
    renderMenu("/admin/accounts");
    const memory = screen.getByRole("link", { name: "Memory" });
    memory.focus();
    await act(async () => {
      fireEvent.keyDown(memory, { key: "Enter" });
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/memory");
  });

  it("opens the quick menu when the pointer rests on the icon, leaves focus where it was, and closes when the pointer leaves", async () => {
    vi.useFakeTimers();
    try {
      renderMenu("/admin/accounts");
      const field = document.createElement("input");
      document.body.append(field);
      field.focus();
      const memory = screen.getByRole("link", { name: "Memory" });
      fireEvent.pointerEnter(memory);
      await act(async () => {
        vi.advanceTimersByTime(PEEK_OPEN_MS - 1);
      });
      expect(screen.queryByRole("menu")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      const menu = screen.getByRole("menu");
      expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim())).toEqual([
        "Memory", "Engram", "Memory Accounts", "Skills", "Fold Community", "Search chats by meaning",
      ]);
      expect(document.activeElement).toBe(field);
      // Onto the menu keeps it; off the menu closes it a moment later.
      fireEvent.pointerLeave(memory);
      fireEvent.pointerEnter(menu);
      await act(async () => {
        vi.advanceTimersByTime(PEEK_CLOSE_MS * 2);
      });
      expect(screen.getByRole("menu")).toBeInTheDocument();
      fireEvent.pointerLeave(menu);
      await act(async () => {
        vi.advanceTimersByTime(PEEK_CLOSE_MS);
      });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(field);
      field.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the caret in the field while the pointer goes over the quick menu's rows and away", async () => {
    vi.useFakeTimers();
    const field = document.createElement("input");
    try {
      renderMenu("/admin/accounts");
      document.body.append(field);
      field.focus();
      const memory = screen.getByRole("link", { name: "Memory" });
      fireEvent.pointerEnter(memory);
      await act(async () => {
        vi.advanceTimersByTime(PEEK_OPEN_MS);
      });
      const menu = screen.getByRole("menu");
      const hub = within(menu).getByRole("menuitem", { name: "Memory" });
      const engram = within(menu).getByRole("menuitem", { name: "Engram" });
      fireEvent.pointerLeave(memory);
      fireEvent.pointerEnter(menu);
      fireEvent.pointerMove(hub);
      expect(document.activeElement).toBe(field);
      fireEvent.pointerLeave(hub);
      expect(document.activeElement).toBe(field);
      fireEvent.pointerMove(engram);
      expect(document.activeElement).toBe(field);
      fireEvent.pointerLeave(engram);
      expect(document.activeElement).toBe(field);
      expect(fireEvent.mouseDown(menu)).toBe(false);
      expect(hub).toHaveClass("hover:bg-accent", "hover:text-accent-foreground");
      expect(engram).toHaveClass("hover:bg-accent", "hover:text-accent-foreground");
      fireEvent.pointerLeave(menu);
      await act(async () => {
        vi.advanceTimersByTime(PEEK_CLOSE_MS);
      });
      await act(async () => {
        vi.advanceTimersByTime(0);
      });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(field);
    } finally {
      field.remove();
      vi.useRealTimers();
    }
  });

  it("keeps keyboard focus in the quick menu when opened from the keyboard", async () => {
    vi.useFakeTimers();
    try {
      renderMenu("/admin/accounts");
      const providers = screen.getByRole("link", { name: "AI Providers" });
      providers.focus();
      fireEvent.keyDown(providers, { key: "ArrowDown" });
      await act(async () => {
        vi.advanceTimersByTime(0);
      });
      const menu = screen.getByRole("menu");
      expect(menu).toContainElement(document.activeElement as HTMLElement);
      const voice = within(menu).getByRole("menuitem", { name: "Voice" });
      fireEvent.pointerMove(voice);
      expect(document.activeElement).toBe(voice);
      fireEvent.pointerLeave(voice);
      expect(document.activeElement).toBe(menu);
      expect(fireEvent.mouseDown(menu)).toBe(true);
      fireEvent.keyDown(menu, { key: "Escape" });
      await act(async () => {
        vi.advanceTimersByTime(0);
      });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(providers);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a touch resting on the icon: a tap is a click", async () => {
    vi.useFakeTimers();
    try {
      renderMenu("/admin/accounts");
      fireEvent.pointerEnter(screen.getByRole("link", { name: "Memory" }), { pointerType: "touch" });
      await act(async () => {
        vi.advanceTimersByTime(PEEK_OPEN_MS * 2);
      });
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
