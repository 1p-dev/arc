/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(),
  },
  eventHandlers: new Map<string, (payload: unknown) => void>(),
  orchestrationHandler: null as null | ((event: Record<string, unknown>) => void),
  requireWorkConfirmation: false,
  manySkills: false,
  partialFailure: false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: Record<string, unknown>) => void) => {
    state.orchestrationHandler = handler;
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  },
}));

import ProjectContextPanel from "@/pages/projects/ProjectContextPanel";
import {
  inspectContextConnections,
  previewContextConnections,
} from "@/gateway/contextConnectionsApi";

const project = {
  id: "project-a",
  name: "Client Launch",
  description: "Launch work",
  avatar: { kind: "default" as const },
  createdAt: "2026-07-16T00:00:00.000Z",
  updatedAt: "2026-07-16T00:00:00.000Z",
  counts: {
    agent: 2,
    workspace: 1,
    memory: 2,
    job: 0,
    flow: 0,
    scheduled_task: 0,
    contact_list: 0,
  },
};

function response(payload: unknown) {
  return { type: "res", id: "test", ok: true, payload };
}

function inspectPayload(
  kind: string,
  items: Array<Record<string, unknown>>,
  options: { total?: number; nextCursor?: string | null; query?: string } = {},
) {
  return response({
    project: {
      id: project.id,
      name: project.name,
      description: project.description,
    },
    kind,
    membership: "all",
    query: options.query ?? "",
    items,
    total: options.total ?? items.length,
    nextCursor: options.nextCursor ?? null,
  });
}

const writer = {
  entityType: "agent",
  id: "writer",
  name: "Writer",
  description: "Writes launch material",
  linked: true,
  membership: "direct",
  membershipMutable: true,
  sandboxed: false,
};

const systemAgent = {
  entityType: "agent",
  id: "system-observer",
  name: "System observer",
  description: "Managed by the platform",
  linked: true,
  membership: "inherited",
  membershipMutable: false,
  sandboxed: false,
};

const research = {
  entityType: "memory",
  id: "research",
  name: "Research",
  description: "Launch research",
  audience: "internal",
  owners: ["writer"],
  linked: true,
  membership: "direct",
  membershipMutable: true,
  sourceId: "fold:research",
  binding: "bound",
};

const publicNotes = {
  entityType: "memory",
  id: "public-notes",
  name: "Public notes",
  description: "Shared reference",
  audience: "public",
  owners: [],
  linked: false,
  membership: "available",
  membershipMutable: true,
  sourceId: "fold:public-notes",
  binding: "bound",
};

beforeEach(() => {
  vi.clearAllMocks();
  state.eventHandlers.clear();
  state.orchestrationHandler = null;
  state.requireWorkConfirmation = false;
  state.manySkills = false;
  state.partialFailure = false;
  state.gateway.on.mockImplementation(
    (event: string, callback: (payload: unknown) => void) => {
      state.eventHandlers.set(event, callback);
      return () => state.eventHandlers.delete(event);
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );

  state.gateway.request.mockImplementation(
    async (method: string, params: Record<string, unknown>) => {
      if (method === "context_connections.inspect") {
        if (params.kind === "agents") {
          if (params.query === "later") {
            return inspectPayload("agents", [], { query: "later" });
          }
          if (params.cursor === "agents-page-2") {
            return inspectPayload("agents", [
              {
                ...writer,
                id: "analyst",
                name: "Analyst",
                description: "Analyses launch data",
              },
            ], { total: 3 });
          }
          return inspectPayload("agents", [writer, systemAgent], {
            total: 3,
            nextCursor: "agents-page-2",
          });
        }
        if (params.kind === "memory_spaces") {
          return inspectPayload("memory_spaces", [research, publicNotes]);
        }
        if (params.kind === "workspaces") {
          return inspectPayload("workspaces", [
            {
              entityType: "workspace",
              id: "launch-files",
              name: "Launch files",
              description: "Campaign assets",
              workspaceKind: "named",
              linked: false,
              membership: "available",
              membershipMutable: true,
              sourceId: "fold:launch-files",
              binding: "bound",
            },
          ]);
        }
        return inspectPayload("sources", [
          {
            entityType: "source",
            id: "fold:external",
            name: "External reference",
            description: "Standalone Fold source",
            sourceType: "fold",
            linked: false,
            membership: "available",
            membershipMutable: true,
          },
        ]);
      }

      if (method === "context_connections.preview") {
        return response({
          project: {
            id: project.id,
            name: project.name,
            description: project.description,
          },
          agentId: params.agentId,
          agentLinkedToProject: true,
          automatic: [
            {
              sourceId: "fold:research",
              name: "Project docs",
              description: "Launch research",
              via: "memory",
              projectRelation: "direct",
              resources: [{ entityType: "memory", entityId: "research" }],
            },
          ],
          onDemand: [],
          unavailable: [
            {
              sourceId: "fold:archive",
              name: "Archive",
              description: null,
              via: "project_connection",
              projectRelation: "direct",
              resources: [],
              reason: "trimmed_by_source_limit",
              projectRelations: ["direct"],
            },
          ],
          resolver: { automatic: {}, explicit: {} },
          runtimeSourceLimit: {
            cap: 8,
            applied: true,
            searchedSourceIds: ["fold:research"],
            trimmedSourceIds: ["fold:archive"],
          },
          projectSkills: state.manySkills
            ? Array.from({ length: 12 }, (_, index) => ({
                name: `Project skill ${index + 1}`,
                library: "skills",
                visibility: "hint",
              }))
            : [
                {
                  name: "Research helper",
                  library: "skills",
                  visibility: "hint",
                },
              ],
          alwaysAvailable: [
            { provider: "fts5", label: "Full-text search" },
            { provider: "skills", label: "Skill search" },
          ],
        });
      }

      if (method === "context_connections.bulk_update") {
        if (
          state.requireWorkConfirmation &&
          params.accessPreset === "use_for_work" &&
          params.confirmPublicWrite !== true
        ) {
          return {
            type: "res",
            id: "test",
            ok: false,
            payload: {
              error: "confirmation_required",
              message: "Confirmation is required.",
              issues: [
                {
                  code: "public_write_confirmation_required",
                  message: "Public notes will become writable.",
                  entityType: "memory",
                  entityId: "public-notes",
                },
              ],
            },
          };
        }
        if (state.partialFailure) {
          return response({
            ok: false,
            projectIds: [project.id],
            results: [
              {
                type: "project_membership",
                entityType: "agent",
                entityId: "writer",
                status: "updated",
                projectIds: [project.id],
              },
              {
                type: "memory_access",
                entityType: "memory",
                entityId: "research",
                status: "failed",
                projectIds: [project.id],
                code: "owner_access_immutable",
                message: "Owner access cannot be removed.",
              },
            ],
            summary: { total: 2, updated: 1, unchanged: 0, failed: 1 },
          });
        }
        return response({
          ok: true,
          projectIds: [project.id],
          results: [
            {
              type: params.accessPreset ? "memory_access" : "project_membership",
              entityType: params.memoryIds ? "memory" : "workspace",
              entityId: "updated-item",
              status: "updated",
              projectIds: [project.id],
            },
          ],
          summary: { total: 1, updated: 1, unchanged: 0, failed: 0 },
        });
      }

      throw new Error(`Unexpected method: ${method}`);
    },
  );
});

function renderPanel() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ProjectContextPanel project={project} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    ...view,
    rerenderProject(nextProject: typeof project) {
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <ProjectContextPanel project={nextProject} />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    },
  };
}

function bulkCalls() {
  return state.gateway.request.mock.calls.filter(
    ([method]) => method === "context_connections.bulk_update",
  );
}

async function selectPrimaryPair(memoryName = "Research") {
  fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));
  fireEvent.click(await screen.findByRole("checkbox", { name: new RegExp(memoryName) }));
}

describe("Project Knowledge context connections", () => {
  it("keeps inspect and preview project summaries aligned with the RPC contract", async () => {
    const inspect = await inspectContextConnections(state.gateway as never, {
      project: project.id,
      kind: "agents",
    });
    const preview = await previewContextConnections(state.gateway as never, {
      project: project.id,
      agentId: "writer",
    });

    expect(inspect.project).toEqual({
      id: project.id,
      name: project.name,
      description: project.description,
    });
    expect(preview.project).toEqual(inspect.project);
  });

  it("applies presets and keeps access removal separate from project removal", async () => {
    renderPanel();
    await selectPrimaryPair();

    expect(screen.getByTestId("primary-connection-pickers")).toHaveClass(
      "grid-cols-1",
      "lg:grid-cols-2",
    );
    expect(
      screen.getByText(/1 agent and 1 Memory Space selected, affecting 1 relationship/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: /System observer/ }),
    ).toBeDisabled();

    const contextPreset = screen.getByRole("button", {
      name: /^Use for context/,
    });
    expect(contextPreset).toHaveClass("min-h-14");
    fireEvent.click(contextPreset);
    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]?.[1]).toMatchObject({
      project: project.id,
      agentIds: ["writer"],
      memoryIds: ["research"],
      membershipAction: "ensure",
      accessPreset: "use_for_context",
    });

    fireEvent.click(screen.getByRole("button", { name: /^Remove access/ }));
    expect(
      await screen.findByText("Remove access from every project?"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Remove access from all projects" }),
    );
    await waitFor(() => expect(bulkCalls()).toHaveLength(2));
    expect(bulkCalls()[1]?.[1]).toMatchObject({
      accessPreset: "remove_access",
    });
    expect(bulkCalls()[1]?.[1]).not.toHaveProperty("membershipAction");

    fireEvent.click(
      screen.getByRole("button", { name: "Remove selected from project" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove from project" }),
    );
    await waitFor(() => expect(bulkCalls()).toHaveLength(3));
    expect(bulkCalls()[2]?.[1]).toMatchObject({ membershipAction: "remove" });
    expect(bulkCalls()[2]?.[1]).not.toHaveProperty("accessPreset");
  });

  it("loads opaque cursor pages and preserves selections across search changes", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));

    const list = screen.getByTestId("agents-connection-list");
    expect(list).toHaveClass("overflow-y-scroll");
    expect(list).not.toHaveClass("scrollbar-none");
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 800 },
      scrollTop: { configurable: true, value: 600 },
      clientHeight: { configurable: true, value: 200 },
    });
    fireEvent.scroll(list);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Analyst/ }));

    fireEvent.change(screen.getByRole("textbox", { name: "Search agents" }), {
      target: { value: "later" },
    });
    expect(await screen.findByText("No matching items")).toBeInTheDocument();
    expect(
      screen.getByText(/2 agents and 0 Memory Spaces selected/),
    ).toBeInTheDocument();
    expect(
      state.gateway.request.mock.calls.some(
        ([method, params]) =>
          method === "context_connections.inspect" &&
          params.kind === "agents" &&
          params.cursor === "agents-page-2",
      ),
    ).toBe(true);
  });

  it("renders the server-produced preview including built-ins, skills and runtime trimming", async () => {
    renderPanel();
    await screen.findByText("Writer");
    fireEvent.click(
      screen.getByRole("button", { name: /Preview.*Writer/ }),
    );

    expect(await screen.findByText("Full-text search")).toBeInTheDocument();
    expect(screen.getByText("Skill search")).toBeInTheDocument();
    expect(screen.getByText(/Research helper.*Hint/)).toBeInTheDocument();
    expect(screen.getByText("Project docs")).toBeInTheDocument();
    expect(screen.getByText("Trimmed by source limit")).toBeInTheDocument();
    expect(screen.getByText("Runtime source limit: 8")).toBeInTheDocument();
  });

  it("caps large project-skill previews and links to the Skills section", async () => {
    state.manySkills = true;
    renderPanel();
    await screen.findByText("Writer");
    fireEvent.click(
      screen.getByRole("button", { name: /Preview.*Writer/ }),
    );

    expect(await screen.findByText(/Project skill 8.*Hint/)).toBeInTheDocument();
    expect(screen.queryByText(/Project skill 9.*Hint/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "+4 more in Skills" }),
    ).toHaveAttribute("href", "/project/manage/skills");
  });

  it("loads secondary Workspace controls only after progressive disclosure", async () => {
    renderPanel();
    await screen.findByText("Writer");
    expect(
      state.gateway.request.mock.calls.some(
        ([method, params]) =>
          method === "context_connections.inspect" && params.kind === "workspaces",
      ),
    ).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /^Workspaces/ }));
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Launch files/ }),
    );
    const addButtons = screen.getAllByRole("button", {
      name: "Add selected to project",
    });
    fireEvent.click(addButtons.at(-1)!);

    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]?.[1]).toMatchObject({
      project: project.id,
      workspaceIds: ["launch-files"],
      membershipAction: "ensure",
    });
    expect(
      state.gateway.request.mock.calls.some(
        ([method, params]) =>
          method === "context_connections.inspect" && params.kind === "sources",
      ),
    ).toBe(false);
  });

  it("confirms server-identified public writes and resends the identical operation", async () => {
    state.requireWorkConfirmation = true;
    renderPanel();
    await selectPrimaryPair("Public notes");

    fireEvent.click(screen.getByRole("button", { name: /^Use for work/ }));
    expect(await screen.findByText("Public notes will become writable.")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm access change" }),
    );

    await waitFor(() => expect(bulkCalls()).toHaveLength(2));
    expect(bulkCalls()[1]?.[1]).toEqual({
      ...bulkCalls()[0]?.[1],
      confirmPublicWrite: true,
    });
  });

  it("shows authoritative partial failures without hiding successful updates", async () => {
    state.partialFailure = true;
    renderPanel();
    await selectPrimaryPair();
    fireEvent.click(
      screen.getByRole("button", { name: /^Use for context/ }),
    );

    expect(await screen.findByText("1 updated, 0 unchanged, 1 failed")).toBeInTheDocument();
    expect(screen.getByText("Owner access cannot be removed.")).toBeInTheDocument();
  });

  it.each([
    ["context_connections.updated", "context_connections", "all", { projectIds: [project.id] }],
    ["projects.updated", "projects", project.id, undefined],
    ["memory_systems.updated", "memory_systems", "research", undefined],
    ["agents.updated", "agents", "all", undefined],
    ["workspace.updated", "workspace", "workspace-1", undefined],
    ["workspace.deleted", "workspace", "workspace-1", undefined],
    ["skills.updated", "skills", "all", undefined],
  ])("refreshes project queries after %s", async (type, entityType, entityId, payload) => {
    renderPanel();
    await screen.findByText("Writer");
    const before = state.gateway.request.mock.calls.filter(
      ([method]) => method === "context_connections.inspect",
    ).length;

    state.orchestrationHandler?.({
      seq: 1,
      type,
      scopeKey: entityType,
      entityType,
      entityId,
      createdAt: "2026-07-16T00:00:00.000Z",
      payload,
    });

    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(
          ([method]) => method === "context_connections.inspect",
        ).length,
      ).toBeGreaterThan(before),
    );
  });

  it("ignores project updates scoped to another project", async () => {
    renderPanel();
    await screen.findByText("Writer");
    const before = state.gateway.request.mock.calls.filter(
      ([method]) => method === "context_connections.inspect",
    ).length;

    state.orchestrationHandler?.({
      seq: 1,
      type: "projects.updated",
      scopeKey: "projects",
      entityType: "projects",
      entityId: "project-b",
      createdAt: "2026-07-16T00:00:00.000Z",
    });
    await Promise.resolve();

    expect(
      state.gateway.request.mock.calls.filter(
        ([method]) => method === "context_connections.inspect",
      ),
    ).toHaveLength(before);
  });

  it("refreshes from the direct project-membership event", async () => {
    renderPanel();
    await screen.findByText("Writer");
    const before = state.gateway.request.mock.calls.filter(
      ([method]) => method === "context_connections.inspect",
    ).length;

    const projectEvent = state.eventHandlers.get("projects.updated");
    projectEvent?.({
      action: "unlink",
      projectId: "project-b",
      entityType: "memory",
      entityId: "research",
    });
    await Promise.resolve();
    expect(
      state.gateway.request.mock.calls.filter(
        ([method]) => method === "context_connections.inspect",
      ),
    ).toHaveLength(before);

    projectEvent?.({
      action: "unlink",
      projectId: project.id,
      entityType: "memory",
      entityId: "research",
    });

    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(
          ([method]) => method === "context_connections.inspect",
        ).length,
      ).toBeGreaterThan(before),
    );
  });

  it("clears action state during render when the global project changes", async () => {
    const view = renderPanel();
    await selectPrimaryPair();
    fireEvent.click(
      screen.getByRole("button", { name: /Preview.*Writer/ }),
    );
    await screen.findByText("Project docs");
    fireEvent.click(screen.getByRole("button", { name: /^Remove access/ }));
    await screen.findByText("Remove access from every project?");

    view.rerenderProject({
      ...project,
      id: "project-b",
      name: "Second Project",
    });

    expect(screen.getByText(/Connect agents to Memory Spaces for Second Project/)).toBeInTheDocument();
    expect(screen.queryByText("Remove access from every project?")).not.toBeInTheDocument();
    expect(screen.getByText(/0 agents and 0 Memory Spaces selected/)).toBeInTheDocument();
    expect(screen.getByText("Choose an agent to preview")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Use for context/ })).toBeDisabled();
  });
});
