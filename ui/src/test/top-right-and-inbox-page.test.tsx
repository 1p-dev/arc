/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { useState } from "react";
import { createPortal } from "react-dom";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { Inbox as InboxIcon } from "lucide-react";
import NavMenu from "@/components/nav/NavMenu";
import { ADMIN_NAV, MAIN_NAV } from "@/components/nav/nav-tree";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { PresentationProvider } from "@/contexts/PresentationContext";
import { SidebarCollapseProvider, useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { ShellListProvider, useShellList } from "@/components/shell/shell-list";
import { setCornerInbox, useCornerInbox, useCornerPageSlot } from "@/components/shell/corner-page-slot";
import { ShellCorner } from "@/components/shell/ShellCorner";
import { SidebarFrame, type SidebarPanel } from "@/components/sidebar/SidebarFrame";
import { AppRailTile } from "@/components/app-rail/AppRailTile";
import { RAIL_STRIP_PX } from "@/components/app-rail/app-rail-measures";
import { appRailGroups } from "@/components/app-rail/app-rail-entries";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import { useInboxSourcesOptional } from "@/components/inbox-unified/inbox-sources-context";
import { openInThisWindow } from "@/components/apps/app-open-actions";
import { openInbox, resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import { setPanelsOpen } from "@/lib/panels-open-store";
import { setPanelsToggle } from "@/lib/panels-toggle-store";
import {
  SIDEKICK_FULLSCREEN_ATTR,
  SIDEKICK_TITLEBAR_ATTR,
  SIDEKICK_WINDOW_ATTR,
  SIDEKICK_WINDOW_STATE_EVENT,
} from "@/lib/sidekick-desktop-window";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

const state = vi.hoisted(() => ({
  isMobile: false,
  innerWidth: 1440,
}));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => state.isMobile,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mockGateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [{ id: "main", name: "Assistant" }] }, loading: false, error: null }),
  useSystemResources: () => ({
    data: {
      available: true,
      stale: false,
      agentsRunning: 1,
      lastReceivedAtMs: Date.now(),
      snapshot: {
        state: "ok",
        sampleIntervalMs: 10_000,
        memory: { workingSetBytes: 512 * 1024 * 1024, fraction: 0.4 },
        cpu: { percent: 15 },
      },
    },
  }),
}));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({ getJob: vi.fn() }),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true) }),
  useUsageData: () => ({ data: null, loading: false, error: null, refetch: vi.fn() }),
}));

vi.mock("@/gateway/notificationsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/notificationsApi")>()),
  useActiveContactMode: () => ({ active: null, modes: [], refresh: vi.fn(async () => undefined) }),
}));

vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => ({ loaded: true, requests: [] }),
  useRefreshShares: () => vi.fn(),
}));

vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: vi.fn(), openingRequestId: null }),
}));

vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: false,
    ready: true,
    allProjects: false,
    scopeProjectId: undefined,
    lastProjectId: undefined,
    projects: [],
  }),
}));

vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: vi.fn(async () => undefined),
}));

vi.mock("@/components/shell/provider-status/ProviderStatusIndicator", () => ({
  ProviderStatusIndicator: () => <button type="button" data-testid="item-providers">providers</button>,
}));

vi.mock("@/components/shell/provider-status/ProviderStatusPanel", () => ({
  ProviderStatusPanel: () => <div data-testid="provider-panel" />,
  ProviderStatusDetails: () => null,
}));

vi.mock("@/components/notes/NotesDrawer", () => ({
  NotesDrawer: ({ open }: { open: boolean }) => (open ? <div data-testid="notes-drawer" /> : null),
}));

vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId }: { entryId: string }) => <div data-testid="inbox-entry-stub" data-entry-id={entryId} />,
}));

vi.mock("@/components/system-resources/SystemResourcesChip", () => ({
  SystemResourcesChip: () => <button type="button" data-testid="item-resources">resources</button>,
  compactBytes: (b: number) => `${Math.round(b / 1024 ** 2)}M`,
  segmentBytes: (b: number) => `${Math.round(b / 1024 ** 2)} MB`,
}));

vi.mock("@/components/shell/provider-status/useProviderStatus", () => ({
  useProviderStatus: () => ({
    accounts: [],
    chips: [],
    alertCount: 0,
    hasProviderAlert: false,
    shouldAnimateProviderAlert: false,
    providerAttentionKey: "",
    handleOpenChange: () => {},
  }),
}));

vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));

const mockGateway = {
  id: "test-gw",
  request: vi.fn(async (method: string) =>
    method === "ui.prefs.get" ? { ok: true, payload: { prefs: {} } } : { ok: true, payload: {} },
  ),
  on: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
} as unknown as GatewayClient;

const created = new Date(Date.now() - 60_000).toISOString();
function question(id: string) {
  return {
    id,
    token: `tok-${id}`,
    question: `Approve ${id}?`,
    source: { kind: "agent", agentId: "main" },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    expectReply: true,
    createdAt: created,
  };
}

function setViewportWidth(px: number) {
  state.innerWidth = px;
  Object.defineProperty(window, "innerWidth", { value: px, configurable: true, writable: true });
}

/** Counts every visible Inbox count badge in the document (ignoring badges inside hidden/inert subtrees). */
function visibleInboxCountBadges(): HTMLElement[] {
  const candidates = [
    ...document.querySelectorAll<HTMLElement>("[data-inbox-badge]"),
    ...document.querySelectorAll<HTMLElement>('[data-app-rail-entry="builtin:inbox"] [data-app-rail-count]'),
    ...document.querySelectorAll<HTMLElement>("[data-compact-inbox-count]"),
  ];
  // The ribbon's pill is aria-hidden itself (the entry's aria-label speaks the count), so check ancestors only.
  return candidates.filter((el) => !el.parentElement?.closest('[aria-hidden="true"]'));
}

function RibbonInboxTile() {
  const cornerInbox = useCornerInbox();
  const sources = useInboxSourcesOptional();
  const groups = appRailGroups({
    nav: [{ key: "inbox", to: "/inbox", label: "Inbox", icon: InboxIcon, badge: "inboxNeedsYou" }],
    ownPages: [],
    pathname: "/",
    chatsTo: "/",
    projects: null,
    unreadChats: null,
    inboxBadge: sources?.badge ?? null,
    inboxFlash: !cornerInbox && sources?.flash ? { flash: true, flashKey: sources.flashKey } : undefined,
    trashCount: 0,
  });
  const inboxEntry = groups.top.find((e) => e.ref === "inbox")!;
  return (
    <div data-app-rail="desktop">
      <div data-app-rail-entry="builtin:inbox">
        <AppRailTile entry={inboxEntry} presentation="desktop" />
      </div>
    </div>
  );
}

function CompactInboxRow() {
  const sources = useInboxSourcesOptional();
  return sources?.badge ? <span data-compact-inbox-count="">{sources.badge.text}</span> : null;
}

function PageSlotMenu() {
  const slot = useCornerPageSlot();
  return slot ? createPortal(<button type="button" data-testid="page-slot-menu">Page menu</button>, slot) : null;
}

function ShellHarness({
  path = "/chat/main",
  layout = "ribbon",
  previewExpected = false,
  noListPage = false,
  pageSlot = false,
  compactNav = false,
  onDrive,
  onPanel,
}: {
  path?: string;
  layout?: "ribbon" | "compact";
  previewExpected?: boolean;
  noListPage?: boolean;
  pageSlot?: boolean;
  compactNav?: boolean;
  onDrive?: (ctl: ReturnType<typeof useSidebarCollapse>) => void;
  onPanel?: (setPanel: (next: SidebarPanel | null) => void) => void;
}) {
  return (
    <GatewayContext.Provider value={mockGateway}>
      <MemoryRouter initialEntries={[path]}>
        <PresentationProvider>
          <ShellListProvider>
            <SidebarCollapseProvider persistHidden={false} previewExpected={previewExpected}>
              <InboxSourcesProvider>
                <InnerShell
                  layout={layout}
                  noListPage={noListPage}
                  pageSlot={pageSlot}
                  compactNav={compactNav}
                  onDrive={onDrive}
                  onPanel={onPanel}
                />
                <InboxPanelHost />
              </InboxSourcesProvider>
            </SidebarCollapseProvider>
          </ShellListProvider>
        </PresentationProvider>
      </MemoryRouter>
    </GatewayContext.Provider>
  );
}

function InnerShell({
  layout,
  noListPage,
  pageSlot,
  compactNav,
  onDrive,
  onPanel,
}: {
  layout: "ribbon" | "compact";
  noListPage: boolean;
  pageSlot: boolean;
  compactNav: boolean;
  onDrive?: (ctl: ReturnType<typeof useSidebarCollapse>) => void;
  onPanel?: (setPanel: (next: SidebarPanel | null) => void) => void;
}) {
  const collapse = useSidebarCollapse();
  const [panel, setPanel] = useState<SidebarPanel | null>(null);
  onDrive?.(collapse);
  onPanel?.(setPanel);
  useShellList(noListPage ? "none" : undefined);
  const hidden = collapse.hidden || collapse.overrideHidden;
  return (
    <div className="flex">
      {!state.isMobile ? (
        <SidebarFrame
          rail={layout === "ribbon" ? { width: RAIL_STRIP_PX.desktop, content: <RibbonInboxTile /> } : undefined}
          panel={panel}
          hidden={hidden}
          onClickCapture={() => {}}
        >
          {layout === "compact" ? (
            <>
              <CompactInboxRow />
              {compactNav ? (
                <nav data-testid="compact-shell-nav">
                  <NavMenu tree={MAIN_NAV} pathname="/chat/main" shape="row" onToggle={vi.fn()} onNavigate={vi.fn()} />
                </nav>
              ) : null}
            </>
          ) : (
            <div>chats</div>
          )}
        </SidebarFrame>
      ) : null}
      <div data-shell-page-column>
        <ShellCorner activeJobs={0} scheduledTasks={0} onSearch={() => {}} />
        {pageSlot ? <PageSlotMenu /> : null}
      </div>
    </div>
  );
}

beforeEach(() => {
  state.isMobile = false;
  setViewportWidth(1440);
  setCornerInbox(false);
  setPanelsOpen(false);
  setPanelsToggle(null);
  resetFakeInboxList();
  resetInboxPanelForTests();
  window.matchMedia = vi.fn((query: string) => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const matches = max ? state.innerWidth <= Number(max[1]) : false;
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList;
  });
});

afterEach(() => {
  cleanup();
  setCornerInbox(false);
  setPanelsOpen(false);
  setPanelsToggle(null);
  document.documentElement.removeAttribute(SIDEKICK_TITLEBAR_ATTR);
  document.documentElement.removeAttribute(SIDEKICK_WINDOW_ATTR);
  document.documentElement.removeAttribute(SIDEKICK_FULLSCREEN_ATTR);
  document.documentElement.style.removeProperty("--sidekick-caption-right");
});

describe("top-right Inbox icon visibility and single-count invariant", () => {
  it("shows the count in exactly one place across ribbon, tight tabs, Compact Sidebar states, and phone", () => {
    setInboxEntries([question("q-1"), question("q-2")]);
    let ctl!: ReturnType<typeof useSidebarCollapse>;

    // 1. Ribbon on screen (desktop chat): ribbon shows count, corner has no Inbox icon.
    const r1 = render(<ShellHarness path="/chat/main" layout="ribbon" onDrive={(c) => { ctl = c; }} />);
    expect(document.querySelector("[data-shell-bell]")).toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
    r1.unmount();

    // 2. Ribbon taken away by tabs at <= 1280px (tight) from the very first frame (previewExpected): corner shows icon, ribbon hidden.
    setViewportWidth(1200);
    const r2 = render(<ShellHarness path="/chat/main" layout="ribbon" previewExpected onDrive={(c) => { ctl = c; }} />);
    expect(document.querySelector("[data-shell-rail-place]")).toHaveAttribute("data-shell-rail-place", "hidden");
    expect(document.querySelector("[data-shell-bell]")).not.toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
    // While the ribbon floats out (peeking), the top-right Inbox icon stays put.
    act(() => ctl.setPeeking(true));
    expect(document.querySelector("[data-shell-bell]")).not.toBeNull();
    r2.unmount();

    // 3. Ribbon with tabs at > 1280px: ribbon stays pinned, corner has no Inbox icon.
    setViewportWidth(1440);
    const r3 = render(<ShellHarness path="/chat/main" layout="ribbon" previewExpected />);
    expect(document.querySelector("[data-shell-rail-place]")).toHaveAttribute("data-shell-rail-place", "pinned");
    expect(document.querySelector("[data-shell-bell]")).toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
    r3.unmount();

    // 4. Compact Sidebar pinned: sidebar shows count, corner has no Inbox icon.
    const r4 = render(<ShellHarness path="/chat/main" layout="compact" onDrive={(c) => { ctl = c; }} />);
    expect(document.querySelector("[data-shell-bell]")).toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);

    // 5. Compact Sidebar hidden by the person: corner shows Inbox icon, sidebar hidden -> 1 count.
    act(() => ctl.setHidden(true));
    expect(document.querySelector("[data-shell-bell]")).not.toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);

    // While Compact Sidebar floats out, the top-right Inbox icon stays put.
    act(() => ctl.setPeeking(true));
    expect(document.querySelector("[data-shell-bell]")).not.toBeNull();

    // 6. Compact Sidebar hidden by tabs / side chat (`overrideHidden`): corner shows Inbox icon -> 1 count.
    act(() => {
      ctl.setHidden(false);
      ctl.requestHide();
    });
    expect(document.querySelector("[data-shell-bell]")).not.toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
    r4.unmount();

    // 7. Compact Sidebar on a page with no list (`useShellList("none")`): corner shows Inbox icon -> 1 count.
    const r5 = render(<ShellHarness path="/jobs" layout="compact" noListPage />);
    expect(document.querySelector("[data-shell-bell]")).not.toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
    r5.unmount();

    // 8. Phone: PhoneCorner draws OperatorInbox with count -> 1 count.
    state.isMobile = true;
    const r6 = render(<ShellHarness path="/chat/main" layout="ribbon" />);
    expect(document.querySelector("[data-shell-bell]")).not.toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
    r6.unmount();
  });

  it("keeps --shell-corner-w at 0px on non-full pages when empty, and measures a page-slot menu when present", async () => {
    const { rerender } = render(<ShellHarness path="/jobs" layout="ribbon" pageSlot={false} />);
    const column = document.querySelector<HTMLElement>("[data-shell-page-column]")!;
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("0px");
    expect(screen.queryByRole("button", { name: "Search" })).toBeNull();

    rerender(<ShellHarness path="/jobs" layout="ribbon" pageSlot />);
    expect(screen.getByTestId("page-slot-menu")).toBeInTheDocument();
    await waitFor(() => expect(column.style.getPropertyValue("--shell-corner-w")).toBe("12px"));

    rerender(<ShellHarness path="/jobs" layout="ribbon" pageSlot={false} />);
    await waitFor(() => expect(column.style.getPropertyValue("--shell-corner-w")).toBe("0px"));
  });

  it("writes --shell-corner-w on a cornerless page as 0px in a browser, on Mac and in Windows fullscreen, and 152px on windowed Sidekick Windows", () => {
    render(<ShellHarness path="/jobs" layout="ribbon" />);
    const column = document.querySelector<HTMLElement>("[data-shell-page-column]")!;
    // Plain browser: 0px.
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("0px");

    // Sidekick desktop window on macOS: 0px (caption buttons are on the left).
    document.documentElement.setAttribute(SIDEKICK_TITLEBAR_ATTR, "1");
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "macos");
    act(() => window.dispatchEvent(new Event(SIDEKICK_WINDOW_STATE_EVENT)));
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("0px");

    // Sidekick desktop window on Windows (not fullscreen): 144 + 8 = 152px to keep first-row buttons clear.
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "windows");
    document.documentElement.style.setProperty("--sidekick-caption-right", "144px");
    act(() => window.dispatchEvent(new Event(SIDEKICK_WINDOW_STATE_EVENT)));
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("152px");

    // Sidekick desktop window on Windows fullscreen: drops back to 0px.
    document.documentElement.setAttribute(SIDEKICK_FULLSCREEN_ATTR, "1");
    act(() => window.dispatchEvent(new Event(SIDEKICK_WINDOW_STATE_EVENT)));
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("0px");
  });

  it("applies Sidekick Windows caption-button right inset to the Inbox route's full corner", () => {
    document.documentElement.setAttribute(SIDEKICK_TITLEBAR_ATTR, "1");
    document.documentElement.setAttribute(SIDEKICK_WINDOW_ATTR, "windows");
    document.documentElement.style.setProperty("--sidekick-caption-right", "144px");
    render(<ShellHarness path="/inbox" layout="ribbon" />);
    const column = document.querySelector<HTMLElement>("[data-shell-page-column]")!;
    const root = document.querySelector<HTMLElement>("[data-shell-corner-root]")!;
    Object.defineProperty(root, "offsetWidth", { value: 200, configurable: true });
    act(() => {
      window.dispatchEvent(new Event(SIDEKICK_WINDOW_STATE_EVENT));
    });
    expect(root).toHaveAttribute("data-shell-corner-mode", "full");
    expect(column.style.getPropertyValue("--shell-corner-w")).toBe("352px");
    const sidekickCss = readFileSync("src/styles/sidekick-window.css", "utf8");
    expect(sidekickCss).toContain('html[data-sidekick-titlebar="1"] [data-shell-corner-anchor]');
    expect(sidekickCss).toContain("transform: translateY(8px);");
  });
});

describe("the four Inbox panel links still open the panel and return focus", () => {
  it("opens the panel from chat, org map, app ask and Alerts without a corner Inbox icon, returning focus on close", async () => {
    setInboxEntries([question("req-1")]);
    render(
      <GatewayContext.Provider value={mockGateway}>
        <MemoryRouter initialEntries={["/chat/main"]}>
          <InboxSourcesProvider>
            <button type="button" data-testid="link-chat" onClick={() => openInbox("req-1")}>Open in Inbox</button>
            <button type="button" data-testid="link-map" onClick={() => openInbox()}>waiting on you</button>
            <button
              type="button"
              data-testid="link-app"
              onClick={() => openInThisWindow({ kind: "inbox", ref: "req-1" }, vi.fn())}
            >
              App ask
            </button>
            <button type="button" data-testid="link-alerts" onClick={() => openInbox()}>Open Inbox</button>
            <InboxPanelHost />
          </InboxSourcesProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    expect(document.querySelector("[data-shell-bell]")).toBeNull();
    for (const id of ["link-chat", "link-map", "link-app", "link-alerts"]) {
      const trigger = screen.getByTestId(id);
      act(() => trigger.focus());
      expect(trigger).toHaveFocus();
      fireEvent.click(trigger);
      const panel = await waitFor(() => {
        const el = document.querySelector<HTMLElement>("[data-inbox-panel]");
        expect(el, id).not.toBeNull();
        return el!;
      });
      fireEvent.keyDown(panel, { key: "Escape" });
      await waitFor(() => expect(document.querySelector("[data-inbox-panel]")).toBeNull());
      await waitFor(() => expect(trigger, id).toHaveFocus());
    }
  });
});

describe("the ribbon's Inbox icon shakes and rings once per arrival", () => {
  it("applies alert-bell-icon-flash on a wrapper span and alert-bell-ripple, replays on the next arrival, and clears on open", () => {
    setInboxEntries([question("q-1")]);
    render(<ShellHarness path="/chat/main" layout="ribbon" />);

    const inboxEntry = () => document.querySelector<HTMLElement>('[data-app-rail-entry="builtin:inbox"]')!;
    // Baseline load does not shake or ring.
    expect(inboxEntry().querySelector(".alert-bell-icon-flash")).toBeNull();
    expect(inboxEntry().querySelector("[data-alert-ripple]")).toBeNull();

    // First arrival: shakes wrapper span (not svg) and rings.
    act(() => setInboxEntries([question("q-1"), question("q-2")]));
    const firstShake = inboxEntry().querySelector<HTMLElement>(".alert-bell-icon-flash");
    const firstRipple = inboxEntry().querySelector<HTMLElement>("[data-alert-ripple]");
    expect(firstShake).not.toBeNull();
    expect(firstShake?.tagName).toBe("SPAN");
    expect(firstShake?.querySelector("svg")).not.toBeNull();
    expect(firstRipple?.className).toBe("alert-bell-ripple");

    // Second arrival: remounts both with a new flashKey so the 3-beat animation plays again.
    act(() => setInboxEntries([question("q-1"), question("q-2"), question("q-3")]));
    const secondShake = inboxEntry().querySelector<HTMLElement>(".alert-bell-icon-flash");
    const secondRipple = inboxEntry().querySelector<HTMLElement>("[data-alert-ripple]");
    expect(secondShake).not.toBeNull();
    expect(secondShake).not.toBe(firstShake);
    expect(secondRipple).not.toBeNull();
    expect(secondRipple).not.toBe(firstRipple);

    // Opening the Inbox clears flash.
    act(() => openInbox());
    expect(inboxEntry().querySelector(".alert-bell-icon-flash")).toBeNull();
    expect(inboxEntry().querySelector("[data-alert-ripple]")).toBeNull();
  });

  it("shakes Compact Sidebar's Inbox row icon in NavMenu once per arrival (no ring, not other rows, not Admin)", () => {
    setInboxEntries([question("q-1")]);
    render(
      <GatewayContext.Provider value={mockGateway}>
        <MemoryRouter initialEntries={["/chat/main"]}>
          <InboxSourcesProvider>
            <nav data-testid="compact-nav">
              <NavMenu tree={MAIN_NAV} pathname="/chat/main" shape="row" onToggle={vi.fn()} onNavigate={vi.fn()} />
            </nav>
            <nav data-testid="admin-nav">
              <NavMenu tree={ADMIN_NAV} pathname="/admin" shape="admin" onToggle={vi.fn()} onNavigate={vi.fn()} />
            </nav>
          </InboxSourcesProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const compactNav = () => screen.getByTestId("compact-nav");
    const adminNav = () => screen.getByTestId("admin-nav");
    const inboxRow = () => compactNav().querySelector<HTMLElement>('a[href="/inbox"]')!;

    // Baseline load: no shake anywhere.
    expect(compactNav().querySelector(".alert-bell-icon-flash")).toBeNull();
    expect(adminNav().querySelector(".alert-bell-icon-flash")).toBeNull();

    // First arrival: shakes only Compact Sidebar's Inbox row icon (wrapper span around svg), with no ring.
    act(() => setInboxEntries([question("q-1"), question("q-2")]));
    const firstShake = inboxRow().querySelector<HTMLElement>(".alert-bell-icon-flash");
    expect(firstShake).not.toBeNull();
    expect(firstShake?.tagName).toBe("SPAN");
    expect(firstShake?.querySelector("svg")).not.toBeNull();
    expect(compactNav().querySelectorAll(".alert-bell-icon-flash")).toHaveLength(1);
    expect(compactNav().querySelector("[data-alert-ripple]")).toBeNull();
    expect(adminNav().querySelector(".alert-bell-icon-flash")).toBeNull();

    // Second arrival: remounts wrapper span with new flashKey so the 3-beat shake replays once.
    act(() => setInboxEntries([question("q-1"), question("q-2"), question("q-3")]));
    const secondShake = inboxRow().querySelector<HTMLElement>(".alert-bell-icon-flash");
    expect(secondShake).not.toBeNull();
    expect(secondShake).not.toBe(firstShake);

    // Opening the Inbox clears the shake.
    act(() => openInbox());
    expect(compactNav().querySelector(".alert-bell-icon-flash")).toBeNull();
  });

  it("shows one Inbox icon at the top right while Settings covers pinned Compact Sidebar, and removes it on close", () => {
    setInboxEntries([question("q-1"), question("q-2")]);
    let setPanel!: (next: SidebarPanel | null) => void;
    render(<ShellHarness path="/chat/main" layout="compact" onPanel={(fn) => { setPanel = fn; }} />);

    expect(document.querySelector("[data-shell-bell]")).toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);

    act(() =>
      setPanel({
        id: "settings",
        title: "Settings",
        content: <div>Settings body</div>,
        onClose: () => setPanel(null),
      }),
    );
    expect(document.querySelector('[data-sidebar-panel="settings"]')).not.toBeNull();
    expect(document.querySelectorAll("[data-shell-bell]")).toHaveLength(1);
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);

    fireEvent.click(document.querySelector<HTMLElement>("[data-sidebar-panel-close]")!);
    expect(document.querySelector('[data-sidebar-panel="settings"]')).toBeNull();
    expect(document.querySelector("[data-shell-bell]")).toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
  });

  it("drops the top-right Inbox icon while a panel holds the ribbon out in tight space, and restores it on close", () => {
    setInboxEntries([question("q-1"), question("q-2")]);
    setViewportWidth(1200);
    let setPanel!: (next: SidebarPanel | null) => void;
    render(<ShellHarness path="/chat/main" layout="ribbon" previewExpected onPanel={(fn) => { setPanel = fn; }} />);

    expect(document.querySelector("[data-shell-rail-place]")).toHaveAttribute("data-shell-rail-place", "hidden");
    expect(document.querySelectorAll("[data-shell-bell]")).toHaveLength(1);
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);

    act(() =>
      setPanel({
        id: "settings",
        title: "Settings",
        content: <div>Settings body</div>,
        onClose: () => setPanel(null),
      }),
    );
    expect(document.querySelector("[data-shell-rail-place]")).toHaveAttribute("data-shell-rail-place", "peek");
    expect(document.querySelector("[data-shell-bell]")).toBeNull();
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);

    fireEvent.click(document.querySelector<HTMLElement>("[data-sidebar-panel-close]")!);
    expect(document.querySelector("[data-shell-rail-place]")).toHaveAttribute("data-shell-rail-place", "hidden");
    expect(document.querySelectorAll("[data-shell-bell]")).toHaveLength(1);
    expect(visibleInboxCountBadges().map((el) => el.textContent)).toEqual(["2"]);
  });

  it("ends flash once the animation finishes so a later-mounted corner icon does not replay an old arrival, then shakes on a new arrival", () => {
    vi.useFakeTimers();
    try {
      setInboxEntries([question("q-1")]);
      let setPanel!: (next: SidebarPanel | null) => void;
      render(<ShellHarness path="/chat/main" layout="compact" compactNav onPanel={(fn) => { setPanel = fn; }} />);

      const compactNav = () => screen.getByTestId("compact-shell-nav");
      act(() => setInboxEntries([question("q-1"), question("q-2")]));
      expect(compactNav().querySelector(".alert-bell-icon-flash")).not.toBeNull();
      expect(document.querySelector("[data-shell-bell]")).toBeNull();

      // Past the 3 × 1.1 s ring duration: flash clears on its own.
      act(() => {
        vi.advanceTimersByTime(3500);
      });
      expect(compactNav().querySelector(".alert-bell-icon-flash")).toBeNull();

      // Opening Settings mounts the top-right Inbox icon after the animation ended: no stale shake or ring.
      act(() =>
        setPanel({
          id: "settings",
          title: "Settings",
          content: <div>Settings body</div>,
          onClose: () => setPanel(null),
        }),
      );
      const bell = document.querySelector<HTMLElement>("[data-shell-bell]")!;
      expect(bell).not.toBeNull();
      expect(bell.querySelector(".alert-bell-icon-flash")).toBeNull();
      expect(bell.querySelector("[data-alert-ripple]")).toBeNull();

      // A new arrival while Settings is open shakes and rings the corner icon alone (not Compact Sidebar's covered row).
      act(() => setInboxEntries([question("q-1"), question("q-2"), question("q-3")]));
      expect(bell.querySelector(".alert-bell-icon-flash")).not.toBeNull();
      expect(bell.querySelector("[data-alert-ripple]")).not.toBeNull();
      expect(compactNav().querySelector(".alert-bell-icon-flash")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shakes only the top-right corner icon on a phone while Compact Sidebar's menu is open", () => {
    state.isMobile = true;
    setInboxEntries([question("q-1")]);
    render(
      <GatewayContext.Provider value={mockGateway}>
        <MemoryRouter initialEntries={["/chat/main"]}>
          <PresentationProvider>
            <InboxSourcesProvider>
              <nav data-testid="phone-compact-menu">
                <NavMenu tree={MAIN_NAV} pathname="/chat/main" shape="row" onToggle={vi.fn()} onNavigate={vi.fn()} />
              </nav>
              <ShellCorner activeJobs={0} scheduledTasks={0} />
            </InboxSourcesProvider>
          </PresentationProvider>
        </MemoryRouter>
      </GatewayContext.Provider>,
    );

    const bell = document.querySelector<HTMLElement>("[data-shell-bell]")!;
    const menu = screen.getByTestId("phone-compact-menu");
    expect(bell).not.toBeNull();
    expect(bell.querySelector(".alert-bell-icon-flash")).toBeNull();
    expect(menu.querySelector(".alert-bell-icon-flash")).toBeNull();

    act(() => setInboxEntries([question("q-1"), question("q-2")]));
    expect(bell.querySelector(".alert-bell-icon-flash")).not.toBeNull();
    expect(bell.querySelector("[data-alert-ripple]")).not.toBeNull();
    expect(menu.querySelector(".alert-bell-icon-flash")).toBeNull();
    expect(document.querySelectorAll(".alert-bell-icon-flash")).toHaveLength(1);
  });
});
