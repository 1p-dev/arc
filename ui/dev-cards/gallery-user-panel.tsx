/**
 * The account panel gallery: the real sidebar (`Sidebar.tsx`) with the person's card at its foot, beside a stand-in
 * page on the desktop, or the real phone drawer (`MobileSidebarDrawer`, open) over one, over the shell galleries'
 * fake gateway with the Admin hubs' answers, so the panel's tiles wear their live hints. A press on the card opens
 * the account panel (`sidebar/account-panel/`). Nothing here ships; it sits outside the app's entry graph and is
 * served by `vite` from `ui/` at `/dev-cards/gallery-user-panel.html`. `gallery-user-panel.shoot.mjs` shoots it.
 *
 * Query parameters:
 * - `layout=phone`: the phone's drawer, open, in place of the desktop's column.
 * - `theme=dark`.
 * - `state=live` (the default: two requests to answer on Sharing, an account signed out, the machine healthy) or
 *   `quiet` (nothing waiting).
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import "../src/index.css";
import MobileSidebarDrawer from "../src/components/mobile/MobileSidebarDrawer";
import Sidebar from "../src/components/sidebar/Sidebar";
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
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const phone = params.get("layout") === "phone";
const state = params.get("state") === "quiet" ? "quiet" : "live";
const THEME_KEY = "gallery-user-panel-theme";

// The gallery is its own origin on the dev server, so nothing of the app's is touched.
try {
  localStorage.removeItem(THEME_KEY);
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
} catch {
  /* a blocked store: the defaults */
}

/** The hints' reads, as mai would answer them with something waiting (gallery-admin-hubs.tsx's LIVE). */
const LIVE: Record<string, unknown> = {
  "a2a.pair.list": {
    requests: [{ requestId: "pair-1", direction: "import", granteePeerId: "peer-1", publicationId: "pub-1", attempts: 0, maxAttempts: 5, createdAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, holdsCode: false }],
    peers: [],
    publications: [],
  },
  "shares.requests.list": { ok: true, requests: [{ requestId: "join-1", shareId: "share-1", state: "pending" }] },
  "providers.health": {
    updatedAt: Date.now(),
    issues: [{ profileId: "anthropic:work", provider: "anthropic", source: "oauth_refresh", credentialType: "oauth", reason: "auth" }],
  },
};

function panelGateway(): GatewayClient {
  const base = createShellGateway({ chats: true });
  if (state === "quiet") return base;
  const gateway = Object.create(base) as GatewayClient & { request: GatewayClient["request"] };
  gateway.request = async (method: string, request: Record<string, unknown> = {}): Promise<ResponseFrame> => {
    if (method in LIVE) return { type: "res", id: method, ok: true, payload: LIVE[method] } as ResponseFrame;
    return base.request(method, request);
  };
  return gateway;
}

const gateway = panelGateway();
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** A stand-in page for the panel to dim: the landing's greeting on the page wash. */
function StandInPage() {
  return (
    <main data-gallery-page className="page-backdrop flex min-w-0 flex-1 flex-col items-center justify-center bg-background text-center">
      {/* Inline styles for the stand-in: dev-cards is outside tailwind's content globs. */}
      <p className="font-display font-normal tracking-[-0.025em]" style={{ fontSize: "2.55rem", lineHeight: 1.02, color: "hsl(var(--foreground))" }}>
        Good afternoon, Ada.
      </p>
      <p className="text-muted-foreground" style={{ marginTop: 12, fontSize: 16 }}>
        What shall we do today?
      </p>
    </main>
  );
}

function Desktop() {
  return (
    <div className="flex bg-background text-foreground" style={{ height: "100dvh" }}>
      <div className="relative flex min-h-0 flex-1 overflow-clip">
        <Sidebar />
        <StandInPage />
      </div>
    </div>
  );
}

function Phone() {
  const [open, setOpen] = useState(true);
  return (
    <div className="flex bg-background text-foreground" style={{ height: "100dvh" }}>
      <StandInPage />
      <MobileSidebarDrawer open={open} onOpenChange={setOpen} />
    </div>
  );
}

function Providers({ children }: { children: ReactNode }) {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <ThemeProvider attribute="class" defaultTheme={theme} storageKey={THEME_KEY}>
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
                            <SidebarCollapseProvider>{children}</SidebarCollapseProvider>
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
    </ThemeProvider>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Providers>{phone ? <Phone /> : <Desktop />}</Providers>
  </StrictMode>,
);
