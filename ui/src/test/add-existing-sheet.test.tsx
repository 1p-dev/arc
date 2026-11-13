/** @vitest-environment jsdom */

/**
 * Add existing, the sheet the project empty states share (operator, 2026-11-12: "'add existing' should show a list
 * of all teams in all projects", "it shouldnt change the project to all projects"): every item with its projects on
 * one line, those here or following their agent shown and not offered, a search that ignores case, the runtime's
 * confirmation asked as the Project page asks it, a refusal in its words, and the project selector never moved.
 */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConfirmationNeeded, type ExistingKind } from "@/components/projects/add-existing";

const state = vi.hoisted(() => ({ setSelectedProjectId: vi.fn(), setAllProjects: vi.fn() }));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "project-a",
    selectedProject: { id: "project-a", name: "Alpha Project" },
    projects: [
      { id: "project-a", name: "Alpha Project" },
      { id: "project-b", name: "Beta Project" },
      { id: "project-c", name: "Gamma Project" },
    ],
    setSelectedProjectId: state.setSelectedProjectId,
    setAllProjects: state.setAllProjects,
  }),
}));
const gateway = vi.hoisted(() => ({ status: "connected", request: vi.fn(), on: vi.fn(() => () => undefined), onStatus: vi.fn(() => () => undefined) }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: "connected", error: null }) }));
vi.mock("@/monitors/instances", () => ({ projectsMonitor: { refresh: vi.fn(async () => undefined) } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { useAddExisting } from "@/components/projects/AddExistingSheet";

function kindWith(overrides: Partial<ExistingKind>): ExistingKind {
  return {
    key: "things",
    one: "agent",
    many: "agents",
    read: vi.fn(async () => ({
      unread: [],
      items: [
        { id: "alpha", name: "Alpha agent", projectIds: ["project-a"] },
        { id: "beta", name: "Beta agent", projectIds: ["project-b", "project-c"] },
        { id: "notes", name: "Beta notes", projectIds: ["project-b"], locked: "Follows its agent" },
      ],
    })),
    add: vi.fn(async () => ({ added: ["beta"], refused: [] })),
    ...overrides,
  };
}

function Page({ kind, onAdded }: { kind: ExistingKind; onAdded?: () => void }) {
  const addExisting = useAddExisting(kind, { makeWith: "New agent", onAdded });
  return <>{addExisting.button}{addExisting.sheet}</>;
}

async function openSheet(kind: ExistingKind, onAdded?: () => void) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <Page kind={kind} onAdded={onAdded} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Add existing…" }));
  return within(await screen.findByRole("dialog", { name: "Add existing agents" }));
}

const rowOf = (sheet: ReturnType<typeof within>, name: string) =>
  (sheet.getByText(name) as HTMLElement).closest("[data-add-existing-row]") as HTMLElement;

beforeEach(() => {
  state.setSelectedProjectId.mockReset();
  state.setAllProjects.mockReset();
});

describe("Add existing", () => {
  it("lists every item with its projects on one line, offers only those it can add, and searches in any case", async () => {
    const sheet = await openSheet(kindWith({}));
    await sheet.findByText("Beta agent");
    const where = within(rowOf(sheet, "Beta agent")).getByText("Beta Project and Gamma Project");
    expect(where).toHaveAttribute("title", "Beta Project and Gamma Project");
    expect(where).toHaveClass("truncate");
    expect(within(rowOf(sheet, "Beta agent")).getByRole("checkbox", { name: "Beta agent" })).not.toBeChecked();
    expect(within(rowOf(sheet, "Alpha agent")).getByText("In this project")).toBeInTheDocument();
    expect(within(rowOf(sheet, "Alpha agent")).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(rowOf(sheet, "Beta notes")).getByText("Follows its agent")).toBeInTheDocument();
    expect(within(rowOf(sheet, "Beta notes")).queryByRole("checkbox")).not.toBeInTheDocument();

    const search = sheet.getByRole("searchbox", { name: "Search agents" });
    fireEvent.change(search, { target: { value: "BETA A" } });
    expect(sheet.getByText("Beta agent")).toBeInTheDocument();
    expect(sheet.queryByText("Alpha agent")).not.toBeInTheDocument();
    expect(sheet.queryByText("Beta notes")).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: "nothing" } });
    expect(sheet.getByText('No agents match "nothing".')).toBeInTheDocument();
    expect(sheet.getByRole("button", { name: "Add agent" })).toBeDisabled();
  });

  it("says there are none in any project, and points to the page's New", async () => {
    const sheet = await openSheet(kindWith({ read: async () => ({ unread: [], items: [] }) }));
    expect(await sheet.findByText("There are no agents in any project yet. Make one with New agent.")).toBeInTheDocument();
    expect(sheet.queryByRole("searchbox")).not.toBeInTheDocument();
  });

  it("adds the ticked items to the project on screen, reads the page again and never moves the project", async () => {
    const onAdded = vi.fn();
    const kind = kindWith({});
    const sheet = await openSheet(kind, onAdded);
    fireEvent.click(await sheet.findByRole("checkbox", { name: "Beta agent" }));
    fireEvent.click(sheet.getByRole("button", { name: "Add agent" }));
    await waitFor(() => expect(kind.add).toHaveBeenCalledWith(gateway, "project-a", [expect.objectContaining({ id: "beta" })]));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add existing agents" })).not.toBeInTheDocument());
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(state.setSelectedProjectId).not.toHaveBeenCalled();
    expect(state.setAllProjects).not.toHaveBeenCalled();
  });

  it("asks the runtime's confirmation before the change, and makes it once confirmed", async () => {
    const confirm = vi.fn(async () => ({ added: ["beta"], refused: [] }));
    const question = { title: "Confirm this project change", messages: ["Beta agent is sandboxed."], confirmLabel: "Confirm project change" };
    const kind = kindWith({ add: vi.fn(async () => { throw new ConfirmationNeeded(question, confirm); }) });
    const sheet = await openSheet(kind);
    fireEvent.click(await sheet.findByRole("checkbox", { name: "Beta agent" }));
    fireEvent.click(sheet.getByRole("button", { name: "Add agent" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Confirm this project change" }));
    expect(dialog.getByText("Beta agent is sandboxed.")).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Confirm project change" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add existing agents" })).not.toBeInTheDocument());
  });

  it("keeps the sheet open with the runtime's refusal in its own words", async () => {
    const kind = kindWith({ add: vi.fn(async () => ({ added: [], refused: ["Front desk serves the public and cannot join a project."] })) });
    const sheet = await openSheet(kind);
    fireEvent.click(await sheet.findByRole("checkbox", { name: "Beta agent" }));
    fireEvent.click(sheet.getByRole("button", { name: "Add agent" }));
    expect(await sheet.findByText("Front desk serves the public and cannot join a project.")).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Add existing agents" })).toBeInTheDocument();
  });

  it("after some go in and some are refused, lists every refusal, reads the list again and keeps only the refused ticked", async () => {
    const items = [
      { id: "beta", name: "Beta agent", projectIds: ["project-b"] },
      { id: "front", name: "Front desk", projectIds: ["project-b"] },
      { id: "lobby", name: "Lobby", projectIds: ["project-c"] },
    ];
    const kind = kindWith({
      read: vi.fn(async () => ({ unread: [], items })),
      add: vi.fn(async () => ({ added: ["beta"], refused: ["Front desk serves the public.", "Lobby serves the public."] })),
    });
    const sheet = await openSheet(kind);
    for (const name of ["Beta agent", "Front desk", "Lobby"]) fireEvent.click(await sheet.findByRole("checkbox", { name }));
    fireEvent.click(sheet.getByRole("button", { name: "Add 3 agents" }));
    expect(await sheet.findByText("Front desk serves the public.")).toBeInTheDocument();
    expect(sheet.getByText("Lobby serves the public.")).toBeInTheDocument();
    await waitFor(() => expect(kind.read).toHaveBeenCalledTimes(2));
    expect(sheet.getByRole("checkbox", { name: "Beta agent" })).not.toBeChecked();
    expect(sheet.getByRole("checkbox", { name: "Front desk" })).toBeChecked();
    expect(sheet.getByRole("button", { name: "Add 2 agents" })).toBeEnabled();
  });

  it("says which projects it could not read, and how many there are past the newest it shows", async () => {
    const sheet = await openSheet(kindWith({
      read: async () => ({ unread: ["project-c"], total: 1500, items: [{ id: "beta", name: "Beta agent", projectIds: ["project-b"] }] }),
    }));
    expect(await sheet.findByText("Could not read which agents are in Gamma Project, so the lines below leave it out.")).toBeInTheDocument();
    expect(sheet.getByText("Showing the newest 1 of 1,500. Search to find the others.")).toBeInTheDocument();
    expect(sheet.getByRole("checkbox", { name: "Beta agent" })).toBeInTheDocument();
  });

  it("asks the kind's own question before it adds anything (a job leaving its project)", async () => {
    const kind = kindWith({
      ask: (picked, projectName, here) => ({ title: `Move to ${projectName(here)}?`, messages: picked.map((item) => `${item.name} leaves ${projectName(item.projectIds[0])}.`), confirmLabel: "Move job" }),
    });
    const sheet = await openSheet(kind);
    fireEvent.click(await sheet.findByRole("checkbox", { name: "Beta agent" }));
    fireEvent.click(sheet.getByRole("button", { name: "Add agent" }));
    const dialog = within(await screen.findByRole("alertdialog", { name: "Move to Alpha Project?" }));
    expect(dialog.getByText("Beta agent leaves Beta Project.")).toBeInTheDocument();
    expect(kind.add).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Move job" }));
    await waitFor(() => expect(kind.add).toHaveBeenCalledTimes(1));
  });
});
