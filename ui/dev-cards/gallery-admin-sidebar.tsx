/**
 * The Admin menu gallery: the real Admin menu (`AdminSidebar.tsx`) beside a stand-in Admin page, as Layout frames it on
 * the desktop, or inside the real phone drawer (`MobileSidebarDrawer`), over the shell galleries' fake gateway. Nothing
 * here ships; it sits outside the app's entry graph and is served by `vite` from `ui/` at
 * `/dev-cards/gallery-admin-sidebar.html`. `gallery-admin-sidebar.shoot.mjs` shoots it.
 *
 * Query parameters:
 * - `path=/admin/accounts` (the default): the page the operator is on, so the menu shows it as the current page.
 * - `layout=desktop|drawer`: the fixed desktop menu (default) or the phone drawer, open.
 * - `theme=dark`.
 * - `collapsed=1|0`: the desktop menu stored as narrowed to its icon rail, or widened; without it the browser holds no
 *   choice, so the menu shows its default (the rail).
 * - `stored=<value>`: what this browser already holds under the menu's groups key (`aa:openMenu:admin`), as raw text;
 *   without it the key is cleared, so the menu shows its defaults.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import AdminSidebar from "../src/components/sidebar/AdminSidebar";
import MobileSidebarDrawer from "../src/components/mobile/MobileSidebarDrawer";
import { TooltipProvider } from "../src/components/ui/tooltip";
import {
  ADMIN_SIDEBAR_COLLAPSED_KEY,
  ADMIN_SIDEBAR_RAIL_WIDTH,
  AdminSidebarProvider,
  useAdminSidebar,
} from "../src/contexts/AdminSidebarContext";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { GatewayContext } from "../src/gateway/store";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const layout = params.get("layout") === "drawer" ? "drawer" : "desktop";
const path = params.get("path") ?? "/admin/accounts";
const stored = params.get("stored");
document.documentElement.classList.toggle("dark", theme === "dark");

// The gallery is its own origin on the dev server, so nothing of the app's is touched.
try {
  const collapsed = params.get("collapsed");
  if (collapsed === "1" || collapsed === "0") localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, collapsed);
  else localStorage.removeItem(ADMIN_SIDEBAR_COLLAPSED_KEY);
  if (stored === null) localStorage.removeItem("aa:openMenu:admin");
  else localStorage.setItem("aa:openMenu:admin", stored);
} catch {
  /* a blocked store: the menu shows its defaults */
}

const gateway = createShellGateway({ chats: false });
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** A stand-in Admin page: a heading and a few rows on the page tone, so the menu's ground reads against a page. */
function StandInPage() {
  const line = (width: string) => (
    <div style={{ height: 12, width, borderRadius: 6, background: "hsl(var(--muted))", marginTop: 14 }} />
  );
  return (
    <div className="page-backdrop bg-background" style={{ minHeight: "100dvh", padding: "56px 56px 0" }}>
      <p style={{ fontSize: 20, fontWeight: 600, color: "hsl(var(--foreground))" }}>Accounts</p>
      <p style={{ fontSize: 14, marginTop: 6, color: "hsl(var(--muted-foreground))" }}>
        Connected AI services, what each account is used for and what can add to a bill.
      </p>
      <div
        className="bg-card shadow-surface"
        style={{ marginTop: 28, maxWidth: 640, borderRadius: 16, padding: "10px 20px 24px" }}
      >
        {line("60%")}
        {line("82%")}
        {line("44%")}
        {line("70%")}
      </div>
    </div>
  );
}

/** Layout's desktop frame on an Admin route: the fixed menu, and the page padded by the menu's width. */
function Desktop() {
  const { width, collapsed } = useAdminSidebar();
  return (
    <div className="bg-background text-foreground" style={{ minHeight: "100dvh" }}>
      <AdminSidebar />
      <div style={{ paddingLeft: collapsed ? ADMIN_SIDEBAR_RAIL_WIDTH : width }}>
        <StandInPage />
      </div>
    </div>
  );
}

function Drawer() {
  return (
    <div className="bg-background text-foreground" style={{ minHeight: "100dvh" }}>
      <StandInPage />
      <MobileSidebarDrawer open onOpenChange={() => {}} />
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
                  <AdminSidebarProvider>{children}</AdminSidebarProvider>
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
    <Providers>{layout === "drawer" ? <Drawer /> : <Desktop />}</Providers>
  </StrictMode>,
);
