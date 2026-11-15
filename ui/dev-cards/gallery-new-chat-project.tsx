/**
 * The page the sidebar's New chat opens under All projects (`/new-chat`, `pages/NewChatProject.tsx`), beside the real
 * desktop sidebar under All projects, over the shell gallery's stand-in gateway (gallery-shell-gateway.ts). A narrow
 * window draws the page alone, as a phone has no pinned sidebar. Choosing a project lands on a stand-in blank chat, so
 * the sidebar's switch to that project shows. Served by `vite` from `ui/` at `/dev-cards/gallery-new-chat-project.html`
 * and shot by `gallery-new-chat-project.shoot.mjs`. Nothing here ships.
 *
 * Query parameters: `theme=dark`; `projects=<n>`, n more projects after the gallery's two; `empty=1`, no projects at
 * all (the page's empty state).
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Sidebar from "../src/components/sidebar/Sidebar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { Toaster } from "../src/components/ui/sonner";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { SIDEBAR_HIDDEN_STORAGE_KEY, SidebarCollapseProvider } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { ALL_PROJECTS_SCOPE_SENTINEL, PROJECT_SCOPE_STORAGE_KEY } from "../src/lib/project-scope";
import { NEW_CHAT_PROJECT_ROUTE } from "../src/lib/project-routes";
import NewChatProject from "../src/pages/NewChatProject";
import { createShellGateway, galleryExtraProjects } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
const wide = window.innerWidth >= 768;
try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
  localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, ALL_PROJECTS_SCOPE_SENTINEL);
} catch {
  /* a blocked store: the scope starts on Default Project */
}

const gateway = createShellGateway({ chats: true, projects: galleryExtraProjects(params) });
if (params.get("empty") === "1") {
  const answer = gateway.request.bind(gateway);
  gateway.request = (async (method: string, body?: unknown) =>
    method === "project.list"
      ? { type: "res", id: method, ok: true, payload: { projects: [], pinnedProjectIds: [] } }
      : answer(method, body)) as typeof gateway.request;
}
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      {wide ? <Sidebar /> : null}
      <main data-shell-page-column className="relative min-w-0 flex-1">
        <Routes>
          <Route path={NEW_CHAT_PROJECT_ROUTE} element={<NewChatProject />} />
          <Route path="*" element={<p data-gallery-blank-chat className="p-10 text-sm text-muted-foreground">Blank chat</p>} />
        </Routes>
      </main>
      <Toaster />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[NEW_CHAT_PROJECT_ROUTE]}>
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
