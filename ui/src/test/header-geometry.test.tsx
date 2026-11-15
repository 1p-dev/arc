import { readFileSync } from "node:fs";
import path from "node:path";
import { useEffect } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import * as headerPopover from "@/lib/header-popover";
import { PageBackButton } from "@/components/shell/PageBackButton";
import { SHELL_PILL_CLASS } from "@/components/shell/ShellSearch";
import { CORNER_PILL_CLASS, CORNER_POPUP_PLACEMENT } from "@/components/shell/corner-segments";
import { SHELL_PHONE_ROW_CLEAR_PX, SHELL_PHONE_ROW_INSET_PX, SHELL_PHONE_ROW_PX } from "@/components/shell/usePhoneShellRow";
import { MOBILE_NAVIGATION_DRAWER_ID, SidebarToggle } from "@/components/sidebar/SidebarToggle";
import { SIDEBAR_HIDDEN_STORAGE_KEY, SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";

/**
 * The shell's geometry (private-repo/1p/plans/ui-shell/, B1 as overturned, Phase 3b). There
 * is no top bar at any width: no `<header>`, no `--topbar-height`, nothing
 * hanging under a bar. The sidebar icon floats at the top left and the status
 * corner at the top right, 10px down and 12px in, on the desktop and on a
 * phone alike; on a phone the icon opens the drawer and the page column starts
 * below the floating row's lane.
 */

const src = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(src, rel), "utf8");

describe("there is no top bar", () => {
  const layout = read("components/Layout.tsx");

  it("has no height token, in CSS or in JS", () => {
    expect(read("styles/figma-tokens.css")).not.toMatch(/--topbar-height\s*:/);
    expect(read("index.css")).not.toContain("--topbar-height");
    expect(headerPopover).not.toHaveProperty("TOPBAR_HEIGHT_PX");
    // The bar's popover geometry went with it; the floating row's stays.
    expect(headerPopover).not.toHaveProperty("HEADER_POPOVER_SIDE_OFFSET");
    expect(headerPopover).not.toHaveProperty("headerNubPopoverSideOffset");
    expect(headerPopover.CORNER_POPOVER_SIDE_OFFSET).toBe(8);
  });

  it("starts everything that hung under the bar at the top", () => {
    for (const file of [
      "components/Layout.tsx",
      "mobile/PhoneMenu.tsx",
      "mobile/PhoneFrame.tsx",
      "site-assist/SiteAssistPanel.tsx",
      "site-assist/SiteAssistMobileTabs.tsx",
      "site-assist/DeferredSiteAssistPanel.tsx",
    ]) {
      expect(read(file), file).not.toContain("--topbar-height");
    }
    // On a phone the frame's rows start under the clock's room (mobile/phone-shell.css).
    expect(read("mobile/phone-shell.css")).toMatch(/\.phone-frame__strip \{[^}]*height: var\(--safe-top\);/);
    expect(read("site-assist/DeferredSiteAssistPanel.tsx")).toContain('top: "var(--debug-panel-h, 0px)"');
  });

  it("renders no bar, no scrim and none of the bar's scopes, at any width", () => {
    expect(layout).not.toMatch(/<header\b/);
    expect(layout).not.toContain("HeaderMenuScrim");
    expect(layout).not.toMatch(/topbar-(dark|light|frost)/);
    expect(layout).not.toContain("--topbar-icon-color");
    expect(layout).not.toContain("mobilePreviewActive ? \" mt-");
    const css = read("index.css");
    expect(css).not.toMatch(/\.topbar-(dark|light|frost|admin)\b/);
    expect(css).not.toContain("--topbar-icon-color");
  });

  it("leaves --brand-icon to the theme: no tenant accent is written over it (B66)", () => {
    // Branding's Accent colour used to be written inline on <html> as
    // --brand-icon. It was retired on 2026-10-13, so index.css's per-theme
    // value (the primary tone, B24) is the only one.
    expect(layout).not.toContain("accentColor");
    expect(layout).not.toContain("colorToHslTriplet");
    expect(layout).not.toMatch(/setProperty\(\s*["']--brand-icon["']/);
    expect(layout).not.toMatch(/removeProperty\(\s*["']--brand-icon["']/);
    const css = read("index.css");
    expect(css).toMatch(/--brand-icon:\s*40 4% 14%;/);
  });

  it("paints the phone's status strip as a row of the frame, on every phone page, in the page background (B66)", () => {
    expect(layout).not.toContain("StatusBarFill");
    expect(layout).not.toContain("topbarColor");
    // Not gated on Admin: the frame draws it on every phone page, as its first row.
    const frame = read("mobile/PhoneFrame.tsx");
    expect(frame).toContain('<div aria-hidden="true" data-phone-top-strip className="phone-frame__strip" />');
    expect(frame.indexOf("data-phone-top-strip")).toBeLessThan(frame.indexOf("{topRow}"));
  });

  it("mounts the pill and the corner in the page column, the corner at every width", () => {
    const column = layout.indexOf("data-shell-page-column");
    const search = layout.indexOf("data-shell-search-layer");
    const corner = layout.indexOf("data-shell-corner-layer");
    // <main> itself is the page both shells share, defined once above them; the desktop's column places it after the
    // corner's layer.
    expect(layout.search(/<main\s+data-sidebar-page-surface/)).toBeGreaterThan(-1);
    const main = layout.indexOf("{main}", corner);
    expect(column).toBeGreaterThan(-1);
    expect(search).toBeGreaterThan(column);
    expect(corner).toBeGreaterThan(search);
    expect(main).toBeGreaterThan(corner);
    const cornerLayer = layout.slice(corner, main);
    // At every width: no md: gate. Positioned against the page column's own
    // top, never in its flow, so on /search the bell sits at the page's 10px
    // inset over the scope strip rather than below it, on the desktop as in
    // the phone's lane.
    expect(cornerLayer).not.toContain("md:block");
    expect(cornerLayer).toContain('className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0"');
    expect(cornerLayer).not.toMatch(/"relative"|\brelative\b z-30/);
    // 10px down on a chat without tabs; away from chat, and on a chat with
    // tabs open (the pages' 43px header band), centred on that band from md
    // up (B49). Moved by transform only, so a change of band slides it
    // (private-repo/1p/plans/panels/ B7).
    // The full corner on the chat pages, the bell alone elsewhere and while tabs are open beside the chat (private-repo/1p/plans/panels/ ruling 9).
    expect(cornerLayer).toMatch(/data-shell-corner-anchor=\{isFullCornerRoute\(location\.pathname\) && !panelsOpen \? "full" : "bell"\}/);
    expect(cornerLayer).toContain("isFullCornerRoute(location.pathname) && !panelsOpen\n                  ? ");
    expect(cornerLayer).toContain('? "absolute right-3 top-0 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none"');
    expect(cornerLayer).toContain(': "absolute right-3 top-0 translate-y-2.5 md:translate-y-[var(--shell-bell-top)] transition-transform duration-200 ease-out motion-reduce:transition-none"');
    // The column is the box it is positioned against.
    expect(layout).toContain('data-shell-page-column className="flex-1 flex flex-col min-w-0 relative"');
    // The pill is the new-chat page's launcher on wide screens only (B6).
    expect(layout.slice(search, corner)).toContain("hidden h-0 shrink-0 lg:block");
    expect(layout).toContain('<div className="relative flex flex-1 min-h-0 overflow-clip">');
    // The desktop icon: Sidebar mounts it beside its aside. The holder carries
    // the position: `.shell-backed` makes the button itself `position:
    // relative`, which would beat `absolute` on it. It moves by transform, to
    // centre on the tabs' header band while tabs are open (private-repo/1p/plans/panels/ B7).
    const sidebarSource = read("components/sidebar/Sidebar.tsx");
    expect(sidebarSource).toMatch(
      /<div\s+data-sidebar-toggle-holder\s+className=\{overrideHidden && panelsOpen \? TOGGLE_HOLDER_BAND_CLASS : TOGGLE_HOLDER_CLASS\}\s*>\s*<SidebarToggle ref=\{iconRef\} \/>/,
    );
    expect(sidebarSource).toContain('"absolute left-3 top-0 z-50 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none"');
    expect(sidebarSource).toContain("const TOGGLE_HOLDER_BAND_CLASS = `${TOGGLE_HOLDER_CLASS} md:translate-y-[var(--shell-bell-top)]`;");
    expect(read("components/shell/ShellCorner.tsx")).toContain("data-shell-corner-root");
    expect(read("components/shell/ShellSearch.tsx")).toContain("data-shell-search");
  });

  it("puts the phone's icon at the same spot in the frame's top row, as the Menu's trigger, with the page below the row", () => {
    const shell = read("mobile/PhoneShell.tsx");
    const row = read("mobile/TopRow.tsx");
    expect(row).toMatch(/<div data-sidebar-toggle-holder className="absolute left-3 z-50" style=\{\{ top: SHELL_PHONE_ROW_INSET_PX \}\}>\s*\{toggle\}/);
    expect(shell).toContain("toggle={<SidebarToggle ref={menuButtonRef} drawer={{ open: menuOpen, onOpen: openMenu }} />}");
    // The Menu returns focus to it, and its tap is the Menu button's.
    expect(shell).toContain("triggerRef={menuButtonRef}");
    expect(shell).toMatch(/const openMenu = useCallback\(\(\) => \{\s*haptic\("light"\);\s*setMenuOpen\(true\);/);
    // The row: its 6px inset, 32px controls and 6px under them, a row of its own in the frame.
    // 44px since Frank's answer of 2026-11-15: the 32px controls with 6px over and under them.
    expect(SHELL_PHONE_ROW_PX).toBe(6 + 32 + 6);
    expect(SHELL_PHONE_ROW_INSET_PX).toBe(6);
    expect(SHELL_PHONE_ROW_CLEAR_PX).toBe(12 + 32 + 6);
    expect(row).toContain('<div data-phone-top-row className="relative shrink-0" style={{ height: SHELL_PHONE_ROW_PX }}>');
    // The lane is no bar: it wears the pages' own wash from the top, so no
    // seam shows where the page begins under it.
    expect(read("mobile/PhoneFrame.tsx")).toContain('className={`phone-frame${topRow ? " page-backdrop" : ""}`}');
    // Layout leaves the phone to its shell.
    expect(layout).toContain("<PhoneShell");
    expect(layout).not.toContain("phoneShellRow");
  });
});

describe("the one sidebar icon", () => {
  it("floats as a round raised control that hides, shows and restores", () => {
    localStorage.removeItem(SIDEBAR_HIDDEN_STORAGE_KEY);
    function Probe() {
      const { hidden, overrideHidden, peeking } = useSidebarCollapse();
      return (
        <output data-testid="state">
          {overrideHidden ? "override" : hidden ? "hidden" : "pinned"}
          {peeking ? "+peek" : ""}
        </output>
      );
    }
    function Hide() {
      const { requestHide } = useSidebarCollapse();
      useEffect(() => { requestHide(); }, [requestHide]);
      return null;
    }
    const { rerender } = render(
      <SidebarCollapseProvider>
        <SidebarToggle />
        <Probe />
      </SidebarCollapseProvider>,
    );
    // Pinned: the icon hides. The surface is the floating row's (B34).
    const button = screen.getByRole("button", { name: "Hide sidebar" });
    expect(button).toHaveAttribute("title", "Hide sidebar");
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(button.className).toContain("shell-backed");
    expect(button.className).toContain("h-8 w-8");
    expect(button.className).toContain("rounded-full");
    expect(button.className).toContain("bg-card");
    expect(button.className).toContain("shadow-raised");
    expect(button.className).not.toContain("text-white");
    expect(button.className).not.toContain("opacity");
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    // On the desktop the demo's plain .peek-btn: 30px, 8px corners under the
    // hover tone (--radius-md; Tailwind's rounded-md is 14px here).
    for (const cls of ["md:h-[30px]", "md:w-[30px]", "md:rounded-[var(--radius-md)]", "md:bg-transparent"]) {
      expect(button.className, cls).toContain(cls);
    }
    expect(button.className).not.toContain("md:rounded-lg");

    // Hidden: the same element, now the way back (B8 persists the choice).
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "Show sidebar" })).toBe(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("state")).toHaveTextContent("hidden");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("1");
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "Hide sidebar" })).toBe(button);
    expect(screen.getByTestId("state")).toHaveTextContent("pinned");

    // Tabs (a wide preview) have the sidebar's room (B10): there the icon only
    // floats it, never pins it, whatever the operator's setting (private-repo/1p/plans/panels/,
    // operator 2026-10-13), and never touches the persisted choice.
    rerender(
      <SidebarCollapseProvider>
        <Hide />
        <SidebarToggle />
        <Probe />
      </SidebarCollapseProvider>,
    );
    expect(screen.getByTestId("state")).toHaveTextContent("override");
    const restore = screen.getByRole("button", { name: "Show sidebar" });
    expect(restore).toHaveAttribute("aria-expanded", "false");
    // Beside tabs it is a round item on the floating row's surface, like the chat's centred pill.
    expect(restore.className).toContain("shell-float");
    expect(restore.className).not.toContain("md:bg-transparent");
    fireEvent.click(restore, { detail: 1 });
    expect(screen.getByTestId("state")).toHaveTextContent("override+peek");
    // Out, the icon says so (the 2026-10-13 accessibility audit).
    expect(restore).toHaveAttribute("aria-expanded", "true");
    expect(restore).toHaveAccessibleName("Hide sidebar");
    // A second pointer click is ignored rather than closing it under the pointer.
    fireEvent.click(restore, { detail: 1 });
    expect(screen.getByTestId("state")).toHaveTextContent("override+peek");
    // A keyboard press (a click with no pointer) puts it away again.
    fireEvent.click(restore, { detail: 0 });
    expect(screen.getByTestId("state")).toHaveTextContent(/^override$/);
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe("0");
  });

  it("on a phone opens the drawer with the bar's Menu button's contract, and never touches the hidden state", () => {
    localStorage.removeItem(SIDEBAR_HIDDEN_STORAGE_KEY);
    const onOpen = vi.fn();
    function Probe() {
      const { hidden } = useSidebarCollapse();
      return <output data-testid="state">{hidden ? "hidden" : "pinned"}</output>;
    }
    const { rerender } = render(
      <SidebarCollapseProvider>
        <SidebarToggle drawer={{ open: false, onOpen }} />
        <Probe />
      </SidebarCollapseProvider>,
    );
    const button = screen.getByRole("button", { name: "Menu" });
    const storedBefore = localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY);
    expect(button).toHaveAttribute("aria-haspopup", "dialog");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-controls", MOBILE_NAVIGATION_DRAWER_ID);
    expect(MOBILE_NAVIGATION_DRAWER_ID).toBe("mobile-navigation-drawer");
    // The same floating surface as on the desktop (B34), with a finger's
    // reach of about 44px around the 32px circle on a touch screen.
    for (const cls of ["shell-backed", "h-8", "w-8", "rounded-full", "bg-card", "shadow-raised"]) {
      expect(button.className, cls).toContain(cls);
    }
    const reach = button.querySelector("[data-shell-touch-reach]");
    expect(reach).toHaveAttribute("aria-hidden", "true");
    expect(reach?.className).toContain("-inset-1.5");
    expect(reach?.className).toContain("[@media(pointer:coarse)]:block");

    fireEvent.click(button);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("state")).toHaveTextContent("pinned");
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBe(storedBefore);

    rerender(
      <SidebarCollapseProvider>
        <SidebarToggle drawer={{ open: true, onOpen }} />
        <Probe />
      </SidebarCollapseProvider>,
    );
    expect(screen.getByRole("button", { name: "Menu" })).toHaveAttribute("aria-expanded", "true");
  });
});

describe("the workspace page's menu", () => {
  it("ends the tab row, as the Jobs and Agents pages end theirs, not the title row (operator, 2026-10-27)", () => {
    const page = read("pages/WorkspaceFiles.tsx");
    expect(page).toMatch(/<ResponsiveTabHeader[^>]*?persistentActions=\{\(\s*<WorkspaceActionsMenu/);
    expect(page).not.toMatch(/ml-auto">\s*<WorkspaceActionsMenu/);
    expect(page.match(/<WorkspaceActionsMenu\b/g)).toHaveLength(1);
  });
});

describe("back buttons", () => {
  it("give each detail page its own back control at every width, with the bar's icon and label", () => {
    expect(read("pages/Jobs.tsx")).toContain('<PageBackButton to="/jobs" label="Back to Jobs"');
    expect(read("pages/AgentDetail.tsx")).toContain('leading={<PageBackButton to="/agents" label="Back to Agents" className="mr-2" />}');
    expect(read("pages/WorkspaceFiles.tsx")).toContain('<PageBackButton to="/workspaces" label="Back to Workspaces" />');
    // The bar's copies are gone with the bar.
    for (const label of ["Back to Jobs", "Back to Agents", "Back to Workspaces"]) {
      expect(read("components/Layout.tsx")).not.toContain(`aria-label="${label}"`);
    }

    function Where() {
      return <output data-testid="where">{useLocation().pathname}</output>;
    }
    render(
      <MemoryRouter initialEntries={["/jobs/abc"]}>
        <PageBackButton to="/jobs" label="Back to Jobs" />
        <Where />
      </MemoryRouter>,
    );
    const button = screen.getByRole("button", { name: "Back to Jobs" });
    expect(button).toHaveAttribute("title", "Back to Jobs");
    // No width gate: a phone shows it as the desktop does.
    expect(button.className).toMatch(/^inline-flex /);
    expect(button.className).not.toMatch(/\bhidden\b/);
    expect(button.className).not.toMatch(/\bmd:/);
    expect(button.querySelector("svg")).not.toBeNull();
    fireEvent.click(button);
    expect(screen.getByTestId("where").textContent).toBe("/jobs");
  });

  it("give the list pages' sub-routes the back control the bar's prefix match gave them", () => {
    // The bar showed Back on every /jobs/, /agents/ and /workspaces/ path, so
    // each page mounts its own on exactly those sub-routes, leading the strip
    // or the header row.
    expect(read("pages/JobSelector.tsx")).toContain(
      'leading={viewSlug ? <PageBackButton to="/jobs" label="Back to Jobs" className="mr-2" /> : undefined}',
    );
    expect(read("pages/Agents.tsx")).toContain(
      'leading={routeTag ? <PageBackButton to="/agents" label="Back to Agents" className="mr-2" /> : undefined}',
    );
    const workspaces = read("pages/WorkspaceSelector.tsx");
    expect(workspaces).toContain('useLocation().pathname.startsWith("/workspaces/")');
    expect(workspaces).toContain(
      'leading={onFilterRoute ? <PageBackButton to="/workspaces" label="Back to Workspaces" className="mr-2" /> : undefined}',
    );
    expect(read("pages/agents/AllAgentsInstructions.tsx")).toContain(
      '<PageBackButton to={AGENTS_ROUTE} label="Back to Agents"',
    );
  });
});

describe("the floating row's popups", () => {
  it("hang below their trigger and keep their rounding, with no caret and no bar form left", () => {
    for (const file of [
      "components/OperatorInbox.tsx",
      "components/shell/provider-status/ProviderStatusIndicator.tsx",
      "components/system-resources/SystemResourcesChip.tsx",
      "components/notes/NotesPopover.tsx",
      "components/ProjectSelector.tsx",
    ]) {
      const source = read(file);
      // The corner's own popups take its placement and nub (B45); the
      // sidebar's project row keeps its plain 8px.
      expect(source, file).toContain(
        file === "components/ProjectSelector.tsx" ? "sideOffset={CORNER_POPOVER_SIDE_OFFSET}" : "{...CORNER_POPUP_PLACEMENT}",
      );
      expect(source, file).toContain('data-shell-corner=""');
      expect(source, file).not.toContain("rounded-t-none");
      expect(source, file).not.toContain("HeaderSelectedCaret");
      expect(source, file).not.toContain("topbar-frost");
      expect(source, file).not.toMatch(/variant\??: "bar"|variant = "bar"/);
    }
    // The bar's popups were squared against it; nothing is any more.
    expect(read("index.css")).not.toContain(":not([data-shell-corner])");
  });

  it("hang the corner's menu 8px below the 32px row, not below the 24px chevron inside it", () => {
    // The mock's .menu: top = control height + 8px. The chevron is centred in
    // the row, 4px above its bottom edge, so its offset is 4px more.
    const corner = read("components/shell/ShellCorner.tsx");
    expect(corner).toContain("const CHEVRON_ROW_INSET_PX = (32 - 24) / 2;");
    expect(corner).toContain("{...CORNER_POPUP_PLACEMENT}");
    expect(corner).toContain("sideOffset={CORNER_POPUP_PLACEMENT.sideOffset + CHEVRON_ROW_INSET_PX}");
  });

  it("place every corner popup with its nub on the trigger, the tip 8px under the row and the panel clear of its rounded corner (B45)", () => {
    // Radix adds the nub's measured box (8px) to sideOffset and the svg stands
    // 1px beyond it, so the tip lands CORNER_POPOVER_SIDE_OFFSET under the
    // trigger. Measured live on 2026-10-12: tip 8px below, panel 17px below,
    // the chevron's nub 16px in from the menu's right edge, the bell's 24px.
    expect(CORNER_POPUP_PLACEMENT).toEqual({
      side: "bottom",
      align: "end",
      alignOffset: -8,
      sideOffset: headerPopover.CORNER_POPOVER_SIDE_OFFSET + 1,
      collisionPadding: 8,
      arrow: true,
      arrowPadding: 6,
    });
    expect(headerPopover.CORNER_POPOVER_SIDE_OFFSET).toBe(8);
    // The shared nub keeps the geometry that arithmetic rests on.
    for (const file of ["components/ui/popover.tsx", "components/ui/dropdown-menu.tsx"]) {
      const source = read(file);
      expect(source, file).toContain('<svg data-popup-arrow viewBox="0 -2 20 12" className="relative z-10 block !-my-px">');
      expect(source, file).toMatch(/Arrow asChild width=\{20\} height=\{10\}/);
    }
    // A caller's offset survives the arrow in both primitives.
    expect(read("components/ui/dropdown-menu.tsx")).toContain("sideOffset={sideOffset ?? (arrow ? 0 : 4)}");
    expect(read("components/ui/popover.tsx")).toContain("sideOffset={sideOffset ?? (arrow ? 0 : 4)}");
  });

  it("centre the bell on the page's first header row away from chat (B49)", () => {
    // One offset: the tab strip is --subtab-height tall from the column's top,
    // the bell 32px, so its top is half the difference (5px at 42px).
    const css = read("index.css");
    expect(css).toMatch(/:root \{\s*--shell-bell-top: calc\(\(var\(--subtab-height\) - 2rem\) \/ 2\);\s*\}/);
    expect(css).toContain("--subtab-height: 42px;");
  });
});

describe("the floating row's one surface (B34)", () => {
  const tokens = (classes: string) => classes.split(/\s+/);
  // What .shell-float owns; a host restating any of it would be a second copy of the surface.
  const OWNED = ["shell-backed", "h-8", "rounded-full", "bg-card", "shadow-raised"];

  it("is one class in index.css: h-8, a full radius with the regular squircle edges, opaque card on the raised tier, with the square backing", () => {
    const css = read("index.css");
    // The global squircle, like every other button (operator, 2026-10-16,
    // replacing B32's round ends). An alert's ring follows the bell's shape.
    expect(css).toMatch(/\.shell-float \{\s*@apply relative isolate h-8 rounded-full bg-card shadow-raised;\s*\}/);
    expect(css).toMatch(/\.alert-bell-ripple \{[^}]*border-radius: inherit;\s*border:/);
    // The spinning glow's clip is round on every host, or its turning square
    // shows through on the GPU path.
    expect(css).toMatch(/\.spin-glow-ring \{[^}]*corner-shape: round;/);
    expect(css).toMatch(/\.shell-float::before \{[^}]*inset: 10px;[^}]*background-color: inherit;/);
  });

  it("is worn by the search pill, the corner's pill, the chat controls' pill and their strip, and by nothing else's copy", () => {
    for (const [name, classes] of [["search pill", SHELL_PILL_CLASS], ["corner pill", CORNER_PILL_CLASS]] as const) {
      expect(tokens(classes), name).toContain("shell-float");
      for (const cls of OWNED) expect(tokens(classes), `${name}: ${cls}`).not.toContain(cls);
    }
    // The chat's top-left pill (the Live call badge, information, the ⋮), and the strip of Share and the gear beside
    // the input: the surface as a column one 32px button wide (Frank, 2026-11-13). The new chat page's gear wears the
    // same two (Frank, 2026-11-15), from the one module that holds them.
    const look = read("components/assistant-ui/thread/chat-controls-look.ts");
    expect(look).toContain('CHAT_CONTROLS_PILL = "shell-float pointer-events-auto flex items-center gap-1 px-1"');
    expect(look).toContain('CHAT_CONTROLS_STRIP = "shell-float pointer-events-auto flex h-auto w-8 flex-col"');
    for (const file of ["components/assistant-ui/thread/ChatHeaderControls.tsx", "components/assistant-ui/thread/NewChatControls.tsx"]) {
      const host = read(file);
      expect(host, file).toContain("CHAT_CONTROLS_PILL");
      expect(host, file).toContain("CHAT_CONTROLS_STRIP");
      expect(host, file).not.toContain('"shell-float pointer-events-auto');
    }
    // The search pill's round fallback and the corner's round items: the same surface as 32px circles.
    expect(read("components/shell/ShellSearch.tsx")).toContain('"shell-float pointer-events-auto flex w-8 shrink-0');
    for (const file of [
      "components/OperatorInbox.tsx",
      "components/system-resources/SystemResourcesChip.tsx",
      "components/shell/provider-status/ProviderStatusIndicator.tsx",
      // The jobs widget's round form (B68).
      "components/shell/corner-segments.tsx",
    ]) {
      expect(read(file), file).toContain('"shell-float w-8",');
    }
    expect(read("components/notes/NotesButton.tsx")).toContain('"shell-float group flex w-8 items-center justify-center');
  });

  it("puts all three 10px down: the chat controls 16px in (50px with the sidebar hidden), the pill centred, the corner 12px in", () => {
    const layout = read("components/Layout.tsx");
    expect(layout).toMatch(/<div className="absolute inset-x-0 top-2\.5">\s*<ShellSearch model=\{shellSearch\} \/>/);
    expect(layout).toContain('? "absolute right-3 top-0 translate-y-2.5 ');
    const thread = read("components/assistant-ui/thread/Thread.tsx");
    expect(thread).toContain('"pointer-events-none absolute top-2.5",');
    // The mock's .chat-controls: left 16px while the sidebar is pinned.
    expect(thread).toContain('topLeftClearsSidebarIcon ? "left-[50px]" : "left-4",');
    expect(thread).toContain("const topLeftClearsSidebarIcon = !isMobile && !sidekickPanel && (sidebarOff || sidebarHidden);");
  });

  it("leaves the pinned sidebar at the shell row's left edge, with nothing in the row's flow before it", () => {
    // The row has no padding of its own, and the one icon floats in an absolute holder.
    expect(read("components/Layout.tsx")).toContain('<div className="relative flex flex-1 min-h-0 overflow-clip">');
    const sidebar = read("components/sidebar/Sidebar.tsx");
    const aside = sidebar.slice(sidebar.indexOf("ref={asideRef}"), sidebar.indexOf("onClickCapture={handleDesktopSidebarClickCapture}"));
    expect(aside).toContain('"hidden h-full shrink-0 flex-col overflow-hidden bg-sidebar text-sidebar-foreground md:flex"');
    expect(aside).toContain(': "relative z-20"');
    expect(aside).not.toMatch(/\b-?m[lx]-|\bp[lx]-|\bleft-(?!0\b)/);
  });
});
