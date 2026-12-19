/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

  it("shows three groups (Arc's pages, declared app views, and page-capable apps) with each entry's origin", () => {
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

    // Declared views appear with origin
    expect(screen.getByText("Activity")).toBeInTheDocument();
    expect(screen.getByText("Organization")).toBeInTheDocument();
    expect(screen.getByText("Tasks")).toBeInTheDocument();
    expect(screen.getByText("Decisions")).toBeInTheDocument();

    // Page-capable project app shows its project origin; panel-only and broken apps are excluded
    expect(screen.getByText("Spend by project")).toBeInTheDocument();
    expect(screen.getByText("Player One")).toBeInTheDocument();
    expect(screen.queryByText("Panel Only")).toBeNull();
    expect(screen.queryByText("broken")).toBeNull();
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

  it("generates a unique slug id when adding a second tab with a colliding title", async () => {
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

    fireEvent.click(screen.getByText("Tasks"));
    fireEvent.click(screen.getByRole("button", { name: "Add tab" }));

    await waitFor(() =>
      expect(onAdd).toHaveBeenCalledWith({
        id: "tasks-2",
        title: "Tasks",
        scope: "project",
        what: {
          kind: "app",
          ref: { source: "arc", name: "arc-live" },
          view: "tasks",
        },
      }),
    );
  });
});
