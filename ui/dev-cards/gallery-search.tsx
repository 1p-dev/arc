/**
 * The Search gallery: the app's real `Layout` (the scope strip, the floating chrome, the sidebar) around the real
 * Search page, over the stand-in gateway of gallery-search-gateway.ts, which answers `search.query` from fixtures. Served
 * by `vite` from `ui/` at `/dev-cards/gallery-search.html`; `gallery-search.shoot.mjs` shoots it. Nothing here ships.
 *
 * Query parameters:
 * - `route=<path and query>`: where the page opens, `/search?q=refund` by default. A query that holds "refund" matches;
 *   any other matches nothing.
 * - `delay=<ms>`: how long an answer takes (0 by default). `window.__gallerySearch.delayMs` changes it while the page runs.
 * - `theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Layout from "../src/components/Layout";
import SearchPage from "../src/pages/Search";
import { Toaster } from "../src/components/ui/sonner";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { GatewayContext } from "../src/gateway/store";
import { agentsMonitor } from "../src/monitors/instances";
import { AdminSidebarProvider } from "../src/contexts/AdminSidebarContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { PageSubtitleProvider } from "../src/contexts/PageSubtitleContext";
import { PresentationProvider } from "../src/contexts/PresentationContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { VoiceSessionProvider } from "../src/contexts/VoiceSessionContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SiteAssistProvider, SiteAssistRouteSync } from "../src/site-assist/SiteAssistContext";
import { createSearchGateway } from "./gallery-search-gateway";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const gateway = createSearchGateway(Number(params.get("delay") ?? 0) || 0);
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

function Gallery() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <VoiceSettingsProvider>
            <SiteSettingsProvider>
              <OperatorIdentityProvider>
                <SiteAssistProvider>
                  <MemoryRouter initialEntries={[params.get("route") ?? "/search?q=refund"]}>
                    <PresentationProvider>
                      <ProjectProvider>
                        <PageSubtitleProvider>
                          <SessionProvider>
                            <VoiceSessionProvider>
                              <Toaster />
                              <TrashActionProvider>
                                <SiteAssistRouteSync />
                                <HeaderSearchProvider>
                                  <AdminSidebarProvider>
                                    <Ready>
                                      <Routes>
                                        <Route element={<Layout />}>
                                          <Route path="/search" element={<SearchPage />} />
                                          <Route path="*" element={<SearchPage />} />
                                        </Route>
                                      </Routes>
                                    </Ready>
                                  </AdminSidebarProvider>
                                </HeaderSearchProvider>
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
