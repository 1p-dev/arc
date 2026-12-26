/**
 * Gallery page for visual and browser verification of the relay box chat picker
 * (`OutsideRelayTargetsSection`) with neutral sample data. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components -- gallery entry */
import { StrictMode, useEffect, useMemo } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import PageShell from "../src/components/PageShell";
import { OutsideRelayTargetsSection } from "../src/components/permissions/OutsideRelayTargetsSection";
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
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
window.localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");

function isoAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

const SAMPLE_AGENTS = [
  { id: "front-desk", name: "Front Desk" },
  { id: "deliveries", name: "Deliveries" },
  { id: "customer-care", name: "Customer Care" },
  { id: "bookkeeping", name: "Bookkeeping" },
  { id: "orders", name: "Orders" },
];

const AGENT_NAME_BY_ID = new Map(SAMPLE_AGENTS.map((agent) => [agent.id, agent.name]));

const KEY_DELIVERY = "agent:deliveries:subagent:delivery-times";
const KEY_REFUND = "agent:customer-care:subagent:damaged-parcel";
const KEY_DELETED = "agent:bookkeeping:subagent:deleted-archive";
const KEY_REPORT_BK = "agent:bookkeeping:subagent:sales-report-bk";
const KEY_REPORT_ORD = "agent:orders:subagent:sales-report-ord";
const KEY_STOCK = "agent:orders:subagent:stock-report";

const HELPER_CHATS = [
  {
    sessionKey: KEY_DELIVERY,
    sessionId: "s-del",
    agentId: "deliveries",
    projectId: DEFAULT_PROJECT_ID,
    title: "Delivery times this week",
    kind: "direct",
    isPinned: false,
    pinLabel: null,
    unread: false,
    updatedAt: isoAgo(12),
    lastTextAt: isoAgo(12),
    lastText: null,
  },
  {
    sessionKey: KEY_REFUND,
    sessionId: "s-care",
    agentId: "customer-care",
    projectId: DEFAULT_PROJECT_ID,
    title: "Refund for a damaged parcel",
    kind: "direct",
    isPinned: false,
    pinLabel: null,
    unread: false,
    updatedAt: isoAgo(120),
    lastTextAt: isoAgo(120),
    lastText: null,
  },
  {
    sessionKey: KEY_REPORT_BK,
    sessionId: "s-bk",
    agentId: "bookkeeping",
    projectId: DEFAULT_PROJECT_ID,
    title: "Weekly sales report",
    kind: "direct",
    isPinned: false,
    pinLabel: null,
    unread: false,
    updatedAt: isoAgo(35),
    lastTextAt: isoAgo(35),
    lastText: null,
  },
  {
    sessionKey: KEY_REPORT_ORD,
    sessionId: "s-ord-1",
    agentId: "orders",
    projectId: DEFAULT_PROJECT_ID,
    title: "Weekly sales report",
    kind: "direct",
    isPinned: false,
    pinLabel: null,
    unread: false,
    updatedAt: isoAgo(3 * 24 * 60),
    lastTextAt: isoAgo(3 * 24 * 60),
    lastText: null,
  },
  {
    sessionKey: KEY_STOCK,
    sessionId: "s-ord-2",
    agentId: "orders",
    projectId: "proj-warehouse",
    title: "Stock report for the shop",
    kind: "direct",
    isPinned: false,
    pinLabel: null,
    unread: false,
    updatedAt: isoAgo(6 * 24 * 60),
    lastTextAt: isoAgo(6 * 24 * 60),
    lastText: null,
  },
];

let currentTargets: string[] | null = [KEY_DELIVERY, KEY_REFUND, KEY_DELETED];

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, request?: Record<string, unknown>): Promise<ResponseFrame> => {
  if (method === "agents.list") {
    return {
      type: "res",
      id: method,
      ok: true,
      payload: { agents: SAMPLE_AGENTS, defaultId: "front-desk" },
    } as ResponseFrame;
  }
  if (method === "contacts.operator.get") {
    return {
      type: "res",
      id: method,
      ok: true,
      payload: { identity: { contactId: "contact-sam", handle: "sam", displayName: "Sam", name: "Sam", description: "Operator" } },
    } as ResponseFrame;
  }
  if (method === "agent.outsideRelayTargets.get") {
    return {
      type: "res",
      id: method,
      ok: true,
      payload: { agentId: "front-desk", targets: currentTargets, defaults: [] },
    } as ResponseFrame;
  }
  if (method === "agent.outsideRelayTargets.set") {
    currentTargets = request?.targets === null ? null : [...((request?.targets as string[]) ?? [])];
    return {
      type: "res",
      id: method,
      ok: true,
      payload: { agentId: "front-desk", targets: currentTargets, defaults: [], changed: true },
    } as ResponseFrame;
  }
  if (method === "session_index.list") {
    if (Array.isArray(request?.sessionKeys)) {
      const wanted = new Set(request.sessionKeys as string[]);
      const sessions = HELPER_CHATS.filter((row) => wanted.has(row.sessionKey));
      const deletedKeys = request.checkDeletedKeys
        ? [...wanted].filter((key) => key === KEY_DELETED)
        : undefined;
      return {
        type: "res",
        id: method,
        ok: true,
        payload: deletedKeys !== undefined ? { sessions, deletedKeys } : { sessions },
      } as ResponseFrame;
    }
    if (request?.relayTargetsOnly === true) {
      const query = typeof request.query === "string" ? request.query.trim().toLowerCase() : "";
      const filtered = HELPER_CHATS.filter((row) => {
        if (!query) return true;
        const agentName = (AGENT_NAME_BY_ID.get(row.agentId) ?? row.agentId).toLowerCase();
        return row.title.toLowerCase().includes(query) || agentName.includes(query) || row.agentId.includes(query);
      });
      const offset = typeof request.offset === "number" ? request.offset : 0;
      const limit = typeof request.limit === "number" ? request.limit : 50;
      return {
        type: "res",
        id: method,
        ok: true,
        payload: { sessions: filtered.slice(offset, offset + limit) },
      } as ResponseFrame;
    }
    return { type: "res", id: method, ok: true, payload: { sessions: [], total: 0 } } as ResponseFrame;
  }
  return shellRequest(method, request ?? {});
}) as GatewayClient["request"];

agentsMonitor.start(gateway);

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Page() {
  useEffect(() => {
    document.body.setAttribute("data-gallery-ready", "true");
  }, []);

  const topTabs = useMemo(() => ["Front Desk", "Workspace", "Skills", "Settings", "Projects", "Advanced"], []);
  const settingsTabs = useMemo(() => ["Permissions", "Models", "Voice", "Memory"], []);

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
        {settingsTabs.map((label) => (
          <ResponsiveTab key={label} active={label === "Permissions"} onClick={() => {}}>
            {label}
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
          <div className="pt-4">
            <OutsideRelayTargetsSection agentId="front-desk" agentName="Front Desk" />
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
            <MemoryRouter initialEntries={["/agents/front-desk/settings/permissions"]}>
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
