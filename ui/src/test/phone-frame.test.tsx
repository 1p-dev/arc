/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The phone's frame (private-repo/1p/plans/mobile-shell/, section 03): the clock's room, the top row, the page and
 * the bottom bar are its rows, never fixed over the page, and the bar's row closes while the keyboard is open, a
 * voice session runs or the chat's Preview is on screen. The browser checks of the geometry are
 * ui/e2e/mobile-frame.spec.ts.
 */

const state = vi.hoisted(() => ({
  keyboard: false,
  voice: false,
  preview: false,
  offline: false,
  topRow: true,
  assistTabs: false,
}));

vi.mock("@/hooks/use-keyboard-open", () => ({ useKeyboardOpen: () => state.keyboard }));
vi.mock("@/contexts/VoiceSessionContext", () => ({ useAnyVoiceSessionActive: () => state.voice }));
vi.mock("@/lib/mobile-preview-store", () => ({ useMobilePreviewActive: () => state.preview }));
vi.mock("@/contexts/OfflineReadingModeContext", () => ({ useOfflineReadingMode: () => state.offline }));
vi.mock("@/hooks/use-haptic", () => ({ useHaptic: () => () => {} }));
vi.mock("@/components/shell/usePhoneShellRow", async (actual) => ({
  ...(await actual<typeof import("@/components/shell/usePhoneShellRow")>()),
  usePhoneShellRow: () => state.topRow,
}));
vi.mock("@/site-assist/SiteAssistMobileTabs", () => ({
  MOBILE_ASSIST_TABS_HEIGHT_PX: 40,
  useMobileAssistTabsVisible: () => state.assistTabs,
  SiteAssistMobileTabs: ({ placement }: { placement: string }) => <div data-testid={`assist-${placement}`} />,
}));
// The bar and the Menu read the session, the projects and the sidebar; their own tests cover them
// (mobile-sidebar-drawer.test.tsx). Here they stand in, reporting what the frame asks of them.
vi.mock("@/mobile/BottomBar", () => ({
  BOTTOM_BAR_ROW_PX: 52,
  default: ({ collapsed }: { collapsed?: boolean }) => (
    <nav aria-label="Primary navigation" data-collapsed={collapsed ? "" : undefined} />
  ),
}));
vi.mock("@/mobile/PhoneMenu", () => ({ default: () => <div data-testid="menu-edge" /> }));
vi.mock("@/components/sidebar/SidebarToggle", () => ({ SidebarToggle: () => <button type="button">Menu</button> }));

import PhoneShell from "@/mobile/PhoneShell";
import { PhoneFrame } from "@/mobile/PhoneFrame";
import { phoneFrameFoot, phoneFrameHead } from "@/mobile/frame-edges";

afterEach(() => {
  Object.assign(state, { keyboard: false, voice: false, preview: false, offline: false, topRow: true, assistTabs: false });
});

function renderShell() {
  return render(
    <MemoryRouter>
      <PhoneShell corner={<span data-testid="corner" />} cornerAnchor="bell">
        <main data-testid="page" />
      </PhoneShell>
    </MemoryRouter>,
  );
}

const frame = () => document.querySelector<HTMLElement>("[data-phone-frame]")!;
const barRow = () => document.querySelector<HTMLElement>("[data-phone-bar-row]")!;
const bar = () => document.querySelector<HTMLElement>('nav[aria-label="Primary navigation"]')!;
const html = document.documentElement;

describe("the phone's frame", () => {
  it("lays out the clock's room, the top row, the page and the bottom bar as its rows, in that order", () => {
    renderShell();
    const rows = [
      document.querySelector("[data-phone-top-strip]"),
      document.querySelector("[data-phone-top-row]"),
      document.querySelector("[data-phone-page]"),
      barRow(),
    ];
    rows.forEach((row) => expect(row).not.toBeNull());
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i - 1]!.compareDocumentPosition(rows[i]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getByTestId("page").closest("[data-phone-page]")).not.toBeNull();
    expect(bar().closest("[data-phone-bar-row]")).toBe(barRow());
    expect(frame()).toHaveClass("phone-frame");
    // Nothing of the shell is fixed over the page but the frame itself.
    expect(barRow().className).not.toMatch(/\bfixed\b/);
  });

  it("marks <html> while it is up, and takes the mark and the page's edges back when it goes", () => {
    const { unmount } = renderShell();
    expect(html.hasAttribute("data-phone-shell")).toBe(true);
    expect(html.style.getPropertyValue("--phone-frame-head")).toBe("calc(var(--safe-top) + 44px)");
    expect(html.style.getPropertyValue("--phone-frame-foot")).toBe("calc(52px + var(--safe-bottom))");
    unmount();
    expect(html.hasAttribute("data-phone-shell")).toBe(false);
    expect(html.style.getPropertyValue("--phone-frame-head")).toBe("");
    expect(html.style.getPropertyValue("--phone-frame-foot")).toBe("");
  });

  it("keeps the bar's row open on an ordinary page", () => {
    renderShell();
    expect(barRow()).not.toHaveAttribute("data-collapsed");
    expect(bar()).not.toHaveAttribute("data-collapsed");
    expect(frame()).not.toHaveAttribute("data-keyboard");
  });

  it("closes the bar's row and zeroes the home indicator's room while the keyboard is open", () => {
    state.keyboard = true;
    renderShell();
    expect(barRow()).toHaveAttribute("data-collapsed");
    expect(bar()).toHaveAttribute("data-collapsed");
    expect(frame()).toHaveAttribute("data-keyboard", "open");
    expect(html.style.getPropertyValue("--phone-frame-foot")).toBe("0px");
  });

  it("closes the bar's row during a voice session, keeping the home indicator's room", () => {
    state.voice = true;
    renderShell();
    expect(barRow()).toHaveAttribute("data-collapsed");
    expect(frame()).not.toHaveAttribute("data-keyboard");
    expect(html.style.getPropertyValue("--phone-frame-foot")).toBe("var(--safe-bottom)");
  });

  it("closes the bar's row while the chat's Preview is on screen", () => {
    state.preview = true;
    state.topRow = false;
    renderShell();
    expect(barRow()).toHaveAttribute("data-collapsed");
    expect(document.querySelector("[data-phone-top-row]")).toBeNull();
    expect(html.style.getPropertyValue("--phone-frame-head")).toBe("calc(var(--safe-top) + 0px)");
  });

  it("puts the assistant's strip in the lane beside the top row, or in a row of its own where there is no top row", () => {
    state.assistTabs = true;
    const { unmount } = renderShell();
    expect(screen.getByTestId("assist-lane").closest("[data-phone-top-row]")).not.toBeNull();
    expect(screen.queryByTestId("assist-row")).toBeNull();
    unmount();
    state.topRow = false;
    renderShell();
    expect(screen.getByTestId("assist-row").closest("[data-phone-top-row]")).toBeNull();
    expect(html.style.getPropertyValue("--phone-frame-head")).toBe("calc(var(--safe-top) + 40px)");
  });

  it("has no bar or Menu in offline reading mode, and keeps the home indicator's room", () => {
    state.offline = true;
    state.topRow = false;
    renderShell();
    expect(document.querySelector('nav[aria-label="Primary navigation"]')).toBeNull();
    expect(screen.queryByTestId("menu-edge")).toBeNull();
    expect(barRow()).toHaveAttribute("data-collapsed");
  });

  it("draws the frame alone the same way without the shell around it", () => {
    render(
      <PhoneFrame topRow={null} headRowsPx={0} bar={null} barOpen={false} keyboardOpen={false}>
        <div data-testid="page" />
      </PhoneFrame>,
    );
    expect(screen.getByTestId("page").closest("[data-phone-page]")).not.toBeNull();
    expect(document.querySelector(".phone-frame")).not.toHaveClass("page-backdrop");
  });
});

describe("the page's edges, for what floats over it from outside the frame", () => {
  it("measures the head from the screen's top: the clock's room and the rows above the page", () => {
    expect(phoneFrameHead(52)).toBe("calc(var(--safe-top) + 52px)");
    expect(phoneFrameHead(0)).toBe("calc(var(--safe-top) + 0px)");
  });

  it("measures the foot from the screen's foot: the bar's row, the room alone, or nothing with the keyboard", () => {
    expect(phoneFrameFoot({ barOpen: true, keyboardOpen: false })).toBe("calc(52px + var(--safe-bottom))");
    expect(phoneFrameFoot({ barOpen: false, keyboardOpen: false })).toBe("var(--safe-bottom)");
    expect(phoneFrameFoot({ barOpen: false, keyboardOpen: true })).toBe("0px");
  });
});
