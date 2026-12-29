/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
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
  requireSandboxConfirmation: false,
  manySkills: false,
  partialFailure: false,
  intersectionCallback: null as IntersectionObserverCallback | null,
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
  defaultWorkspaceId: null,
  parentId: null,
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
    team: 0,
  },
};

function response(payload: unknown) {
  return { type: "res", id: "test", ok: true, payload };
}

function inspectPayload(
  kind: string,
  items: Array<Record<string, unknown>>,
  options: {
    total?: number;
    totals?: { linked: number; all: number };
    nextCursor?: string | null;
    query?: string;
  } = {},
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
    // The runtime counts the whole kind, not the page: unless a test says
    // otherwise, the rows given are all there is.
    totals: options.totals ?? { linked: items.filter((item) => item.linked === true).length, all: items.length },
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
  linkPolicy: "manage",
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

const globalHandbook = {
  entityType: "memory",
  id: "global-handbook",
  name: "Global handbook",
  description: "Available to every agent",
  audience: "internal",
  owners: [],
  linked: true,
  membership: "inherited",
  membershipMutable: false,
  sourceId: "fold:global-handbook",
  binding: "bound",
  linkPolicy: "use",
  global: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  state.eventHandlers.clear();
  state.orchestrationHandler = null;
  state.requireSandboxConfirmation = false;
  state.manySkills = false;
  state.partialFailure = false;
  state.intersectionCallback = null;
  state.gateway.on.mockImplementation(
    (event: string, callback: (payload: unknown) => void) => {
      state.eventHandlers.set(event, callback);
      return () => state.eventHandlers.delete(event);
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        state.intersectionCallback = callback;
      }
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
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });

  state.gateway.request.mockImplementation(
    async (method: string, params: Record<string, unknown>) => {
      if (method === "context_connections.inspect") {
        if (params.kind === "agents") {
          if (params.query === "later") {
            return inspectPayload("agents", [], { query: "later", totals: { linked: 3, all: 3 } });
          }
          if (params.cursor === "agents-page-2") {
            return inspectPayload("agents", [
              {
                ...writer,
                id: "analyst",
                name: "Analyst",
                description: "Analyses launch data",
              },
            ], { total: 3, totals: { linked: 3, all: 3 } });
          }
          return inspectPayload("agents", [writer, systemAgent], {
            total: 3,
            totals: { linked: 3, all: 3 },
            nextCursor: "agents-page-2",
          });
        }
        if (params.kind === "memory_spaces") {
          return inspectPayload("memory_spaces", [
            research,
            publicNotes,
            globalHandbook,
          ]);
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
            {
              entityType: "workspace",
              id: "global-reference",
              name: "Global reference",
              description: "Available across projects",
              workspaceKind: "named",
              linked: true,
              membership: "inherited",
              membershipMutable: false,
              linkPolicy: "use",
              global: true,
              sourceId: "fold:global-reference",
              binding: "bound",
            },
            {
              entityType: "workspace",
              id: "unbound-notes",
              name: "Unbound notes",
              description: "Not connected to Fold",
              workspaceKind: "named",
              linked: false,
              membership: "available",
              membershipMutable: true,
              binding: "not_attached",
            },
            {
              entityType: "workspace",
              id: "unavailable-fold",
              name: "Unavailable Fold archive",
              description: "Fold is attached but its source is unavailable",
              workspaceKind: "named",
              linked: true,
              membership: "direct",
              membershipMutable: true,
              linkPolicy: "use",
              sourceId: null,
              binding: "source_unavailable",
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
          state.requireSandboxConfirmation &&
          params.membershipAction === "ensure" &&
          params.confirmSandboxTargets !== true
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
                  code: "sandbox_target_confirmation_required",
                  message: "Confirm connecting the sandboxed Writer agent.",
                  entityType: "agent",
                  entityId: "writer",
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
              type: "project_membership",
              entityType: params.memoryIds ? "memory" : "workspace",
              entityId: "updated-item",
              status: "updated",
              projectIds: [project.id],
            },
          ],
          summary: { total: 1, updated: 1, unchanged: 0, failed: 0 },
        });
      }

      if (method === "fold_sources.list") {
        return response({
          project: { id: project.id, name: project.name },
          items: [],
          total: 0,
          nextCursor: null,
        });
      }

      throw new Error(`Unexpected method: ${method}`);
    },
  );
});

function PanelHarness({
  currentProject,
  initialSection = "agents",
}: {
  currentProject: typeof project;
  initialSection?:
    | "agents"
    | "memory-spaces"
    | "workspaces"
    | "fold-sources";
}) {
  const [section, setSection] = useState(initialSection);
  return (
    <ProjectContextPanel
      project={currentProject}
      section={section}
      onSectionChange={setSection}
    />
  );
}

function renderPanel(
  initialSection:
    | "agents"
    | "memory-spaces"
    | "workspaces"
    | "fold-sources" = "agents",
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <PanelHarness
          currentProject={project}
          initialSection={initialSection}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    ...view,
    rerenderProject(nextProject: typeof project) {
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <PanelHarness
              currentProject={nextProject}
              initialSection={initialSection}
            />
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

  it("updates only the current project and does not expose global access controls", async () => {
    const view = renderPanel();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));
    expect(
      screen.getByRole("checkbox", { name: /System observer/ }),
    ).toBeDisabled();
    expect(screen.queryByRole("tablist", { name: "Project knowledge sections" })).not.toBeInTheDocument();
    // The section sits inside the page's gutters: no negative margin out to the edge.
    expect(screen.getByTestId("project-knowledge-panel")).not.toHaveClass("-mr-6");

    const toolbar = screen.getByTestId("project-list-toolbar");
    expect(toolbar).not.toHaveClass("sticky");
    expect(screen.queryByTestId("project-knowledge-toolbar")).not.toBeInTheDocument();
    expect(
      within(toolbar).getByRole("searchbox", { name: "Search agents" }),
    ).toBeInTheDocument();
    // The bulk controls are the first row of the list's own card, not part of the search row.
    const controls = screen.getByTestId("project-selection-controls");
    expect(toolbar).not.toContainElement(controls);
    expect(controls.nextElementSibling).toBe(screen.getByTestId("agents-connection-list"));
    expect(
      within(controls).getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Select loaded", "Clear selected", "Add selected", "Remove selected"]);
    expect(within(controls).getByText("1 selected")).toBeInTheDocument();
    expect(
      within(controls).getByRole("button", { name: "Select loaded" }),
    ).toHaveClass("sm:h-8");
    expect(
      within(controls).getByRole("button", { name: "Add selected" }),
    ).toHaveClass("sm:h-8");
    expect(
      screen.queryByText(/Select one or more agents to update this project/),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Remove access/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]?.[1]).toMatchObject({
      project: project.id,
      agentIds: ["writer"],
      membershipAction: "ensure",
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove from project" }),
    );
    await waitFor(() => expect(bulkCalls()).toHaveLength(2));
    expect(bulkCalls()[1]?.[1]).toMatchObject({ membershipAction: "remove" });

    view.unmount();
    renderPanel("memory-spaces");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Memory Spaces",
      "Workspaces",
      "Fold Sources",
    ]);
    expect(
      screen.getByRole("tablist", { name: "Project knowledge sections" }),
    ).not.toHaveClass("pr-6");
    expect(
      await screen.findByRole("combobox", {
        name: "How agents use Research",
      }),
    ).toHaveTextContent("Use and update");
    expect(
      screen.getByRole("combobox", { name: "How agents use Research" }),
    ).toHaveClass("h-11", "sm:h-8", "sm:w-40");
    expect(
      screen.getByRole("checkbox", { name: /Global handbook/ }),
    ).toBeDisabled();
    expect(screen.getByText("Inherited")).toBeInTheDocument();
    expect(screen.getByText("Global")).toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Public notes/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
    expect(
      await screen.findByText("How should agents in this project use it?"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("radio", { name: /Use as knowledge/ }),
    ).toBeChecked();
    // Only the chosen row has an edge; the other keeps a clear one of the same width, so nothing moves.
    const rowOf = (name: RegExp) => screen.getByRole("radio", { name }).closest("label");
    expect(rowOf(/Use as knowledge/)).toHaveClass("border", "border-primary");
    expect(rowOf(/Use and update/)).toHaveClass("border", "border-transparent");
    fireEvent.click(screen.getByRole("button", { name: "Add to project" }));
    await waitFor(() => expect(bulkCalls()).toHaveLength(3));
    expect(bulkCalls()[2]?.[1]).toMatchObject({
      project: project.id,
      memoryIds: ["public-notes"],
      membershipAction: "ensure",
      linkPolicy: "use",
    });
  });

  it("loads opaque cursor pages and preserves selections across search changes", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));

    // Two of the three rows are loaded; the count is the server's, not the rows'.
    const header = screen.getByTestId("project-section-header");
    expect(header).toHaveTextContent("3 of 3 in project");
    const list = screen.getByTestId("agents-connection-list");
    expect(list).not.toHaveClass("overflow-y-scroll");
    act(() => {
      state.intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: /Analyst/ }));

    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), {
      target: { value: "later" },
    });
    expect(await screen.findByText("No matching items")).toBeInTheDocument();
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    // Nothing matches the search, and the project still has all three.
    expect(header).toHaveTextContent("3 of 3 in project");
    expect(
      state.gateway.request.mock.calls.some(
        ([method, params]) =>
          method === "context_connections.inspect" &&
          params.kind === "agents" &&
          params.cursor === "agents-page-2",
      ),
    ).toBe(true);
  });

  it("Global rows keep their Inherited badge", async () => {
    // "Inherited" is Global's word (private-repo/1p/plans/projects/sections/07-project-parents.md, U2):
    // a row from a parent project says "From <Project>" instead, and a
    // project outside the tree shows its rows exactly as before.
    renderPanel("memory-spaces");

    const globalRow = (await screen.findByRole("checkbox", { name: /Global handbook/ }))
      .closest("label") as HTMLElement;
    expect(within(globalRow).getByText("Inherited")).toBeInTheDocument();
    expect(within(globalRow).getByText("Global")).toBeInTheDocument();
    expect(screen.queryByTestId("from-project-chip")).not.toBeInTheDocument();
    expect(screen.queryByText("Not passed on")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^More for/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("removed-inherited-line")).not.toBeInTheDocument();
  });

  it("changes the stored use policy for an existing Memory Space", async () => {
    renderPanel("memory-spaces");

    const policy = await screen.findByRole("combobox", {
      name: "How agents use Research",
    });
    fireEvent.click(policy);
    fireEvent.click(
      await screen.findByRole("option", { name: "Use as knowledge" }),
    );

    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]?.[1]).toMatchObject({
      project: project.id,
      memoryIds: ["research"],
      membershipAction: "ensure",
      linkPolicy: "use",
    });
  });

  it("loads Workspace controls only on their own tab", async () => {
    renderPanel("workspaces");
    expect(
      await screen.findByRole("checkbox", { name: /Global reference/ }),
    ).toBeDisabled();
    expect(screen.getByText("Global")).toBeInTheDocument();
    const connectedRow = screen.getByText("Launch files").closest("label");
    expect(connectedRow).not.toBeNull();
    const connectedBadge = within(connectedRow as HTMLLabelElement).getByText(
      "Fold connected",
    );
    expect(connectedBadge).toHaveTextContent("Fold connected");
    expect(connectedBadge).toHaveClass("text-[hsl(var(--tone-success-fg))]");
    expect(connectedBadge.querySelector("svg")).not.toBeNull();
    expect(screen.queryByText("Missing Fold binding")).not.toBeInTheDocument();
    expect(screen.getByText("Fold unavailable")).toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Launch files/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
    expect(
      await screen.findByRole("radio", { name: /Use files/ }),
    ).toBeChecked();
    fireEvent.click(
      await screen.findByRole("radio", { name: /Use and update files/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add to project" }));

    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]?.[1]).toMatchObject({
      project: project.id,
      workspaceIds: ["launch-files"],
      membershipAction: "ensure",
      linkPolicy: "manage",
    });
    expect(
      state.gateway.request.mock.calls.some(
        ([method, params]) =>
          method === "context_connections.inspect" && params.kind === "sources",
      ),
    ).toBe(false);
  });

  it("loads standalone Fold controls only on their own tab", async () => {
    renderPanel("fold-sources");
    expect(
      await screen.findByText("No standalone Fold sources"),
    ).toBeInTheDocument();
    expect(
      state.gateway.request.mock.calls.some(
        ([method]) => method === "fold_sources.list",
      ),
    ).toBe(true);
    expect(bulkCalls()).toHaveLength(0);
  });

  /** The connectable Fold sources -- this instance's own indexed projects and
   *  anything added by hand -- are ticked on the same tab that adds a foreign
   *  one, so the operator connects without leaving the page. */
  it("connects a standalone Fold source from the Fold Sources tab", async () => {
    renderPanel("fold-sources");

    fireEvent.click(
      await screen.findByRole("checkbox", { name: /External reference/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add selected" }));

    await waitFor(() => expect(bulkCalls()).toHaveLength(1));
    expect(bulkCalls()[0]?.[1]).toMatchObject({
      project: project.id,
      sourceIds: ["fold:external"],
      membershipAction: "ensure",
    });
  });

  it("confirms a server-identified sandbox target before adding it to the project", async () => {
    state.requireSandboxConfirmation = true;
    renderPanel();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));

    fireEvent.click(screen.getByRole("button", { name: "Add selected" }));
    expect(
      await screen.findByText("Confirm connecting the sandboxed Writer agent."),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Confirm project change" }),
    );

    await waitFor(() => expect(bulkCalls()).toHaveLength(2));
    expect(bulkCalls()[1]?.[1]).toEqual({
      ...bulkCalls()[0]?.[1],
      confirmSandboxTargets: true,
    });
  });

  it("shows authoritative partial failures without hiding successful updates", async () => {
    state.partialFailure = true;
    renderPanel();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add selected" }));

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
    fireEvent.click(await screen.findByRole("checkbox", { name: /Writer/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected" }));
    await screen.findByText("Remove selected agents from this project?");

    view.rerenderProject({
      ...project,
      id: "project-b",
      name: "Second Project",
    });

    expect(screen.queryByText("Project Knowledge")).not.toBeInTheDocument();
    expect(screen.queryByText(/Each tab controls one part/)).not.toBeInTheDocument();
    expect(screen.queryByText("Remove selected agents from this project?")).not.toBeInTheDocument();
    expect(screen.queryByTestId("project-selection-actions")).not.toBeInTheDocument();
    expect(
      screen.getByRole("searchbox", { name: "Search agents" }),
    ).toBeInTheDocument();
  });
});
