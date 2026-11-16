/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    request: vi.fn(),
    on: vi.fn(),
  },
  openWithPrompt: vi.fn(),
  eventHandler: null as ((event: unknown) => void) | null,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt }),
}));
vi.mock("@/components/skills/SkillPreviewModal", () => ({
  default: ({ skill, scope }: { skill: { name: string } | null; scope: unknown }) =>
    skill ? (
      <output aria-label="Preview scope">
        {skill.name}:{JSON.stringify(scope)}
      </output>
    ) : null,
}));

import ProjectSkillsPanel from "@/pages/projects/ProjectSkillsPanel";

const project = {
  id: "project-a",
  name: "Client Launch",
  description: "Launch work",
  avatar: { kind: "default" as const },
  defaultWorkspaceId: null,
  parentId: null,
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-12T00:00:00.000Z",
  counts: {
    agent: 0,
    workspace: 0,
    memory: 0,
    job: 0,
    flow: 0,
    scheduled_task: 0,
    contact_list: 0,
    team: 0,
  },
};

function skill(
  name: string,
  visibility: "force" | "hint" | "search" | "routed" = "search",
) {
  return {
    projectId: project.id,
    name,
    library: visibility === "routed" ? ("skill-data" as const) : ("skills" as const),
    visibility,
    updatedAt: "2026-07-14T08:00:00.000Z",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.eventHandler = null;
  state.gateway.on.mockImplementation((_name, handler) => {
    state.eventHandler = handler;
    return () => {};
  });
  state.gateway.request.mockResolvedValue({
    ok: true,
    payload: { items: [], nextCursor: null },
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
});

describe("ProjectSkillsPanel", () => {
  it("lists metadata, labels visibility, and previews in project scope", async () => {
    state.gateway.request.mockResolvedValue({
      ok: true,
      payload: {
        items: [skill("launch-guide", "force"), skill("launch-copy", "routed")],
        nextCursor: null,
      },
    });

    render(<ProjectSkillsPanel project={project} />);

    expect(await screen.findByText("launch-guide")).toBeInTheDocument();
    expect(screen.getByText("Always loaded")).toBeInTheDocument();
    expect(screen.getByText("Routed only")).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenCalledWith("project.skills.list", {
      projectId: project.id,
      query: undefined,
      limit: 50,
    });

    fireEvent.change(screen.getByLabelText("Visibility for launch-guide"), {
      target: { value: "hint" },
    });
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith(
        "project.skills.visibility",
        {
          projectId: project.id,
          name: "launch-guide",
          visibility: "hint",
        },
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Preview launch-copy" }));
    expect(screen.getByLabelText("Preview scope")).toHaveTextContent(
      `launch-copy:{"kind":"project","projectId":"${project.id}","library":"skill-data"}`,
    );
  });

  it("uses server-side search and exposes loading, error, and empty states", async () => {
    state.gateway.request
      .mockResolvedValueOnce({
        ok: true,
        payload: { items: [], nextCursor: null },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { message: "Skills unavailable" },
      });

    render(<ProjectSkillsPanel project={project} />);

    expect(await screen.findByText("No project skills yet")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search project skills"), {
      target: { value: "missing" },
    });

    expect(await screen.findByText("Skills unavailable")).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenLastCalledWith(
      "project.skills.list",
      {
        projectId: project.id,
        query: "missing",
        limit: 50,
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear project skill search" }));
    expect(screen.getByLabelText("Search project skills")).toHaveValue("");
    expect(screen.getByLabelText("Search project skills")).toHaveFocus();
  });

  it("loads cursor pages as the list scrolls", async () => {
    state.gateway.request.mockImplementation((_method, params) => {
      const input = params as { cursor?: string };
      return Promise.resolve(
        input.cursor
          ? {
              ok: true,
              payload: { items: [skill("second-page")], nextCursor: null },
            }
          : {
              ok: true,
              payload: { items: [skill("first-page")], nextCursor: "page-2" },
            },
      );
    });

    render(<ProjectSkillsPanel project={project} />);
    expect(await screen.findByText("first-page")).toBeInTheDocument();

    const list = screen.getByTestId("project-skills-list");
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 500 },
      scrollTop: { configurable: true, value: 450 },
    });
    fireEvent.scroll(list);

    expect(await screen.findByText("second-page")).toBeInTheDocument();
    expect(state.gateway.request).toHaveBeenLastCalledWith(
      "project.skills.list",
      expect.objectContaining({ cursor: "page-2" }),
    );
  });

  it("refreshes only for matching project skill events", async () => {
    render(<ProjectSkillsPanel project={project} />);
    await screen.findByText("No project skills yet");
    const initialCalls = state.gateway.request.mock.calls.length;

    act(() => {
      state.eventHandler?.({
        action: "skills_changed",
        projectIds: ["another-project"],
      });
    });
    await Promise.resolve();
    expect(state.gateway.request).toHaveBeenCalledTimes(initialCalls);

    act(() => {
      state.eventHandler?.({
        action: "skills_changed",
        projectIds: [project.id],
      });
    });
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledTimes(initialCalls + 1),
    );
  });

  it("ignores a stale response after the selected project changes", async () => {
    let resolveA: ((value: unknown) => void) | undefined;
    let resolveB: ((value: unknown) => void) | undefined;
    state.gateway.request.mockImplementation((_method, params) => {
      const input = params as { projectId: string };
      return new Promise((resolve) => {
        if (input.projectId === project.id) resolveA = resolve;
        else resolveB = resolve;
      });
    });
    const projectB = { ...project, id: "project-b", name: "Second Project" };
    const { rerender } = render(<ProjectSkillsPanel project={project} />);
    await waitFor(() => expect(resolveA).toBeTypeOf("function"));

    rerender(<ProjectSkillsPanel project={projectB} />);
    await waitFor(() => expect(resolveB).toBeTypeOf("function"));
    resolveB?.({
      ok: true,
      payload: { items: [{ ...skill("current"), projectId: projectB.id }], nextCursor: null },
    });
    expect(await screen.findByText("current")).toBeInTheDocument();

    resolveA?.({
      ok: true,
      payload: { items: [skill("stale")], nextCursor: null },
    });
    await Promise.resolve();
    expect(screen.queryByText("stale")).not.toBeInTheDocument();
    expect(screen.getByText("current")).toBeInTheDocument();
  });

  it("starts first-principles create, import, and edit workflows and confirms recoverable removal", async () => {
    state.gateway.request.mockResolvedValue({
      ok: true,
      payload: { items: [skill("launch-guide")], nextCursor: null },
    });
    render(<ProjectSkillsPanel project={project} />);
    await screen.findByText("launch-guide");

    fireEvent.click(screen.getByRole("button", { name: "Create skill" }));
    fireEvent.click(screen.getByRole("button", { name: "Import skill" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit launch-guide" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove launch-guide" }));

    expect(screen.getByRole("alertdialog")).toHaveTextContent("launch-guide");
    expect(screen.getByRole("alertdialog")).toHaveTextContent(project.name);
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "recoverable trash",
    );
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));

    expect(state.openWithPrompt).toHaveBeenCalledTimes(3);
    for (const [prompt, options] of state.openWithPrompt.mock.calls) {
      expect(prompt).toContain("Load the skill-router skill");
      expect(prompt).toContain(project.id);
      expect(options).toEqual({ mode: "send" });
    }
    expect(state.openWithPrompt.mock.calls[2][0]).toContain("launch-guide");
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith(
        "project.skills.trash",
        {
          projectId: project.id,
          name: "launch-guide",
          library: "skills",
        },
      ),
    );
    expect(screen.queryByText("launch-guide")).not.toBeInTheDocument();
  });
});
