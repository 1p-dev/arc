/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { useRef, useState } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import BottomBar from "@/mobile/BottomBar";
import PhoneMenu from "@/mobile/PhoneMenu";
import { SidebarToggle } from "@/components/sidebar/SidebarToggle";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";

vi.mock("@/hooks/use-haptic", () => ({
  useHaptic: () => vi.fn(),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: vi.fn() }),
}));

// The Chat tab reads the project scope so it does not drop the operator out of
// All projects; this harness renders the bar without the provider.
const projectScope = vi.hoisted(() => ({ allProjects: false }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: projectScope.allProjects,
    scope: { kind: "project", projectId: "project-a" },
    scopeProjectId: "project-a",
    requireProjectId: () => "project-a",
    lastProjectId: "project-a",
  }),
}));

class TestPointerEvent extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;

  constructor(type: string, props: PointerEventInit = {}) {
    super(type, props);
    this.pointerId = props.pointerId ?? 1;
    this.pointerType = props.pointerType ?? "touch";
    this.isPrimary = props.isPrimary ?? true;
  }
}

function installPointerStubs() {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => true);
}

vi.mock("@/components/sidebar/Sidebar", () => ({
  default: ({
    presentation,
    onNavigate,
  }: {
    presentation?: string;
    onNavigate?: () => void;
  }) => (
    <nav
      aria-label="Shared sidebar"
      data-testid="shared-sidebar"
      data-presentation={presentation}
    >
      <button type="button" onClick={onNavigate}>
        Agents
      </button>
      {/* The sidebar's chat search field (SidebarChatSearchField), by the mark the Menu reads. */}
      <label data-sidebar-chat-search>
        <input aria-label="Search chats" defaultValue="" />
      </label>
      {/* The sidebar's agent picker (SidebarAgentPicker), by the mark the Menu reads. */}
      <div data-sidebar-agent-picker>
        <button type="button">All agents</button>
      </div>
    </nav>
  ),
}));

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

/**
 * Layout's phone wiring (private-repo/1p/plans/ui-shell/, B1 as overturned): the floating
 * sidebar icon at the top left is the drawer's trigger, the one the bar's
 * Menu button was, so focus comes back to it when the drawer closes.
 */
function MobileNavigationHarness() {
  const [open, setOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  return (
    <MemoryRouter>
      <SidebarCollapseProvider>
        <SidebarToggle ref={menuButtonRef} drawer={{ open, onOpen: () => setOpen(true) }} />
        <BottomBar />
        <LocationProbe />
        <PhoneMenu
          open={open}
          onOpenChange={setOpen}
          triggerRef={menuButtonRef}
        />
      </SidebarCollapseProvider>
    </MemoryRouter>
  );
}

function UnmatchedBottomRouteHarness() {
  return (
    <MemoryRouter initialEntries={["/agents"]}>
      <BottomBar />
    </MemoryRouter>
  );
}

function BottomRouteHarness({ path }: { path: string }) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <BottomBar />
    </MemoryRouter>
  );
}

describe("mobile sidebar drawer", () => {
  beforeEach(installPointerStubs);

  it("opens the shared main sidebar from the floating sidebar icon", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    const bottomNavigation = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(
      within(bottomNavigation)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Chat", "Home", "Admin"]);
    expect(menuButton).toHaveAttribute("aria-haspopup", "dialog");
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(menuButton).toHaveAttribute("aria-controls", "mobile-navigation-drawer");
    // The floating row's surface (B34), not the bar's 44px glyph button.
    expect(menuButton).toHaveAttribute("data-sidebar-toggle");
    expect(menuButton).toHaveClass("shell-backed", "h-8", "w-8", "rounded-full", "bg-card", "shadow-raised");

    fireEvent.click(menuButton);

    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    expect(menuButton).toHaveAttribute("aria-expanded", "true");
    expect(drawer).toHaveAttribute("data-mobile-navigation-drawer");
    expect(drawer).toHaveAttribute("id", "mobile-navigation-drawer");
    // As tall as the frame's box it opens in, never 100dvh, which an iPhone app added under the old status-bar style
    // reads short of the screen (mobile/frame-height.ts).
    expect(drawer).not.toHaveClass("h-dvh");
    expect(drawer).toHaveClass(
      "border-r-0",
      "h-full",
      "left-0",
      "overscroll-contain",
      "shadow-[6px_0_18px_-10px_hsl(var(--gray-900)/0.18)]",
      "w-[90vw]",
    );
    expect((drawer as HTMLElement).style.touchAction).toBe("pan-y pinch-zoom");
    expect(screen.getByTestId("shared-sidebar")).toHaveAttribute(
      "data-presentation",
      "drawer",
    );
    const layer = drawer.closest("[data-player-one-modal-layer]");
    const backdrop = layer?.firstElementChild;
    expect(backdrop).toHaveClass("bg-transparent", "cursor-pointer");
    expect(backdrop).not.toHaveClass("bg-black/80");
    const closeButton = screen.getByRole("button", { name: "Close navigation menu" });
    // The sidebar toggle's phone pill, in tokens (it was white on the dark
    // sidebar in dark mode): the card tone on the raised tier, hover accent.
    expect(closeButton).toHaveClass(
      "shell-backed",
      "h-8",
      "w-8",
      "rounded-full",
      "bg-card",
      "text-muted-foreground",
      "shadow-raised",
      "hover:bg-accent",
    );
    expect(closeButton.className).not.toMatch(/\b(bg-white|slate-|ring-black)/);
    // A finger still gets about 44px around the 32px round.
    expect(closeButton.querySelector("[data-shell-touch-reach]")).not.toBeNull();
    // Under the clock's room, 8px down the title row.
    expect(closeButton.parentElement).toHaveClass("absolute", "right-3", "top-[calc(var(--safe-top)+0.5rem)]");
    await waitFor(() => {
      expect(closeButton).toHaveFocus();
    });
  });

  it("closes after shared-sidebar navigation and restores focus to the sidebar icon", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menuButton);
    fireEvent.click(await screen.findByRole("button", { name: "Agents" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveAttribute("aria-expanded", "false");
      expect(menuButton).toHaveFocus();
    });
  });

  it("opens from an inset edge swipe and closes with a left drawer swipe", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    const edge = document.querySelector("[data-mobile-navigation-swipe-edge]");
    expect(edge).not.toBeNull();
    expect(edge).toHaveAttribute("aria-hidden", "true");
    // Laid out in the phone's frame against the box of the top row and the
    // page (PhoneFrame's column), so it runs from under the clock's room down
    // to the bar with no offsets of its own, 24px in.
    expect(edge).toHaveClass("absolute", "inset-y-0", "left-6", "w-6");
    // It takes no hits: taps and vertical scrolls reach the page under it.
    expect(edge).toHaveClass("pointer-events-none");
    vi.spyOn(edge as Element, "getBoundingClientRect").mockReturnValue({
      bottom: 600,
      height: 500,
      left: 24,
      right: 48,
      top: 100,
      width: 24,
      x: 24,
      y: 100,
      toJSON: () => ({}),
    });

    // The swipe is read from touch events: under a region that takes no hits
    // the page's touch-action is auto, so Chrome takes the pan and ends the
    // pointer stream with pointercancel after the first move, while the
    // touch events keep coming (lane shell-swipe). Here the finger starts on
    // the page under the region (the location probe stands in for the
    // thread), as it does in the app.
    const page = screen.getByTestId("location");
    const finger = (x: number, y: number) => ({ identifier: 0, clientX: x, clientY: y, target: page });
    fireEvent.touchStart(page, { touches: [finger(28, 160)], changedTouches: [finger(28, 160)] });
    fireEvent.pointerCancel(page, { pointerId: 1, pointerType: "touch" });
    fireEvent.touchMove(page, { touches: [finger(56, 161)], changedTouches: [finger(56, 161)] });
    fireEvent.touchMove(page, { touches: [finger(90, 162)], changedTouches: [finger(90, 162)] });
    fireEvent.touchEnd(page, { touches: [], changedTouches: [finger(90, 162)] });

    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Close navigation menu" })).toHaveFocus();
    });

    // The close swipe starts on a row: Chrome captures the touch to it, and
    // the drawer taking the capture on the horizontal lock makes the row
    // lose it. That loss bubbles up to the drawer and must not end the swipe.
    const row = within(drawer).getByRole("button", { name: "Agents" });
    const touch = { pointerId: 2, pointerType: "touch", isPrimary: true };
    fireEvent.pointerDown(row, { ...touch, clientX: 220, clientY: 180 });
    fireEvent.pointerMove(row, { ...touch, clientX: 190, clientY: 181 });
    fireEvent.lostPointerCapture(row, { ...touch });
    fireEvent.pointerMove(row, { ...touch, clientX: 150, clientY: 182 });
    fireEvent.pointerUp(row, { ...touch, clientX: 150, clientY: 182 });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveFocus();
    });
  });

  it("leaves an ordinary tap and a vertical swipe inside the swipe-open region to the page", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    const edge = document.querySelector("[data-mobile-navigation-swipe-edge]");
    expect(edge).toHaveClass("pointer-events-none");
    vi.spyOn(edge as Element, "getBoundingClientRect").mockReturnValue({
      bottom: 600,
      height: 600,
      left: 24,
      right: 48,
      top: 0,
      width: 24,
      x: 24,
      y: 0,
      toJSON: () => ({}),
    });

    const page = screen.getByTestId("location");
    const finger = (x: number, y: number) => ({ identifier: 0, clientX: x, clientY: y, target: page });
    fireEvent.touchStart(page, { touches: [finger(30, 160)], changedTouches: [finger(30, 160)] });
    fireEvent.touchMove(page, { touches: [finger(34, 260)], changedTouches: [finger(34, 260)] });
    fireEvent.touchMove(page, { touches: [finger(110, 300)], changedTouches: [finger(110, 300)] });
    fireEvent.touchEnd(page, { touches: [], changedTouches: [finger(110, 300)] });
    expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();

    fireEvent.touchStart(menuButton, { touches: [{ identifier: 1, clientX: 30, clientY: 160 }], changedTouches: [{ identifier: 1, clientX: 30, clientY: 160 }] });
    fireEvent.touchEnd(menuButton, { touches: [], changedTouches: [{ identifier: 1, clientX: 30, clientY: 160 }] });
    fireEvent.click(menuButton);

    expect(await screen.findByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
  });

  it("routes the last bottom tab to Admin", () => {
    render(<MobileNavigationHarness />);

    fireEvent.click(screen.getByRole("button", { name: "Admin" }));

    expect(screen.getByTestId("location")).toHaveTextContent("/admin");
  });

  it("puts the bottom bar's labels on opaque paint, with no blur and no dimming by opacity (ruling 4)", () => {
    render(<MobileNavigationHarness />);

    const bar = screen.getByRole("navigation", { name: "Primary navigation" });
    // The hairline is an inset shadow in the hairline's tone, so the bar is exactly its row and the room under it.
    expect(bar).toHaveClass("bg-background", "shadow-[inset_0_1px_0_hsl(var(--input))]");
    expect(bar.className).not.toMatch(/backdrop-blur|bg-background\/|border-border\//);
    const pill = bar.querySelector("span[aria-hidden]");
    expect(pill).toHaveClass("bg-accent");
    expect(pill!.className).not.toContain("/0.");
    for (const tab of within(bar).getAllByRole("button")) {
      const label = tab.querySelector("span")!;
      expect(label.className, tab.getAttribute("aria-label")!).not.toMatch(/opacity/);
      if (tab.getAttribute("aria-current") !== "page") expect(tab).toHaveClass("text-muted-foreground");
    }
  });

  it("takes the collapsed bar out of the tab order and the tree, not only out of sight", () => {
    // Collapsed (a full-screen preview, the keyboard, a voice call) the bar is
    // translated off screen but still mounted; pointer-events-none alone left
    // its three buttons in the tab order and in the screen reader's list.
    const { rerender } = render(
      <MemoryRouter>
        <BottomBar collapsed />
      </MemoryRouter>,
    );
    const bar = document.querySelector("nav[aria-label='Primary navigation']") as HTMLElement;
    expect(bar).toHaveAttribute("inert");
    expect(bar).toHaveAttribute("aria-hidden", "true");
    expect(bar).toHaveClass("translate-y-full");
    expect(screen.queryByRole("navigation", { name: "Primary navigation" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Chat" })).toBeNull();

    rerender(
      <MemoryRouter>
        <BottomBar />
      </MemoryRouter>,
    );
    expect(bar).not.toHaveAttribute("inert");
    expect(bar).not.toHaveAttribute("aria-hidden");
    expect(screen.getByRole("navigation", { name: "Primary navigation" })).toBe(bar);
    expect(within(bar).getAllByRole("button")).toHaveLength(3);
  });

  it("drops the bar's overshoot slide and the pill's slide under reduced motion", () => {
    render(<MobileNavigationHarness />);
    const bar = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(bar.className).toContain("[transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)]");
    expect(bar).toHaveClass("motion-reduce:transition-none");
    expect(bar.querySelector("span[aria-hidden]")).toHaveClass("motion-reduce:transition-none");
    // The bar's row in the frame closes with the same curve, and steps under reduced motion.
    const frame = readFileSync("src/mobile/phone-shell.css", "utf8");
    expect(frame).toMatch(/\.phone-frame__bar \{[^}]*transition: height 300ms cubic-bezier\(0\.34, 1\.56, 0\.64, 1\);/);
    expect(frame).toMatch(/prefers-reduced-motion: reduce\) \{\s*\.phone-frame__bar \{\s*transition: none;/);
  });

  // Frank, 2026-11-15: the bar's slots are places and never change, Admin included; the Menu opens from the top left.
  it("keeps Chat, Home and Admin inside Admin, with Admin lit and no slot reading Menu", () => {
    for (const path of ["/admin", "/admin/accounts", "/admin/ai-providers", "/admin/vault/items"]) {
      const { unmount } = render(<BottomRouteHarness path={path} />);
      const bar = screen.getByRole("navigation", { name: "Primary navigation" });
      expect(within(bar).getAllByRole("button").map((tab) => tab.getAttribute("aria-label")), path)
        .toEqual(["Chat", "Home", "Admin"]);
      expect(within(bar).getByRole("button", { current: "page" }), path).toHaveAttribute("aria-label", "Admin");
      unmount();
    }
  });

  // The coordinator, 2026-11-16: under All projects a chat still needs a project, so the Chat tab opens the page that
  // asks which, as the desktop's New chat does, rather than the Dashboard.
  it("sends the Chat tab to the project chooser under All projects, and lights it there", () => {
    projectScope.allProjects = true;
    try {
      render(
        <MemoryRouter initialEntries={["/dashboard"]}>
          <BottomBar />
          <LocationProbe />
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Chat" }));
      expect(screen.getByTestId("location")).toHaveTextContent("/new-chat");
      expect(screen.getByRole("button", { current: "page" })).toHaveAttribute("aria-label", "Chat");
    } finally {
      projectScope.allProjects = false;
    }
  });

  it("does not mark Chat active on routes outside the three bottom tabs", () => {
    render(<UnmatchedBottomRouteHarness />);

    expect(screen.queryByRole("button", { current: "page" })).not.toBeInTheDocument();
  });

  // Automations folded into Dashboard (private-repo/1p/plans/ui-shell/ B65): the bar lost its
  // Automation tab, and Home lights across the whole Dashboard section.
  it("lights Home across the whole Dashboard section, with three tabs and a third-wide pill", () => {
    for (const path of [
      "/dashboard",
      "/manage/flows/runs",
      "/jobs/job-1",
      "/cron",
      "/manage/active-agents/by-project",
      "/manage/active-agents/by-project/p1",
    ]) {
      const { unmount } = render(<BottomRouteHarness path={path} />);
      const bar = screen.getByRole("navigation", { name: "Primary navigation" });
      expect(within(bar).getAllByRole("button").map((tab) => tab.getAttribute("aria-label")), path)
        .toEqual(["Chat", "Home", "Admin"]);
      expect(within(bar).getByRole("button", { current: "page" }), path).toHaveAttribute("aria-label", "Home");
      expect(bar.querySelector(".grid")).toHaveClass("grid-cols-3");
      const pill = bar.querySelector<HTMLElement>("span[aria-hidden]")!;
      expect(pill.style.width, path).toBe(`calc(${100 / 3}% - 16px)`);
      expect(pill.style.left, path).toBe(`calc(${100 / 3}% + 8px)`);
      unmount();
    }
  });

  it("closes on Escape and returns focus to the sidebar icon", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menuButton);
    await screen.findByRole("dialog", { name: "Navigation menu" });
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveFocus();
    });
  });

  // The coordinator, 2026-11-16: Escape in the Menu's chat search took the Menu, and the search with it.
  it("lets Escape in the chat search clear the search first, and closes on an Escape with the field empty", async () => {
    render(<MobileNavigationHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    await screen.findByRole("dialog", { name: "Navigation menu" });
    const field = screen.getByLabelText("Search chats") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "pottery" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument());
  });

  it("lets Escape in the agent picker close the picker first instead of the Menu", async () => {
    render(<MobileNavigationHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    await screen.findByRole("dialog", { name: "Navigation menu" });
    fireEvent.keyDown(screen.getByRole("button", { name: "All agents" }), { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
  });

  it("closes when the backdrop is pressed", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menuButton);
    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    const layer = drawer.closest("[data-player-one-modal-layer]");
    const backdrop = layer?.firstElementChild;
    expect(backdrop).not.toBeNull();

    fireEvent.pointerDown(backdrop as Element, { pointerType: "touch" });
    fireEvent.pointerUp(backdrop as Element, { pointerType: "touch" });
    fireEvent.click(backdrop as Element);

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveAttribute("aria-expanded", "false");
      expect(menuButton).toHaveFocus();
    });
  });
});
