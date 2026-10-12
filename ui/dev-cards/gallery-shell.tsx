/**
 * The shell gallery (planning/ui-shell, Phase 3 and B14): the real desktop sidebar (`Sidebar.tsx`: the one top-left
 * icon, the title row, the project row, the nav, the real chat list, the person's card and its account menu) beside
 * the page column as `Layout.tsx` frames it (the floating search pill and the status corner over a stand-in landing),
 * over a fake gateway that answers every read with fixture data. Nothing here ships; it sits outside the app's entry
 * graph and is served by `vite` from `ui/` at `/dev-cards/gallery-shell.html`. `ui/e2e/shell-sidebar-peek.spec.ts`
 * drives it and `gallery-shell.shoot.mjs` shoots it.
 *
 * Query parameters:
 * - `state=pinned|hidden|peek|account`: how the sidebar starts. `pinned` (the default) and `hidden` seed the browser's
 *   remembered choice (`aa:sidebarHidden`, B8); `peek` starts hidden and shows the sidebar over the page as a rest on
 *   the icon would (the real controller then owns it: a pointer leaving the sidebar's box closes it); `account` starts
 *   pinned with the account menu open.
 * - `theme=dark`.
 * - `chats=0`: an empty chat list (the first-run look).
 * - `controls=0`: no control strip (for shots).
 *
 * The control strip at the bottom right sets the same four states live. "Peeking" lasts until the pointer moves off
 * the sidebar's box, as the real controller decides (the strip itself is off it).
 *
 * The gateway is a stand-in (`FakeGateway`): the agents, projects, project members, the chat pages, Trash's count,
 * the operator's card, the site's settings, today's usage and the resources snapshot are fixtures; everything else
 * answers an empty object, which every reader here treats as "nothing yet". The monitors the app starts elsewhere
 * (agents in GatewayProvider, projects in ProjectProvider) are started on this fake.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Sidebar from "../src/components/sidebar/Sidebar";
import { ShellSearch } from "../src/components/shell/ShellSearch";
import { useShellSearch } from "../src/components/shell/useShellSearch";
import { ShellCorner } from "../src/components/shell/ShellCorner";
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
  useSidebarCollapse,
} from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";

type ShellState = "pinned" | "hidden" | "peek" | "account";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const requested = params.get("state");
const initialState: ShellState =
  requested === "hidden" || requested === "peek" || requested === "account" ? requested : "pinned";
const withChats = params.get("chats") !== "0";
const withControls = params.get("controls") !== "0";
document.documentElement.classList.toggle("dark", theme === "dark");

// The remembered choice is what the provider reads on mount (B8); the gallery
// is its own origin on the dev server, so nothing of the app's is touched.
try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, initialState === "hidden" || initialState === "peek" ? "1" : "0");
} catch {
  /* a blocked store: the sidebar starts pinned */
}

/* ---------- fixtures ---------- */

// The default project, which a fresh browser's scope resolves to (ProjectContext), so the row shows it.
const PROJECT_ID = DEFAULT_PROJECT_ID;
const PROJECTS = [
  {
    id: PROJECT_ID,
    name: "Default Project",
    description: "Launch planning and the studio bookings",
    avatar: { kind: "default" as const },
    createdAt: "2026-07-11T09:00:00.000Z",
    updatedAt: "2026-10-11T09:00:00.000Z",
    counts: { agent: 2, workspace: 1, memory: 4, job: 1, flow: 0, scheduled_task: 2, contact_list: 1 },
    defaultWorkspaceId: null,
  },
  {
    id: "project-garden",
    name: "Garden",
    description: null,
    avatar: { kind: "default" as const },
    createdAt: "2026-08-02T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
    counts: { agent: 1, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
    defaultWorkspaceId: null,
  },
];

const AGENTS = [
  { id: "main", name: "Mai", identity: { name: "Mai" } },
  { id: "scout", name: "Scout", identity: { name: "Scout" } },
];

/** A chat row as `sidebar.chats.list` returns it, `hoursAgo` back from load. */
function chat(n: number, title: string, hoursAgo: number, extra: { isPinned?: boolean; unread?: boolean; agentId?: string } = {}) {
  const at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  return {
    sessionKey: `agent:${extra.agentId ?? "main"}:chat-${n}`,
    sessionId: `s-${n}`,
    agentId: extra.agentId ?? "main",
    projectId: PROJECT_ID,
    title,
    kind: "direct",
    isPinned: extra.isPinned ?? false,
    pinLabel: null,
    unread: extra.unread ?? false,
    updatedAt: at,
    lastTextAt: at,
    lastText: null,
  };
}

/** The mock's list: a pinned chat, today's, yesterday's and older ones, one unread. */
const CHATS = withChats
  ? [
      chat(1, "Wednesday taster booking", 30, { isPinned: true }),
      chat(2, "Pottery studio timetable", 1, { unread: true }),
      chat(3, "Trip to Lisbon in March", 3),
      chat(4, "Notes from the Tuesday call", 6, { agentId: "scout" }),
      chat(5, "Quarterly numbers", 27),
      chat(6, "Reading list for the holiday", 31),
      chat(7, "Garden plan", 80),
      chat(8, "Kitchen tap replacement", 120),
      chat(9, "Birthday ideas", 200),
    ]
  : [];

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
    activity: { activeTasks: 3, queuedTasks: 0 },
    topProcesses: [{ pid: 51, ppid: 1, name: "chrome", rssBytes: 180_000_000 }],
    projectedMsToLimit: null,
    disk: {
      state: "ok",
      atMs: Date.now(),
      fraction: 0.42,
      mounts: [{ path: "/data/state", label: "state", totalBytes: 20_000_000_000, freeBytes: 11_600_000_000, fraction: 0.42 }],
    },
  };
}

/** What each read answers; anything else is `{}`. */
function answer(method: string, params: Record<string, unknown>): unknown {
  switch (method) {
    case "agents.list":
      return { agents: AGENTS, defaultId: "main" };
    case "agents.profiles":
      return { profiles: [] };
    case "routing.get":
      return { table: {} };
    case "agent-tags.bulk":
      return { agentTags: {} };
    case "agent.sandbox.list":
      return { sandboxed: [] };
    case "project.list":
      return { projects: PROJECTS, pinnedProjectIds: [] };
    case "project.members.list":
      return { entityIds: AGENTS.map((a) => a.id), linkedEntityIds: AGENTS.map((a) => a.id) };
    case "sidebar.chats.list": {
      // One page, no folders: the cursor page is empty, a folder page too.
      if (params.cursor || params.folder) return { sessions: [], nextCursor: null };
      const agentId = typeof params.agentId === "string" ? params.agentId : null;
      const sessions = CHATS.filter((row) => !row.isPinned && (agentId === null || row.agentId === agentId));
      return { sessions, nextCursor: null, folderStats: [], folderPages: [] };
    }
    case "session_index.list": {
      const agentId = typeof params.agentId === "string" ? params.agentId : null;
      const pinned = params.isPinned === true;
      const sessions = CHATS.filter((row) => (pinned ? row.isPinned : true) && (agentId === null || row.agentId === agentId));
      return { sessions, total: sessions.length };
    }
    case "trash.count":
      return { count: 3 };
    case "contacts.operator.get":
      return {
        identity: { contactId: "contact-ada", handle: "ada", displayName: "Ada Example", name: "Ada Example", description: "Operator" },
      };
    case "site.settings.get":
      return { settings: { siteName: "Easy", siteDescription: "AI agent orchestration platform" } };
    case "usage.summary":
      return {
        totals: { input: 820_000, output: 380_000, cacheRead: 0, cacheWrite: 0, totalTokens: 1_200_000, totalCost: 4.2 },
        daily: [],
        byModel: [],
        byAgent: [],
        messages: { total: 212, user: 96, assistant: 116, toolCalls: 44, errors: 0 },
      };
    case "system.resources.status":
      return {
        available: true,
        stale: false,
        agentsRunning: 3,
        snapshot: resourceSnapshot(),
        browser: { sessions: [], recentReleases: [], profiles: [], processes: { available: false, count: 0, privateBytes: 0, measuredCount: 0 } },
        execReservations: { reservationCount: 0, activeReservedBytes: 0, reservations: [], reconciliation: { checkedAtMs: Date.now(), released: [] } },
      };
    case "system.resources.history":
      return { resolution: 0, samples: [] };
    case "flow.runs.list":
      return { runs: [], total: 0 };
    case "ui.prefs.get":
      return { prefs: {} };
    case "providers.health":
      return { updatedAt: Date.now(), issues: [] };
    case "permission.request.list":
      return { requests: [] };
    case "debug.session.tokenUsage":
      return { windows: [] };
    default:
      return {};
  }
}

/** The connected gateway the shell reads from: answers from the fixtures, never a socket. */
class FakeGateway {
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
  private readonly subs = new Map<string, Set<(payload: unknown) => void>>();

  async request(method: string, params: Record<string, unknown> = {}): Promise<ResponseFrame> {
    return { type: "res", id: method, ok: true, payload: answer(method, params) };
  }

  on(event: string, handler: (payload: unknown) => void): () => void {
    let handlers = this.subs.get(event);
    if (!handlers) {
      handlers = new Set();
      this.subs.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers?.delete(handler);
    };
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

const gateway = new FakeGateway() as unknown as GatewayClient;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/* ---------- the shell ---------- */

/** Layout.tsx's page column: the search pill's and the corner's zero-height rows, then the page. */
function PageColumn({ children }: { children: ReactNode }) {
  const shellSearch = useShellSearch();
  return (
    <div data-shell-page-column className="flex-1 flex flex-col min-w-0 relative">
      <div data-shell-search-layer className="pointer-events-none relative z-30 hidden h-0 shrink-0 lg:block">
        <div className="absolute inset-x-0 top-2.5">
          <ShellSearch model={shellSearch} />
        </div>
      </div>
      <div data-shell-corner-layer className="pointer-events-none relative z-30 hidden h-0 shrink-0 md:block">
        <div className="absolute right-3 top-2.5">
          <ShellCorner activeJobs={2} scheduledTasks={3} />
        </div>
      </div>
      <main data-sidebar-page-surface className="flex-1 min-h-0 min-w-0 overflow-hidden relative z-10">
        <div className="page-backdrop flex h-full w-full flex-col bg-background">{children}</div>
      </main>
    </div>
  );
}

/** A stand-in for the new-chat landing: the greeting, so the peeked sidebar has a page to float over. */
function Landing() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center text-center" style={{ padding: "0 24px 64px" }}>
      {/* Inline styles for the stand-in: dev-cards is outside tailwind's content globs, so only classes the app uses exist. */}
      <p
        className="font-display font-normal tracking-[-0.025em]"
        style={{ fontSize: "2.55rem", lineHeight: 1.02, color: "hsl(var(--foreground))" }}
      >
        Good afternoon, Ada.
      </p>
      <p className="text-muted-foreground" style={{ marginTop: 12, fontSize: 16 }}>
        What shall we do today?
      </p>
    </div>
  );
}

/**
 * Opens the account menu as a press on the person's card does: Radix opens a menu on the primary button's
 * pointerdown, and a pointer open (unlike Enter) leaves no row highlighted, as the mock draws it.
 */
function openAccountMenu() {
  const card = document.querySelector<HTMLElement>('[data-sidebar-user-row] [title="Account menu"]');
  card?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
}

/** Applies `?state=` once the shell is up, and the control strip's buttons after. */
function StateControls() {
  const { hidden, peeking, setHidden, setPeeking } = useSidebarCollapse();
  useEffect(() => {
    if (initialState === "peek") setPeeking(true);
    if (initialState === "account") {
      const timer = window.setTimeout(openAccountMenu, 50);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [setPeeking]);
  if (!withControls) return null;
  const button = (label: string, active: boolean, onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      style={{
        height: 28,
        padding: "0 10px",
        borderRadius: 8,
        fontSize: 12,
        fontWeight: 500,
        color: active ? "hsl(var(--primary-foreground))" : "hsl(var(--foreground))",
        background: active ? "hsl(var(--primary))" : "hsl(var(--muted))",
      }}
    >
      {label}
    </button>
  );
  return (
    <div
      data-gallery-controls
      style={{ position: "fixed", right: 12, bottom: 12, zIndex: 60, display: "flex", gap: 6 }}
    >
      {button("Pinned", !hidden, () => setHidden(false))}
      {button("Hidden", hidden && !peeking, () => setHidden(true))}
      {button("Peeking", hidden && peeking, () => {
        setHidden(true);
        setPeeking(true);
      })}
      {button("Account menu", false, () => {
        setHidden(false);
        window.setTimeout(openAccountMenu, 0);
      })}
    </div>
  );
}

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground" style={{ height: "100dvh" }}>
      {/* Layout.tsx's shell row: the box the hidden sidebar slides out of and the one icon floats over. */}
      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        <Sidebar />
        <PageColumn>
          <Landing />
        </PageColumn>
      </div>
      <StateControls />
    </div>
  );
}

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/"]}>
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
