/**
 * The Admin hubs gallery: the real Admin menu (`AdminSidebar.tsx`, the rail or the full menu) beside the real Admin
 * Overview (`AdminOverview.tsx`) or a section's hub page (`AdminSectionHub.tsx`), as Layout frames them on the desktop,
 * or the page alone at phone width, over the shell galleries' fake gateway with the hubs' own answers. Nothing here
 * ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-admin-hubs.html`. `gallery-admin-hubs.shoot.mjs` shoots it.
 *
 * Query parameters:
 * - `path=/admin` (the default) or a hub's path (`/admin/communications`).
 * - `theme=dark`.
 * - `collapsed=0`: the full menu; without it the menu's default, the rail.
 * - `advanced=1`: the Advanced switch on, so Developer has pages.
 * - `state=live` (the default: two requests to answer on Sharing, a device asking to pair, an account signed out, the
 *   machine healthy), `quiet` (nothing waiting), `error` (every read fails), `loading` (no read answers) or `offline`
 *   (the runtime is not connected).
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import AdminSidebar from "../src/components/sidebar/AdminSidebar";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { adminSections } from "../src/components/nav/admin-sections";
import { ADMIN_NAV } from "../src/components/nav/nav-tree";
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
import AdminOverview from "../src/pages/admin/AdminOverview";
import AdminSectionHub from "../src/pages/admin/AdminSectionHub";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const path = params.get("path") ?? "/admin";
const state = params.get("state") ?? "live";
document.documentElement.classList.toggle("dark", theme === "dark");

// The gallery is its own origin on the dev server, so nothing of the app's is touched.
try {
  const collapsed = params.get("collapsed");
  if (collapsed === "1" || collapsed === "0") localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, collapsed);
  else localStorage.removeItem(ADMIN_SIDEBAR_COLLAPSED_KEY);
  localStorage.removeItem("aa:openMenu:admin");
  document.cookie = `aa-dev-mode=${params.get("advanced") === "1" ? "1" : "0"}; path=/`;
} catch {
  /* a blocked store: the menu shows its defaults */
}

/** The hubs' reads, as mai would answer them with something waiting. */
const LIVE: Record<string, unknown> = {
  "a2a.pair.list": {
    requests: [{ requestId: "pair-1", direction: "import", granteePeerId: "peer-1", publicationId: "pub-1", attempts: 0, maxAttempts: 5, createdAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, holdsCode: false }],
    peers: [],
    publications: [],
  },
  "shares.requests.list": { ok: true, requests: [{ requestId: "join-1", shareId: "share-1", state: "pending" }] },
  "device.pair.list": { paired: [], pending: [{ requestId: "device-1", displayName: "Ada's MacBook" }] },
  "providers.health": {
    updatedAt: Date.now(),
    issues: [{ profileId: "anthropic:work", provider: "anthropic", source: "oauth_refresh", credentialType: "oauth", reason: "auth" }],
  },
  "platform.versions": { gateway: "4.0.31", fold: "0.5.14", search: "1.8.2" },
};
const QUIET: Record<string, unknown> = {
  "a2a.pair.list": { requests: [], peers: [], publications: [] },
  "shares.requests.list": { ok: true, requests: [] },
  "device.pair.list": { paired: [], pending: [] },
  "providers.health": { updatedAt: Date.now(), issues: [] },
  "platform.versions": { gateway: "4.0.31" },
};
/** The reads the hubs make, which `error` and `loading` take away. */
const HUB_READS = new Set(Object.keys(LIVE));

function hubGateway(): GatewayClient {
  const base = createShellGateway({ chats: false });
  const gateway = Object.create(base) as GatewayClient & { request: GatewayClient["request"] };
  const answers = state === "quiet" ? QUIET : LIVE;
  gateway.request = async (method: string, request: Record<string, unknown> = {}): Promise<ResponseFrame> => {
    if (HUB_READS.has(method)) {
      if (state === "error") throw new Error("The runtime did not answer");
      if (state === "loading") return new Promise<ResponseFrame>(() => {});
      return { type: "res", id: method, ok: true, payload: answers[method] } as ResponseFrame;
    }
    return base.request(method, request);
  };
  if (state === "offline") Object.defineProperty(gateway, "status", { value: "disconnected" });
  return gateway;
}

const gateway = hubGateway();
/** The menu shows from md (768px) up, as in Layout; below it the page has the width to itself. */
const DESKTOP = window.innerWidth >= 768;
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Any page that is not a hub or the Overview, so a click in the gallery lands somewhere named. */
function StandIn() {
  return (
    <div className="page-backdrop bg-background" style={{ minHeight: "100dvh", padding: "56px" }}>
      <p style={{ fontSize: 20, fontWeight: 600 }}>{useLocation().pathname}</p>
    </div>
  );
}

function Pages() {
  return (
    <Routes>
      <Route path="/admin" element={<AdminOverview />} />
      {adminSections(ADMIN_NAV).map((section) => (
        <Route key={section.key} path={section.to} element={<AdminSectionHub route={section.to ?? "/admin"} />} />
      ))}
      <Route path="*" element={<StandIn />} />
    </Routes>
  );
}

/** Layout's frame on an Admin route: the fixed menu from md up, and the page padded by its width. */
function Frame() {
  const { width, collapsed } = useAdminSidebar();
  return (
    <div className="bg-background text-foreground" style={{ minHeight: "100dvh" }}>
      <AdminSidebar />
      <div data-gallery-page style={{ paddingLeft: DESKTOP ? (collapsed ? ADMIN_SIDEBAR_RAIL_WIDTH : width) : 0 }}>
        <Pages />
      </div>
    </div>
  );
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[path]}>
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
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Providers>
      <Frame />
    </Providers>
  </StrictMode>,
);
