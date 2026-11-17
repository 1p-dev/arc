/**
 * The teams gallery: the real Teams pages over a fake gateway, so a real browser can drive what jsdom only simulates.
 * `ui/e2e/teams-member-search.spec.ts`, `ui/e2e/teams-empty-state.spec.ts` and `ui/e2e/teams-duplicate.spec.ts`
 * among others drive it. Nothing here ships; it sits
 * outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-teams.html`.
 *
 * Query parameters:
 * - `page=teams`: the Teams list (`Teams.tsx`) at `/manage/teams`; without it, the team page (`TeamPage.tsx`, with
 *   its members, the member sheet and the agent pickers in it) at `/manage/teams/research`.
 * - `team=platform`: the team page of Platform, a manager and fifteen workers in three roles. `solo`, `six` and
 *   `fifty` are the team view's other sizes (`gallery-teams-data.ts`). Their agents join the roster only then.
 * - `team=<id>`: the team page of another team, such as `writers`, which has no members and so no manager.
 * - `theme=dark`.
 * - `project=<id>`: the project the browser had selected (`project-garden` is the shell fixtures' Garden, which has
 *   no teams, so the list shows its empty state). Without it, the Default Project.
 *
 * The gateway is the shell galleries' stand-in (`createShellGateway`, which answers the projects, the site's settings
 * and the rest), with the agents, the teams, `teams.duplicate`, `teams.member.set` and `project.link` answered from
 * `gallery-teams-data.ts`, which also lets a page watch a team grow (`window.__teamsGallery.addMember`). Under the page,
 * `[data-gallery-scope]` says which project is selected ("all" for All projects), for a test to read.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { ProjectProvider, useProject } from "../src/contexts/ProjectContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { PROJECT_SCOPE_STORAGE_KEY, SELECTED_PROJECT_STORAGE_KEY } from "../src/lib/project-scope";
import { agentsMonitor } from "../src/monitors/instances";
import Teams from "../src/pages/Teams";
import TeamPage from "../src/pages/teams/TeamPage";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";
import { answer, installGrowthHook, seedTeams } from "./gallery-teams-data";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
seedTeams(params.get("team"));
const INITIAL_ENTRY = params.get("page") === "teams" ? "/manage/teams" : `/manage/teams/${params.get("team") ?? "research"}`;
const seededProject = params.get("project");
if (seededProject) {
  try {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, seededProject);
    localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, seededProject);
  } catch {
    /* a blocked store: the Default Project */
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method, p);
  return own === undefined ? shellRequest(method, p) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];

installGrowthHook(gateway);

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Which project is selected, for a test: the id, or "all". */
function ScopeReadout() {
  const { ready, allProjects, scopeProjectId } = useProject();
  return <output data-gallery-scope hidden>{ready ? (allProjects ? "all" : scopeProjectId ?? "") : ""}</output>;
}

function Page() {
  useEffect(() => {
    agentsMonitor.start(gateway);
    return () => agentsMonitor.stop();
  }, []);
  return (
    <div className="min-h-screen bg-background text-foreground">
      <Routes>
        <Route path="/manage/teams" element={<Teams />} />
        <Route path="/manage/teams/:teamId" element={<TeamPage />} />
        <Route path="/manage/teams/:teamId/:tab" element={<TeamPage />} />
      </Routes>
      <ScopeReadout />
    </div>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <GatewayContext.Provider value={gateway}>
      <QueryClientProvider client={queryClient}>
        <SiteAssistProvider>
          <TooltipProvider>
            <MemoryRouter initialEntries={[INITIAL_ENTRY]}>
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
