/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppListRow } from "@/components/apps/apps-list-api";
import { EditPageSheet } from "./EditPageSheet";
import { buildDefaultDashboardPage, type AppPage } from "./page-types";

const mobileState = vi.hoisted(() => ({ isMobile: false }));

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mobileState.isMobile,
}));

const P1 = "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b";

const APPS: AppListRow[] = [
  {
    ok: true,
    key: "arc/arc-live",
    ref: { source: "arc", name: "arc-live" },
    title: "Live arc",
    description: "Live arc",
    places: ["page"],
    views: [
      { id: "activity", title: "Activity" },
      { id: "tasks", title: "Tasks" },
    ],
    problems: [],
  },
  {
    ok: true,
    key: `project/${P1}/spend`,
    ref: { source: "project", projectId: P1, name: "spend" },
    title: "Spend by project",
    description: "Spend",
    places: ["page"],
    views: [],
    problems: [],
  },
];

const PROJECTS = [{ id: P1, name: "Player One" }];

const OWN_PAGE: AppPage = {
  id: "ops",
  title: "Ops",
  onMenu: true,
  items: [
    { id: "dashboard", title: "Dashboard", scope: "project", what: { kind: "arc", page: "dashboard" } },
    { id: "spend", title: "Spend", scope: "project", what: { kind: "app", ref: { source: "project", projectId: P1, name: "spend" } } },
    { id: "tasks", title: "Tasks", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "tasks" } },
  ],
};

function openRowMenu(tabTitle: string) {
  const trigger = screen.getByRole("button", { name: `${tabTitle}: tab menu` });
  fireEvent.keyDown(trigger, { key: "Enter" });
}

describe("EditPageSheet", () => {
  beforeEach(() => {
    mobileState.isMobile = false;
  });

  afterEach(() => {
    cleanup();
  });

  it("shows disabled Dashboard Name and Show on the sidebar with their real values, flat divider rows, and confirmed Reset", async () => {
    const onReset = vi.fn();
    render(
      <EditPageSheet
        open
        onOpenChange={vi.fn()}
        page={buildDefaultDashboardPage(true)}
        apps={APPS}
        projects={PROJECTS}
        onUpdate={vi.fn()}
        onAddTab={vi.fn()}
        onReset={onReset}
      />,
    );

    const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
    expect(nameInput).toBeDisabled();
    expect(nameInput.value).toBe("Dashboard");
    expect(nameInput.placeholder).toBe("");

    const sidebarSwitch = screen.getByRole("switch", { name: "Show on the sidebar" });
    expect(sidebarSwitch).toBeDisabled();
    expect(sidebarSwitch).toHaveAttribute("aria-checked", "true");

    // Flat rows with dividers (no card wrapper)
    const list = screen.getByRole("list", { name: "Page tabs" });
    expect(list.className).toContain("divide-y");
    expect(list.className).not.toContain("rounded");

    // Desktop drag handles are shown
    expect(screen.getByLabelText("Drag Board")).toBeInTheDocument();
    expect(screen.getByLabelText("Drag Running")).toBeInTheDocument();

    // Row detail lines show origin + Works in scope ("Arc's page · This project", "Live arc · This project")
    expect(screen.getAllByText("Arc's page · This project").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Live arc · This project").length).toBeGreaterThanOrEqual(1);

    // Reset button (no Delete page) opens confirmation dialog; Cancel returns focus without calling onReset
    expect(screen.queryByRole("button", { name: /Delete page/i })).toBeNull();
    const resetTrigger = screen.getByRole("button", { name: /^Reset$/i });
    fireEvent.click(resetTrigger);

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Reset the Dashboard to Arc's tabs?")).toBeInTheDocument();
    expect(within(dialog).getByText("Tabs you added go.")).toBeInTheDocument();
    expect(onReset).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onReset).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(resetTrigger));

    // Reopen and confirm Reset -> calls onReset once
    fireEvent.click(resetTrigger);
    const confirmDialog = screen.getByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Reset" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("saves page rename, sidebar toggle, tab reorder, tab rename, single-click tab removal, and confirmed Delete page", async () => {
    const onUpdate = vi.fn();
    const onDelete = vi.fn();

    render(
      <EditPageSheet
        open
        onOpenChange={vi.fn()}
        page={OWN_PAGE}
        apps={APPS}
        projects={PROJECTS}
        onUpdate={onUpdate}
        onAddTab={vi.fn()}
        onDelete={onDelete}
      />,
    );

    // Rename page
    const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
    expect(nameInput).not.toBeDisabled();
    fireEvent.change(nameInput, { target: { value: "Operations" } });
    fireEvent.blur(nameInput);
    expect(onUpdate).toHaveBeenLastCalledWith({ id: "ops", title: "Operations" });

    // Toggle sidebar switch
    fireEvent.click(screen.getByRole("switch", { name: "Show on the sidebar" }));
    expect(onUpdate).toHaveBeenLastCalledWith({ id: "ops", onMenu: false });

    // Reorder via menu: Move up on second item ("Spend")
    openRowMenu("Spend");
    fireEvent.click(screen.getByRole("menuitem", { name: "Move up" }));
    expect(onUpdate).toHaveBeenLastCalledWith({
      id: "ops",
      items: [OWN_PAGE.items[1], OWN_PAGE.items[0], OWN_PAGE.items[2]],
    });

    // Rename a tab inline
    openRowMenu("Spend");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const renameInput = screen.getByLabelText("Rename Spend") as HTMLInputElement;
    fireEvent.change(renameInput, { target: { value: "Weekly Spend" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    expect(onUpdate).toHaveBeenLastCalledWith({
      id: "ops",
      items: [
        OWN_PAGE.items[0],
        { ...OWN_PAGE.items[1], title: "Weekly Spend" },
        OWN_PAGE.items[2],
      ],
    });

    // Remove a single tab stays one click (no confirm dialog)
    openRowMenu("Tasks");
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(onUpdate).toHaveBeenLastCalledWith({
      id: "ops",
      items: [OWN_PAGE.items[0], OWN_PAGE.items[1]],
    });

    // Delete page button at foot (no Reset) requires AlertDialog confirmation
    expect(screen.queryByRole("button", { name: /^Reset$/i })).toBeNull();
    const deleteTrigger = screen.getByRole("button", { name: /Delete page/i });
    fireEvent.click(deleteTrigger);

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Delete Ops?")).toBeInTheDocument();
    expect(within(dialog).getByText("Its tabs go with it. The apps stay.")).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();

    // Cancel changes nothing and returns focus to Delete page button
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(deleteTrigger));

    // Reopen and confirm Delete -> calls onDelete once
    fireEvent.click(deleteTrigger);
    const confirmDialog = screen.getByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard Move down and desktop drag-and-drop reorder", () => {
    const onUpdate = vi.fn();
    render(
      <EditPageSheet
        open
        onOpenChange={vi.fn()}
        page={OWN_PAGE}
        apps={APPS}
        projects={PROJECTS}
        onUpdate={onUpdate}
        onAddTab={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    // Move down on first row ("Dashboard")
    openRowMenu("Dashboard");
    expect(screen.getByRole("menuitem", { name: "Move up" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
    expect(onUpdate).toHaveBeenLastCalledWith({
      id: "ops",
      items: [OWN_PAGE.items[1], OWN_PAGE.items[0], OWN_PAGE.items[2]],
    });

    // Desktop drag-and-drop: drag third row ("Tasks") onto first row ("Dashboard")
    const rows = screen.getAllByRole("listitem");
    const dataTransfer = { effectAllowed: "move", dropEffect: "move", setData: vi.fn() };
    fireEvent.dragStart(rows[2], { dataTransfer });
    fireEvent.dragOver(rows[0], { dataTransfer });
    fireEvent.drop(rows[0], { dataTransfer });
    expect(onUpdate).toHaveBeenLastCalledWith({
      id: "ops",
      items: [OWN_PAGE.items[2], OWN_PAGE.items[0], OWN_PAGE.items[1]],
    });
  });

  it("hides drag handles and uses the bottom Drawer on a phone", () => {
    mobileState.isMobile = true;
    render(
      <EditPageSheet
        open
        onOpenChange={vi.fn()}
        page={OWN_PAGE}
        apps={APPS}
        projects={PROJECTS}
        onUpdate={vi.fn()}
        onAddTab={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    expect(screen.getByText("Edit page")).toBeInTheDocument();
    expect(screen.queryByLabelText("Drag Dashboard")).toBeNull();
    // Move up/down still accessible via the row menu on phone
    expect(screen.getByRole("button", { name: "Spend: tab menu" })).toBeInTheDocument();
  });

  it("changes Works in via the tab row menu RadioGroup for both choices and updates the row detail line", async () => {
    const onUpdate = vi.fn();
    const pageWithSiteTab: AppPage = {
      ...OWN_PAGE,
      items: [
        OWN_PAGE.items[0],
        OWN_PAGE.items[1],
        { ...OWN_PAGE.items[2], scope: "site" },
      ],
    };

    const { rerender } = render(
      <EditPageSheet
        open
        onOpenChange={vi.fn()}
        page={OWN_PAGE}
        apps={APPS}
        projects={PROJECTS}
        onUpdate={onUpdate}
        onAddTab={vi.fn()}
        onDelete={vi.fn()}
        onCheckWholeSiteConfirm={async () => null}
      />,
    );

    expect(screen.getByText("Live arc · This project")).toBeInTheDocument();

    // Open row menu for Tasks -> open Works in submenu -> select Whole site
    openRowMenu("Tasks");
    const worksInTrigger = screen.getByRole("menuitem", { name: /Works in: This project/ });
    fireEvent.keyDown(worksInTrigger, { key: "ArrowRight" });
    const wholeSiteRadio = await screen.findByRole("radio", { name: /Whole site/ });
    expect(screen.getByText("Follows the project you pick in the sidebar.")).toBeInTheDocument();
    expect(screen.getByText("Always sees every project.")).toBeInTheDocument();
    fireEvent.click(wholeSiteRadio);

    await waitFor(() =>
      expect(onUpdate).toHaveBeenLastCalledWith({
        id: "ops",
        items: [
          OWN_PAGE.items[0],
          OWN_PAGE.items[1],
          { ...OWN_PAGE.items[2], scope: "site" },
        ],
      }),
    );

    // Rerender with updated page -> row line now reads "Live arc · Whole site", and switching back writes "project"
    rerender(
      <EditPageSheet
        open
        onOpenChange={vi.fn()}
        page={pageWithSiteTab}
        apps={APPS}
        projects={PROJECTS}
        onUpdate={onUpdate}
        onAddTab={vi.fn()}
        onDelete={vi.fn()}
        onCheckWholeSiteConfirm={async () => null}
      />,
    );
    expect(screen.getByText("Live arc · Whole site")).toBeInTheDocument();

    openRowMenu("Tasks");
    const wholeSiteTrigger = screen.getByRole("menuitem", { name: /Works in: Whole site/ });
    fireEvent.keyDown(wholeSiteTrigger, { key: "ArrowRight" });
    const thisProjectRadio = await screen.findByRole("radio", { name: /This project/ });
    fireEvent.click(thisProjectRadio);

    await waitFor(() =>
      expect(onUpdate).toHaveBeenLastCalledWith({
        id: "ops",
        items: [
          OWN_PAGE.items[0],
          OWN_PAGE.items[1],
          { ...OWN_PAGE.items[2], scope: "project" },
        ],
      }),
    );
  });

  it("prompts for one-time confirmation in the edit sheet row menu when Whole site needs it: Keep does nothing, Continue records and updates", async () => {
    const onUpdate = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(true);
    const spendRef = { source: "project" as const, projectId: P1, name: "spend" };

    render(
      <EditPageSheet
        open
        onOpenChange={vi.fn()}
        page={OWN_PAGE}
        apps={APPS}
        projects={PROJECTS}
        onUpdate={onUpdate}
        onAddTab={vi.fn()}
        onDelete={vi.fn()}
        onCheckWholeSiteConfirm={async () => ({
          reason: "pretend_project",
          appRef: spendRef,
          appTitle: "Spend by project",
          projectName: "Harness Testing",
        })}
        onConfirmWholeSite={onConfirm}
      />,
    );

    openRowMenu("Spend");
    fireEvent.keyDown(screen.getByRole("menuitem", { name: /Works in: This project/ }), { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("radio", { name: /Whole site/ }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Let Spend by project see every project?")).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "Harness Testing keeps tests away from your real arc. Set to whole site, this app can read every project's records. Continue?",
      ),
    ).toBeInTheDocument();

    // Keep to this project leaves scope unchanged
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep to this project" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onUpdate).not.toHaveBeenCalled();

    // Try again and click Continue -> records confirm and updates item scope
    openRowMenu("Spend");
    fireEvent.keyDown(screen.getByRole("menuitem", { name: /Works in: This project/ }), { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("radio", { name: /Whole site/ }));

    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(spendRef));
    await waitFor(() =>
      expect(onUpdate).toHaveBeenCalledWith({
        id: "ops",
        items: [
          OWN_PAGE.items[0],
          { ...OWN_PAGE.items[1], scope: "site" },
          OWN_PAGE.items[2],
        ],
      }),
    );
  });
});
