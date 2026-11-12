/**
 * The teams gallery: the real team page (`TeamPage.tsx`, with its members, the member sheet and the agent pickers in
 * it) at `/manage/teams/research`, over a fake gateway, so a real browser can drive what jsdom only simulates.
 * `ui/e2e/teams-member-search.spec.ts` drives it. Nothing here ships; it sits outside the app's entry graph and is
 * served by `vite` from `ui/` at `/dev-cards/gallery-teams.html`.
 *
 * The gateway is the shell galleries' stand-in (`createShellGateway`, which answers the projects, the site's settings
 * and the rest), with the agents and the team answered here. One team, Research, in the Default Project, led by Lead.
 * The agents that may join are named on their contact cards, as a live instance's are, so a name need not hold the id:
 * `general` is called Atlas. Each has a model, which is the line its picker row shows under the name.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import TeamPage from "../src/pages/teams/TeamPage";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const TEAM_ID = "research";

const AGENTS = [
  { id: "lead", name: "Lead", model: "claude-opus-4-1" },
  { id: "general", name: "Atlas", model: "claude-sonnet-4-5" },
  { id: "counsel", name: "General Counsel", model: "gpt-5" },
  { id: "scout", name: "Scout", model: "gpt-5-mini" },
];

const TEAM = {
  id: TEAM_ID,
  name: "Research",
  summary: "Finds things out",
  description: "",
  createdAt: "2026-11-12T09:00:00.000Z",
  updatedAt: "2026-11-12T09:00:00.000Z",
  members: [
    { agentId: "lead", role: "manager", title: "Lead", summary: "", description: "", reportsTo: null, position: 0, inProject: true },
  ],
  projectIds: [DEFAULT_PROJECT_ID],
};

/** What this gallery answers itself; undefined leaves the read to the shell's stand-in. */
function answer(method: string): unknown {
  switch (method) {
    case "agents.list":
      return { agents: AGENTS, defaultId: "lead" };
    case "project.members.list":
      return { entityIds: AGENTS.map((a) => a.id), linkedEntityIds: AGENTS.map((a) => a.id) };
    case "teams.get":
      return { team: TEAM };
    case "teams.list":
      return { teams: [TEAM] };
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, params: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method);
  return own === undefined ? shellRequest(method, params) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Page() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <Routes>
        <Route path="/manage/teams/:teamId" element={<TeamPage />} />
        <Route path="/manage/teams/:teamId/:tab" element={<TeamPage />} />
      </Routes>
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[`/manage/teams/${TEAM_ID}`]}>
              <ProjectProvider>
                <Page />
              </ProjectProvider>
            </MemoryRouter>
          </TooltipProvider>
        </SiteAssistProvider>
      </QueryClientProvider>
    </GatewayContext.Provider>
  </StrictMode>,
);
