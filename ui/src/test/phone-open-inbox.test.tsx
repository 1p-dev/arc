/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openInbox, resetInboxPanelForTests, useInboxPanelState } from "@/lib/inbox/inbox-open";
import { resetFakeInboxList, setInboxEntries } from "./helpers/inbox-fake-list";

const mocks = vi.hoisted(() => {
  const gatewayRequest = vi.fn(async () => ({ ok: true, payload: {} }));
  const gateway = {
    request: gatewayRequest,
    on: () => () => {},
  };
  const jobsApi = {
    getJob: vi.fn(),
    getSearchIndexerStatus: vi.fn(async () => ({ ok: false })),
  };
  const headerStats = { stats: { runsActive: 0, scheduledTasksEnabled: 0 } };
  const operatorInbox = { messages: [], markRead: vi.fn(async () => true) };
  const activeContactMode = {
    active: null,
    modes: [],
    resolvedContactId: "",
    loading: false,
    error: null,
    refresh: vi.fn(async () => undefined),
  };
  const channelDeclarations = {
    declarations: [],
    byId: new Map(),
    loading: false,
    error: null,
    refresh: vi.fn(async () => undefined),
  };
  const agentsList: unknown[] = [];
  const agentsMonitor = { data: { agents: [] }, loading: false, error: null };
  const shareJoinRequests = { loaded: true, requests: [] };
  const refreshShares = vi.fn();
  const actionRunner = { runAction: vi.fn(), openingRequestId: null };
  const navFn = vi.fn();
  const execApprovals = {
    approvals: [],
    overdue: [],
    expired: [],
    resolvingId: null,
    resolve: vi.fn(async () => true),
  };
  const project = {
    enabled: false,
    ready: true,
    allProjects: false,
    projects: [],
    scopeProjectId: undefined,
    lastProjectId: undefined,
  };
  const shellSearch = { showPill: false, openSearch: vi.fn() };
  const tabRoute = { tab: "modes" as const, setTab: vi.fn() };
  return {
    phone: true,
    previewFullscreen: false,
    offline: false,
    gatewayRequest,
    gateway,
    jobsApi,
    headerStats,
    operatorInbox,
    activeContactMode,
    channelDeclarations,
    agentsList,
    agentsMonitor,
    shareJoinRequests,
    refreshShares,
    actionRunner,
    navFn,
    execApprovals,
    project,
    shellSearch,
    tabRoute,
  };
});

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mocks.phone,
}));

vi.mock("@/lib/mobile-preview-store", () => ({
  useMobilePreviewActive: () => mocks.previewFullscreen,
}));

vi.mock("@/contexts/OfflineReadingModeContext", () => ({
  useOfflineReadingMode: () => mocks.offline,
}));

vi.mock("@/contexts/PresentationContext", () => ({
  usePresentation: () => ({ compact: false }),
}));

vi.mock("@/contexts/PageSubtitleContext", () => ({
  usePageSubtitle: () => ({ subtitle: null }),
}));

vi.mock("@/contexts/AdminSidebarContext", () => ({
  ADMIN_SIDEBAR_RAIL_WIDTH: 56,
  useAdminSidebar: () => ({ width: 240, collapsed: false }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => mocks.project,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ shellOffsetPx: 0, mainOffsetPx: 0 }),
  useAssistDefinition: () => {},
}));

vi.mock("@/site-assist/AssistPrompt", () => ({
  AssistExplainButton: () => null,
}));

vi.mock("@/site-assist/SiteAssistSidebarFloat", () => ({
  SiteAssistSidebarFloat: () => null,
}));

vi.mock("@/components/ModelNewsModal", () => ({
  default: () => null,
}));

vi.mock("@/components/setup/PluginBanner", () => ({
  PluginBanner: () => null,
}));

vi.mock("@/components/system-resources/PressureBanner", () => ({
  PressureBanner: () => null,
}));

vi.mock("@/components/shell/SafeModeBanner", () => ({
  SafeModeBanner: () => null,
}));

vi.mock("@/components/notes/NewStickerCorner", () => ({
  NewStickerCorner: () => null,
  STICKER_CORNER_ENABLED: false,
}));

vi.mock("@/components/sidebar/Sidebar", () => ({
  default: () => null,
}));

vi.mock("@/components/sidebar/AdminSidebar", () => ({
  default: () => null,
}));

vi.mock("@/components/shell/ShellSearch", () => ({
  ShellSearch: () => null,
}));

vi.mock("@/components/shell/useShellSearch", () => ({
  useShellSearch: () => mocks.shellSearch,
}));

vi.mock("@/components/shell/ShellCorner", () => ({
  ShellCorner: () => <div data-testid="phone-shell-corner" />,
}));

vi.mock("@/mobile/PhoneShell", () => ({
  default: ({ corner, children }: { corner: ReactNode | null; children: ReactNode }) => (
    <div data-testid="phone-shell">
      <div data-testid="phone-shell-corner-slot">{corner}</div>
      {children}
    </div>
  ),
}));

vi.mock("@/lib/theme-colour", () => ({
  useThemeColour: () => {},
}));

vi.mock("@/lib/panels-open-store", () => ({
  usePanelsOpen: () => false,
}));

vi.mock("@/lib/chat-panels-memory", () => ({
  chatShowsTabsAtFirstPaint: () => false,
}));

vi.mock("@/lib/sidebar-navigation", () => ({
  finishSidebarNavigation: () => {},
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => mocks.execApprovals,
}));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobHealthCheck: () => {},
  useJobsApi: () => mocks.jobsApi,
  useHeaderStats: () => mocks.headerStats,
  useOperatorInbox: () => mocks.operatorInbox,
}));

vi.mock("@/gateway/notificationsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/notificationsApi")>()),
  useActiveContactMode: () => mocks.activeContactMode,
  useNotificationChannelDeclarations: () => mocks.channelDeclarations,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => mocks.agentsList,
  useAgentsMonitor: () => mocks.agentsMonitor,
}));

vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => mocks.shareJoinRequests,
  useRefreshShares: () => mocks.refreshShares,
}));

vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => mocks.actionRunner,
}));

vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => mocks.navFn,
  useSelectProjectForNavigation: () => mocks.navFn,
}));

vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));

vi.mock("@/components/PageShell", () => ({
  default: ({
    children,
    pageHeader,
    stickyHeader,
  }: {
    children?: ReactNode;
    pageHeader?: ReactNode;
    stickyHeader?: ReactNode;
  }) => (
    <div>
      {stickyHeader}
      {pageHeader}
      {children}
    </div>
  ),
}));

vi.mock("@/components/PageHeader", () => ({
  default: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock("@/components/ui/responsive-tab-header", () => ({
  ResponsiveTabHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ResponsiveTab: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

vi.mock("@/lib/tab-routes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tab-routes")>()),
  useTabRoute: () => mocks.tabRoute,
}));

import Layout from "@/components/Layout";
import Alerts from "@/pages/Alerts";

function waitingAsk(id: string, question: string) {
  const at = "2026-12-21T10:00:00.000Z";
  return {
    id,
    token: `req-${id}`, // secret-scan-ok: synthetic test fixture token
    question,
    source: { kind: "agent", agentId: "main", displayName: "Mai" },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    expectReply: true,
    tags: ["source:agent", "kind:question", "recipient:operator"],
    createdAt: at,
    updatedAt: at,
    revision: 1,
  };
}

function Probe() {
  const location = useLocation();
  const panel = useInboxPanelState();
  return (
    <>
      <span data-testid="current-path">{location.pathname}</span>
      <span data-testid="panel-open">{String(panel.open)}</span>
    </>
  );
}

function renderApp(initialPath: string) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Probe />
      <Routes>
        <Route element={<Layout />}>
          <Route path="/admin/alerts" element={<Alerts />} />
          <Route path="/chat/:id" element={<div data-testid="chat-page">Chat</div>} />
          <Route path="/inbox" element={<div data-testid="inbox-page">Inbox list</div>} />
          <Route path="/inbox/:entryId" element={<div data-testid="inbox-entry-page">Inbox entry</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("openInbox() on a phone width", () => {
  beforeEach(() => {
    mocks.phone = true;
    mocks.previewFullscreen = false;
    mocks.offline = false;
    mocks.gatewayRequest.mockClear();
    resetInboxPanelForTests();
    resetFakeInboxList();
  });

  afterEach(() => {
    cleanup();
    resetInboxPanelForTests();
  });

  it("opens /inbox when pressing Open Inbox on Alerts at a phone width", async () => {
    setInboxEntries([waitingAsk("a1", "Ship the release?"), waitingAsk("a2", "Confirm copy?")]);
    renderApp("/admin/alerts");

    const link = await screen.findByTestId("alerts-inbox-link");
    expect(link).toHaveTextContent("2 waiting on you · Open Inbox");
    // Admin on a phone mounts no corner tray.
    expect(screen.queryByTestId("phone-shell-corner")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open Inbox" }));

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/inbox");
    });
    expect(screen.getByTestId("inbox-page")).toBeInTheDocument();
    // Panel state is cleared so the phone sheet does not also pop open over /inbox.
    expect(screen.getByTestId("panel-open")).toHaveTextContent("false");
  });

  it("opens /inbox/<entryId> when openInbox(id) fires on a phone page without a corner sheet", async () => {
    mocks.previewFullscreen = true;
    renderApp("/chat/demo");

    expect(screen.getByTestId("chat-page")).toBeInTheDocument();

    act(() => {
      openInbox("op_entry_42");
    });

    await waitFor(() => {
      expect(screen.getByTestId("current-path")).toHaveTextContent("/inbox/op_entry_42");
    });
    expect(screen.getByTestId("inbox-entry-page")).toBeInTheDocument();
    expect(screen.getByTestId("panel-open")).toHaveTextContent("false");
  });

  it("leaves openInbox(id) for the phone sheet on non-Admin phone pages with a corner", async () => {
    renderApp("/chat/demo");

    expect(screen.getByTestId("phone-shell-corner")).toBeInTheDocument();

    act(() => {
      openInbox("op_chat_1");
    });

    await waitFor(() => {
      expect(screen.getByTestId("panel-open")).toHaveTextContent("true");
    });
    expect(screen.getByTestId("current-path")).toHaveTextContent("/chat/demo");
  });

  it("does not hijack navigation to Admin if a stale phone sheet open state existed beforehand", async () => {
    act(() => {
      openInbox();
    });
    renderApp("/admin/alerts");

    await screen.findByTestId("phone-shell");
    await waitFor(() => {
      expect(screen.getByTestId("panel-open")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("current-path")).toHaveTextContent("/admin/alerts");
  });
});
