/**
 * The header-clearance gallery: the app's real `Layout` (the sidebar and the floating status corner, which away from
 * chat is the search button and the bell) around the REAL pages that put controls in their first header row, over the
 * shell galleries' stand-in gateway (gallery-shell-gateway.ts) plus a Trash list. It exists to prove one thing in a
 * browser, which jsdom cannot: nothing a page draws in its header row sits under the corner
 * (`gallery-header-clearance.shoot.mjs` measures every route; `ui/e2e/header-clears-corner.spec.ts` pins it). Nothing
 * here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-header-clearance.html`.
 *
 * Query parameters:
 * - `route=/trash`: the page to open (a key of `PAGES`), with its own query string if it has one (`/trash?scope=all`).
 * - `theme=dark`.
 * - `trash=<n>`: how many deleted chats the stand-in Trash holds (215 by default; 0 is the empty Trash).
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, lazy, useEffect, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Layout from "../src/components/Layout";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import { AdminSidebarProvider } from "../src/contexts/AdminSidebarContext";
import { ClipboardProvider } from "../src/contexts/ClipboardContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { PageSubtitleProvider } from "../src/contexts/PageSubtitleContext";
import { PresentationProvider } from "../src/contexts/PresentationContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { SubagentInlineProvider } from "../src/contexts/SubagentInlineContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { VoiceSessionProvider } from "../src/contexts/VoiceSessionContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SiteAssistProvider, SiteAssistRouteSync } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

type PageLoader = () => Promise<{ default: ComponentType }>;

/** The pages with a header row under the corner (every page but Admin's, which has no corner), by their route. */
const PAGES: Record<string, PageLoader> = {
  "/trash": () => import("../src/pages/Trash"),
  "/agents": () => import("../src/pages/Agents"),
  "/agents/all": () => import("../src/pages/agents/AllAgentsInstructions"),
  "/jobs": () => import("../src/pages/JobSelector"),
  "/workspaces": () => import("../src/pages/WorkspaceSelector"),
  "/cron": () => import("../src/pages/CronJobs"),
  "/manage/flows": () => import("../src/pages/FlowRuns"),
  "/manage/contacts": () => import("../src/pages/Contacts"),
  "/manage/teams": () => import("../src/pages/Teams"),
  "/manage/active-agents/by-project": () => import("../src/pages/ActiveAgents"),
  "/manage/memories": () => import("../src/pages/Memories"),
  "/activity": () => import("../src/pages/Activity"),
  "/dashboard": () => import("../src/pages/Dashboard"),
  "/debug/sessions": () => import("../src/pages/DebugSessions"),
  "/search": () => import("../src/pages/Search"),
  "/project/default": () => import("../src/pages/Projects"),
  "/inbox/top-bar": () => import("./gallery-inbox-top-bar"),
};

const requested = params.get("route") ?? "/trash?scope=all";
const routePath = requested.split("?")[0];

const TRASH_TOTAL = Math.max(0, Number(params.get("trash") ?? 215) || 0);
const GONE_PROJECT_ID = "project-gone";
const TRASH_TITLES = [
  "Wednesday taster booking", "Pottery studio timetable", "Trip to Lisbon in March", "Notes from the Tuesday call",
  "Quarterly numbers", "Reading list for the holiday", "Garden plan", "Kitchen tap replacement", "Birthday ideas",
];

/** The deleted chats, by project: most in the default project, some in Garden, a few in a project since deleted. */
const TRASHED = Array.from({ length: TRASH_TOTAL }, (_, n) => {
  const projectId = n % 5 === 0 ? "project-garden" : n % 11 === 0 ? GONE_PROJECT_ID : DEFAULT_PROJECT_ID;
  const sessionKey = `agent:main:trashed-${n + 1}`;
  return {
    type: "chat" as const,
    key: sessionKey,
    parentKey: null,
    parentRelation: null,
    sessionKey,
    sessionId: `trashed-${n + 1}`,
    agentId: "main",
    projectId,
    title: `${TRASH_TITLES[n % TRASH_TITLES.length]}${n >= TRASH_TITLES.length ? ` (${Math.floor(n / TRASH_TITLES.length) + 1})` : ""}`,
    deletedAt: new Date(Date.now() - (n + 1) * 3_600_000).toISOString(),
    generationIds: [`gen-${n + 1}`],
    lineageStatus: "complete" as const,
  };
});

function trashAnswer(method: string, request: Record<string, unknown>): unknown {
  const projectId = typeof request.projectId === "string" ? request.projectId : null;
  const rows = projectId ? TRASHED.filter((row) => row.projectId === projectId) : TRASHED;
  if (method === "trash.count") return { count: rows.length };
  const skip = Number(request.skip ?? 0) || 0;
  const limit = Number(request.limit ?? 500) || 500;
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
  return {
    items: rows.slice(skip, skip + limit),
    total: rows.length,
    projectCounts: [...counts].map(([id, count]) => ({ projectId: id, count })),
  };
}

/** The shell's stand-in gateway, with Trash's two reads answered from the fixtures above. */
function createGateway(): GatewayClient {
  const base = createShellGateway();
  const request = async (method: string, request: Record<string, unknown> = {}): Promise<ResponseFrame> => {
    if (method === "trash.list" || method === "trash.count") {
      return { type: "res", id: method, ok: true, payload: trashAnswer(method, request) } as ResponseFrame;
    }
    return base.request(method, request);
  };
  return Object.assign(Object.create(base), { request }) as GatewayClient;
}

const gateway = createGateway();
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Ready({ children }: { children: ReactNode }) {
  useEffect(() => {
    agentsMonitor.start(gateway);
    let frame = 0;
    void document.fonts.ready.then(() => {
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"));
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      agentsMonitor.stop();
    };
  }, []);
  return <>{children}</>;
}

const Page = lazy(PAGES[routePath] ?? PAGES["/trash"]);

function Gallery() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <VoiceSettingsProvider>
            <SiteSettingsProvider>
              <OperatorIdentityProvider>
                <SiteAssistProvider>
                  <MemoryRouter initialEntries={[requested]}>
                    <PresentationProvider>
                      <ProjectProvider>
                        <PageSubtitleProvider>
                          <SessionProvider>
                            <VoiceSessionProvider>
                              <Toaster />
                              <TrashActionProvider>
                                <SiteAssistRouteSync />
                                <ClipboardProvider>
                                  <HeaderSearchProvider>
                                    <SubagentInlineProvider>
                                      <AdminSidebarProvider>
                                        <Ready>
                                          <Routes>
                                            <Route element={<Layout />}>
                                              <Route path="*" element={<Page />} />
                                            </Route>
                                          </Routes>
                                        </Ready>
                                      </AdminSidebarProvider>
                                    </SubagentInlineProvider>
                                  </HeaderSearchProvider>
                                </ClipboardProvider>
                              </TrashActionProvider>
                            </VoiceSessionProvider>
                          </SessionProvider>
                        </PageSubtitleProvider>
                      </ProjectProvider>
                    </PresentationProvider>
                  </MemoryRouter>
                </SiteAssistProvider>
              </OperatorIdentityProvider>
            </SiteSettingsProvider>
          </VoiceSettingsProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
