/**
 * The smooth chat's test page: the real provider, thread and composer over a scripted conversation
 * (gallery-smooth-chat-runtime.ts), on a clock of its own (gallery-smooth-chat-clock.ts), measured in every frame it
 * paints (gallery-smooth-chat-sampler.ts). Nothing here ships; `vite` serves it from `ui/` at
 * `/dev-cards/gallery-smooth-chat.html`, and `gallery-smooth-chat.check.mjs` plays it and holds it to the limits.
 * Query: `theme=dark`; `older=<n>` for that many earlier turns; `clock=real` for frame times on a real phone;
 * `fault=cut` cuts new text off behind the line under the reply, which the check must catch.
 */
/* eslint-disable react-refresh/only-export-components */
import { frameClock } from "./gallery-smooth-chat-clock";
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
import { createSampler, type Sampler } from "./gallery-smooth-chat-sampler";
import { installSmoothChatRuntime, QUEUED, type SmoothChatControl } from "./gallery-smooth-chat-runtime";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.classList.toggle("dark", theme === "dark");

try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* a blocked store: the sidebar starts pinned, which only moves the page */
}

const SESSION_KEY = "agent:main:chat-smooth";
const gateway = createShellGateway();
const control = installSmoothChatRuntime(gateway, SESSION_KEY, { older: Number(params.get("older")) || 0 });
const frameTimes: number[] = [];
/** Frames in which moves are placed at once because the device can't keep up. Code from before that has no such file. */
const atOnce = { frames: 0 };
const [pace] = Object.values(import.meta.glob<{ placesAtOnce: () => boolean }>("../src/lib/motion-pace.ts", { eager: true }));
const sampler = createSampler(QUEUED, params.get("fault"));
if (frameClock) {
  const clock = frameClock;
  clock.onPaint(() => sampler.paint(clock.frame));
} else {
  // Only the times: measuring every row in each frame would be most of what is timed.
  const each = (at: number) => {
    requestAnimationFrame(each);
    frameTimes.push(at);
    if (pace?.placesAtOnce()) atOnce.frames += 1;
  };
  requestAnimationFrame(each);
}

declare global {
  interface Window {
    __smoothChat: SmoothChatControl & { sampler: Sampler; clock: typeof frameClock; frameTimes: number[]; atOnce: { frames: number }; placesAtOnce: () => boolean };
  }
}
window.__smoothChat = { ...control, sampler, clock: frameClock, frameTimes, atOnce, placesAtOnce: () => pace?.placesAtOnce() ?? false };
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
