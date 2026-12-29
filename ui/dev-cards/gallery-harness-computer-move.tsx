/**
 * Gallery page for verifying the real HarnessComputerSection machine move
 * scope-narrowing warning (before save) and post-save `scopeNarrowed` notice
 * over a fake gateway. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry */
import { StrictMode, useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import PageShell from "../src/components/PageShell";
import { PageBackButton } from "../src/components/shell/PageBackButton";
import Sidebar from "../src/components/sidebar/Sidebar";
import { ResponsiveTab, ResponsiveTabHeader } from "../src/components/ui/responsive-tab-header";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SidebarCollapseProvider, SIDEBAR_HIDDEN_STORAGE_KEY } from "../src/contexts/SidebarCollapseContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { accessColumns } from "../src/lib/harness-access";
import type { AgentHarness, HarnessAccess } from "../src/lib/harness-agents";
import { useAgentsMonitor } from "../src/monitors/hooks";
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import { HARNESS_SETTINGS_SECTIONS } from "../src/pages/agents/agent-settings-tabs";
import { HarnessComputerSection } from "../src/pages/agents/harness/HarnessComputerSection";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
window.localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");

const INITIAL_HARNESS: AgentHarness = {
  id: "claude-code",
  displayName: "Claude Code",
  machine: "workstation-wsl",
  home: null,
  mayChange: "anything",
  reach: "computer",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: [],
  effort: null,
  routingProfile: null,
};

const HARNESS_CHOICES = {
  harnesses: ["claude-code", "codex"],
  readOnly: { "claude-code": true, codex: true },
  mcpServers: [],
  machines: ["workstation-wsl", "studio-linux", "office-mac"],
  mayChange: ["nothing", "folder", "anything"] as HarnessAccess[],
  models: { models: [] },
};

function face(letter: string, fill: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${fill}"/><text x="16" y="21" text-anchor="middle" font-family="Inter, sans-serif" font-size="15" font-weight="600" fill="#3f3a33">${letter}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

let currentHarness: AgentHarness = { ...INITIAL_HARNESS };
const recordedSetCalls: Array<{ agentId: string; harness: Record<string, unknown> }> = [];
(window as unknown as { __harnessSetCalls?: typeof recordedSetCalls }).__harnessSetCalls = recordedSetCalls;

function sidebarAgents() {
  return [
    { id: "main", name: "Assistant", identity: { name: "Assistant", avatarUrl: face("A", "#dce6f5") } },
    {
      id: "coder",
      name: "Coder",
      executionKind: "acp",
      harness: currentHarness,
      identity: { name: "Coder", avatarUrl: face("C", "#cfe3d4") },
    },
  ];
}

function cleanChat(n: number, title: string, hoursAgo: number, opts: { isPinned?: boolean } = {}) {
  const at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  return {
    sessionKey: `agent:coder:chat-${n}`,
    sessionId: `s-${n}`,
    agentId: "coder",
    projectId: DEFAULT_PROJECT_ID,
    title,
    kind: "direct",
    isPinned: opts.isPinned ?? false,
    pinLabel: null,
    unread: false,
    updatedAt: at,
    lastTextAt: at,
    lastText: null,
  };
}

const CLEAN_CHATS = [
  cleanChat(1, "Release checklist", 4, { isPinned: true }),
  cleanChat(2, "Quarterly numbers", 2),
  cleanChat(3, "Design notes", 6),
  cleanChat(4, "Travel plans", 28),
  cleanChat(5, "Reading list", 72),
];

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  if (method === "agents.list") {
    return { type: "res", id: method, ok: true, payload: { agents: sidebarAgents(), defaultId: "main" } } as ResponseFrame;
  }
  if (method === "sidebar.chats.list") {
    return {
      type: "res",
      id: method,
      ok: true,
      payload: { sessions: CLEAN_CHATS.filter((c) => c.isPinned === (request?.pinnedOnly === true)), nextCursor: null, folderStats: [], folderPages: [] },
    } as ResponseFrame;
  }
  if (method === "session_index.list") {
    const pinned = request?.isPinned === true;
    const rows = CLEAN_CHATS.filter((c) => (pinned ? c.isPinned : true));
    return { type: "res", id: method, ok: true, payload: { sessions: rows, total: rows.length } } as ResponseFrame;
  }
  if (method === "contacts.operator.get") {
    return {
      type: "res",
      id: method,
      ok: true,
      payload: { identity: { contactId: "contact-alex", handle: "alex", displayName: "Alex", name: "Alex", description: "Operator" } },
    } as ResponseFrame;
  }
  if (method === "agent.harness.get") {
    return { type: "res", id: method, ok: true, payload: { choices: HARNESS_CHOICES } } as ResponseFrame;
  }
  if (method === "agent.outsideRelayTargets.get") {
    return { type: "res", id: method, ok: false, error: { code: "UNKNOWN", message: "unknown" } } as ResponseFrame;
  }
  if (method === "agent.harness.set") {
    const agentId = String(request?.agentId ?? "coder");
    const patch = (request?.harness ?? {}) as { machine?: string | null; mayChange?: HarnessAccess };
    recordedSetCalls.push({ agentId, harness: { ...patch } });
    const nextMachine = patch.machine !== undefined ? patch.machine : currentHarness.machine;
    const movedToOtherPaired = nextMachine !== null && nextMachine !== currentHarness.machine;
    const narrowed = movedToOtherPaired && patch.mayChange === undefined && currentHarness.mayChange === "anything";
    const nextMayChange: HarnessAccess = narrowed ? "folder" : (patch.mayChange ?? currentHarness.mayChange);
    currentHarness = {
      ...currentHarness,
      machine: nextMachine,
      mayChange: nextMayChange,
      ...accessColumns(nextMayChange),
    };
    const scopeNarrowed = narrowed && nextMachine
      ? {
          from: "anything" as const,
          to: "folder" as const,
          machine: nextMachine,
          reason: `moved to ${nextMachine}; set anything again to keep it there`,
          message: `may change: folder (moved to ${nextMachine}; set anything again to keep it there)`,
        }
      : undefined;
    return {
      type: "res",
      id: method,
      ok: true,
      payload: {
        agentId,
        harness: currentHarness,
        changed: Object.keys(patch),
        ...(scopeNarrowed ? { scopeNarrowed } : {}),
      },
    } as ResponseFrame;
  }
  return shellRequest(method, request ?? {});
}) as GatewayClient["request"];

agentsMonitor.start(gateway);

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Page() {
  const agentsSnap = useAgentsMonitor();
  const coder = agentsSnap.data?.agents.find((entry) => entry.id === "coder");
  const harness = coder?.harness ?? currentHarness;

  useEffect(() => {
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  const topTabs = useMemo(() => ["Coder", "Workspace", "Settings", "Projects", "Advanced"], []);

  const stickyHeader = (
    <>
      <ResponsiveTabHeader
        role="navigation"
        aria-label="Agent sections"
        leading={<PageBackButton to="/agents" label="Back to Agents" className="mr-2" />}
      >
        {topTabs.map((label) => (
          <ResponsiveTab key={label} active={label === "Settings"} onClick={() => {}}>
            {label}
          </ResponsiveTab>
        ))}
      </ResponsiveTabHeader>
      <ResponsiveTabHeader role="navigation" aria-label="Settings sections" className="bg-background">
        {HARNESS_SETTINGS_SECTIONS.tabs.map((tab) => (
          <ResponsiveTab key={tab.key} active={tab.key === "computer"} onClick={() => {}}>
            {tab.label}
          </ResponsiveTab>
        ))}
      </ResponsiveTabHeader>
    </>
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      <Sidebar />
      <div data-shell-page-column className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <PageShell fullBleedHeader stickyHeader={stickyHeader}>
          <div className="pt-2">
            <HarnessComputerSection agentId="coder" agentName="Coder" harness={harness} />
          </div>
        </PageShell>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={["/agents/coder/settings/computer"]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <SidebarCollapseProvider>
                            <Page />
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
  </StrictMode>,
);
