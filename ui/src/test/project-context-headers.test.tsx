/** @vitest-environment jsdom */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Section = "agents" | "memory-spaces" | "workspaces" | "fold-sources";
type Item = { name: string; membership: string } & Record<string, unknown>;
type InspectParams = { kind?: string; query?: string; membership?: string };

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => undefined),
  },
  /** What `context_connections.inspect` holds, by kind. */
  items: {} as Record<string, Item[]>,
  /** Kinds whose read fails, and whether the read that fails is the standalone Fold list. */
  failing: new Set<string>(),
  /** Kinds whose read never answers. */
  hanging: new Set<string>(),
  /** Membership filters whose read never answers, for any kind. */
  hangingMemberships: new Set<string>(),
  /** Membership filters whose read fails, for any kind. */
  failingMemberships: new Set<string>(),
  /** What the runtime says the project has and there is, where a test wants it not to be the rows given. */
  totals: {} as Record<string, { linked: number; all: number }>,
  foldSources: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
// A Fold source row carries the unindexed strip, which offers "ask the agent"; this test renders without the shell.
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn() }),
}));

import ProjectContextPanel from "@/pages/projects/ProjectContextPanel";
import { SEGMENTED_TRACK_CLASS } from "@/components/segmented-track";

const project = {
  id: "project-a",
  name: "Client Launch",
  description: null,
  avatar: { kind: "default" as const },
  defaultWorkspaceId: null,
  parentId: null,
  createdAt: "2026-07-16T00:00:00.000Z",
  updatedAt: "2026-07-16T00:00:00.000Z",
  counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0, team: 0 },
};

function agent(id: string, name: string, membership: "direct" | "available", mutable = true) {
  return {
    entityType: "agent", id, name, description: null, linked: membership === "direct",
    membership, membershipMutable: mutable, sandboxed: false,
  };
}
function space(id: string, name: string, membership: "direct" | "available" | "inherited", mutable = true) {
  return {
    entityType: "memory", id, name, description: null, audience: "internal", owners: [],
    linked: membership !== "available", membership, membershipMutable: mutable,
    sourceId: `fold:${id}`, binding: "bound", linkPolicy: "use",
  };
}
function workspace(id: string, name: string, membership: "direct" | "available") {
  return {
    entityType: "workspace", id, name, description: null, workspaceKind: "named",
    linked: membership === "direct", membership, membershipMutable: true,
    sourceId: `fold:${id}`, binding: "bound", linkPolicy: "use",
  };
}
function source(id: string, name: string, membership: "direct" | "available") {
  return {
    entityType: "source", id, name, description: null, sourceType: "fold",
    linked: membership === "direct", membership, membershipMutable: true,
  };
}
function foldSource(id: string, displayName: string) {
  return {
    id, displayName, endpointUrl: "https://fold.example.test", foldProjectId: "11111111-1111-4111-8111-111111111111",
    hasApiKey: true, linkedToProject: true, linkedProjectCount: 1, updatedAt: "2026-07-16T00:00:00.000Z",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.failing = new Set();
  state.hanging = new Set();
  state.hangingMemberships = new Set();
  state.failingMemberships = new Set();
  state.totals = {};
  state.items = {
    agents: [agent("writer", "Writer", "direct"), agent("analyst", "Analyst", "available"), agent("observer", "Observer", "direct", false)],
    memory_spaces: [space("research", "Research", "direct"), space("notes", "Public notes", "available"), space("handbook", "Global handbook", "inherited", false)],
    workspaces: [workspace("assets", "Launch assets", "direct"), workspace("ops", "Launch operations", "available")],
    sources: [source("fold:docs", "Product docs", "direct"), source("fold:wiki", "Team wiki", "available"), source("fold:ext", "External reference", "available")],
  };
  state.foldSources = [foldSource("manual-fold:a", "Research archive")];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  state.gateway.request.mockImplementation(async (method: string, params: InspectParams) => {
    if (method === "context_connections.inspect") {
      const kind = params.kind ?? "";
      if (state.hanging.has(kind) || state.hangingMemberships.has(params.membership ?? "all")) {
        return new Promise(() => undefined);
      }
      if (state.failing.has(kind) || state.failingMemberships.has(params.membership ?? "all")) {
        return { type: "res", id: "t", ok: false, payload: { error: "inspect_failed", message: "The connections could not be read." } };
      }
      const query = (params.query ?? "").toLowerCase();
      const everything = state.items[kind] ?? [];
      const items = everything.filter((item) => {
        if (params.membership === "linked" && item.membership === "available") return false;
        if (params.membership === "available" && item.membership !== "available") return false;
        return !query || item.name.toLowerCase().includes(query);
      });
      return {
        type: "res", id: "t", ok: true,
        payload: { project: { id: project.id, name: project.name, description: null }, kind, membership: params.membership ?? "all", query: params.query ?? "", items, total: items.length, totals: state.totals[kind] ?? { linked: everything.filter((item) => item.membership !== "available").length, all: everything.length }, nextCursor: null },
      };
    }
    if (method === "fold_sources.list") {
      if (state.failing.has("fold-list")) {
        return { type: "res", id: "t", ok: false, error: { message: "Fold would not answer." } };
      }
      return {
        type: "res", id: "t", ok: true,
        payload: { project: { id: project.id, name: project.name }, items: state.foldSources, total: state.foldSources.length, nextCursor: null },
      };
    }
    throw new Error(`Unexpected method: ${method}`);
  });
});

function Harness({ initial }: { initial: Section }) {
  const [section, setSection] = useState<Section>(initial);
  return <ProjectContextPanel project={project} section={section} onSectionChange={setSection} />;
}

function renderPanel(
  initial: Section,
  queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 }, mutations: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <Harness initial={initial} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function inspectCalls(kind: string) {
  return state.gateway.request.mock.calls.filter(
    ([method, params]) => method === "context_connections.inspect" && params.kind === kind,
  );
}

/** The one connections section of a tab, found by its heading. */
async function sectionNamed(name: string) {
  await screen.findByRole("heading", { level: 2, name });
  return screen.getByRole("region", { name });
}

const TABS: ReadonlyArray<{
  section: Section;
  kind: string;
  title: string;
  description: string;
  plural: string;
  count: string;
}> = [
  {
    section: "agents",
    kind: "agents",
    title: "Agents in this project",
    description: "Adding an agent also brings its primary Memory Space and own Workspace.",
    plural: "agents",
    count: "2 of 3 in project",
  },
  {
    section: "memory-spaces",
    kind: "memory_spaces",
    title: "Shared Memory Spaces this project can use",
    description: "Agent-owned Memory Spaces follow their agents and are not listed here.",
    plural: "Memory Spaces",
    count: "2 of 3 in project",
  },
  {
    section: "workspaces",
    kind: "workspaces",
    title: "Workspaces this project can use",
    description: "Standalone file areas. Agent-owned and Memory Space Workspaces follow their owners.",
    plural: "Workspaces",
    count: "1 of 2 in project",
  },
  {
    section: "fold-sources",
    kind: "sources",
    title: "Fold Sources this project can search",
    description: "Projects indexed on this instance are ready to connect. Another server's Fold is added below.",
    plural: "Fold Sources",
    count: "1 of 3 in project",
  },
];

describe("the project's connection tables open like the Projects tab", () => {
  describe.each(TABS)("$section", ({ section, kind, title, description, plural, count }) => {
    it("has a heading, a short count and one line of explanation, in the page's flow", async () => {
      renderPanel(section);

      const region = await sectionNamed(title);
      const header = within(region).getByTestId("project-section-header");
      expect(within(header).getByRole("heading", { level: 2, name: title })).toBeInTheDocument();
      await waitFor(() => expect(header).toHaveTextContent(count));
      expect(within(header).getByText(description)).toBeInTheDocument();
      // No band, no sticky strip and no old explanatory note: the old header is gone.
      expect(screen.queryByTestId("project-knowledge-toolbar")).not.toBeInTheDocument();
      expect(screen.queryByTestId("project-connection-metadata")).not.toBeInTheDocument();
      expect(screen.queryByText(/\d+ results?$/)).not.toBeInTheDocument();
      expect(region.querySelector(".sticky")).toBeNull();
      expect(screen.getByTestId("project-knowledge-panel")).not.toHaveClass("-mr-6");
    });

    it("draws the shell's shared search and the segmented filter in place of the dropdown", async () => {
      renderPanel(section);

      const search = await screen.findByRole("searchbox", { name: `Search ${plural}` });
      expect(search.closest("[data-shell-search-field]")).not.toBeNull();
      const filter = screen.getByRole("group", { name: `Show ${plural}` });
      expect(filter).toHaveClass(...SEGMENTED_TRACK_CLASS.split(" "));
      expect(within(filter).getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
        "All",
        "In project",
        "Available",
      ]);
      expect(within(filter).getByRole("radio", { name: "All" })).toBeChecked();
      expect(screen.queryByRole("combobox", { name: /Filter .* by project membership/ })).not.toBeInTheDocument();
      // Search and filter are one plain row.
      const toolbar = search.closest('[data-testid="project-list-toolbar"]') as HTMLElement;
      expect(toolbar).not.toBeNull();
      expect(toolbar).toContainElement(filter);
      expect(toolbar).not.toHaveClass("sticky");
    });

    it("has Select loaded alone until a row is ticked, then the count, Clear selected and the actions", async () => {
      renderPanel(section);
      await screen.findByRole("searchbox", { name: `Search ${plural}` });
      await waitFor(() => expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0));

      // The first row of the list's own card, there from the start, so a tick moves nothing under it.
      const controls = screen.getByTestId("project-selection-controls");
      // The Fold Sources tab has a second toolbar, for the added sources: this is the first table's.
      const toolbar = screen.getAllByTestId("project-list-toolbar")[0]!;
      expect(controls.nextElementSibling).toBe(screen.getByTestId(`${kind}-connection-list`));
      expect(toolbar).not.toContainElement(controls);
      const toolbarChildren = toolbar.children.length;
      expect(within(controls).getAllByRole("button").map((button) => button.textContent)).toEqual(["Select loaded"]);

      const mutable = screen.getAllByRole("checkbox").filter((box) => !(box as HTMLInputElement).disabled && box.getAttribute("aria-disabled") !== "true");
      fireEvent.click(mutable[0]!);
      // The same row, with new words in it; the search row above it did not grow.
      expect(screen.getByTestId("project-selection-controls")).toBe(controls);
      expect(toolbar.children).toHaveLength(toolbarChildren);
      expect(within(controls).getByText("1 selected")).toBeInTheDocument();
      expect(within(controls).getAllByRole("button").map((button) => button.textContent)).toEqual([
        "Select loaded",
        "Clear selected",
        "Add selected",
        "Remove selected",
      ]);

      fireEvent.click(within(controls).getByRole("button", { name: "Clear selected" }));
      expect(within(controls).queryByText(/selected$/)).not.toBeInTheDocument();
      expect(within(controls).getAllByRole("button").map((button) => button.textContent)).toEqual(["Select loaded"]);
    });
  });

  it("Select loaded ticks the rows that can change and leaves the locked ones", async () => {
    renderPanel("memory-spaces");
    await screen.findByRole("checkbox", { name: /Research/ });

    fireEvent.click(screen.getByRole("button", { name: "Select loaded" }));

    expect(within(screen.getByTestId("project-selection-controls")).getByText("2 selected")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Global handbook/ })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /Global handbook/ })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Select loaded" })).toBeDisabled();
  });

  it("the count is the project's, 'N of M in project', and the filter and the search do not move it", async () => {
    renderPanel("memory-spaces");
    const header = (await sectionNamed("Shared Memory Spaces this project can use")).querySelector(
      '[data-testid="project-section-header"]',
    ) as HTMLElement;
    await waitFor(() => expect(header).toHaveTextContent("2 of 3 in project"));

    // A new view replaces the list with its loading state, so a row coming back
    // is that view's answer: the count is read after it, and reads the same.
    fireEvent.click(screen.getByRole("radio", { name: "In project" }));
    await screen.findByRole("checkbox", { name: /Research/ });
    expect(screen.queryByRole("checkbox", { name: /Public notes/ })).not.toBeInTheDocument();
    expect(inspectCalls("memory_spaces").some(([, params]) => params.membership === "linked")).toBe(true);
    expect(header).toHaveTextContent("2 of 3 in project");

    fireEvent.click(screen.getByRole("radio", { name: "Available" }));
    await screen.findByRole("checkbox", { name: /Public notes/ });
    expect(screen.queryByRole("checkbox", { name: /Research/ })).not.toBeInTheDocument();
    expect(header).toHaveTextContent("2 of 3 in project");

    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    await screen.findByRole("checkbox", { name: /Research/ });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search Memory Spaces" }), { target: { value: "public" } });
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: /Research/ })).not.toBeInTheDocument(), { timeout: 1_500 });
    await screen.findByRole("checkbox", { name: /Public notes/ });
    expect(inspectCalls("memory_spaces").some(([, params]) => params.query === "public")).toBe(true);
    expect(header).toHaveTextContent("2 of 3 in project");

    // A search with no match leaves the count where it was.
    fireEvent.change(screen.getByRole("searchbox", { name: "Search Memory Spaces" }), { target: { value: "zzz" } });
    expect(await screen.findByText("No matching items", {}, { timeout: 1_500 })).toBeInTheDocument();
    expect(header).toHaveTextContent("2 of 3 in project");
  });

  it("the count stays while the list for the next view is still loading", async () => {
    renderPanel("memory-spaces");
    const header = (await sectionNamed("Shared Memory Spaces this project can use")).querySelector(
      '[data-testid="project-section-header"]',
    ) as HTMLElement;
    await waitFor(() => expect(header).toHaveTextContent("2 of 3 in project"));

    state.hangingMemberships.add("available");
    fireEvent.click(screen.getByRole("radio", { name: "Available" }));

    expect(await screen.findByText("Loading connections…")).toBeInTheDocument();
    expect(header).toHaveTextContent("2 of 3 in project");
  });

  it("the count is the newest one read: a view shown again from the cache does not take it back", async () => {
    // Views are kept this time, so a visited one can come back with what it read before the change.
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 60_000 }, mutations: { retry: false } } });
    renderPanel("memory-spaces", queryClient);
    const header = (await sectionNamed("Shared Memory Spaces this project can use")).querySelector(
      '[data-testid="project-section-header"]',
    ) as HTMLElement;
    await waitFor(() => expect(header).toHaveTextContent("2 of 3 in project"));

    fireEvent.click(screen.getByRole("radio", { name: "In project" }));
    await screen.findByRole("checkbox", { name: /Research/ });
    expect(header).toHaveTextContent("2 of 3 in project");

    // The project gains a Space; the view on screen refetches and reads it.
    state.totals.memory_spaces = { linked: 3, all: 4 };
    await queryClient.invalidateQueries();
    await waitFor(() => expect(header).toHaveTextContent("3 of 4 in project"));

    // The All view comes back from the cache with the old numbers while it refetches, which never answers here.
    state.hangingMemberships.add("all");
    fireEvent.click(screen.getByRole("radio", { name: "All" }));
    await screen.findByRole("checkbox", { name: /Public notes/ });
    expect(header).toHaveTextContent("3 of 4 in project");
  });

  it("reads both numbers from the runtime's totals, not from the rows loaded", async () => {
    // A long list loads one page: the three rows here are not the project's 12 of 210.
    state.totals.agents = { linked: 12, all: 210 };
    renderPanel("agents");

    const header = (await sectionNamed("Agents in this project")).querySelector(
      '[data-testid="project-section-header"]',
    ) as HTMLElement;
    await waitFor(() => expect(header).toHaveTextContent("12 of 210 in project"));
    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  });

  it("says nothing matches, under a zero count, when the list is empty", async () => {
    state.items.workspaces = [];
    renderPanel("workspaces");

    expect(await screen.findByText("No matching items")).toBeInTheDocument();
    expect(screen.getByText("Change the search or membership filter.")).toBeInTheDocument();
    const region = screen.getByRole("region", { name: "Workspaces this project can use" });
    expect(within(region).getByTestId("project-section-header")).toHaveTextContent("0 of 0 in project");
    // Nothing to select, so the one button is there and off.
    expect(screen.getByRole("button", { name: "Select loaded" })).toBeDisabled();
  });

  it("shows no count while the list is out, and no count beside an error until Try again brings the list", async () => {
    state.hanging.add("agents");
    const view = renderPanel("agents");
    expect(await screen.findByText("Loading connections…")).toBeInTheDocument();
    const heading = screen.getByRole("heading", { level: 2, name: "Agents in this project" });
    expect(heading).toBeInTheDocument();
    const header = screen.getByTestId("project-section-header");
    expect(header.querySelector("[aria-live]")).toBeNull();
    view.unmount();

    state.hanging.clear();
    state.failing.add("memory_spaces");
    renderPanel("memory-spaces");
    expect(await screen.findByText("The connections could not be read.", {}, { timeout: 3_000 })).toBeInTheDocument();
    const failed = screen.getByTestId("project-section-header");
    expect(within(failed).getByRole("heading", { level: 2 })).toBeInTheDocument();
    expect(failed.querySelector("[aria-live]")).toBeNull();

    state.failing.clear();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(failed).toHaveTextContent("2 of 3 in project"), { timeout: 3_000 });
    expect(screen.getByRole("checkbox", { name: /Research/ })).toBeInTheDocument();
  });

  it("shows no count when the next view's read fails, though the last view gave one", async () => {
    renderPanel("memory-spaces");
    const header = (await sectionNamed("Shared Memory Spaces this project can use")).querySelector(
      '[data-testid="project-section-header"]',
    ) as HTMLElement;
    await waitFor(() => expect(header).toHaveTextContent("2 of 3 in project"));

    state.failingMemberships.add("available");
    fireEvent.click(screen.getByRole("radio", { name: "Available" }));

    expect(await screen.findByText("The connections could not be read.", {}, { timeout: 3_000 })).toBeInTheDocument();
    expect(header.querySelector("[aria-live]")).toBeNull();
  });
});

describe("the Fold Sources tab's second table", () => {
  async function foldSection() {
    return sectionNamed("Fold Sources you have added");
  }

  it("has its own heading, count and line, and the add button in the search row", async () => {
    renderPanel("fold-sources");

    const region = await foldSection();
    const header = within(region).getByTestId("project-section-header");
    expect(within(header).getByRole("heading", { level: 2, name: "Fold Sources you have added" })).toBeInTheDocument();
    await waitFor(() => expect(header).toHaveTextContent("1 Fold Source"));
    expect(
      within(header).getByText(
        "Standalone only: a source attached to a Memory Space or Workspace follows that resource.",
      ),
    ).toBeInTheDocument();

    const toolbar = within(region).getByTestId("project-list-toolbar");
    const search = within(toolbar).getByRole("searchbox", { name: "Search added Fold Sources" });
    expect(search.closest("[data-shell-search-field]")).not.toBeNull();
    expect(within(toolbar).getByRole("button", { name: "Add Fold Source" })).toBeInTheDocument();
    // Nothing here is ticked in bulk: that is the table above.
    expect(within(region).queryByRole("button", { name: "Select loaded" })).not.toBeInTheDocument();
    expect(region.querySelector(".sticky")).toBeNull();
    expect(screen.getByRole("list", { name: "Standalone Fold sources" })).toHaveClass("rounded-xl", "bg-card");
  });

  it("the two tables of the tab are two sections, each under its own heading", async () => {
    renderPanel("fold-sources");

    await foldSection();
    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent)).toEqual([
      "Fold Sources this project can search",
      "Fold Sources you have added",
    ]);
    expect(screen.getAllByRole("searchbox").map((box) => box.getAttribute("aria-label"))).toEqual([
      "Search Fold Sources",
      "Search added Fold Sources",
    ]);
  });

  it("says when none are added, under a zero count", async () => {
    state.foldSources = [];
    renderPanel("fold-sources");

    expect(await screen.findByText("No standalone Fold sources")).toBeInTheDocument();
    expect(within(await foldSection()).getByTestId("project-section-header")).toHaveTextContent("0 Fold Sources");
  });

  it("shows its error with no count beside the heading", async () => {
    state.failing.add("fold-list");
    renderPanel("fold-sources");

    expect(await screen.findByText("Fold sources could not be loaded", {}, { timeout: 3_000 })).toBeInTheDocument();
    const header = within(await foldSection()).getByTestId("project-section-header");
    expect(within(header).getByRole("heading", { level: 2 })).toBeInTheDocument();
    expect(header.querySelector("[aria-live]")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});
