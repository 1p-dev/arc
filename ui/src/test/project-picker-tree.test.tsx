/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ pinnedProjectIds: new Set<string>() }));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ pinnedProjectIds: state.pinnedProjectIds }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));

import { ProjectPickerPanel, type ProjectPickerItem } from "@/components/ProjectPicker";

/**
 * Every picker built on the shared list (moving a chat, Sidekick's scope, the
 * selection bar, the Parent project field) draws the same tree
 * (planning/projects/project-parents.md, U1; the mock's section 2).
 */
const PROJECTS: ProjectPickerItem[] = [
  { id: "house", name: "House move", parentId: null },
  { id: "acme", name: "Acme Ltd", parentId: "europe" },
  { id: "beta", name: "Beta GmbH", parentId: "g1" },
  { id: "europe", name: "Europe", parentId: "g1" },
  { id: "g1", name: "Northwind Holding", parentId: null },
];

function renderPanel(props: Partial<Parameters<typeof ProjectPickerPanel>[0]> = {}) {
  const onChange = vi.fn();
  render(
    <ProjectPickerPanel
      projects={PROJECTS}
      onChange={onChange}
      onRequestClose={() => undefined}
      {...props}
    />,
  );
  return { onChange };
}

function treeRows() {
  return [...document.querySelectorAll<HTMLButtonElement>("[data-project-tree-depth]")].map((row) => [
    row.textContent,
    row.getAttribute("data-project-tree-depth"),
  ]);
}

beforeEach(() => {
  localStorage.clear();
  state.pinnedProjectIds = new Set();
});

describe("ProjectPickerPanel's project tree", () => {
  it("every picker indents children under their parent", () => {
    renderPanel();

    expect(treeRows()).toEqual([
      ["House move", "0"],
      ["Northwind Holding", "0"],
      ["Beta GmbH", "1"],
      ["Europe", "1"],
      ["Acme Ltd", "2"],
    ]);
    // The mock's step: 18px a level from the list's 8px inset, with the
    // hairline under the parent's 20px avatar.
    expect(screen.getByRole("button", { name: "Europe" })).toHaveClass("pl-[26px]", "before:left-[18px]", "before:bg-input");
    expect(screen.getByRole("button", { name: "Acme Ltd" })).toHaveClass("pl-[44px]", "before:left-[36px]");
    expect(screen.getByRole("button", { name: "Northwind Holding" })).not.toHaveClass("before:w-px");
  });

  it("a search match shows with its ancestors above it", () => {
    renderPanel();
    fireEvent.change(screen.getByLabelText("Search projects"), { target: { value: "acme" } });

    expect(treeRows()).toEqual([
      ["Northwind Holding", "0"],
      ["Europe", "1"],
      ["Acme Ltd", "2"],
    ]);
  });

  it("leaves out the chat's own project and keeps its parents in place", () => {
    renderPanel({ excludeIds: ["acme"] });

    expect(treeRows().map(([name]) => name)).toEqual(["House move", "Northwind Holding", "Beta GmbH", "Europe"]);
  });

  it("keeps an excluded parent above its children, and it cannot be chosen", () => {
    const { onChange } = renderPanel({ excludeIds: ["europe"] });

    expect(treeRows()).toEqual([
      ["House move", "0"],
      ["Northwind Holding", "0"],
      ["Beta GmbH", "1"],
      ["Europe", "1"],
      ["Acme Ltd", "2"],
    ]);
    const europe = screen.getByRole("button", { name: "Europe" });
    expect(europe).toBeDisabled();
    fireEvent.click(europe);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Acme Ltd" }));
    expect(onChange).toHaveBeenCalledWith("acme");
  });

  it("a screen reader hears each indented row's path, and why the excluded row can't be chosen", () => {
    renderPanel({ excludeIds: ["europe"] });

    expect(screen.getByRole("button", { name: "Acme Ltd" })).toHaveAccessibleDescription(
      "In Northwind Holding › Europe",
    );
    expect(screen.getByRole("button", { name: "Europe" })).toHaveAccessibleDescription(
      "In Northwind Holding. The current project",
    );
    expect(screen.getByRole("button", { name: "House move" })).not.toHaveAttribute("aria-describedby");
  });

  it("separates the pinned groups by their top-level project only", () => {
    state.pinnedProjectIds = new Set(["g1", "acme"]);
    renderPanel();

    expect(treeRows().map(([name]) => name)).toEqual(["Northwind Holding", "Beta GmbH", "Europe", "Acme Ltd", "House move"]);
    const separators = screen.getAllByTestId("pinned-projects-separator");
    expect(separators).toHaveLength(1);
    expect(separators[0].nextElementSibling).toHaveTextContent("House move");
  });
});
