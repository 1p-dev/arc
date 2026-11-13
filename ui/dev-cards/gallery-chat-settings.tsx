/**
 * The chat settings gallery (private-repo/1p/plans/session-compaction-strategies/, tasks 5.5 to 5.7): the real chat page's
 * `Thread` with the real `ChatHeaderControls` in its top-left slot (Share, information, the gear, the actions
 * menu) and the real "Chat settings" modal with its Compaction tab, over the shell gallery's fake gateway and the
 * compaction runtime stand-in (gallery-chat-settings-runtime.ts). Nothing here ships; it sits outside the app's entry
 * graph and is served by `vite` from `ui/` at `/dev-cards/gallery-chat-settings.html`. `gallery-chat-settings.shoot.mjs`
 * shoots it.
 *
 * Query parameters:
 * - `theme=dark`.
 * - `scenario=default|clamped|idle|unknown|empty|turn|fresh|limited|native`: what the runtime answers (see the runtime stand-in).
 * - `readonly=1`: the chat is a transcript nobody can write in.
 * - `settings=compaction`: opens the modal on that tab, as a link to the chat's address does.
 * - `tabs=2`: opens the modal with a second tab after Compaction, a stand-in for the Pinned items tab another session
 *   builds, so the rail (and the phone's strip) can be seen and measured with two tabs. The frame is the real one; it
 *   is opened here directly with the two tabs rather than from the gear, whose list has only Compaction.
 */
/* eslint-disable react-refresh/only-export-components */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import Thread from "../src/components/assistant-ui/thread";
import { ChatHeaderControls } from "../src/components/assistant-ui/thread/ChatHeaderControls";
import { ChatSettingsDialog } from "../src/components/chat-settings/ChatSettingsDialog";
import { COMPACTION_TAB } from "../src/components/chat-settings/compaction/compaction-tab";
import type { ChatSettingsTab } from "../src/components/chat-settings/contract";
import { SECTION_LIST_CLASS, SubsectionHeader } from "../src/components/SectionHeader";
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
import { chatPathForSessionKey } from "../src/lib/chat-routes";
import { createShellGateway } from "./gallery-shell-gateway";
import { GalleryChat, createGalleryThreads } from "./gallery-shell-thread";
import { installCompactionRuntime, type Scenario } from "./gallery-chat-settings-runtime";

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const requested = params.get("scenario");
const scenario: Scenario = (["default", "clamped", "idle", "unknown", "empty", "turn", "fresh", "limited", "native"] as const).find((name) => name === requested) ?? "default";
const readOnly = params.get("readonly") === "1";
const settings = params.get("settings");
const twoTabs = params.get("tabs") === "2";
document.documentElement.classList.toggle("dark", theme === "dark");

// The sidebar is hidden, so the chat's controls stand where they do when it is: right of the one sidebar icon's place.
try {
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "1");
} catch {
  /* a blocked store: the sidebar starts pinned, which only moves the bar */
}

const SESSION_KEY = "agent:main:chat-2";
const gateway = createShellGateway();
installCompactionRuntime(gateway, SESSION_KEY, scenario);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const THREADS = createGalleryThreads();
const noop = () => {};
const entry = `${chatPathForSessionKey(SESSION_KEY)}${settings === null || twoTabs ? "" : `?settings=${encodeURIComponent(settings)}`}`;

/** A stand-in for the Pinned items tab: the house's section with one row, enough to see the frame hold two tabs. */
function PinnedItemsStandIn() {
  return (
    <section aria-labelledby="pinned-stand-in" className="space-y-3">
      <SubsectionHeader
        headingId="pinned-stand-in"
        title="Kept in front of the agent"
        note="0"
        description="A stand-in for the tab another session builds: what this chat keeps in front of the agent."
      />
      <div className={SECTION_LIST_CLASS}>
        <p className="px-4 py-3 text-sm text-muted-foreground">Nothing is pinned in this chat yet.</p>
      </div>
    </section>
  );
}

const PINNED_ITEMS_STAND_IN: ChatSettingsTab = {
  id: "pinned-items",
  label: "Pinned items",
  component: PinnedItemsStandIn,
  appliesTo: () => true,
};

/** The real frame with two tabs, open, for `?tabs=2`. */
function TwoTabModal() {
  const [active, setActive] = useState(settings ?? COMPACTION_TAB.id);
  return (
    <ChatSettingsDialog
      chat={{ sessionKey: SESSION_KEY, readOnly }}
      tabs={[COMPACTION_TAB, PINNED_ITEMS_STAND_IN]}
      open
      activeTabId={active}
      onSelectTab={setActive}
      onClose={() => {}}
    />
  );
}

function ChatPage() {
  const controls = useMemo(() => <ChatHeaderControls sessionKey={SESSION_KEY} readOnly={readOnly} onOpenPreview={noop} />, []);
  return (
    <VoiceSettingsProvider>
      <ChatModelProvider agentId="main">
        <GalleryChat messages={THREADS.long}>
          <div className="relative h-full min-h-0 min-w-0 w-full overflow-hidden">
            <div className="flex h-full min-h-0 flex-col">
              <Thread
                topLeft={controls}
                placeholder="Write to Mai..."
                agentName="main"
                onForkAtMessage={noop}
                onDeleteMessage={noop}
                onRewindToMessage={noop}
              />
            </div>
          </div>
        </GalleryChat>
        {twoTabs ? <TwoTabModal /> : null}
      </ChatModelProvider>
    </VoiceSettingsProvider>
  );
}

function Shell() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="flex flex-col bg-background text-foreground overflow-clip" style={{ height: "100dvh" }}>
      <main data-sidebar-page-surface className="relative min-h-0 min-w-0 flex-1 overflow-hidden outline-none">
        <div className="page-backdrop flex h-full w-full flex-col bg-background">
          <ChatPage />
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
            <MemoryRouter initialEntries={[entry]}>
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
