/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  value: {
    enabled: true,
    projects: [],
    selectedProject: null,
    selectedProjectId: "project-1",
    setSelectedProjectId: vi.fn(),
  } as Record<string, unknown>,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.value }));

import { ProjectSelector } from "@/components/ProjectSelector";

const project = {
  id: "project-1",
  name: "Client Launch",
  description: null,
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-11T00:00:00.000Z",
  counts: {
    agent: 0,
    workspace: 0,
    memory: 0,
    job: 0,
    flow: 0,
    scheduled_task: 0,
    contact_list: 0,
  },
};

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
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
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  state.value = {
    enabled: true,
    projects: [project],
    selectedProject: project,
    selectedProjectId: project.id,
    setSelectedProjectId: vi.fn(),
  };
});

function renderSelector(props?: { collapsed?: boolean; mobile?: boolean }) {
  return render(
    <MemoryRouter>
      <ProjectSelector {...props} />
    </MemoryRouter>,
  );
}

describe("ProjectSelector", () => {
  it("is absent when the gateway has no project capability", () => {
    state.value = { ...state.value, enabled: false };
    const { container } = renderSelector();
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the selected project name in expanded and mobile layouts", () => {
    const { unmount } = renderSelector();
    expect(screen.getByRole("button")).toHaveTextContent("Client Launch");
    unmount();
    renderSelector({ mobile: true });
    expect(screen.getByRole("button")).toHaveTextContent("Client Launch");
  });

  it("expands the project picker inline in the mobile menu", async () => {
    const secondProject = {
      ...project,
      id: "project-2",
      name: "Second Project",
    };
    state.value = {
      ...state.value,
      projects: [project, secondProject],
      selectedProject: project,
      selectedProjectId: project.id,
    };
    renderSelector({ mobile: true });

    const trigger = screen.getByRole("button", { name: /Client Launch/i });
    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger.querySelector(".lucide-chevron-down")).not.toBeNull();
    const search = await screen.findByPlaceholderText("Search projects...");
    expect(search.closest("#mobile-project-picker")).not.toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("option", { name: "Second Project" }));
    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith(
      secondProject.id,
    );
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByPlaceholderText("Search projects..."),
    ).not.toBeInTheDocument();
  });

  it("uses the selected project as the accessible label when collapsed", () => {
    renderSelector({ collapsed: true });
    expect(
      screen.getByRole("button", { name: "Client Launch" }),
    ).not.toHaveAttribute("title");
    expect(screen.queryByText("Client Launch")).not.toBeInTheDocument();
  });

  it("only shows the selector tooltip for project names over 40 characters", () => {
    const longName = "Project with a selected name longer than forty characters";
    state.value = {
      ...state.value,
      selectedProject: { ...project, name: longName },
    };
    renderSelector();
    expect(
      screen.getByRole("button", { name: new RegExp(longName) }),
    ).toHaveAttribute("title", longName);
  });

  it("searches and incrementally reveals projects as the list is scrolled", async () => {
    const longProjectName =
      "Project with a deliberately long name for tooltip coverage";
    const projects = Array.from({ length: 45 }, (_, index) => ({
      ...project,
      id: `project-${index + 1}`,
      name:
        index === 29
          ? longProjectName
          : `Project ${String(index + 1).padStart(2, "0")}`,
    }));
    state.value = {
      ...state.value,
      projects,
      selectedProject: projects[0],
      selectedProjectId: projects[0].id,
    };
    renderSelector();

    fireEvent.click(screen.getByRole("button", { name: /Project 01/i }));
    expect(
      await screen.findByPlaceholderText("Search projects..."),
    ).toBeInTheDocument();
    expect(screen.getByText("Project 20")).toBeInTheDocument();
    expect(screen.queryByText("Project 21")).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Project 02" })).toHaveClass(
      "cursor-pointer",
      "rounded-none",
      "w-full",
    );
    expect(screen.getByRole("option", { name: "Project 02" }).parentElement).toHaveClass(
      "w-full",
    );
    expect(screen.getByRole("option", { name: "Project 02" })).not.toHaveAttribute(
      "title",
    );
    expect(
      screen.getByRole("button", { name: "Pin Project 02" }),
    ).toHaveClass("cursor-pointer");
    expect(
      screen
        .getByRole("option", { name: "Project 02" })
        .querySelector(".lucide-check"),
    ).toBeNull();

    const list = screen.getByRole("listbox");
    expect(list).toHaveClass("max-h-[calc(90dvh-5.5rem)]");
    expect(list).toHaveClass("scrollbar-none");
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 500 },
      scrollTop: { configurable: true, value: 450 },
    });
    fireEvent.scroll(list);
    expect(
      list.parentElement?.querySelector("[data-overlay-scrollbar]"),
    ).toHaveClass("opacity-100");
    await waitFor(() =>
      expect(screen.getByText("Project 21")).toBeInTheDocument(),
    );
    expect(screen.getByText("Project 40")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: longProjectName })).toHaveAttribute(
      "title",
      longProjectName,
    );
    expect(screen.queryByText("Project 41")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Next project page" }),
    ).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Search projects..."), {
      target: { value: "Project 45" },
    });
    await waitFor(() =>
      expect(screen.getByText("Project 45")).toBeInTheDocument(),
    );
    expect(screen.queryByText("Project 21")).not.toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText("Search projects...");
    const clearButton = screen.getByRole("button", {
      name: "Clear project search",
    });
    expect(clearButton).toHaveClass("cursor-pointer");
    expect(clearButton.firstElementChild).toHaveClass(
      "rounded-full",
      "bg-muted",
    );
    fireEvent.click(clearButton);
    expect(searchInput).toHaveValue("");
    expect(searchInput).toHaveFocus();
    expect(
      screen.getByRole("option", { name: /Project 01/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Clear project search" }),
    ).not.toBeInTheDocument();
  }, 10_000);

  it("does not add search chrome to a short project list", async () => {
    renderSelector();
    const trigger = screen.getByRole("button", { name: /Client Launch/i });
    fireEvent.click(trigger);
    const manageButton = await screen.findByText("Manage Project");
    const panel = manageButton.closest('[role="dialog"]');
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveClass("bg-sidebar-accent");
    expect(trigger).toHaveClass("px-2.5", "py-1.5", "text-sm", "font-normal");
    expect(trigger).not.toHaveClass("min-h-11");
    expect(trigger.querySelector(".lucide-chevron-right")).not.toBeNull();
    expect(panel).toHaveAttribute("data-align", "start");
    expect(panel).toHaveClass("max-h-[90dvh]", "w-96");
    expect(manageButton.parentElement).toHaveClass("grid-cols-2");
    expect(panel?.querySelector("[cmdk-root]")).toHaveClass("rounded-none");
    expect(manageButton).toHaveClass("cursor-pointer");
    expect(screen.getByText("Create Project")).toHaveClass("cursor-pointer");
    const projectOption = screen.getByRole("option", { name: "Client Launch" });
    expect(screen.getByRole("listbox")).toHaveClass("w-full");
    expect(projectOption).toHaveClass("w-full");
    expect(projectOption.parentElement).toHaveClass("w-full");
    fireEvent.pointerMove(projectOption);
    expect(projectOption).toHaveAttribute("data-selected", "true");
    fireEvent.mouseEnter(manageButton.parentElement!);
    expect(projectOption).toHaveAttribute("data-selected", "false");
    expect(
      screen.queryByPlaceholderText("Search projects..."),
    ).not.toBeInTheDocument();
  });

  it("persists pinned projects and keeps them at the start of the list", async () => {
    const projects = Array.from({ length: 25 }, (_, index) => ({
      ...project,
      id: `project-${index + 1}`,
      name: `Project ${String(index + 1).padStart(2, "0")}`,
    }));
    state.value = {
      ...state.value,
      projects,
      selectedProject: projects[0],
      selectedProjectId: projects[0].id,
    };
    const firstRender = renderSelector();

    fireEvent.click(screen.getByRole("button", { name: /Project 01/i }));
    expect((await screen.findAllByRole("option"))[0]).toHaveTextContent(
      "Project 01",
    );
    fireEvent.click(screen.getByRole("button", { name: "Pin Project 20" }));

    await waitFor(() =>
      expect(screen.getAllByRole("option")[0]).toHaveTextContent("Project 20"),
    );
    const unpinButton = screen.getByRole("button", {
      name: "Unpin Project 20",
    });
    expect(unpinButton).toHaveClass("text-primary");
    expect(unpinButton).toHaveClass("w-9");
    expect(unpinButton.closest('[role="option"]')).toHaveClass("pr-0");
    expect(unpinButton.querySelector("svg")).toHaveClass("fill-current");
    expect(state.value.setSelectedProjectId).not.toHaveBeenCalled();
    expect(localStorage.getItem("aa:pinnedProjectIds")).toBe('["project-20"]');

    firstRender.unmount();
    renderSelector();
    fireEvent.click(screen.getByRole("button", { name: /Project 01/i }));
    expect((await screen.findAllByRole("option"))[0]).toHaveTextContent(
      "Project 20",
    );
  });

  it("orders pinned and unpinned projects by most recent use", async () => {
    const projects = [
      { ...project, id: "project-alpha", name: "Alpha" },
      { ...project, id: "project-beta", name: "Beta" },
      { ...project, id: "project-gamma", name: "Gamma" },
      { ...project, id: "project-unused", name: "Unused" },
    ];
    localStorage.setItem("aa:pinnedProjectIds", '["project-beta"]');
    localStorage.setItem(
      "aa:recentProjectUsage",
      JSON.stringify({
        "project-alpha": 100,
        "project-beta": 200,
        "project-gamma": 300,
      }),
    );
    state.value = {
      ...state.value,
      projects,
      selectedProject: projects[2],
      selectedProjectId: projects[2].id,
    };
    renderSelector();

    fireEvent.click(screen.getByRole("button", { name: /Gamma/i }));
    expect(
      (await screen.findAllByRole("option")).map((option) => option.textContent),
    ).toEqual(["Beta", "Gamma", "Alpha", "Unused"]);
  });
});
