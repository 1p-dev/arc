/**
 * The project lists gallery: the real Agents, Memories, Jobs and Workspaces pages over a fake gateway, so a real
 * browser can drive their empty states and Add existing (`ui/e2e/project-empty-states.spec.ts`). Nothing here ships;
 * it sits outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-project-lists.html`.
 *
 * Query parameters:
 * - `page=agents|memories|jobs|workspaces`: which page, at its own route (default `agents`).
 * - `project=<id>`: the project the browser had selected. `project-garden` is the shell fixtures' Garden, where
 *   nothing is yet, so each page shows its empty state; without it, the Default Project, where everything is.
 *
 * The gateway is the shell galleries' stand-in (`createShellGateway`: the projects, the site's settings and the
 * rest), with each kind and the project links answered here from one table: an agent (Scout), a shared Memory
 * Space (Recipes), a Workspace (Handbook) and a job (Quarterly report) in the Default Project, and an agent's own
 * Memory Space and Workspace (Scout's) that follow Scout. `project.link` and `context_connections.bulk_update` write
 * the table and send `projects.updated`, as the runtime does, so the pages read again. Under the page,
 * `[data-gallery-scope]` says which project is selected ("all" for All projects), for a test to read.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useEffect, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "../src/index.css";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { HeaderSearchProvider } from "../src/contexts/HeaderSearchContext";
import { OperatorIdentityProvider } from "../src/contexts/OperatorIdentityContext";
import { ProjectProvider, useProject } from "../src/contexts/ProjectContext";
import { SessionProvider } from "../src/contexts/SessionContext";
import { SiteSettingsProvider } from "../src/contexts/SiteSettingsContext";
import { TrashActionProvider } from "../src/contexts/TrashActionContext";
import type { GatewayClient } from "../src/gateway/client";
import { GatewayContext } from "../src/gateway/store";
import type { ResponseFrame } from "../src/gateway/types";
import { PROJECT_SCOPE_STORAGE_KEY, SELECTED_PROJECT_STORAGE_KEY } from "../src/lib/project-scope";
import { agentsMonitor } from "../src/monitors/instances";
import { DEFAULT_PROJECT_ID } from "../src/monitors/projects";
import Agents from "../src/pages/Agents";
import JobSelector from "../src/pages/JobSelector";
import Memories from "../src/pages/Memories";
import WorkspaceSelector from "../src/pages/WorkspaceSelector";
import { SiteAssistProvider } from "../src/site-assist/SiteAssistContext";
import { createShellGateway } from "./gallery-shell-gateway";

const PAGES: Record<string, { route: string; element: ComponentType }> = {
  agents: { route: "/agents", element: Agents },
  memories: { route: "/manage/memories", element: Memories },
  jobs: { route: "/jobs", element: JobSelector },
  workspaces: { route: "/workspaces", element: WorkspaceSelector },
};

const params = new URLSearchParams(window.location.search);
const PAGE = PAGES[params.get("page") ?? "agents"] ?? PAGES.agents;
const seededProject = params.get("project");
if (seededProject) {
  try {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, seededProject);
    localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, seededProject);
  } catch {
    /* a blocked store: the Default Project */
  }
}

const NOW = "2026-11-12T09:00:00.000Z";

const AGENTS = [
  { id: "main", name: "Mai", model: "claude-opus-4-1" },
  { id: "scout", name: "Scout", model: "claude-sonnet-4-5" },
];

function memorySystem(slug: string, title: string, extra: Record<string, unknown>) {
  return {
    slug,
    workspace_path: `/workspaces/${slug}`,
    system_root: `/workspaces/${slug}/memory`,
    audience: "internal",
    purpose: `What ${title} remembers`,
    title,
    summary: null,
    categories: [],
    access_json: { owners: [], readers: [], writers: [] },
    fold_project: null,
    fold_project_id: null,
    fold_endpoint_url: null,
    fold_token_var: null,
    is_legacy_engram: false,
    created_at: NOW,
    updated_at: NOW,
    last_indexed: null,
    threshold_files: 10,
    threshold_minutes: 60,
    sleep_enabled: false,
    space_kind: "shared",
    owner_agent_id: null,
    global_access: null,
    ...extra,
  };
}

const MEMORY_SYSTEMS = [
  memorySystem("recipes", "Recipes", {}),
  memorySystem("scout-notes", "Scout's notes", { space_kind: "agent", owner_agent_id: "scout" }),
];

function workspace(id: string, name: string, extra: Record<string, unknown>) {
  return { id, slug: id, name, localPath: `/workspaces/${id}`, isDefault: false, isManual: true, kind: "workspace", createdAt: NOW, updatedAt: NOW, ...extra };
}

const WORKSPACES = [
  workspace("handbook", "Handbook", {}),
  workspace("scout-ws", "Scout's workspace", { kind: "agent", agentId: "scout", isManual: false }),
];

const JOBS = [
  {
    id: "job-report",
    slug: "quarterly-report",
    title: "Quarterly report",
    shortDescription: "The numbers for the quarter",
    status: "active",
    createdAt: NOW,
    updatedAt: NOW,
    workspaces: [],
    team: { coordinator: { agentId: "main", role: "coordinator", mode: "normal" }, members: [], config: { planApproval: false } },
    runs: [],
    counts: { tasks: 0, tasksDone: 0, tasksFailed: 0, runs: 0, runsActive: 0, runsDone: 0, runsFailed: 0 },
  },
];

type Kind = "agent" | "memory" | "workspace" | "job";

/** The project links: each kind's members of each project. Everything starts in the Default Project. */
const LINKS: Record<Kind, Map<string, Set<string>>> = {
  agent: new Map([[DEFAULT_PROJECT_ID, new Set(["main", "scout"])]]),
  memory: new Map([[DEFAULT_PROJECT_ID, new Set(["recipes"])]]),
  workspace: new Map([[DEFAULT_PROJECT_ID, new Set(["handbook"])]]),
  job: new Map([[DEFAULT_PROJECT_ID, new Set(["job-report"])]]),
};

const membersOf = (kind: Kind, projectId: string) => [...(LINKS[kind].get(projectId) ?? [])];
const linkedAnywhere = (kind: Kind) => [...new Set([...LINKS[kind].values()].flatMap((ids) => [...ids]))];

function link(kind: Kind, projectId: string, ids: string[]) {
  for (const id of ids) {
    // A job is in one project: linking it moves it.
    if (kind === "job") for (const members of LINKS.job.values()) members.delete(id);
    const members = LINKS[kind].get(projectId) ?? new Set<string>();
    members.add(id);
    LINKS[kind].set(projectId, members);
  }
  window.setTimeout(() => emit("projects.updated", { action: "link", entityType: kind, projectIds: [projectId] }), 0);
}

const jobsIn = (projectId: unknown) =>
  typeof projectId === "string" ? JOBS.filter((job) => membersOf("job", projectId).includes(job.id)) : JOBS;

const counts = (n: number) => ({ active: n, all: n, working: 0, needs_input: 0, paused: 0, completed: 0, failed: 0, cancelled: 0, archived: 0 });

/** What this gallery answers itself; undefined leaves the read to the shell's stand-in. */
function answer(method: string, p: Record<string, unknown>): unknown {
  switch (method) {
    case "agents.list":
      return { agents: AGENTS, defaultId: "main" };
    case "project.members.list": {
      const kind = p.entityType as Kind;
      if (!(kind in LINKS)) return { entityIds: [], linkedEntityIds: [] };
      return { entityIds: membersOf(kind, String(p.projectId)), linkedEntityIds: linkedAnywhere(kind) };
    }
    case "project.link":
      link(p.entityType as Kind, String(p.projectId), [String(p.entityId)]);
      return { ok: true };
    case "context_connections.bulk_update": {
      const [kind, ids] = p.agentIds ? ["agent", p.agentIds] : p.memoryIds ? ["memory", p.memoryIds] : ["workspace", p.workspaceIds];
      const list = (ids as string[]) ?? [];
      link(kind as Kind, String(p.project), list);
      return {
        ok: true,
        projectIds: [p.project],
        results: list.map((id) => ({ type: "project_membership", entityType: kind, entityId: id, status: "updated", projectIds: [p.project] })),
        summary: { total: list.length, updated: list.length, unchanged: 0, failed: 0 },
      };
    }
    case "memory_systems.list":
      return { systems: MEMORY_SYSTEMS, running_slugs: [] };
    case "workspace.list":
      return WORKSPACES;
    case "workspace.get":
      return { workspace: WORKSPACES.find((ws) => ws.id === p.id), mounts: [] };
    case "workspace.remotes.list":
    case "workspace.providers.list":
      return [];
    case "fold.status":
      return { configured: false };
    case "job.list": {
      const jobs = jobsIn(p.projectId);
      return { jobs, total: jobs.length, offset: 0, limit: Number(p.limit ?? 20), ...(p.view ? { counts: counts(jobs.length) } : {}) };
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

// The runtime's events, sent from here: what the shell's stand-in subscribes is kept, and `emit` reaches it.
const handlers = new Map<string, Set<(payload: unknown) => void>>();
const shellOn = gateway.on.bind(gateway) as GatewayClient["on"];
gateway.on = ((event: string, handler: (payload: unknown) => void) => {
  const set = handlers.get(event) ?? new Set();
  set.add(handler);
  handlers.set(event, set);
  const off = shellOn(event, handler);
  return () => {
    set.delete(handler);
    off();
  };
}) as GatewayClient["on"];
function emit(event: string, payload: unknown) {
  for (const handler of handlers.get(event) ?? []) handler(payload);
}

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
  const Element = PAGE.element;
  return (
    <div className="min-h-screen bg-background text-foreground">
      <Routes>
        <Route path={PAGE.route} element={<Element />} />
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
            <MemoryRouter initialEntries={[PAGE.route]}>
              <SiteSettingsProvider>
                <OperatorIdentityProvider>
                  <ProjectProvider>
                    <SessionProvider>
                      <TrashActionProvider>
                        <HeaderSearchProvider>
                          <Page />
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
  </StrictMode>,
);
