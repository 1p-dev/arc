/** @vitest-environment jsdom */

/**
 * The search setting on a Knowledge row
 * (private-repo/1p/plans/memory-space-providers/sections/10-one-registry-of-memory-spaces.md,
 * "Attached, and searched automatically"): each row the project reaches shows
 * whether every search looks in it or only a search that names it, as
 * `context_connections.inspect` reports it, and changing it writes
 * `inheritance_update` with `searchMode`. Rows the runtime gives no setting
 * have no control. Named on a level above holds below, so asking for
 * automatic search there leaves it named and the page says why; where inspect
 * names that project (`searchModeFrom`), the choice is disabled with its name.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => undefined),
  },
  items: new Map<string, Array<Record<string, unknown>>>(),
  /** Items a level above searches only when named: the runtime keeps them named below. */
  namedAbove: new Set<string>(),
  refusal: null as null | { error: string; message: string },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));

vi.mock("@/contexts/ProjectContext", () => {
  const projects = [
    { id: "g1", name: "Northwind Holding", parentId: null },
    { id: "acme", name: "Acme Ltd", parentId: "g1" },
  ];
  return {
    useProjectOptional: () => ({ projects }),
    useProject: () => ({ projects }),
  };
});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { toast } from "sonner";
import ProjectContextPanel from "@/pages/projects/ProjectContextPanel";

type Section = "memory-spaces" | "workspaces" | "fold-sources";

function projectRecord(id: string, name: string, parentId: string | null) {
  return {
    id,
    name,
    description: null,
    avatar: { kind: "default" as const },
    defaultWorkspaceId: null,
    parentId,
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: "2026-11-20T00:00:00.000Z",
    counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0, team: 0 },
  };
}

const ACME = projectRecord("acme", "Acme Ltd", "g1");
const G1 = projectRecord("g1", "Northwind Holding", null);

function space(id: string, name: string, extra: Record<string, unknown>) {
  return {
    entityType: "memory",
    id,
    name,
    description: null,
    audience: "internal",
    owners: [],
    sourceId: `fold:${id}`,
    binding: "bound",
    globalLinkPolicy: null,
    global: false,
    ...extra,
  };
}

function own(policy: "use" | "manage", searchMode: "auto" | "named") {
  return { linked: true, membership: "direct", membershipMutable: true, linkPolicy: policy, searchMode };
}

function fromG1(access: "use" | "manage" | "none", searchMode?: "auto" | "named") {
  return {
    linked: access !== "none",
    membership: "from_project",
    membershipMutable: false,
    linkPolicy: access === "none" ? "manage" : access,
    fromProject: {
      projectId: "g1",
      projectName: "Northwind Holding",
      depth: 1,
      access,
      ceiling: "manage",
      ceilingProjectId: "g1",
      ceilingProjectName: "Northwind Holding",
      setting: access === "none" ? "none" : null,
    },
    // The runtime reports a search setting only on a row the project reaches.
    ...(searchMode ? { searchMode } : {}),
  };
}

/** Acme Ltd's rows, as the runtime lists them. */
function seedAcme() {
  state.items.set("acme:memory_spaces", [
    space("acme-customers", "Acme customers", own("manage", "auto")),
    space("product-archive", "Product archive", own("use", "named")),
    space("group-policies", "Group policies", fromG1("manage", "named")),
    space("brand-tone", "Brand and tone", fromG1("none")),
    space("archive", "Archive", { linked: false, membership: "available", membershipMutable: true, linkPolicy: "use" }),
  ]);
  state.items.set("acme:sources", [
    {
      entityType: "source",
      id: "market-data",
      name: "Market data",
      description: null,
      sourceType: "fold",
      linked: true,
      membership: "direct",
      membershipMutable: true,
      availability: "ok",
      searchMode: "auto",
    },
  ]);
  // Northwind Holding searches Group policies only when named, which holds for Acme Ltd.
  state.namedAbove.add("group-policies");
}

function inspectResponse(project: string, kind: string) {
  const items = state.items.get(`${project}:${kind}`) ?? [];
  return {
    type: "res",
    id: "test",
    ok: true,
    payload: {
      project: { id: project, name: project, description: null },
      kind,
      membership: "all",
      query: "",
      items,
      total: items.length,
      totals: { linked: items.filter((item) => item.linked).length, all: items.length },
      nextCursor: null,
    },
  };
}

/**
 * The runtime's answer to a search setting: this project's own value is
 * stored, and the row reads named while this project or a level above says so
 * (`readNamedOnlyItemIds`).
 */
function applySearchMode(params: Record<string, unknown>) {
  const kind = params.itemType === "memory" ? "memory_spaces" : params.itemType === "workspace" ? "workspaces" : "sources";
  const key = `${params.project}:${kind}`;
  const shown = params.searchMode === "named" || state.namedAbove.has(String(params.itemId)) ? "named" : "auto";
  state.items.set(
    key,
    (state.items.get(key) ?? []).map((item) => (item.id === params.itemId ? { ...item, searchMode: shown } : item)),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.items.clear();
  state.namedAbove.clear();
  state.refusal = null;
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
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  vi.stubGlobal("PointerEvent", MouseEvent);
  state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "context_connections.inspect") {
      return inspectResponse(String(params.project), String(params.kind));
    }
    if (method === "context_connections.inheritance_update") {
      if (state.refusal) {
        return { type: "res", id: "test", ok: false, payload: state.refusal };
      }
      applySearchMode(params);
      return {
        type: "res",
        id: "test",
        ok: true,
        payload: {
          ok: true,
          projectId: params.project,
          itemType: params.itemType,
          itemId: params.itemId,
          passOn: true,
          searchMode: params.searchMode,
          access: null,
          affectedProjectIds: [params.project],
        },
      };
    }
    return { type: "res", id: "test", ok: true, payload: { items: [], total: 0, nextCursor: null } };
  });
});

function Harness({ project, initialSection }: { project: typeof ACME; initialSection: Section }) {
  const [section, setSection] = useState<Section>(initialSection);
  return <ProjectContextPanel project={project} section={section} onSectionChange={(next) => setSection(next as Section)} />;
}

function renderKnowledge(project: typeof ACME, section: Section = "memory-spaces") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <Harness project={project} initialSection={section} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function inheritanceCalls() {
  return state.gateway.request.mock.calls
    .filter(([method]) => method === "context_connections.inheritance_update")
    .map(([, params]) => params);
}

function searchControl(name: string) {
  return screen.queryByRole("combobox", { name: `How agents search ${name}` });
}

async function choose(name: string, option: string) {
  fireEvent.click(await screen.findByRole("combobox", { name: `How agents search ${name}` }));
  const list = await screen.findByRole("listbox");
  fireEvent.click(within(list).getByRole("option", { name: new RegExp(`^${option}`) }));
}

describe("the search setting on a Knowledge row", () => {
  it("each row the project reaches shows the setting inspect reports, a row from above included", async () => {
    seedAcme();
    renderKnowledge(ACME);
    await screen.findByText("Acme customers");

    expect(searchControl("Acme customers")).toHaveTextContent("Search automatically");
    expect(searchControl("Product archive")).toHaveTextContent("Only when asked for");
    // Northwind Holding's setting reaches Acme Ltd, and the row says so.
    expect(searchControl("Group policies")).toHaveTextContent("Only when asked for");
  });

  // Frank, 2026-11-20 (a live check where one memory row had no search mode):
  // the runtime gives one to every row the project reaches, and each such row
  // has the control, whatever way it reaches the project.
  it("every row the runtime gives a setting has the control: its own, a Global one, one from above, and a Workspace", async () => {
    state.items.set("acme:memory_spaces", [
      space("acme-customers", "Acme customers", own("use", "auto")),
      space("every-project", "Every project notes", {
        linked: true,
        membership: "inherited",
        membershipMutable: false,
        linkPolicy: "use",
        globalLinkPolicy: "use",
        global: true,
        searchMode: "auto",
      }),
      space("group-policies", "Group policies", fromG1("use", "named")),
    ]);
    state.items.set("acme:workspaces", [
      {
        entityType: "workspace",
        id: "contracts",
        name: "Contracts",
        description: null,
        workspaceKind: "workspace",
        linked: true,
        membership: "direct",
        membershipMutable: true,
        linkPolicy: "use",
        globalLinkPolicy: null,
        global: false,
        sourceId: null,
        binding: "not_attached",
        searchMode: "named",
      },
    ]);
    const view = renderKnowledge(ACME);
    await screen.findByText("Every project notes");

    expect(searchControl("Acme customers")).toHaveTextContent("Search automatically");
    expect(searchControl("Every project notes")).toHaveTextContent("Search automatically");
    expect(searchControl("Group policies")).toHaveTextContent("Only when asked for");
    view.unmount();

    renderKnowledge(ACME, "workspaces");
    await screen.findByText("Contracts");
    expect(searchControl("Contracts")).toHaveTextContent("Only when asked for");
  });

  it("a row the runtime gives no setting has no control: an Available row and a removed row", async () => {
    seedAcme();
    renderKnowledge(ACME);
    await screen.findByText("Archive");

    expect(searchControl("Archive")).not.toBeInTheDocument();
    // Brand and tone folds into the removed line, with nothing to set.
    expect(await screen.findByTestId("removed-inherited-line")).toHaveTextContent("1 item from Northwind Holding removed");
    expect(searchControl("Brand and tone")).not.toBeInTheDocument();
  });

  it("Only when asked for writes search_mode named and the row reads it back", async () => {
    seedAcme();
    renderKnowledge(ACME);

    await choose("Acme customers", "Only when asked for");
    await waitFor(() => expect(inheritanceCalls()).toHaveLength(1));
    expect(inheritanceCalls()[0]).toEqual({
      project: "acme",
      itemType: "memory",
      itemId: "acme-customers",
      searchMode: "named",
    });
    await waitFor(() => expect(searchControl("Acme customers")).toHaveTextContent("Only when asked for"));
    expect(toast.success).toHaveBeenCalledWith("Acme customers is searched only when asked for.");
  });

  it("Search automatically writes search_mode auto and the row reads it back", async () => {
    seedAcme();
    renderKnowledge(ACME);

    await choose("Product archive", "Search automatically");
    await waitFor(() => expect(inheritanceCalls()).toHaveLength(1));
    expect(inheritanceCalls()[0]).toEqual({
      project: "acme",
      itemType: "memory",
      itemId: "product-archive",
      searchMode: "auto",
    });
    await waitFor(() => expect(searchControl("Product archive")).toHaveTextContent("Search automatically"));
    expect(toast.success).toHaveBeenCalledWith("Product archive is searched automatically.");
  });

  it("a level above that searches it only when named keeps it so, and the page says why", async () => {
    seedAcme();
    renderKnowledge(ACME);

    await choose("Group policies", "Search automatically");
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "A project above searches Group policies only when asked for, so this project does too.",
      ),
    );
    expect(inheritanceCalls()[0]).toMatchObject({ itemId: "group-policies", searchMode: "auto" });
    expect(searchControl("Group policies")).toHaveTextContent("Only when asked for");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a row a project above set named offers Search automatically disabled, naming that project, and writes nothing", async () => {
    // The runtime names the project above that set it (inspect's searchModeFrom, ruling 5 for repository spaces).
    state.items.set("acme:memory_spaces", [
      space("group-policies", "Group policies", {
        ...fromG1("manage", "named"),
        searchModeFrom: { projectId: "g1", projectName: "Northwind Holding" },
      }),
    ]);
    renderKnowledge(ACME);

    const trigger = await screen.findByRole("combobox", { name: "How agents search Group policies" });
    expect(trigger).toHaveTextContent("Only when asked for");
    fireEvent.click(trigger);
    const list = await screen.findByRole("listbox");
    const automatic = within(list).getByRole("option", { name: /^Search automatically/ });
    expect(automatic).toHaveAttribute("aria-disabled", "true");
    expect(automatic).toHaveTextContent("Northwind Holding searches this only when asked for, so Acme Ltd does too.");
    fireEvent.click(automatic);
    expect(inheritanceCalls()).toHaveLength(0);
  });

  it("choosing the setting the row already has writes nothing", async () => {
    seedAcme();
    renderKnowledge(ACME);

    await choose("Acme customers", "Search automatically");
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
    expect(inheritanceCalls()).toHaveLength(0);
  });

  it("a Fold Source row has the setting too", async () => {
    seedAcme();
    renderKnowledge(ACME, "fold-sources");

    await choose("Market data", "Only when asked for");
    await waitFor(() => expect(inheritanceCalls()).toHaveLength(1));
    expect(inheritanceCalls()[0]).toEqual({
      project: "acme",
      itemType: "source",
      itemId: "market-data",
      searchMode: "named",
    });
  });

  it("the control is labelled and opens from the keyboard", async () => {
    seedAcme();
    renderKnowledge(ACME);

    const trigger = await screen.findByRole("combobox", { name: "How agents search Acme customers" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const list = await screen.findByRole("listbox");
    expect(within(list).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Search automaticallyEvery search agents run in this project looks here.",
      "Only when asked forAgents search it only when they ask for it by name. What they can do with it stays the same.",
    ]);
  });

  it("on a project with sub-projects, Only when asked for says the projects below do the same", async () => {
    state.items.set("g1:memory_spaces", [space("group-policies", "Group policies", { ...own("manage", "auto"), passOn: true })]);
    renderKnowledge(G1);

    fireEvent.click(await screen.findByRole("combobox", { name: "How agents search Group policies" }));
    const list = await screen.findByRole("listbox");
    expect(within(list).getByRole("option", { name: /^Only when asked for/ })).toHaveTextContent(
      "Projects below this one do the same.",
    );
  });

  it("a refusal reaches the operator in the runtime's own words", async () => {
    seedAcme();
    state.refusal = {
      error: "project_knowledge_item_not_connected",
      message: "This project doesn't reach that item: connect it first, then choose how it is searched.",
    };
    renderKnowledge(ACME);

    await choose("Acme customers", "Only when asked for");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "This project doesn't reach that item: connect it first, then choose how it is searched.",
      ),
    );
    expect(searchControl("Acme customers")).toHaveTextContent("Search automatically");
  });
});
