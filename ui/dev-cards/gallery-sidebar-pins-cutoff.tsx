/**
 * Sidebar gallery for pinned chats hidden below the 6-row cutoff (T-1215).
 *
 * Mounts the real desktop Sidebar and PageColumn over a stand-in gateway with
 * All projects and All agents selected and 20 pinned chats in Show mode.
 * Neutral default fixture lives in git; a shoot script may inject an override
 * on `window.__pinsCutoffFixture` via `context.addInitScript` for capture.
 *
 * Query parameters:
 * - `theme=light|dark` (default `light`)
 * - `pinnedMode=default|expanded|minimized` (default `default`)
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Sidebar from "../src/components/sidebar/Sidebar";
import { ShellSearch } from "../src/components/shell/ShellSearch";
import { useShellSearch } from "../src/components/shell/useShellSearch";
import { ShellCorner } from "../src/components/shell/ShellCorner";
import { isFullCornerRoute } from "../src/components/shell/useShellCorner";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import type { GatewayClient } from "../src/gateway/client";
import type { ConnectionStatus, ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
} from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import {
  ALL_PROJECTS_SCOPE_SENTINEL,
  PROJECT_SCOPE_STORAGE_KEY,
} from "../src/lib/project-scope";
import { SIDEBAR_PROJECT_SCOPE_STORAGE_KEY } from "../src/lib/sidebar-project-scope";
import { usePanelsOpen } from "../src/lib/panels-open-store";

interface FixtureChatSpec {
  id: string;
  title: string;
  dayOffset: number;
  minutesBeforeAnchor: number;
  isPinned?: boolean;
  unread?: boolean;
  agentId?: string;
  projectId?: string;
}

interface PinsCutoffFixture {
  operatorName?: string;
  operatorHandle?: string;
  operatorRole?: string;
  pinnedOrder: string[];
  chats: FixtureChatSpec[];
}

const DEFAULT_PIN_TITLES = [
  "Project roadmap",
  "Team updates",
  "Release notes",
  "Design system",
  "Client quotes",
  "Annual budget",
  "Billing review",
  "Vendor contracts",
  "Travel checklist",
  "Equipment list",
  "Reading notes",
  "Studio schedule",
  "Product ideas",
  "Quarterly plan",
  "Support handbook",
  "Website copy",
  "Hiring notes",
  "Workshop prep",
  "Renewal dates",
  "Archive summary",
];

function buildDefaultFixture(): PinsCutoffFixture {
  const pinnedChats: FixtureChatSpec[] = DEFAULT_PIN_TITLES.map((title, index) => ({
    id: `pin-${index + 1}`,
    title,
    dayOffset: index === 6 ? 0 : index === 7 ? 1 : index + 1,
    minutesBeforeAnchor: index === 6 ? 12 : (index + 1) * 35,
    isPinned: true,
    agentId: "main",
    projectId: index === 6 ? "project-home" : DEFAULT_PROJECT_ID,
  }));
  const recentChats: FixtureChatSpec[] = [
    { id: "rec-1", title: "Weekly notes", dayOffset: 0, minutesBeforeAnchor: 4, agentId: "main" },
    { id: "rec-2", title: "Studio timetable", dayOffset: 0, minutesBeforeAnchor: 45, agentId: "main" },
    { id: "rec-3", title: "Quarterly summary", dayOffset: 0, minutesBeforeAnchor: 95, agentId: "scout" },
    { id: "rec-4", title: "Trip checklist", dayOffset: 0, minutesBeforeAnchor: 140, agentId: "main" },
    { id: "rec-5", title: "Supplier follow up", dayOffset: 1, minutesBeforeAnchor: 180, agentId: "main" },
    { id: "rec-6", title: "Reading list", dayOffset: 1, minutesBeforeAnchor: 320, agentId: "main" },
    { id: "rec-7", title: "Garden plan", dayOffset: 3, minutesBeforeAnchor: 240, agentId: "main" },
  ];
  return {
    operatorName: "Alex Morgan",
    operatorHandle: "alex",
    operatorRole: "Operator",
    pinnedOrder: pinnedChats.map((c) => `agent:${c.agentId ?? "main"}:aa:${c.id}`),
    chats: [...pinnedChats, ...recentChats],
  };
}

const injected = (window as unknown as { __pinsCutoffFixture?: PinsCutoffFixture }).__pinsCutoffFixture;
const fixture: PinsCutoffFixture = injected ?? buildDefaultFixture();

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const pinnedModeParam = params.get("pinnedMode");
const pinnedMode =
  pinnedModeParam === "expanded" || pinnedModeParam === "minimized"
    ? pinnedModeParam
    : "default";

document.documentElement.classList.toggle("dark", theme === "dark");

try {
  localStorage.clear();
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
  localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, ALL_PROJECTS_SCOPE_SENTINEL);
  localStorage.setItem(SIDEBAR_PROJECT_SCOPE_STORAGE_KEY, "all");
} catch {
  // Ignore storage restrictions.
}

const PROJECTS = [
  {
    id: DEFAULT_PROJECT_ID,
    name: "Workspace",
    description: "Primary workspace",
    avatar: { kind: "default" as const },
    createdAt: "2026-07-11T09:00:00.000Z",
    updatedAt: "2026-10-11T09:00:00.000Z",
    counts: { agent: 2, workspace: 1, memory: 4, job: 1, flow: 0, scheduled_task: 2, contact_list: 1 },
    defaultWorkspaceId: null,
  },
  {
    id: "project-home",
    name: "Home",
    description: null,
    avatar: { kind: "default" as const },
    createdAt: "2026-08-02T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
    counts: { agent: 1, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
    defaultWorkspaceId: null,
  },
];

function face(letter: string, fill: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${fill}"/><text x="16" y="21" text-anchor="middle" font-family="Inter, sans-serif" font-size="15" font-weight="600" fill="#3f3a33">${letter}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const AGENTS = [
  { id: "main", name: "Mai", identity: { name: "Mai", avatarUrl: face("M", "#dce4f2") } },
  { id: "scout", name: "Scout", identity: { name: "Scout", avatarUrl: face("S", "#cfe3d4") } },
];

function buildTimestamp(dayOffset: number, minutesBeforeAnchor: number): string {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (dayOffset === 0) {
    const candidate = now.getTime() - minutesBeforeAnchor * 60_000;
    const minToday = todayStart + 60_000;
    return new Date(Math.max(candidate, minToday)).toISOString();
  }
  const dayEnd = todayStart - (dayOffset - 1) * 86_400_000 - 60_000;
  return new Date(dayEnd - minutesBeforeAnchor * 60_000).toISOString();
}

const CHAT_ROWS = fixture.chats.map((spec) => {
  const agentId = spec.agentId ?? "main";
  const at = buildTimestamp(spec.dayOffset, spec.minutesBeforeAnchor);
  return {
    sessionKey: `agent:${agentId}:aa:${spec.id}`,
    sessionId: `s-${spec.id}`,
    agentId,
    projectId: spec.projectId ?? DEFAULT_PROJECT_ID,
    title: spec.title,
    kind: "direct",
    chatKind: "chat",
    isPinned: Boolean(spec.isPinned),
    pinLabel: null,
    unread: Boolean(spec.unread),
    unreadAgentCount: spec.unread ? 1 : 0,
    model: null,
    lastText: null,
    lastTextAt: at,
    lastOperatorAt: at,
    updatedAt: at,
    createdAt: at,
  };
}).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

function resourceSnapshot() {
  return {
    v: 1,
    atMs: Date.now(),
    state: "ok",
    sampleIntervalMs: 10_000,
    cgroupMode: "v2",
    memory: {
      currentBytes: 2_300_000_000,
      workingSetBytes: 2_100_000_000,
      limitBytes: 6_200_000_000,
      fraction: 0.34,
    },
    cpu: { percent: 12.2, throttledPercent: 0, cpuLimit: 2 },
    activity: { activeTasks: 0, queuedTasks: 0 },
    topProcesses: [],
    projectedMsToLimit: null,
    disk: {
      state: "ok",
      atMs: Date.now(),
      fraction: 0.42,
      mounts: [{ path: "/data/state", label: "state", totalBytes: 20_000_000_000, freeBytes: 11_600_000_000, fraction: 0.42 }],
    },
  };
}

class MockGateway {
  readonly status: ConnectionStatus = "connected";
  readonly error: string | null = null;
  readonly snapshot = null;
  readonly serverInfo = null;
  readonly token = "";
  readonly httpBaseUrl = "";
  readonly features = {
    methods: [
      "project.list",
      "project.pin.set",
      "project.members.list",
      "sidebar.chats.list",
      "session_index.list",
      "system.resources.status",
      "system.resources.history",
      "usage.summary",
      "trash.count",
    ],
    events: ["system.resources.pressure", "projects.updated", "agents.updated", "session_index.updated"],
  };

  async request(method: string, reqParams: Record<string, unknown> = {}): Promise<ResponseFrame> {
    let payload: unknown = {};
    switch (method) {
      case "agents.list":
        payload = { agents: AGENTS, defaultId: "main" };
        break;
      case "agents.profiles":
        payload = { profiles: [] };
        break;
      case "routing.get":
        payload = { table: {} };
        break;
      case "agent-tags.bulk":
        payload = { agentTags: {} };
        break;
      case "agent.sandbox.list":
        payload = { sandboxed: [] };
        break;
      case "project.list":
        payload = { projects: PROJECTS, pinnedProjectIds: [] };
        break;
      case "project.members.list":
        payload = { entityIds: AGENTS.map((a) => a.id), linkedEntityIds: AGENTS.map((a) => a.id) };
        break;
      case "sidebar.chats.list": {
        if (reqParams.cursor || reqParams.folder) {
          payload = { sessions: [], nextCursor: null };
          break;
        }
        const agentId = typeof reqParams.agentId === "string" ? reqParams.agentId : null;
        const includePinned = reqParams.includePinned === true;
        const pinnedOnly = reqParams.pinnedOnly === true;
        const sessions = CHAT_ROWS.filter(
          (row) => (pinnedOnly ? row.isPinned : includePinned || !row.isPinned) && (agentId === null || row.agentId === agentId),
        );
        payload = { sessions, nextCursor: null, folderStats: [], folderPages: [] };
        break;
      }
      case "session_index.list": {
        const agentId = typeof reqParams.agentId === "string" ? reqParams.agentId : null;
        const pinnedOnly = reqParams.isPinned === true;
        const sessions = CHAT_ROWS.filter(
          (row) => (pinnedOnly ? row.isPinned : true) && (agentId === null || row.agentId === agentId),
        );
        payload = { sessions, total: sessions.length };
        break;
      }
      case "ui.prefs.get":
        payload = {
          prefs: {
            "chatFoldersView:allProjects": {
              pinnedOrder: fixture.pinnedOrder,
              pinnedMode,
              foldersHidden: false,
            },
          },
        };
        break;
      case "trash.count":
        payload = { count: 0 };
        break;
      case "contacts.operator.get":
        payload = {
          identity: {
            contactId: "contact-operator",
            handle: fixture.operatorHandle ?? "alex",
            displayName: fixture.operatorName ?? "Alex Morgan",
            name: fixture.operatorName ?? "Alex Morgan",
            description: fixture.operatorRole ?? "Operator",
          },
        };
        break;
      case "site.settings.get":
        payload = { settings: { siteName: "Arc", siteDescription: "" } };
        break;
      case "usage.summary":
        payload = {
          totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, totalCost: 0 },
          daily: [],
          byModel: [],
          byAgent: [],
          messages: { total: 0, user: 0, assistant: 0, toolCalls: 0, errors: 0 },
        };
        break;
      case "system.resources.status":
        payload = {
          available: true,
          stale: false,
          agentsRunning: 0,
          snapshot: resourceSnapshot(),
          browser: { sessions: [], recentReleases: [], profiles: [], processes: { available: false, count: 0, privateBytes: 0, measuredCount: 0 } },
          execReservations: { reservationCount: 0, activeReservedBytes: 0, reservations: [], reconciliation: { checkedAtMs: Date.now(), released: [] } },
        };
        break;
      case "system.resources.history":
        payload = { resolution: 0, samples: [] };
        break;
      case "flow.runs.list":
        payload = { runs: [], total: 0 };
        break;
      case "providers.health":
        payload = { updatedAt: Date.now(), issues: [] };
        break;
      case "onboard.status":
        payload = {
          providers: [
            {
              id: "anthropic:default",
              provider: "anthropic",
              type: "oauth",
              account: { provider: "anthropic", profileSource: "oauth", email: "alex@example.com", planLabel: "Max", fetchedAt: Date.now() },
            },
          ],
          accountOrder: {},
        };
        break;
      case "operator.listRequests":
        payload = { requests: [] };
        break;
      case "permission.request.list":
        payload = { requests: [] };
        break;
      case "shares.list":
        payload = { ok: true, shares: [] };
        break;
      case "shares.requests.list":
        payload = { ok: true, requests: [] };
        break;
      default:
        payload = {};
        break;
    }
    return { type: "res", id: method, ok: true, payload };
  }

  on(): () => void {
    return () => undefined;
  }

  onStatus(): () => void {
    return () => undefined;
  }

  connect(): void {}
  disconnect(): void {}
  retryPairing(): void {}
  async signedUrl(url: string): Promise<string> {
    return url;
  }
}

const gateway = new MockGateway() as unknown as GatewayClient;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function PageColumn({ children }: { children: ReactNode }) {
  const shellSearch = useShellSearch();
  const { pathname } = useLocation();
  const panelsOpen = usePanelsOpen();
  const fullCorner = isFullCornerRoute(pathname) && !panelsOpen;
  return (
    <div data-shell-page-column className="flex-1 flex flex-col min-w-0 relative">
      <div data-shell-search-layer className="pointer-events-none relative z-30 hidden h-0 shrink-0 lg:block">
        <div className="absolute inset-x-0 top-2.5">
          <ShellSearch model={shellSearch} />
        </div>
      </div>
      <div data-shell-corner-layer className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0">
        <div
          data-shell-corner-anchor={fullCorner ? "full" : "bell"}
          className={
            fullCorner
              ? "absolute right-3 top-0 translate-y-2.5"
              : "absolute right-3 top-0 translate-y-2.5 md:translate-y-[var(--shell-bell-top)]"
          }
        >
          <ShellCorner activeJobs={0} scheduledTasks={0} {...(shellSearch.showPill && shellSearch.pillFits ? {} : { onSearch: shellSearch.openSearch })} />
        </div>
      </div>
      <main data-sidebar-page-surface className="flex-1 min-h-0 min-w-0 overflow-hidden relative z-10 outline-none">
        <div className="flex h-full w-full flex-col bg-background">{children}</div>
      </main>
    </div>
  );
}

function CleanChatCanvas() {
  return (
    <div className="flex flex-1 flex-col items-center justify-end pb-10 px-6">
      <div className="w-full max-w-2xl space-y-6 pb-8">
        <div className="flex justify-end">
          <div className="rounded-2xl bg-muted px-4 py-2.5 text-sm text-foreground">
            Can we go through the quarterly checklist?
          </div>
        </div>
        <div className="text-sm leading-relaxed text-foreground">
          Sure, I have the notes ready whenever you want to review them.
        </div>
      </div>
      <div className="w-full max-w-2xl rounded-2xl border border-border bg-card px-4 py-3 text-sm text-muted-foreground shadow-sm">
        Write to Mai...
      </div>
    </div>
  );
}

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <div className="relative flex flex-1 min-h-0 overflow-clip">
        <Sidebar />
        <PageColumn>
          <CleanChatCanvas />
        </PageColumn>
      </div>
      <Toaster />
    </div>
  );
}

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/chat/agent/main/aa/pin-2"]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <SidebarCollapseProvider>
                            <Shell />
                          </SidebarCollapseProvider>
                        </HeaderSearchProvider>
                      </TrashActionProvider>
                    </SessionProvider>
                  </ProjectProvider>
                </OperatorIdentityProvider>
              </SiteSettingsProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
