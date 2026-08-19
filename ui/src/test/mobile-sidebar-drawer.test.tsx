/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

import BottomTabBar from "@/components/mobile/BottomTabBar";
import MobileSidebarDrawer from "@/components/mobile/MobileSidebarDrawer";

vi.mock("@/hooks/use-haptic", () => ({
  useHaptic: () => vi.fn(),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: vi.fn() }),
}));

// The Chat tab reads the project scope so it does not drop the operator out of
// All projects; this harness renders the bar without the provider.
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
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
    </nav>
  ),
}));

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function MobileNavigationHarness() {
  const [open, setOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  return (
    <MemoryRouter>
      <button
        ref={menuButtonRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="mobile-navigation-drawer"
      >
        Menu
      </button>
      <BottomTabBar />
      <LocationProbe />
      <MobileSidebarDrawer
        open={open}
        onOpenChange={setOpen}
        triggerRef={menuButtonRef}
      />
    </MemoryRouter>
  );
}

function UnmatchedBottomRouteHarness() {
  return (
    <MemoryRouter initialEntries={["/agents"]}>
      <BottomTabBar />
    </MemoryRouter>
  );
}

describe("mobile sidebar drawer", () => {
  beforeEach(installPointerStubs);

  it("opens the shared main sidebar from the header Menu button", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    const bottomNavigation = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(
      within(bottomNavigation)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Chat", "Home", "Automation", "Admin"]);
    expect(menuButton).toHaveAttribute("aria-haspopup", "dialog");
    expect(menuButton).toHaveAttribute("aria-expanded", "false");
    expect(menuButton).toHaveAttribute("aria-controls", "mobile-navigation-drawer");

    fireEvent.click(menuButton);

    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    expect(menuButton).toHaveAttribute("aria-expanded", "true");
    expect(drawer).toHaveAttribute("data-mobile-navigation-drawer");
    expect(drawer).toHaveAttribute("id", "mobile-navigation-drawer");
    expect(drawer).toHaveClass(
      "border-r-0",
      "h-dvh",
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
    const layer = drawer.closest("[data-easy-modal-layer]");
    const backdrop = layer?.firstElementChild;
    expect(backdrop).toHaveClass("bg-transparent", "cursor-pointer");
    expect(backdrop).not.toHaveClass("bg-black/80");
    const closeButton = screen.getByRole("button", { name: "Close navigation menu" });
    expect(closeButton).toHaveClass(
      "bg-white",
      "h-11",
      "text-slate-600",
      "w-11",
    );
    expect(closeButton.parentElement).toHaveClass("absolute", "right-2");
    expect(closeButton.parentElement).toHaveStyle({
      top: "calc(env(safe-area-inset-top, 0px) + 0.25rem)",
    });
    await waitFor(() => {
      expect(closeButton).toHaveFocus();
    });
  });

  it("closes after shared-sidebar navigation and restores focus to Menu", async () => {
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
    expect(edge).toHaveStyle({
      left: "calc(env(safe-area-inset-left, 0px) + 1.5rem)",
    });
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

    fireEvent.pointerDown(document.body, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 28,
      clientY: 160,
    });
    fireEvent.pointerMove(document.body, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 90,
      clientY: 162,
    });
    fireEvent.pointerUp(document.body, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 90,
      clientY: 162,
    });

    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Close navigation menu" })).toHaveFocus();
    });

    fireEvent.pointerDown(drawer, {
      pointerId: 2,
      pointerType: "touch",
      isPrimary: true,
      clientX: 220,
      clientY: 180,
    });
    fireEvent.pointerMove(drawer, {
      pointerId: 2,
      pointerType: "touch",
      isPrimary: true,
      clientX: 150,
      clientY: 182,
    });
    fireEvent.pointerUp(drawer, {
      pointerId: 2,
      pointerType: "touch",
      isPrimary: true,
      clientX: 150,
      clientY: 182,
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Navigation menu" })).not.toBeInTheDocument();
      expect(menuButton).toHaveFocus();
    });
  });

  it("leaves an ordinary tap inside the swipe-open region untouched", async () => {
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

    fireEvent.pointerDown(menuButton, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 30,
      clientY: 160,
    });
    fireEvent.pointerUp(menuButton, {
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      clientX: 30,
      clientY: 160,
    });
    fireEvent.click(menuButton);

    expect(await screen.findByRole("dialog", { name: "Navigation menu" })).toBeInTheDocument();
  });

  it("routes the fourth bottom tab to Admin", () => {
    render(<MobileNavigationHarness />);

    fireEvent.click(screen.getByRole("button", { name: "Admin" }));

    expect(screen.getByTestId("location")).toHaveTextContent("/admin");
  });

  it("does not mark Chat active on routes outside the four bottom tabs", () => {
    render(<UnmatchedBottomRouteHarness />);

    expect(screen.queryByRole("button", { current: "page" })).not.toBeInTheDocument();
  });

  it("closes on Escape and returns focus to Menu", async () => {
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

  it("closes when the backdrop is pressed", async () => {
    render(<MobileNavigationHarness />);

    const menuButton = screen.getByRole("button", { name: "Menu" });
    fireEvent.click(menuButton);
    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    const layer = drawer.closest("[data-easy-modal-layer]");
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
