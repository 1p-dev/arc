/** @vitest-environment jsdom */

/**
 * The Knowledge page on a project tree (private-repo/1p/plans/projects/sections/07-project-parents.md,
 * U2), on the plan's worked example: Northwind Holding › Europe › Acme Ltd, with
 * Beta GmbH beside Europe. A child sees what it gets from above in its own
 * list with a "From <Project>" chip and the row's own access control, never
 * above the level above; a parent decides per row what it passes on.
 */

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
  items: new Map<string, Array<Record<string, unknown>>>(),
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
    { id: "europe", name: "Europe", parentId: "g1" },
    { id: "beta", name: "Beta GmbH", parentId: "g1" },
    { id: "acme", name: "Acme Ltd", parentId: "europe" },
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
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0, team: 0 },
  };
}

const ACME = projectRecord("acme", "Acme Ltd", "europe");
const EUROPE = projectRecord("europe", "Europe", "g1");
const G1 = projectRecord("g1", "Northwind Holding", null);

function from(
  projectId: string,
  projectName: string,
  depth: number,
  access: "use" | "manage" | "none",
  ceiling: "use" | "manage",
  ceilingProject: [string, string] = [projectId, projectName],
) {
  return {
    projectId,
    projectName,
    depth,
    access,
    ceiling,
    ceilingProjectId: ceilingProject[0],
    ceilingProjectName: ceilingProject[1],
    setting: access === "none" ? "none" : null,
  };
}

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

function own(policy: "use" | "manage", extra: Record<string, unknown> = {}) {
  return { linked: true, membership: "direct", membershipMutable: true, linkPolicy: policy, ...extra };
}

function fromAbove(fromProject: ReturnType<typeof from>, extra: Record<string, unknown> = {}) {
  const access = fromProject.access === "none" ? null : fromProject.access;
  return {
    linked: access !== null,
    membership: "from_project",
    membershipMutable: false,
    linkPolicy: access ?? fromProject.ceiling,
    fromProject,
    ...extra,
  };
}

function available() {
  return { linked: false, membership: "available", membershipMutable: true, linkPolicy: null };
}

/** Acme Ltd's rows, in the order the runtime gives them: its own, then Europe's, then Northwind Holding's. */
function seedAcme() {
  state.items.set("acme:memory_spaces", [
    space("acme-customers", "Acme customers", own("manage")),
    space("eu-regulations", "EU regulations", fromAbove(from("europe", "Europe", 1, "manage", "manage"))),
    space("brand-tone", "Brand and tone", fromAbove(from("g1", "Northwind Holding", 2, "use", "use"))),
    space("group-policies", "Group policies", fromAbove(from("g1", "Northwind Holding", 2, "manage", "manage"))),
  ]);
  state.items.set("acme:workspaces", [
    {
      entityType: "workspace",
      id: "group-contacts",
      name: "Group contacts",
      description: null,
      workspaceKind: "workspace",
      sourceId: null,
      binding: "not_attached",
      globalLinkPolicy: null,
      global: false,
      ...fromAbove(from("g1", "Northwind Holding", 2, "use", "use", ["europe", "Europe"])),
    },
  ]);
  state.items.set("acme:sources", [
    {
      entityType: "source",
      id: "market-data",
      name: "Market data",
      description: null,
      sourceType: "fold",
      ...fromAbove(from("g1", "Northwind Holding", 2, "use", "use")),
    },
  ]);
}

/** Northwind Holding's own rows: it has sub-projects, so each carries passOn. */
function seedG1() {
  state.items.set("g1:memory_spaces", [
    space("board-minutes", "Board minutes", own("manage", { passOn: false })),
    space("group-policies", "Group policies", own("manage", { passOn: true })),
  ]);
}

/** Europe, the middle level: its own Space and one it gets from Northwind Holding, both with passOn. */
function seedEurope() {
  state.items.set("europe:memory_spaces", [
    space("eu-regulations", "EU regulations", own("manage", { passOn: true })),
    space("group-policies", "Group policies", fromAbove(from("g1", "Northwind Holding", 1, "manage", "manage"), { passOn: true })),
  ]);
}

/**
 * The runtime's membership filter (`knowledgeMembershipMatches`): In project
 * keeps every row from above, removed ones included; Available never lists them.
 */
function matchesMembership(item: Record<string, unknown>, membership: string): boolean {
  const fromProject = item.membership === "from_project";
  if (membership === "linked") return item.linked === true || fromProject;
  if (membership === "available") return item.linked !== true && !fromProject;
  return true;
}

/**
 * The runtime's totals (`knowledgeTotals`): the project's rows and every row,
 * before the filter, without the rows it stopped getting from above.
 */
function totalsOf(everything: Array<Record<string, unknown>>) {
  const removed = (item: Record<string, unknown>) =>
    item.membership === "from_project" && (item.fromProject as { access: string }).access === "none";
  const shown = everything.filter((item) => !removed(item));
  return { linked: shown.filter((item) => matchesMembership(item, "linked")).length, all: shown.length };
}

function inspectResponse(project: string, kind: string, membership: string) {
  const everything = state.items.get(`${project}:${kind}`) ?? [];
  const items = everything.filter((item) => matchesMembership(item, membership));
  return {
    type: "res",
    id: "test",
    ok: true,
    payload: {
      project: { id: project, name: project, description: null },
      kind,
      membership,
      query: "",
      items,
      total: items.length,
      totals: totalsOf(everything),
      nextCursor: null,
    },
  };
}

/** The runtime's answer to an access change, applied to the stored rows so the next inspect shows it. */
function applyInheritance(params: Record<string, unknown>) {
  const kind = params.itemType === "memory" ? "memory_spaces" : params.itemType === "workspace" ? "workspaces" : "sources";
  const key = `${params.project}:${kind}`;
  state.items.set(
    key,
    (state.items.get(key) ?? []).map((item) => {
      if (item.id !== params.itemId) return item;
      if (typeof params.passOn === "boolean") return { ...item, passOn: params.passOn };
      const previous = item.fromProject as ReturnType<typeof from>;
      const access = params.access === "none" ? "none" : params.access === "manage" ? previous.ceiling : "use";
      return { ...item, ...fromAbove({ ...previous, access, setting: access === "none" ? "none" : null }) };
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.items.clear();
  state.eventHandlers.clear();
  state.refusal = null;
  state.gateway.on.mockImplementation((event: string, callback: (payload: unknown) => void) => {
    state.eventHandlers.set(event, callback);
    return () => state.eventHandlers.delete(event);
  });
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
  // jsdom has no PointerEvent, so a Radix menu would never see a left button.
  vi.stubGlobal("PointerEvent", MouseEvent);
  state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "context_connections.inspect") {
      return inspectResponse(String(params.project), String(params.kind), String(params.membership ?? "all"));
    }
    if (method === "context_connections.inheritance_update") {
      if (state.refusal) {
        return { type: "res", id: "test", ok: false, payload: state.refusal };
      }
      applyInheritance(params);
      return {
        type: "res",
        id: "test",
        ok: true,
        payload: {
          ok: true,
          projectId: params.project,
          itemType: params.itemType,
          itemId: params.itemId,
          passOn: params.passOn ?? true,
          access: params.access ?? null,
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

function inspectCalls() {
  return state.gateway.request.mock.calls.filter(([method]) => method === "context_connections.inspect");
}

/** The row that carries an item's name. */
function row(name: string): HTMLElement {
  const label = screen.getByText(name).closest("label");
  const element = label?.parentElement;
  if (!element) throw new Error(`No row for ${name}`);
  return element;
}

async function openAccess(name: string) {
  fireEvent.click(await screen.findByRole("combobox", { name: `How agents use ${name}` }));
  return screen.findByRole("listbox");
}

async function openMore(name: string) {
  const trigger = await screen.findByRole("button", { name: `More for ${name}` });
  await act(async () => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    await Promise.resolve();
  });
  return screen.findByRole("menu");
}

describe("the Knowledge page on a project tree", () => {
  it("inherited rows show From <Project>, nearest level first", async () => {
    seedAcme();
    renderKnowledge(ACME);
    await screen.findByText("Group policies");

    const list = screen.getByTestId("memory_spaces-connection-list");
    const text = list.textContent ?? "";
    const order = ["Acme customers", "EU regulations", "Brand and tone", "Group policies"].map((name) => text.indexOf(name));
    expect(order).toEqual([...order].sort((a, b) => a - b));

    expect(within(row("EU regulations")).getByTestId("from-project-chip")).toHaveTextContent("From Europe");
    expect(within(row("Group policies")).getByTestId("from-project-chip")).toHaveTextContent("From Northwind Holding");
    // The project's own row says In project and has no chip from above.
    expect(within(row("Acme customers")).getByText("In project")).toBeInTheDocument();
    expect(within(row("Acme customers")).queryByTestId("from-project-chip")).not.toBeInTheDocument();
    // A row from above is neither "Inherited" (Global's word) nor locked, and
    // never joins a bulk selection.
    expect(within(row("Group policies")).queryByText("Inherited")).not.toBeInTheDocument();
    expect(within(row("Group policies")).queryByText(/Locked/)).not.toBeInTheDocument();
    expect(within(row("Group policies")).queryByRole("checkbox")).not.toBeInTheDocument();
    // Acme has no sub-projects, so no row has the pass-on menu.
    expect(screen.queryByRole("button", { name: /^More for/ })).not.toBeInTheDocument();
  });

  it("options above the ceiling are disabled with the ceiling project's name", async () => {
    seedAcme();
    renderKnowledge(ACME);

    const brand = await openAccess("Brand and tone");
    const update = within(brand).getByRole("option", { name: /Use and update/ });
    expect(update).toHaveAttribute("aria-disabled", "true");
    expect(update).toHaveTextContent("Northwind Holding only uses this as knowledge, so Acme Ltd can't update it.");
    expect(within(brand).getByRole("option", { name: /^Remove/ })).toHaveTextContent(
      "Stop getting this from Northwind Holding. You can bring it back.",
    );
    fireEvent.keyDown(brand, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());

    // Group policies is passed down with update, so nothing is disabled.
    const policies = await openAccess("Group policies");
    expect(within(policies).getByRole("option", { name: /Use and update/ })).not.toHaveAttribute("aria-disabled");
  });

  it("a Workspace names the level that sets its ceiling, and a Fold source has no update level", async () => {
    seedAcme();
    const workspaces = renderKnowledge(ACME, "workspaces");
    const contacts = await openAccess("Group contacts");
    // Northwind Holding connects it, but Europe only uses it: Europe sets the ceiling.
    expect(within(contacts).getByRole("option", { name: /Use and update files/ })).toHaveTextContent(
      "Europe only uses these files, so Acme Ltd can't update them.",
    );
    expect(within(row("Group contacts")).getByTestId("from-project-chip")).toHaveTextContent("From Northwind Holding");
    workspaces.unmount();

    renderKnowledge(ACME, "fold-sources");
    const market = await openAccess("Market data");
    expect(within(market).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Use as knowledge",
      "RemoveStop getting this from Northwind Holding. You can bring it back.",
    ]);
  });

  it("Remove folds the row into the removed line and Show brings it back", async () => {
    seedAcme();
    renderKnowledge(ACME);

    const menu = await openAccess("Group policies");
    fireEvent.click(within(menu).getByRole("option", { name: /^Remove/ }));
    await waitFor(() => expect(inheritanceCalls()).toHaveLength(1));
    expect(inheritanceCalls()[0]).toEqual({ project: "acme", itemType: "memory", itemId: "group-policies", access: "none" });

    const line = await screen.findByTestId("removed-inherited-line");
    expect(line).toHaveTextContent("1 item from Northwind Holding removed · Show");
    expect(screen.queryByText("Group policies")).not.toBeInTheDocument();

    // Show sends the most the level above allows, which follows it again.
    fireEvent.click(within(line).getByRole("button", { name: "Show 1 item from Northwind Holding" }));
    await waitFor(() => expect(inheritanceCalls()).toHaveLength(2));
    expect(inheritanceCalls()[1]).toEqual({ project: "acme", itemType: "memory", itemId: "group-policies", access: "manage" });
    expect(await screen.findByText("Group policies")).toBeInTheDocument();
    expect(screen.queryByTestId("removed-inherited-line")).not.toBeInTheDocument();
  });

  it("removed rows fold into one line per project they come from, nearest first", async () => {
    seedAcme();
    state.items.set("acme:memory_spaces", [
      space("acme-customers", "Acme customers", own("manage")),
      space("eu-regulations", "EU regulations", fromAbove(from("europe", "Europe", 1, "none", "manage"))),
      space("brand-tone", "Brand and tone", fromAbove(from("g1", "Northwind Holding", 2, "none", "use"))),
      space("group-policies", "Group policies", fromAbove(from("g1", "Northwind Holding", 2, "none", "manage"))),
    ]);
    renderKnowledge(ACME);

    await screen.findByText("Acme customers");
    const lines = await screen.findAllByTestId("removed-inherited-line");
    expect(lines.map((line) => line.textContent)).toEqual([
      "1 item from Europe removed · Show",
      "2 items from Northwind Holding removed · Show",
    ]);

    // Show on Northwind Holding's line brings both back, each to its own level above.
    fireEvent.click(within(lines[1]).getByRole("button", { name: "Show 2 items from Northwind Holding" }));
    await waitFor(() => expect(inheritanceCalls()).toHaveLength(2));
    expect(inheritanceCalls()).toEqual([
      { project: "acme", itemType: "memory", itemId: "brand-tone", access: "use" },
      { project: "acme", itemType: "memory", itemId: "group-policies", access: "manage" },
    ]);
  });

  it("the removed line sits straight after the rows from above, ahead of the Available rows, in every filter", async () => {
    // The runtime's order on a project that gets rows from above: its own,
    // then each level above, then every Available row (`sortKnowledgeItems`).
    state.items.set("acme:memory_spaces", [
      space("acme-customers", "Acme customers", own("manage")),
      space("eu-regulations", "EU regulations", fromAbove(from("europe", "Europe", 1, "manage", "manage"))),
      space("group-policies", "Group policies", fromAbove(from("g1", "Northwind Holding", 2, "none", "manage"))),
      space("archive", "Archive", available()),
      space("zeta-notes", "Zeta notes", available()),
    ]);
    renderKnowledge(ACME);

    // All, the default: under the last row from above, not under every
    // Available row, where a long list hid it.
    const line = await screen.findByTestId("removed-inherited-line");
    expect(line).toHaveTextContent("1 item from Northwind Holding removed · Show");
    expect(row("EU regulations").nextElementSibling).toBe(line);
    expect(line.nextElementSibling).toBe(row("Archive"));

    // In project: the same place, which is the foot of that list.
    fireEvent.click(screen.getByRole("radio", { name: "In project" }));
    await waitFor(() => {
      expect(screen.queryByText("Archive")).not.toBeInTheDocument();
      expect(screen.getByText("EU regulations")).toBeInTheDocument();
    });
    const inProject = screen.getByTestId("removed-inherited-line");
    expect(row("EU regulations").nextElementSibling).toBe(inProject);
    // Nothing after it but the list's scroll sentinel.
    expect(inProject.nextElementSibling).toHaveAttribute("aria-hidden", "true");

    // Available: a removed row is switched off, not unconnected, so no line.
    fireEvent.click(screen.getByRole("radio", { name: "Available" }));
    await waitFor(() => {
      expect(screen.queryByText("EU regulations")).not.toBeInTheDocument();
      expect(screen.getByText("Archive")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("removed-inherited-line")).not.toBeInTheDocument();
  });

  it("the header count is the project's: rows a removed line folds are in neither number, and the filter does not move it", async () => {
    state.items.set("acme:memory_spaces", [
      space("acme-customers", "Acme customers", own("manage")),
      space("eu-regulations", "EU regulations", fromAbove(from("europe", "Europe", 1, "manage", "manage"))),
      space("brand-tone", "Brand and tone", fromAbove(from("g1", "Northwind Holding", 2, "none", "use"))),
      space("group-policies", "Group policies", fromAbove(from("g1", "Northwind Holding", 2, "none", "manage"))),
      space("archive", "Archive", available()),
    ]);
    renderKnowledge(ACME);

    // Five rows from the runtime: three the project could list, two folded into one line.
    const header = await screen.findByTestId("project-section-header");
    await screen.findByTestId("removed-inherited-line");
    await waitFor(() => expect(header).toHaveTextContent("2 of 3 in project"));
    expect(screen.getByTestId("removed-inherited-line")).toHaveTextContent("2 items from Northwind Holding removed · Show");

    // In project: two rows shown, the line holding the other two, the same count.
    fireEvent.click(screen.getByRole("radio", { name: "In project" }));
    await waitFor(() => expect(screen.queryByText("Archive")).not.toBeInTheDocument());
    expect(screen.getByTestId("project-section-header")).toHaveTextContent("2 of 3 in project");
  });

  it("the pass-on switch appears only on projects with sub-projects", async () => {
    seedG1();
    renderKnowledge(G1);

    const menu = await openMore("Group policies");
    const passOn = within(menu).getByRole("menuitemcheckbox", { name: /Pass on to sub-projects/ });
    expect(passOn).toHaveAttribute("aria-checked", "true");
    expect(passOn).toHaveTextContent(
      "Beta GmbH, Europe and Acme Ltd get it automatically. Any project can still connect it directly.",
    );
    expect(within(menu).getByRole("menuitem", { name: "Remove from project" })).toBeInTheDocument();

    fireEvent.click(passOn);
    await waitFor(() => expect(inheritanceCalls()).toHaveLength(1));
    expect(inheritanceCalls()[0]).toEqual({ project: "g1", itemType: "memory", itemId: "group-policies", passOn: false });
  });

  it("a switched-off row shows Not passed on", async () => {
    seedG1();
    renderKnowledge(G1);

    await screen.findByText("Board minutes");
    expect(within(row("Board minutes")).getByText("Not passed on")).toBeInTheDocument();
    expect(within(row("Group policies")).queryByText("Not passed on")).not.toBeInTheDocument();
    // Rows look as today otherwise: the project's own badge and control.
    expect(within(row("Board minutes")).getByText("In project")).toBeInTheDocument();
    expect(within(row("Board minutes")).getByRole("combobox", { name: "How agents use Board minutes" })).toBeInTheDocument();
  });

  it("Remove from project in the row menu asks first, then removes that one row", async () => {
    seedG1();
    renderKnowledge(G1);

    const menu = await openMore("Board minutes");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Remove from project" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Remove Board minutes from this project?");
    expect(dialog).toHaveTextContent("Sub-projects that get it from here stop getting it too.");
    expect(
      state.gateway.request.mock.calls.filter(([method]) => method === "context_connections.bulk_update"),
    ).toHaveLength(0);
  });

  it("a middle level shows both controls on inherited rows", async () => {
    seedEurope();
    renderKnowledge(EUROPE);

    await screen.findByText("Group policies");
    expect(screen.getByRole("combobox", { name: "How agents use Group policies" })).toBeInTheDocument();
    expect(within(row("Group policies")).getByTestId("from-project-chip")).toHaveTextContent("From Northwind Holding");

    const menu = await openMore("Group policies");
    expect(within(menu).getByRole("menuitemcheckbox", { name: /Pass on to sub-projects/ })).toHaveTextContent(
      "Acme Ltd gets it automatically.",
    );
    // Removing an inherited row is the access control's Remove, not the menu's.
    expect(within(menu).queryByRole("menuitem", { name: "Remove from project" })).not.toBeInTheDocument();
  });

  it("a refusal reaches the operator in the runtime's own words", async () => {
    seedAcme();
    state.refusal = {
      error: "project_knowledge_access_above_parent",
      message: "Northwind Holding only uses Brand and tone as knowledge, so Acme Ltd can't update it.",
    };
    renderKnowledge(ACME);

    const menu = await openAccess("Group policies");
    fireEvent.click(within(menu).getByRole("option", { name: "Use as knowledge" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Northwind Holding only uses Brand and tone as knowledge, so Acme Ltd can't update it.",
      ),
    );
    expect(screen.getByText("Group policies")).toBeInTheDocument();
  });

  it("a change above the project refreshes the rows, and one beside it does not", async () => {
    seedAcme();
    renderKnowledge(ACME);
    await screen.findByText("Group policies");
    const projectEvent = state.eventHandlers.get("projects.updated");
    const before = inspectCalls().length;

    // Beta GmbH sits beside Europe: nothing Acme gets comes through it.
    projectEvent?.({ action: "default_workspace_set", projectId: "beta" });
    await Promise.resolve();
    expect(inspectCalls()).toHaveLength(before);

    // Northwind Holding's default Workspace is two levels up, and still Acme's to get.
    projectEvent?.({ action: "default_workspace_set", projectId: "g1" });
    await waitFor(() => expect(inspectCalls().length).toBeGreaterThan(before));

    // Europe moving changes what Acme gets, though the event names Europe.
    const afterGrandparent = inspectCalls().length;
    projectEvent?.({
      action: "parent_set",
      projectId: "europe",
      parentId: null,
      previousParentId: "g1",
    });
    await waitFor(() => expect(inspectCalls().length).toBeGreaterThan(afterGrandparent));
  });
});
