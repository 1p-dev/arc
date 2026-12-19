/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppListRow } from "@/components/apps/apps-list-api";
import { AddTabDialog } from "./AddTabDialog";
import { buildDefaultDashboardPage } from "./page-types";

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

const P1 = "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b";
const HOME = "6d2e3b9f-4c5e-4f7a-9b0c-1d2e3f4a5b6c";

const PROJECTS = [
  { id: P1, name: "Player One" },
  { id: HOME, name: "Home" },
];

const APPS: AppListRow[] = [
  {
    ok: true,
    key: "arc/arc-live",
    ref: { source: "arc", name: "arc-live" },
    title: "Live arc",
    description: "Live arc",
    places: ["page", "panel", "window"],
    views: [
      { id: "activity", title: "Activity" },
      { id: "organization", title: "Organization" },
      { id: "tasks", title: "Tasks" },
      { id: "decisions", title: "Decisions" },
    ],
    problems: [],
  },
  {
    ok: true,
    key: "arc/notes",
    ref: { source: "arc", name: "notes" },
    title: "Scratchpad",
    description: "Arc app without declared views",
    places: ["page"],
    views: [],
    problems: [],
  },
  {
    ok: true,
    key: `project/${P1}/spend-by-project`,
    ref: { source: "project", projectId: P1, name: "spend-by-project" },
    title: "Spend by project",
    description: "Spend tracker",
    places: ["page"],
    views: [],
    problems: [],
  },
  {
    ok: true,
    key: `project/${HOME}/reading-list`,
    ref: { source: "project", projectId: HOME, name: "reading-list" },
    title: "Reading list",
    description: "Saved articles",
    places: ["page"],
    views: [],
    problems: [],
  },
  {
    ok: true,
    key: `project/${HOME}/panel-only`,
    ref: { source: "project", projectId: HOME, name: "panel-only" },
    title: "Panel Only",
    description: "Not a page",
    places: ["panel"],
    views: [],
    problems: [],
  },
  {
    ok: false,
    key: `project/${HOME}/broken`,
    ref: { source: "project", projectId: HOME, name: "broken" },
    title: "broken",
    description: "",
    places: [],
    views: [],
    problems: ["app.json missing"],
  },
];

describe("AddTabDialog", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows apps with views only in their views group and apps without views in Apps, each with its origin", () => {
    render(
      <AddTabDialog
        open
        onOpenChange={vi.fn()}
        apps={APPS}
        projects={PROJECTS}
        existingItems={buildDefaultDashboardPage(true).items}
        onAdd={vi.fn()}
      />,
    );

    expect(screen.getByText("Arc's pages")).toBeInTheDocument();
    expect(screen.getByText("Live arc", { selector: "[cmdk-group-heading]" })).toBeInTheDocument();
    expect(screen.getByText("Apps")).toBeInTheDocument();

    // Declared views appear in the Live arc group, never as a whole app in Apps
    expect(screen.getByText("Activity")).toBeInTheDocument();
    expect(screen.getByText("Organization")).toBeInTheDocument();
    expect(screen.getByText("Tasks")).toBeInTheDocument();
    expect(screen.getByText("Decisions")).toBeInTheDocument();

    const appsGroup = screen.getByText("Apps").closest("[cmdk-group]") as HTMLElement;
    expect(within(appsGroup).queryByRole("option", { name: /Live arc/ })).toBeNull();

    // Apps without views (Arc's own and project apps) appear in Apps with their origin
    expect(within(appsGroup).getByRole("option", { name: /Scratchpad/ })).toHaveTextContent("Arc's own");
    expect(within(appsGroup).getByRole("option", { name: /Spend by project/ })).toHaveTextContent("Player One");
    expect(within(appsGroup).getByRole("option", { name: /Reading list/ })).toHaveTextContent("Home");

    // Panel-only and broken apps are excluded
    expect(screen.queryByText("Panel Only")).toBeNull();
    expect(screen.queryByText("broken")).toBeNull();
  });

  it("disables items already on the page with origin + On this page, blocking click, Enter, and arrow-key selection", () => {
    const onAdd = vi.fn();
    render(
      <AddTabDialog
        open
        onOpenChange={vi.fn()}
        apps={APPS}
        projects={PROJECTS}
        existingItems={buildDefaultDashboardPage(true).items}
        onAdd={onAdd}
      />,
    );

    // Existing items are disabled and keep their origin beside "On this page"
    const dashboardOption = screen.getByRole("option", { name: /Dashboard/ });
    expect(dashboardOption).toHaveAttribute("aria-disabled", "true");
    expect(dashboardOption).toHaveAttribute("data-disabled", "true");
    expect(dashboardOption).toHaveTextContent("Arc's page · On this page");

    const tasksOption = screen.getByRole("option", { name: /Tasks/ });
    expect(tasksOption).toHaveAttribute("aria-disabled", "true");
    expect(tasksOption).toHaveAttribute("data-disabled", "true");
    expect(tasksOption).toHaveTextContent("Live arc · On this page");

    // Clicking a disabled item does not move to the tab-name step
    fireEvent.click(tasksOption);
    expect(screen.queryByLabelText("Tab name")).toBeNull();

    // Arrow keys skip all disabled items and land only on enabled items; Enter selects the enabled item
    const search = screen.getByPlaceholderText("Search pages and apps");
    const scratchpadOption = screen.getByRole("option", { name: /Scratchpad/ });
    const spendOption = screen.getByRole("option", { name: /Spend by project/ });

    // First selectable item is Scratchpad (all 5 Dashboard/Live arc items above it are skipped)
    expect(scratchpadOption).toHaveAttribute("data-selected", "true");
    expect(dashboardOption).not.toHaveAttribute("data-selected", "true");
    expect(tasksOption).not.toHaveAttribute("data-selected", "true");

    // ArrowDown moves to the next enabled item (Spend by project); ArrowUp returns to Scratchpad without touching disabled items
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(spendOption).toHaveAttribute("data-selected", "true");
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(scratchpadOption).toHaveAttribute("data-selected", "true");
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(dashboardOption).not.toHaveAttribute("data-selected", "true");
    expect(tasksOption).not.toHaveAttribute("data-selected", "true");

    // Filtering down to a disabled-only match and pressing Enter does NOT select it
    fireEvent.change(search, { target: { value: "Tasks" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.queryByLabelText("Tab name")).toBeNull();
    expect(onAdd).not.toHaveBeenCalled();

    // Clearing filter and pressing Enter on the enabled item advances to the tab-name step
    fireEvent.change(search, { target: { value: "Spend" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.getByText("Add Spend by project")).toBeInTheDocument();
  });

  it("filters entries as you type and adds the chosen tab with its pre-filled or edited name", async () => {
    const onAdd = vi.fn().mockResolvedValue(true);
    const onOpenChange = vi.fn();

    render(
      <AddTabDialog
        open
        onOpenChange={onOpenChange}
        apps={APPS}
        projects={PROJECTS}
        existingItems={buildDefaultDashboardPage(true).items}
        onAdd={onAdd}
      />,
    );

    const search = screen.getByPlaceholderText("Search pages and apps");
    fireEvent.change(search, { target: { value: "Spend" } });

    expect(screen.getByText("Spend by project")).toBeInTheDocument();
    expect(screen.queryByText("Organization")).toBeNull();

    // Pick Spend by project -> moves to tab-name step (without Works in)
    fireEvent.click(screen.getByText("Spend by project"));
    expect(screen.getByText("Add Spend by project")).toBeInTheDocument();
    expect(screen.queryByText("Works in")).toBeNull();

    const nameInput = screen.getByLabelText("Tab name") as HTMLInputElement;
    expect(nameInput.value).toBe("Spend by project");

    fireEvent.change(nameInput, { target: { value: "Spend" } });
    fireEvent.click(screen.getByRole("button", { name: "Add tab" }));

    await waitFor(() =>
      expect(onAdd).toHaveBeenCalledWith({
        id: "spend",
        title: "Spend",
        scope: "project",
        what: {
          kind: "app",
          ref: { source: "project", projectId: P1, name: "spend-by-project" },
        },
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("generates a unique slug id when a new tab is given a name matching an existing tab's id", async () => {
    const onAdd = vi.fn().mockResolvedValue(true);
    render(
      <AddTabDialog
        open
        onOpenChange={vi.fn()}
        apps={APPS}
        projects={PROJECTS}
        existingItems={buildDefaultDashboardPage(true).items}
        onAdd={onAdd}
      />,
    );

    fireEvent.click(screen.getByText("Spend by project"));
    const nameInput = screen.getByLabelText("Tab name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Tasks" } });
    fireEvent.click(screen.getByRole("button", { name: "Add tab" }));

    await waitFor(() =>
      expect(onAdd).toHaveBeenCalledWith({
        id: "tasks-2",
        title: "Tasks",
        scope: "project",
        what: {
          kind: "app",
          ref: { source: "project", projectId: P1, name: "spend-by-project" },
        },
      }),
    );
  });
});
