/**
 * The chat during a compaction, as the chat draws it (the live compaction card, hooks/useLiveCompaction.ts): the real
 * `AgentRuntimeProvider` (the chat's own sync, converter and runtime) around the real `Thread` and composer, over a
 * stand-in for the runtime that emits the real events in their real order and shapes
 * (gallery-live-compaction-runtime.ts). Nothing here ships; it sits outside the app's entry graph and is served by
 * `vite` from `ui/` at `/dev-cards/gallery-live-compaction.html`. `e2e/live-compaction.spec.ts` drives it.
 *
 * Query parameters:
 * - `theme=dark`.
 * - `callMs`: how long the compaction's call takes (6000 by default; about 20000 in life).
 * - `latchMs`: how long after a send the runtime latches the episode (1500 by default).
 * - `idsDiffer=1`: the start announces the episode under another id than its entries carry.
 * - `mid=named|unnamed|open`: the page opens in the middle of a compaction no run is in (see the runtime stand-in).
 * - `lose=1`: with `mid`, the compaction ends with nothing written and its end event is never sent.
 * - `frame=bare|none`: the compacting frame at a start names no episode, or is not sent (it names the episode by default).
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { AgentRuntimeProvider } from "../src/components/assistant-ui/AgentRuntimeProvider";
import Thread from "../src/components/assistant-ui/thread";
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
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SidebarCollapseProvider, SIDEBAR_HIDDEN_STORAGE_KEY } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { installLiveCompactionRuntime } from "./gallery-live-compaction-runtime";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");
const number = (name: string, fallback: number) => {
  const value = Number(params.get(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* a blocked store: the sidebar starts pinned, which only moves the page */
}

const SESSION_KEY = "agent:main:chat-2";
const gateway = createShellGateway();
const mid = params.get("mid");
installLiveCompactionRuntime(gateway, SESSION_KEY, {
  callMs: number("callMs", 6_000),
  latchMs: number("latchMs", 1_500),
  idsDiffer: params.get("idsDiffer") === "1",
  mid: mid === "named" || mid === "unnamed" || mid === "open" ? mid : undefined,
  lose: params.get("lose") === "1",
  frame: params.get("frame") === "bare" || params.get("frame") === "none" ? (params.get("frame") as "bare" | "none") : "id",
});
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <main data-sidebar-page-surface className="relative min-h-0 min-w-0 flex-1 overflow-hidden outline-none">
        <div className="page-backdrop flex h-full w-full flex-col bg-background">
          <VoiceSettingsProvider>
            <ChatModelProvider agentId="main">
              <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
                <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
                  <div className="flex h-full min-h-0 flex-col">
                    <Thread agentName="main" placeholder="Write to Mai..." />
                  </div>
                </div>
              </AgentRuntimeProvider>
            </ChatModelProvider>
          </VoiceSettingsProvider>
        </div>
      </main>
      <Toaster />
    </div>
  );
}

function Page() {
  return (
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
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
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Page />
  </StrictMode>,
);
