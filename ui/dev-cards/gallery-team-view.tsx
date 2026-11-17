/**
 * The team view gallery: the live team view where the chat and the tabs beside it draw it, over the teams galleries'
 * stand-in gateway, so a real browser can show what jsdom only simulates. (The Teams page's own view is
 * `gallery-teams.html?team=<id>`.) Nothing here ships; it sits outside the app's entry graph and is served by `vite`
 * from `ui/` at `/dev-cards/gallery-team-view.html`, and `gallery-team-view.shoot.mjs` shoots it.
 *
 * Query parameters:
 * - `surface=tab` (default): the real panels host beside a stand-in chat column, holding a `team` tab, as the runtime
 *   opens one for `team_list` with `show: "tab"`.
 * - `surface=chat`: the team's card in a reply, as `AssistantMessage` draws a `team_list` call that showed a team in the
 *   chat (`TeamChatCard`), between two lines of a mock reply; `width=<px>` is the column's width (720, the thread's own,
 *   by default; about 400 is the chat beside tabs).
 * - `team=solo|six|fifty|platform|research` (default `six`): the team shown (`gallery-teams-data.ts`).
 * - `theme=dark`.
 *
 * `window.__teamsGallery.addMember(teamId, agentId, role)` and `.removeMember(teamId, agentId)` write the stand-in team
 * and announce `teams.changed`, so the view can be watched growing.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Bell } from "lucide-react";
import "../src/index.css";
import PanelHost from "../src/components/panels/PanelHost";
import type { PanelsApi } from "../src/components/panels/usePanels";
import type { PanelTab } from "../src/components/panels/types";
import { RightPanelProvider } from "../src/components/right-panel";
import { TeamChatCard } from "../src/components/team-view/TeamChatSegment";
import { teamTabTitle } from "../src/components/team-view/team-tab-title";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { createShellGateway } from "./gallery-shell-gateway";
import { answer, installGrowthHook, seedTeams, TEAMS } from "./gallery-teams-data";

const params = new URLSearchParams(window.location.search);
const surface = params.get("surface") === "chat" ? "chat" : "tab";
const which = params.get("team") ?? "six";
const width = Math.max(280, Number(params.get("width") ?? 720) || 720);
/** A phone shows the tab on its own, as the chat's Preview tab does, not beside the chat. */
const PHONE = window.innerWidth < 640;
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
document.body.classList.add("bg-background", "text-foreground");
seedTeams(which);

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = method === "panels.get" ? { state: { tabs: [], activeTabId: null, rev: 0 } } : answer(method, p);
  return own === undefined ? shellRequest(method, p) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];
installGrowthHook(gateway);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** The reply's body as AssistantMessage draws it: its prose is each text segment's own, the card is a segment beside it. */
const BODY = "pb-3 text-base text-foreground";
const PARAGRAPH = "my-1 leading-relaxed";

function Chat() {
  return (
    <div className="mx-auto w-full px-4 py-10" style={{ maxWidth: width }}>
      <div data-section="chat" className={BODY}>
        <p className={PARAGRAPH}>I have set the team up. Here it is, and it will fill in as I add the rest.</p>
        <TeamChatCard teamId={which} sessionKey="agent:main:gallery" />
        <p className={PARAGRAPH}>Two managers lead it; the workers are grouped by what they do.</p>
      </div>
    </div>
  );
}

function Tab() {
  const team = TEAMS.find((t) => t.id === which);
  const tabs = useMemo<PanelTab[]>(
    () => [{ id: "t1", kind: "team", title: teamTabTitle(team?.name ?? ""), source: { teamId: which }, openedBy: "agent", openedAt: 1 }],
    [team?.name],
  );
  const [activeTabId] = useState("t1");
  const panels = useMemo<PanelsApi>(
    () => ({
      state: { tabs, activeTabId, rev: 1 },
      loaded: true,
      activeTab: tabs[0],
      open: async () => ({ ok: true }),
      focus: () => undefined,
      close: () => undefined,
      saveView: () => undefined,
      fileSaved: () => undefined,
    }),
    [tabs, activeTabId],
  );
  return (
    <div data-section="tab" className="relative flex h-screen w-screen bg-background text-foreground" style={{ ["--shell-corner-w" as string]: "44px" }}>
      <div className={PHONE ? "hidden" : "relative flex w-[34%] min-w-0 flex-col border-r border-border bg-background"}>
        <div className="absolute left-3 top-2.5 shell-float flex items-center gap-1 px-1">
          <span className="h-[26px] w-[26px] rounded-full bg-accent" />
          <span className="h-[26px] w-[26px] rounded-full bg-accent" />
        </div>
        <div className="mt-16 space-y-3 px-4 text-sm">
          <div className="ml-auto w-3/4 rounded-2xl bg-accent px-3 py-2">Set up a research team.</div>
          <div className="w-11/12 text-muted-foreground">Done: the team is open in a tab beside the chat, and I will add to it as we go.</div>
        </div>
      </div>
      <div className="min-w-0 flex-1">
        <PanelHost panels={panels} sessionKey="agent:main:gallery" />
      </div>
      <div className="pointer-events-none absolute right-3 top-2.5">
        <span className="shell-float pointer-events-auto inline-flex w-8 items-center justify-center text-muted-foreground">
          <Bell className="h-4 w-4" />
        </span>
      </div>
    </div>
  );
}

function Gallery() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return surface === "chat" ? <Chat /> : <Tab />;
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MemoryRouter>
            <ProjectProvider>
              <RightPanelProvider artifactCount={0} hasWorkspace={false}>
                <Gallery />
              </RightPanelProvider>
            </ProjectProvider>
          </MemoryRouter>
        </TooltipProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
