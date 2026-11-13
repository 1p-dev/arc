/**
 * The teams gallery: the real Teams pages over a fake gateway, so a real browser can drive what jsdom only simulates.
 * `ui/e2e/teams-member-search.spec.ts`, `ui/e2e/teams-empty-state.spec.ts` and `ui/e2e/teams-duplicate.spec.ts`
 * among others drive it. Nothing here ships; it sits
 * outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-teams.html`.
 *
 * Query parameters:
 * - `page=teams`: the Teams list (`Teams.tsx`) at `/manage/teams`; without it, the team page (`TeamPage.tsx`, with
 *   its members, the member sheet and the agent pickers in it) at `/manage/teams/research`.
 * - `team=platform`: the team page of Platform, sixteen members six levels deep under Morgan, its manager: a chart
 *   wider and taller than its panel, which `ui/e2e/team-chart-pan.spec.ts` pans. Its agents join the roster only then.
 * - `team=<id>`: the team page of another team, such as `writers`, which has no members and so no manager.
 * - `project=<id>`: the project the browser had selected (`project-garden` is the shell fixtures' Garden, which has
 *   no teams, so the list shows its empty state). Without it, the Default Project.
 *
 * The gateway is the shell galleries' stand-in (`createShellGateway`, which answers the projects, the site's settings
 * and the rest), with the agents, the teams, `teams.duplicate`, `teams.member.set` and `project.link` answered here.
 * Two teams, Research (led by Lead, with a description in markdown: the notes agents read) and Writers, both in the
 * Default Project; `teams.duplicate` copies a team with copies of its members and refuses a name a team in its
 * projects has, as the runtime does, `teams.member.set` changes a member of one team, and `project.link` puts a team
 * in another project, and the reads follow. The
 * agents that may join are named on their contact cards, as a live instance's are, so a name need not hold the id:
 * `general` is called Atlas. Each has a model, which is the line its picker row shows under the name. Under the page,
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
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import Teams from "../src/pages/Teams";
import TeamPage from "../src/pages/teams/TeamPage";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const params = new URLSearchParams(window.location.search);
const PLATFORM = params.get("team") === "platform";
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

const AGENTS = [
  { id: "lead", name: "Lead", model: "claude-opus-4-1" },
  { id: "general", name: "Atlas", model: "claude-sonnet-4-5" },
  { id: "counsel", name: "General Counsel", model: "gpt-5" },
  { id: "scout", name: "Scout", model: "gpt-5-mini" },
];

function team(
  id: string,
  name: string,
  summary: string,
  members: Array<{ agentId: string; role: string; title: string; reportsTo?: string }>,
  description = "",
) {
  return {
    id,
    name,
    summary,
    description,
    createdAt: "2026-11-12T09:00:00.000Z",
    updatedAt: "2026-11-12T09:00:00.000Z",
    members: members.map((m, position) => ({ ...m, summary: "", description: "", reportsTo: m.reportsTo ?? null, position })),
    projectIds: [DEFAULT_PROJECT_ID],
  };
}

const TEAMS = [
  team(
    "research",
    "Research",
    "Finds things out",
    [{ agentId: "lead", role: "manager", title: "Lead" }],
    "## The work it takes on\n\n- Briefs that need sources found and read\n- **Fact checks** before anything is published\n\nLead places each brief; ask Lead first.",
  ),
  team("writers", "Writers", "Drafts and edits", []),
];

if (PLATFORM) {
  // [id, name, role, reports to]: Morgan over three leads, three under each, and a chain of three under Bramble.
  const people: Array<[string, string, string, string?]> = [
    ["morgan", "Morgan", "manager"],
    ["avery", "Avery", "manager", "morgan"],
    ["blake", "Blake", "manager", "morgan"],
    ["casey", "Casey", "manager", "morgan"],
    ["ash", "Ash", "worker", "avery"],
    ["alder", "Alder", "worker", "avery"],
    ["aspen", "Aspen", "worker", "avery"],
    ["birch", "Birch", "worker", "blake"],
    ["bramble", "Bramble", "specialist", "blake"],
    ["briar", "Briar", "worker", "blake"],
    ["cedar", "Cedar", "worker", "casey"],
    ["cypress", "Cypress", "worker", "casey"],
    ["clover", "Clover", "worker", "casey"],
    ["sage", "Sage", "specialist", "bramble"],
    ["rowan", "Rowan", "worker", "sage"],
    ["wren", "Wren", "worker", "rowan"],
  ];
  AGENTS.push(...people.map(([id, name]) => ({ id, name, model: "claude-sonnet-4-5" })));
  TEAMS.push(
    team("platform", "Platform", "Runs the platform", people.map(([agentId, name, role, reportsTo]) => ({ agentId, role, title: name, reportsTo }))),
  );
}

/** A team as a read naming `projectId` answers it: each member says whether its agent is in that project. */
function scoped(row: (typeof TEAMS)[number], projectId: unknown) {
  return typeof projectId === "string" ? { ...row, members: row.members.map((m) => ({ ...m, inProject: true })) } : row;
}

/** What this gallery answers itself; undefined leaves the read to the shell's stand-in. */
function answer(method: string, p: Record<string, unknown>): unknown {
  switch (method) {
    case "agents.list":
      return { agents: AGENTS, defaultId: "lead" };
    case "project.members.list":
      return { entityIds: AGENTS.map((a) => a.id), linkedEntityIds: AGENTS.map((a) => a.id) };
    case "teams.get": {
      const row = TEAMS.find((t) => t.id === p.id);
      return row ? { team: scoped(row, p.projectId) } : { ok: false, code: "team_not_found", message: `There is no team ${String(p.id)}.` };
    }
    case "teams.list":
      return {
        teams: TEAMS.filter((t) => typeof p.projectId !== "string" || t.projectIds.includes(p.projectId)).map((t) => scoped(t, p.projectId)),
      };
    case "teams.duplicate": {
      const source = TEAMS.find((t) => t.id === p.teamId);
      if (!source) return { ok: false, code: "team_not_found", message: `There is no team ${String(p.teamId)}.` };
      const made = TEAMS.find((t) => t.id === p.id);
      if (made) return { team: made };
      const name = String(p.name ?? "").trim();
      const folded = (text: string) => text.trim().toLowerCase();
      const rival = TEAMS.find((t) => folded(t.name) === folded(name) && t.projectIds.some((id) => source.projectIds.includes(id)));
      if (rival) {
        return { ok: false, code: "team_name_taken", field: "name", message: `Default Project already has a team named ${rival.name}. Give the copy another name.` };
      }
      const copy = {
        ...source,
        id: typeof p.id === "string" ? p.id : `copy-${TEAMS.length}`,
        name,
        members: source.members.map((m) => ({ ...m })),
        projectIds: [...source.projectIds],
      };
      TEAMS.push(copy);
      return { team: copy };
    }
    case "teams.member.set": {
      const row = TEAMS.find((t) => t.id === p.teamId);
      if (!row) return { ok: false, code: "team_not_found", message: `There is no team ${String(p.teamId)}.` };
      const { teamId: _teamId, ...fields } = p;
      const known = row.members.some((m) => m.agentId === fields.agentId);
      row.members = known
        ? row.members.map((m) => (m.agentId === fields.agentId ? { ...m, ...fields } : m))
        : [...row.members, { agentId: String(fields.agentId), role: "worker", title: "", summary: "", description: "", reportsTo: null, position: row.members.length, ...fields }];
      return { team: row };
    }
    case "project.link": {
      const row = p.entityType === "team" ? TEAMS.find((t) => t.id === p.entityId) : undefined;
      if (row && typeof p.projectId === "string" && !row.projectIds.includes(p.projectId)) row.projectIds.push(p.projectId);
      return { ok: true };
    }
    default:
      return undefined;
  }
}

const gateway = createShellGateway({ chats: false });
const shellRequest = gateway.request.bind(gateway) as GatewayClient["request"];
gateway.request = (async (method: string, p: Record<string, unknown> = {}): Promise<ResponseFrame> => {
  const own = answer(method, p);
  return own === undefined ? shellRequest(method, p) : { type: "res", id: method, ok: true, payload: own };
}) as GatewayClient["request"];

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
