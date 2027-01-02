/**
 * A chat with a card and a to-do list, and the window either of them opens in, for gallery-item-windows.check.mjs: the
 * real `Thread` inside the real `ChatItemsProvider`, and the real `ItemWindowPage` at its own address, over
 * gallery-item-windows-runtime.ts. As the app's own start does (main.tsx), the page listens for a sign-out and an item's
 * window takes its hold before anything is drawn. Nothing here ships.
 */
/* eslint-disable react-refresh/only-export-components */
import "./gallery-item-windows-signed-in";
import { useEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { AgentRuntimeProvider } from "../src/components/assistant-ui/AgentRuntimeProvider";
import Thread from "../src/components/assistant-ui/thread";
import { ChatItemsProvider } from "../src/components/chat-items/ChatItemsProvider";
import { holdItemWindowEarly } from "../src/components/chat-items/item-window-hold";
import { usePanels } from "../src/components/panels/usePanels";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { Toaster } from "../src/components/ui/sonner";
import { GatewayContext } from "../src/gateway/store";
import { isItemWindowPath } from "../src/lib/item-window-routes";
import { listenForSignOut } from "../src/lib/forget-typing";
import { agentsMonitor } from "../src/monitors/instances";
import ItemWindowPage from "../src/pages/ItemWindowPage";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import { ChatModelProvider } from "../src/contexts/ChatModelContext";
import { VoiceSettingsProvider } from "../src/contexts/VoiceSettingsContext";
import { SidebarCollapseProvider } from "../src/contexts/SidebarCollapseContext";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { installItemWindowsRuntime, SESSION_KEY } from "./gallery-item-windows-runtime";

listenForSignOut();
holdItemWindowEarly(window.location);

const gateway = createShellGateway();
installItemWindowsRuntime(gateway);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function ChatPage() {
  const panels = usePanels(SESSION_KEY);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <ChatModelProvider agentId="main">
        <AgentRuntimeProvider agentName="main" sessionKey={SESSION_KEY}>
          <ChatItemsProvider sessionKey={SESSION_KEY} panels={panels} showsTabs readOnly={false}>
            <div className="flex h-full min-h-0 flex-col">
              <Thread agentName="main" placeholder="Write a message..." />
            </div>
          </ChatItemsProvider>
        </AgentRuntimeProvider>
      </ChatModelProvider>
    </div>
  );
}

function Around({ children }: { children: ReactNode }) {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <SiteSettingsProvider>
      <OperatorIdentityProvider>
        <ProjectProvider>
          <SessionProvider>
            <TrashActionProvider>
              <HeaderSearchProvider>
                <SidebarCollapseProvider>
                  <VoiceSettingsProvider>{children}</VoiceSettingsProvider>
                </SidebarCollapseProvider>
              </HeaderSearchProvider>
            </TrashActionProvider>
          </SessionProvider>
        </ProjectProvider>
      </OperatorIdentityProvider>
    </SiteSettingsProvider>
  );
}

const page = isItemWindowPath(window.location.pathname) ? (
  <BrowserRouter>
    <Around>
      <ItemWindowPage />
    </Around>
  </BrowserRouter>
) : (
  <MemoryRouter initialEntries={[`/chat/${encodeURIComponent(SESSION_KEY)}`]}>
    <Around>
      <ChatPage />
    </Around>
  </MemoryRouter>
);

// Not in StrictMode, as the app is not: its second mount would let go of the window's hold and take it again.
createRoot(document.getElementById("root") as HTMLElement).render(
  <GatewayContext.Provider value={gateway}>
    <QueryClientProvider client={queryClient}>
      <SiteAssistProvider>
        <TooltipProvider>
          {page}
          <Toaster />
        </TooltipProvider>
      </SiteAssistProvider>
    </QueryClientProvider>
  </GatewayContext.Provider>,
);
