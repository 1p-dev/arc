/**
 * The agents list gallery: the real desktop sidebar (`Sidebar.tsx` and its chat list) over a stand-in gateway whose
 * agents are Mai, a harness agent (Ada, on Claude Code) and the seeded Claude Code, and whose `sidebar.chats.list`
 * answers are rows the REAL runtime query returned for the picked agent (`zz-agents-list-fixture.json`, written by a
 * throwaway test that seeds an in-memory catalogue with `listSidebarChats`: Mai's chats, Ada's Claude Code chats
 * started by Mai's chat and moved under a manager, and one chat of the seeded Claude Code started by Mai's chat). The picker therefore shows what the runtime lists, at the commit
 * the fixture was made on. Everything else answers as the shell galleries' stand-in does. Nothing here ships; it sits
 * outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-agents-list.html`, shot by
 * `gallery-agents-list.shoot.mjs`.
 *
 * Query parameters: `theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Sidebar from "../src/components/sidebar/Sidebar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { SidebarCollapseProvider, SIDEBAR_HIDDEN_STORAGE_KEY } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
} catch {
  /* a blocked store: the sidebar starts pinned */
}

type Rows = { chat?: unknown[]; all?: unknown[]; helper?: unknown[] };
const fixture = (await (await fetch("./zz-agents-list-fixture.json")).json()) as Record<string, Rows>;

/** A pastel first-letter face, inline: the gallery has no `/__avatars__/` server for the generated ones. */
function face(letter: string, fill: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${fill}"/><text x="16" y="21" text-anchor="middle" font-family="sans-serif" font-size="15" font-weight="600" fill="#3f3a33">${letter}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function harness(seeded: boolean) {
  return {
    id: "claude",
    displayName: "Claude Code",
    logo: "/harness-logos/claude.svg",
    seeded,
    machine: null,
    mayChange: "folder",
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    mcpServers: [],
  };
}

const AGENTS = [
  { id: "main", name: "Mai", identity: { name: "Mai", avatarUrl: face("M", "#d9cfe8") } },
  {
    id: "arc-coder",
    name: "Ada",
    identity: { name: "Ada", avatarUrl: face("A", "#cfe3d4") },
    executionKind: "acp",
    harness: harness(false),
  },
  {
    id: "claude",
    name: "Claude Code",
    identity: { name: "Claude Code", avatarUrl: face("C", "#e8d9c4") },
    executionKind: "acp",
    harness: harness(true),
  },
];

const base = createShellGateway({ chats: false });
const baseRequest = base.request.bind(base) as (method: string, params?: Record<string, unknown>) => Promise<ResponseFrame>;
const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload }) as ResponseFrame;
(base as unknown as { request: typeof baseRequest }).request = async (method, requestParams = {}) => {
  if (method === "agents.list") return reply(method, { agents: AGENTS, defaultId: "main" });
  if (method === "project.members.list") {
    const ids = AGENTS.map((agent) => agent.id);
    return reply(method, { entityIds: ids, linkedEntityIds: ids });
  }
  if (method === "sidebar.chats.list") {
    if (requestParams.cursor || requestParams.folder || requestParams.pinnedOnly) return reply(method, { sessions: [], nextCursor: null });
    const agentId = typeof requestParams.agentId === "string" ? requestParams.agentId : "all";
    const kinds = Array.isArray(requestParams.kinds) ? (requestParams.kinds as string[]) : [];
    const view: keyof Rows = kinds.includes("helper") ? "helper" : kinds.length > 0 ? "chat" : "all";
    return reply(method, { sessions: fixture[agentId]?.[view] ?? [], nextCursor: null, folderStats: [], folderPages: [] });
  }
  return baseRequest(method, requestParams);
};
const gateway = base;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <div className="relative flex flex-1 min-h-0 overflow-clip">
        <Sidebar />
        <main className="flex-1 min-w-0 bg-background" />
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
  </StrictMode>,
);
