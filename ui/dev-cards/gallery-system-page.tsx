/**
 * The System page gallery: the real Resources page (`pages/SystemResources.tsx`, the default export, at
 * `/admin/resources`, where `/manage/system` lands) beside the real Admin menu, as Layout frames an Admin route on the
 * desktop, with the Queues section between the CPU graph and Storage as the operator sees it. No socket: the shell
 * galleries' stand-in gateway (`gallery-shell-gateway.ts`) answers, wrapped here, not changed, so that
 *
 * - its features list `system.queues.status` and the `system.resources.*` reads the page makes;
 * - `system.queues.status` answers the busy reading of the Queues gallery (`gallery-queues-fixtures.ts`);
 * - `system.resources.history` answers an hour of samples, so the memory and CPU graphs draw.
 *
 * The page owns its scroll (PageShell), as in the app. The theme is the app's own: next-themes with the `class`
 * attribute under the `aa-theme` key, as `App.tsx` sets it; `?theme=dark` writes that key before the first render.
 * `?collapsed=0` opens the full Admin menu (the default is the rail). Served by `vite` from `ui/` at
 * `/dev-cards/gallery-system-page.html`; `gallery-queues.shoot.mjs --page` shoots it. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import AdminSidebar from "../src/components/sidebar/AdminSidebar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import {
  ADMIN_SIDEBAR_COLLAPSED_KEY,
  ADMIN_SIDEBAR_RAIL_WIDTH,
  AdminSidebarProvider,
  useAdminSidebar,
} from "../src/contexts/AdminSidebarContext";
import { DevModeProvider } from "../src/contexts/DevModeContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";
import { GatewayContext } from "../src/gateway/store";
import SystemResources from "../src/pages/SystemResources";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { BUSY } from "./gallery-queues-fixtures";

const params = new URLSearchParams(window.location.search);
const themeParam = params.get("theme");
// The gallery is its own origin on the dev server, so nothing of the app's is touched.
try {
  if (themeParam === "dark" || themeParam === "light") localStorage.setItem("aa-theme", themeParam);
  const collapsed = params.get("collapsed");
  if (collapsed === "1" || collapsed === "0") localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, collapsed);
  else localStorage.removeItem(ADMIN_SIDEBAR_COLLAPSED_KEY);
} catch {
  /* a blocked store: the defaults */
}

const GB = 1_000_000_000;

/** An hour of raw samples a minute apart: memory climbing gently under a 6.2 GB limit, CPU with a busy spell. */
function history(fromMs: number) {
  const now = Date.now();
  const samples = [];
  for (let at = Math.max(fromMs, now - 3_600_000); at <= now; at += 60_000) {
    const minute = Math.round((now - at) / 60_000);
    const busy = minute > 8 && minute < 20;
    samples.push({
      atMs: at,
      memUsedBytes: Math.round((1.9 + 0.25 * Math.sin(minute / 9) + (60 - minute) * 0.004) * GB),
      memPeakBytes: null,
      memLimitBytes: 6.2 * GB,
      cpuPercent: busy ? 58 + (minute % 5) * 4 : 9 + (minute % 7),
      cpuThrottledPercent: busy ? 6 : 0,
      activeTasks: busy ? 4 : 1,
      queuedTasks: busy ? 2 : 0,
      processCount: 40,
      stateLevel: 0,
      state: "ok",
    });
  }
  return { resolution: 0, samples };
}

/** What this page reads, on top of the stand-in's own answers. */
function answer(method: string, request: Record<string, unknown>): unknown | undefined {
  switch (method) {
    case "system.queues.status":
      return { ...BUSY, nowMs: Date.now() };
    case "system.resources.history":
      return history(typeof request.fromMs === "number" ? request.fromMs : Date.now() - 3_600_000);
    case "system.resources.events":
      return { events: [] };
    default:
      return undefined;
  }
}

function systemPageGateway(): GatewayClient {
  const base = createShellGateway({ chats: false });
  const gateway = Object.create(base) as GatewayClient & { request: GatewayClient["request"] };
  const features = base.features ?? { methods: [], events: [] };
  Object.defineProperty(gateway, "features", {
    value: {
      methods: [
        ...new Set([
          ...features.methods,
          "system.resources.status",
          "system.resources.history",
          "system.resources.events",
          "system.queues.status",
        ]),
      ],
      events: features.events,
    },
  });
  gateway.request = async (method: string, request: Record<string, unknown> = {}): Promise<ResponseFrame> => {
    const payload = answer(method, request);
    if (payload !== undefined) return { type: "res", id: method, ok: true, payload } as ResponseFrame;
    return base.request(method, request);
  };
  return gateway;
}

const gateway = systemPageGateway();
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Layout's frame on an Admin route: the fixed menu, and the page beside it owning its own scroll. */
function Frame() {
  const { width, collapsed } = useAdminSidebar();
  useEffect(() => {
    // Ready once the Queues section has its tables and the fonts have settled.
    let frame = 0;
    const check = () => {
      if (document.querySelector("#queues [data-queues-card] table")) {
        void document.fonts.ready.then(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => document.body.setAttribute("data-gallery-ready", "true"))),
        );
        return;
      }
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, []);
  return (
    <div className="bg-background text-foreground" style={{ height: "100dvh" }}>
      <AdminSidebar />
      <div data-gallery-page style={{ height: "100%", paddingLeft: collapsed ? ADMIN_SIDEBAR_RAIL_WIDTH : width }}>
        <Routes>
          <Route path="*" element={<SystemResources />} />
        </Routes>
      </div>
    </div>
  );
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider attribute="class" defaultTheme="light" storageKey="aa-theme">
      <GatewayContext.Provider value={gateway}>
        <QueryClientProvider client={queryClient}>
          <SiteAssistProvider>
            <TooltipProvider>
              <MemoryRouter initialEntries={["/admin/resources"]}>
                <SiteSettingsProvider>
                  <ProjectProvider>
                    <DevModeProvider>
                      <AdminSidebarProvider>{children}</AdminSidebarProvider>
                    </DevModeProvider>
                  </ProjectProvider>
                </SiteSettingsProvider>
              </MemoryRouter>
            </TooltipProvider>
          </SiteAssistProvider>
        </QueryClientProvider>
      </GatewayContext.Provider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Providers>
      <Frame />
    </Providers>
  </StrictMode>,
);
