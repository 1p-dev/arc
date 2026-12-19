/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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

  it("shows disabled Dashboard Name and Show on the sidebar with their real values, flat divider rows, and Reset", () => {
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
    expect(screen.getByLabelText("Drag Dashboard")).toBeInTheDocument();

    // Reset button (no Delete page)
    expect(screen.queryByRole("button", { name: /Delete page/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Reset/i }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("saves page rename, sidebar toggle, tab reorder, tab rename, tab removal, and Delete page immediately", () => {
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

    // Remove a tab
    openRowMenu("Tasks");
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove" }));
    expect(onUpdate).toHaveBeenLastCalledWith({
      id: "ops",
      items: [OWN_PAGE.items[0], OWN_PAGE.items[1]],
    });

    // Delete page button at foot (no Reset)
    expect(screen.queryByRole("button", { name: /Reset/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Delete page/i }));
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
});
