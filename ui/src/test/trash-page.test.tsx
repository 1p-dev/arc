/** @vitest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { request: vi.fn() },
  continueSession: vi.fn(),
  listTrashedChats: vi.fn(),
  listAllTrashedChats: vi.fn(),
  prepareTrashedChatForView: vi.fn(),
  restoreChatFromTrash: vi.fn(),
  permanentlyDeleteChat: vi.fn(),
  orchestrationHandler: null as null | ((event: Record<string, unknown>) => void),
  intersectionCallback: null as IntersectionObserverCallback | null,
  intersectionOptions: undefined as IntersectionObserverInit | undefined,
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    custom: vi.fn(),
    dismiss: vi.fn(),
  },
  projects: [
    { id: "project-a", name: "Alpha project" },
    { id: "project-b", name: "Beta project" },
  ],
  pinnedProjectIds: new Set<string>(),
  recentProjectUsage: {} as Record<string, number>,
  animationFrames: new Map<number, FrameRequestCallback>(),
  nextAnimationFrameId: 1,
  project: {
    enabled: true,
    ready: true,
    allProjects: true,
    scopeProjectId: undefined as string | undefined,
    lastProjectId: "project-a",
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: Record<string, unknown>) => void) => {
    state.orchestrationHandler = handler;
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    ...state.project,
    selectedProject: state.project.allProjects ? null : { id: "project-a", name: "Alpha project" },
    projects: state.projects,
    pinnedProjectIds: state.pinnedProjectIds,
  }),
}));

vi.mock("@/hooks/useRecentProjects", () => ({
  useRecentProjects: () => state.recentProjectUsage,
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ continueSession: state.continueSession }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    openWithPrompt: vi.fn(),
    activeDefinition: { prompts: [] },
  }),
  useAssistDefinition: vi.fn(),
}));

vi.mock("@/lib/chat-trash", () => ({
  isChatTrashLifecycleAction: (action: unknown) => action === "trash" || action === "restore" || action === "purge",
  listTrashedChats: (...args: unknown[]) => state.listTrashedChats(...args),
  listAllTrashedChats: (...args: unknown[]) => state.listAllTrashedChats(...args),
  prepareTrashedChatForView: (...args: unknown[]) => state.prepareTrashedChatForView(...args),
  restoreChatFromTrash: (...args: unknown[]) => state.restoreChatFromTrash(...args),
  permanentlyDeleteChat: (...args: unknown[]) => state.permanentlyDeleteChat(...args),
  trashSubtreeRoots: (items: Array<{ parentKey: string | null }>) => items.filter((item) => !item.parentKey),
}));

vi.mock("sonner", () => ({
  Toaster: () => null,
  toast: state.toast,
}));

import { TrashActionProvider } from "@/contexts/TrashActionContext";
import Trash from "@/pages/Trash";

function trashedChat(index: number, projectId = "project-a") {
  const sessionKey = `agent:main:aa:trash-${index}`;
  return {
    type: "chat" as const,
    key: sessionKey,
    parentKey: null,
    parentRelation: null,
    sessionKey,
    sessionId: `session-${index}`,
    agentId: "main",
    projectId,
    title: `${projectId === "project-a" ? "Alpha" : "Beta"} chat ${index}`,
    deletedAt: `2026-07-18T12:${String(index).padStart(2, "0")}:00.000Z`,
    generationIds: [`session-${index}`],
    lineageStatus: "complete" as const,
  };
}

const projectCounts = [
  { projectId: "project-a", count: 35 },
  { projectId: "project-b", count: 1 },
];

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/trash"]}>
      <TrashActionProvider>
        <Trash />
      </TrashActionProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.orchestrationHandler = null;
  state.intersectionCallback = null;
  state.intersectionOptions = undefined;
  state.projects = [
    { id: "project-a", name: "Alpha project" },
    { id: "project-b", name: "Beta project" },
  ];
  state.pinnedProjectIds = new Set();
  state.recentProjectUsage = {};
  state.animationFrames.clear();
  state.nextAnimationFrameId = 1;
  state.project.enabled = true;
  state.project.ready = true;
  state.project.allProjects = true;
  state.project.scopeProjectId = undefined;
  state.project.lastProjectId = "project-a";
  state.prepareTrashedChatForView.mockResolvedValue(undefined);
  state.restoreChatFromTrash.mockResolvedValue(1);
  state.permanentlyDeleteChat.mockResolvedValue(1);
  state.listAllTrashedChats.mockResolvedValue({
    sessions: [trashedChat(0)],
    total: 1,
    projectCounts,
  });
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        state.intersectionCallback = callback;
        state.intersectionOptions = options;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    const id = state.nextAnimationFrameId++;
    state.animationFrames.set(id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    state.animationFrames.delete(id);
  });
});

describe("Trash page", () => {
  it("follows the global ProjectContext scope and has no duplicate All-projects control", async () => {
    const alpha = trashedChat(0);
    const beta = trashedChat(1, "project-b");
    state.listTrashedChats.mockImplementation(async (_gateway, options: { projectId?: string }) => (
      options.projectId
        ? { sessions: [alpha], total: 1, projectCounts }
        : { sessions: [alpha, beta], total: 2, projectCounts }
    ));

    state.project.allProjects = false;
    state.project.scopeProjectId = "project-a";
    const view = renderPage();

    expect(await screen.findByText("Alpha chat 0")).toBeInTheDocument();
    expect(screen.queryByText("Beta chat 1")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "All projects" })).not.toBeInTheDocument();
    expect(state.listTrashedChats).toHaveBeenCalledWith(state.gateway, {
      projectId: "project-a",
      limit: 30,
      skip: 0,
    });

    state.project.allProjects = true;
    state.project.scopeProjectId = undefined;
    view.rerender(
      <MemoryRouter initialEntries={["/trash"]}>
        <TrashActionProvider><Trash /></TrashActionProvider>
      </MemoryRouter>,
    );

    expect(screen.queryByText("Alpha chat 0")).not.toBeInTheDocument();
    expect(await screen.findByText("Beta chat 1")).toBeInTheDocument();
    expect(state.listTrashedChats).toHaveBeenLastCalledWith(state.gateway, {
      projectId: undefined,
      limit: 30,
      skip: 0,
    });
    expect(screen.getByRole("heading", { name: "Beta project" })).toBeInTheDocument();
  });

  it("gates unresolved scope without painting cached rows or requesting globally", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0)], total: 1, projectCounts,
    });
    const view = renderPage();
    expect(await screen.findByText("Alpha chat 0")).toBeInTheDocument();
    state.listTrashedChats.mockClear();

    state.project.ready = false;
    view.rerender(
      <MemoryRouter initialEntries={["/trash"]}>
        <TrashActionProvider><Trash /></TrashActionProvider>
      </MemoryRouter>,
    );

    expect(screen.queryByText("Alpha chat 0")).not.toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.listTrashedChats).not.toHaveBeenCalled();
  });

  it("keeps Projects-disabled Trash global without All-projects chrome", async () => {
    state.project.enabled = false;
    state.project.allProjects = false;
    state.listTrashedChats.mockResolvedValue({ sessions: [], total: 0, projectCounts: [] });
    renderPage();

    await waitFor(() => expect(state.listTrashedChats).toHaveBeenCalledWith(
      state.gateway,
      expect.objectContaining({ projectId: undefined }),
    ));
    expect(screen.queryByText("All projects")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "All projects" })).not.toBeInTheDocument();
  });

  it("coalesces bursts of Trash update events into one bounded refresh", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0)],
      total: 1,
      projectCounts,
    });

    renderPage();

    expect(await screen.findByText("Alpha chat 0")).toBeInTheDocument();
    expect(state.listTrashedChats).toHaveBeenCalledTimes(1);

    act(() => {
      for (let index = 0; index < 5; index += 1) {
        state.orchestrationHandler?.({
          type: "session_index.updated",
          payload: { action: "trash" },
        });
      }
    });

    expect(state.listTrashedChats).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(state.listTrashedChats).toHaveBeenCalledTimes(2));
  });

  it("loads the next server page with skip when the sentinel enters the preload margin", async () => {
    const firstPage = Array.from({ length: 30 }, (_, index) => trashedChat(index));
    state.listTrashedChats.mockImplementation(async (_gateway, options: { skip: number }) => (
      options.skip === 0
        ? { sessions: firstPage, total: 31, projectCounts }
        : { sessions: [trashedChat(30)], total: 31, projectCounts }
    ));

    renderPage();

    expect(await screen.findByText("Alpha chat 29")).toBeInTheDocument();
    await waitFor(() => expect(state.intersectionCallback).not.toBeNull());
    expect(state.intersectionOptions?.rootMargin).toBe("500px");

    act(() => {
      state.intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    expect(await screen.findByText("Alpha chat 30")).toBeInTheDocument();
    expect(state.listTrashedChats).toHaveBeenLastCalledWith(state.gateway, {
      projectId: undefined,
      limit: 30,
      skip: 30,
    });
  });

  it("advances the server cursor when a changing page repeats a visible row", async () => {
    const firstPage = Array.from({ length: 30 }, (_, index) => trashedChat(index));
    state.listTrashedChats.mockImplementation(async (_gateway, options: { skip: number }) => {
      if (options.skip === 0) return { sessions: firstPage, total: 32, projectCounts };
      if (options.skip === 30) return { sessions: [firstPage[29]], total: 32, projectCounts };
      return { sessions: [trashedChat(31)], total: 32, projectCounts };
    });

    renderPage();

    expect(await screen.findByText("Alpha chat 29")).toBeInTheDocument();
    await waitFor(() => expect(state.intersectionCallback).not.toBeNull());

    await act(async () => {
      state.intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await Promise.resolve();
    });
    await waitFor(() => expect(state.listTrashedChats).toHaveBeenCalledTimes(2));

    await act(async () => {
      state.intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await Promise.resolve();
    });

    expect(await screen.findByText("Alpha chat 31")).toBeInTheDocument();
    expect(state.listTrashedChats).toHaveBeenLastCalledWith(state.gateway, {
      projectId: undefined,
      limit: 30,
      skip: 31,
    });
  });

  it("keeps loading after layout while the sentinel remains inside the preload margin", async () => {
    const firstPage = Array.from({ length: 30 }, (_, index) => trashedChat(index));
    state.listTrashedChats.mockImplementation(async (_gateway, options: { skip: number }) => (
      options.skip === 0
        ? { sessions: firstPage, total: 31, projectCounts }
        : { sessions: [trashedChat(30)], total: 31, projectCounts }
    ));

    renderPage();

    expect(await screen.findByText("Alpha chat 29")).toBeInTheDocument();
    await waitFor(() => expect(state.animationFrames.size).toBeGreaterThan(0));
    const [frameId, frame] = [...state.animationFrames.entries()][0];
    state.animationFrames.delete(frameId);

    act(() => frame(0));

    expect(await screen.findByText("Alpha chat 30")).toBeInTheDocument();
    expect(state.listTrashedChats).toHaveBeenLastCalledWith(state.gateway, {
      projectId: undefined,
      limit: 30,
      skip: 30,
    });
  });

  it("orders All-project groups like the Project selector", async () => {
    const alpha = trashedChat(0);
    const beta = trashedChat(1, "project-b");
    const gamma = {
      ...trashedChat(2, "project-c"),
      title: "Gamma chat 2",
    };
    state.projects = [
      { id: "project-a", name: "Alpha project" },
      { id: "project-b", name: "Beta project" },
      { id: "project-c", name: "Gamma project" },
    ];
    state.pinnedProjectIds = new Set(["project-b"]);
    state.recentProjectUsage = {
      "project-a": 200,
      "project-b": 100,
      "project-c": 300,
    };
    state.listTrashedChats.mockImplementation(async (_gateway, options: { projectId?: string }) => (
      options.projectId
        ? { sessions: [alpha], total: 1, projectCounts }
        : {
            sessions: [alpha, beta, gamma],
            total: 3,
            projectCounts: [
              ...projectCounts,
              { projectId: "project-c", count: 1 },
            ],
          }
    ));

    renderPage();

    await screen.findByText("Gamma chat 2");

    expect(screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent))
      .toEqual(["Beta project", "Gamma project", "Alpha project"]);
  });

  it("drag-selects rows without a select-all control and exposes selection actions", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0), trashedChat(1), trashedChat(2)],
      total: 3,
      projectCounts,
    });

    renderPage();

    const first = await screen.findByRole("checkbox", { name: "Select Alpha chat 0" });
    const second = screen.getByRole("checkbox", { name: "Select Alpha chat 1" });
    // An unticked box has the shared checkbox's edge, which can be seen in light and dark.
    expect(first.firstElementChild).toHaveClass("border-[hsl(var(--switch-off))]");
    expect(screen.queryByRole("checkbox", { name: /select all/i })).not.toBeInTheDocument();

    fireEvent.pointerDown(first, { pointerType: "mouse", button: 0, buttons: 1 });
    fireEvent.pointerEnter(second, { pointerType: "mouse", buttons: 1 });
    fireEvent.pointerUp(window, { pointerType: "mouse", button: 0, buttons: 0 });
    // Browsers dispatch a click on the control under the pointer after pointerup.
    // It must not toggle the final row back off after drag selection handled it.
    fireEvent.click(second);

    await waitFor(() => expect(first).toHaveAttribute("aria-checked", "true"));
    expect(second).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Restore selection (2)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete selection (2)" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore all" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete all" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));

    expect(first).toHaveAttribute("aria-checked", "false");
    expect(second).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("button", { name: "Restore all" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete all" })).toBeInTheDocument();
  });

  it("uses the permanent delete action with an explicit force-delete checkbox", async () => {
    const broken = trashedChat(0);
    state.listTrashedChats.mockResolvedValue({
      sessions: [broken],
      total: 1,
      projectCounts,
    });

    renderPage();

    fireEvent.click(await screen.findByRole("button", {
      name: `Delete ${broken.title} permanently`,
    }));
    const forceDelete = screen.getByRole("checkbox", { name: "Force delete broken chats" });
    expect(forceDelete).not.toBeChecked();
    expect(screen.queryByRole("button", { name: /force delete broken chat/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/Use only when Trash details are broken/));
    expect(forceDelete).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));

    await waitFor(() => expect(state.permanentlyDeleteChat).toHaveBeenCalledWith(
      state.gateway,
      broken,
      { forceTrashGeneration: true },
    ));
  });

  it("keeps a row's action footprint mounted while work is pending", async () => {
    let finishRestore: ((value: number) => void) | undefined;
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0)],
      total: 1,
      projectCounts,
    });
    state.restoreChatFromTrash.mockImplementation(() => new Promise<number>((resolve) => {
      finishRestore = resolve;
    }));

    renderPage();

    const restoreButton = await screen.findByRole("button", { name: "Restore Alpha chat 0" });
    const actionControls = restoreButton.parentElement;
    fireEvent.click(restoreButton);

    await waitFor(() => expect(actionControls).toHaveClass("opacity-0"));
    expect(restoreButton).toBeInTheDocument();
    expect(actionControls).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByLabelText("Working")).toBeInTheDocument();

    await act(async () => {
      finishRestore?.(1);
    });
  });

  it("supports Shift ranges, Ctrl/Cmd toggles, and additive Ctrl+Shift ranges", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: Array.from({ length: 5 }, (_, index) => trashedChat(index)),
      total: 5,
      projectCounts,
    });

    renderPage();

    const first = await screen.findByRole("checkbox", { name: "Select Alpha chat 0" });
    const second = screen.getByRole("checkbox", { name: "Select Alpha chat 1" });
    const third = screen.getByRole("checkbox", { name: "Select Alpha chat 2" });
    const fourth = screen.getByRole("checkbox", { name: "Select Alpha chat 3" });
    const fifth = screen.getByRole("checkbox", { name: "Select Alpha chat 4" });
    fireEvent.click(screen.getByText("Alpha chat 0"));
    fireEvent.click(fourth, { shiftKey: true });

    expect(first).toHaveAttribute("aria-checked", "true");
    expect(second).toHaveAttribute("aria-checked", "true");
    expect(third).toHaveAttribute("aria-checked", "true");
    expect(fourth).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Restore selection (4)" })).toBeInTheDocument();

    fireEvent.click(second, { ctrlKey: true });

    expect(first).toHaveAttribute("aria-checked", "true");
    expect(second).toHaveAttribute("aria-checked", "false");
    expect(third).toHaveAttribute("aria-checked", "true");
    expect(fourth).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Restore selection (3)" })).toBeInTheDocument();

    fireEvent.click(fifth, { ctrlKey: true });
    fireEvent.click(third, { ctrlKey: true, shiftKey: true });

    expect(first).toHaveAttribute("aria-checked", "true");
    expect(second).toHaveAttribute("aria-checked", "false");
    expect(third).toHaveAttribute("aria-checked", "true");
    expect(fourth).toHaveAttribute("aria-checked", "true");
    expect(fifth).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("button", { name: "Restore selection (4)" })).toBeInTheDocument();

    fireEvent.click(third, { metaKey: true });
    expect(third).toHaveAttribute("aria-checked", "false");
  });

  it("a Shift-click adds its range and keeps the rows already chosen, and again from the same anchor adjusts only that range", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: Array.from({ length: 6 }, (_, index) => trashedChat(index)),
      total: 6,
      projectCounts,
    });

    renderPage();

    await screen.findByRole("checkbox", { name: "Select Alpha chat 0" });
    // A checked row is named "Deselect ...", so hold each checkbox from the start.
    const boxes = Array.from({ length: 6 }, (_, index) => (
      screen.getByRole("checkbox", { name: `Select Alpha chat ${index}` })
    ));
    const row = (index: number) => boxes[index];
    // Chats 0 and 1 are picked one by one, so the anchor is 1; Shift-click 4.
    fireEvent.click(row(0), { ctrlKey: true });
    fireEvent.click(row(1), { ctrlKey: true });
    fireEvent.click(row(4), { shiftKey: true });

    for (const index of [0, 1, 2, 3, 4]) expect(row(index)).toHaveAttribute("aria-checked", "true");
    expect(row(5)).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("button", { name: "Restore selection (5)" })).toBeInTheDocument();

    // From the same anchor a shorter range drops its own far end, never chat 0.
    fireEvent.click(row(2), { shiftKey: true });
    for (const index of [0, 1, 2]) expect(row(index)).toHaveAttribute("aria-checked", "true");
    for (const index of [3, 4, 5]) expect(row(index)).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("button", { name: "Restore selection (3)" })).toBeInTheDocument();
  });

  it("permanently deletes only the selected rows and their linked chat trees", async () => {
    const first = trashedChat(0);
    const second = trashedChat(1);
    const third = trashedChat(2);
    state.listTrashedChats.mockResolvedValue({
      sessions: [first, second, third],
      total: 3,
      projectCounts,
    });

    renderPage();

    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Alpha chat 0" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha chat 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selection (2)" }));
    expect(screen.getByText(/permanently delete 2 chats and any linked child chats/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete selection permanently" }));

    await waitFor(() => expect(state.permanentlyDeleteChat).toHaveBeenCalledTimes(2));
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(1, state.gateway, first);
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(2, state.gateway, third);
    expect(state.listAllTrashedChats).not.toHaveBeenCalled();
  });

  it("applies force deletion to the selected chats through the permanent delete action", async () => {
    const first = trashedChat(0);
    const second = trashedChat(1);
    state.listTrashedChats.mockResolvedValue({
      sessions: [first, second],
      total: 2,
      projectCounts,
    });

    renderPage();

    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Alpha chat 0" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha chat 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selection (2)" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Force delete broken chats" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selection permanently" }));

    await waitFor(() => expect(state.permanentlyDeleteChat).toHaveBeenCalledTimes(2));
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(
      1,
      state.gateway,
      first,
      { forceTrashGeneration: true },
    );
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(
      2,
      state.gateway,
      second,
      { forceTrashGeneration: true },
    );
  });

  it("shows determinate progress for bulk actions with more than two chat roots", async () => {
    const targets = [trashedChat(0), trashedChat(1), trashedChat(2)];
    const completions: Array<(value: number) => void> = [];
    state.listTrashedChats.mockResolvedValue({
      sessions: targets,
      total: targets.length,
      projectCounts,
    });
    state.permanentlyDeleteChat.mockImplementation(() => new Promise<number>((resolve) => {
      completions.push(resolve);
    }));

    renderPage();

    for (const target of targets) {
      fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${target.title}` }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Delete selection (3)" }));
    const forceDeleteCheckbox = screen.getByRole("checkbox", { name: "Force delete broken chats" });
    const deleteButton = screen.getByRole("button", { name: "Delete selection permanently" });
    expect(forceDeleteCheckbox).not.toBeChecked();
    expect(deleteButton).toHaveClass("max-w-full", "whitespace-normal");
    expect(deleteButton.parentElement).toHaveClass("sm:flex-wrap", "sm:space-x-0");
    fireEvent.click(deleteButton);

    const progress = await screen.findByRole("progressbar", { name: "Deleting chats" });
    expect(screen.getByRole("dialog", { name: "Deleting chats" })).toBeInTheDocument();
    expect(progress).toHaveAttribute("aria-valuetext", "0 of 3 items");
    expect(screen.getByText("0/3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Minimise progress" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    // Nothing in the dialog names the chat in flight. A title there re-wrapped
    // the description on every chat, which resized the dialog and moved Cancel
    // out from under the pointer mid-run.
    const dialog = screen.getByRole("dialog", { name: "Deleting chats" });
    for (const target of targets) {
      expect(dialog).not.toHaveTextContent(target.title);
    }

    await act(async () => completions[0]?.(1));
    await waitFor(() => expect(progress).toHaveAttribute("aria-valuetext", "1 of 3 items"));
    expect(screen.getByText("1/3")).toBeInTheDocument();
    for (const target of targets) {
      expect(dialog).not.toHaveTextContent(target.title);
    }

    await act(async () => completions[1]?.(1));
    await waitFor(() => expect(completions).toHaveLength(3));
    await act(async () => completions[2]?.(1));
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("3 chats permanently deleted"));
  });

  it("cancels the remaining bulk queue after the current chat finishes", async () => {
    const targets = [trashedChat(0), trashedChat(1), trashedChat(2), trashedChat(3)];
    let finishCurrent: ((value: number) => void) | undefined;
    state.listTrashedChats.mockResolvedValue({
      sessions: targets,
      total: targets.length,
      projectCounts,
    });
    state.permanentlyDeleteChat.mockImplementation(() => new Promise<number>((resolve) => {
      finishCurrent = resolve;
    }));

    renderPage();

    for (const target of targets) {
      fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${target.title}` }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Delete selection (4)" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selection permanently" }));
    await screen.findByRole("progressbar", { name: "Deleting chats" });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.getByRole("button", { name: "Cancelling…" })).toBeDisabled();
    expect(screen.getByText("Cancelling after this chat")).toBeInTheDocument();
    await act(async () => finishCurrent?.(1));

    await waitFor(() => expect(state.permanentlyDeleteChat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(state.toast.info).toHaveBeenCalledWith(
      "Delete cancelled",
      expect.objectContaining({
        description: "1 chat permanently deleted. 3 chats left in Trash.",
      }),
    ));
  });

  it("keeps concise operation errors open until the operator closes them", async () => {
    const failed = trashedChat(0);
    const removed = trashedChat(1);
    state.listTrashedChats.mockResolvedValue({
      sessions: [failed, removed],
      total: 2,
      projectCounts,
    });
    state.permanentlyDeleteChat
      .mockRejectedValueOnce(new Error("Transcript verification still found the session file."))
      .mockResolvedValueOnce(1);

    renderPage();

    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Alpha chat 0" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha chat 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selection (2)" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete selection permanently" }));

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.toast.error).toHaveBeenCalledWith(
      "1 chat could not be permanently deleted",
      expect.objectContaining({
        closeButton: true,
        duration: Infinity,
        description: expect.stringContaining("“Alpha chat 0” was left in Trash."),
      }),
    );
    expect(state.toast.error.mock.calls[0]?.[1]?.description).toContain("1 chat permanently deleted successfully.");
    expect(state.toast.error.mock.calls[0]?.[1]?.description).toContain(
      "Transcript verification still found the session file.",
    );
  });

  it("offers Delete everything in the header only under All projects", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0), trashedChat(1, "project-b")],
      total: 36,
      projectCounts,
    });

    const view = renderPage();

    const button = await screen.findByRole("button", { name: "Delete everything" });
    expect(button).toBeEnabled();
    expect(button.closest("[aria-busy]")).toBeNull();

    // A selection swaps it for the selection actions in the header, like the
    // per-project actions do.
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha chat 0" }));
    expect(screen.queryByRole("button", { name: "Delete everything" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete selection (1)" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(screen.getByRole("button", { name: "Delete everything" })).toBeInTheDocument();

    state.project.allProjects = false;
    state.project.scopeProjectId = "project-a";
    view.rerender(
      <MemoryRouter initialEntries={["/trash"]}>
        <TrashActionProvider><Trash /></TrashActionProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Alpha chat 0");
    expect(screen.queryByRole("button", { name: "Delete everything" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Delete all" }).length).toBeGreaterThan(0);
  });

  // Frank, 2026-11-17: Delete everything stood at the header's right end, hidden behind the corner's search button
  // and bell. It stands under the title, at the left; what stays at the right (the selection actions) ends at the
  // end gutter that clears the corner.
  it("puts Delete everything under the title and ends the header's right side clear of the corner", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0), trashedChat(1, "project-b")],
      total: 36,
      projectCounts,
    });

    const { container } = renderPage();

    const button = await screen.findByRole("button", { name: "Delete everything" });
    const title = screen.getByText("Trash", { selector: "span" });
    const header = container.querySelector<HTMLElement>("[data-page-shell-sticky-header]");
    expect(header).not.toBeNull();
    // After the title in the page, and not among the header's own right-hand controls.
    expect(title.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header!.contains(button)).toBe(false);
    expect(button.closest("[aria-live]")).toBeNull();
    // The danger styling stays.
    expect(button).toHaveClass("text-destructive");
    // The header's row ends at the gutter the sticky band widens to clear the corner (index.css).
    expect(header!.firstElementChild).toHaveClass("pr-[var(--page-gutter-end)]");
    expect(header!.firstElementChild).toHaveClass("pl-[var(--page-gutter)]");
  });

  it("keeps Delete everything's row while chats are selected, so choosing one never moves the list", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0)],
      total: 1,
      projectCounts,
    });

    renderPage();

    const row = (await screen.findByRole("button", { name: "Delete everything" })).parentElement!;
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha chat 0" }));
    expect(row.isConnected).toBe(true);
    expect(row.children).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
    expect(screen.getByRole("button", { name: "Delete everything" }).parentElement).toBe(row);
  });

  // Frank, 2026-11-17: at 820px the three actions wrapped onto two more lines and pushed the list down 60px. The
  // widths are proved in a browser (ui/e2e/selection-bar.spec.ts); this pins the shape that holds them.
  it("draws the selection bar as one line of the count and three icon actions, so it never wraps or grows the row", async () => {
    state.listTrashedChats.mockResolvedValue({
      sessions: [trashedChat(0), trashedChat(1)],
      total: 2,
      projectCounts,
    });

    const { container } = renderPage();

    fireEvent.click(await screen.findByRole("checkbox", { name: "Select Alpha chat 0" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Alpha chat 1" }));

    const header = container.querySelector<HTMLElement>("[data-page-shell-sticky-header]")!;
    const bar = header.querySelector<HTMLElement>("[data-selection-bar=trash]")!;
    expect(bar).not.toBeNull();
    expect(within(bar).getByText("2 selected")).toBeInTheDocument();
    for (const name of ["Restore selection (2)", "Delete selection (2)", "Clear selection"]) {
      const action = within(bar).getByRole("button", { name });
      // Icon buttons of the row's own height: none takes the phone's 44px, which grew the row.
      expect(action).toHaveClass("h-8");
      expect(action).not.toHaveClass("h-11");
    }
    // The row does not wrap, and the bar never shrinks: the title ends in an ellipsis instead.
    const row = header.firstElementChild!.firstElementChild as HTMLElement;
    expect(row).not.toHaveClass("flex-wrap");
    expect(bar).toHaveClass("shrink-0");
    expect(bar).not.toHaveClass("flex-wrap");
    expect(row.firstElementChild).toHaveClass("min-w-0", "truncate");
    // A project's own header keeps its height when its Restore all and Delete all leave for the selection: 44px on a
    // phone, where those buttons are, else 36px, and never wrapped onto a second line.
    expect(screen.queryByRole("button", { name: "Restore all" })).not.toBeInTheDocument();
    const groupHeader = screen.getAllByRole("heading", { level: 2 })[0].parentElement!.parentElement!;
    expect(groupHeader).toHaveClass("min-h-11", "sm:min-h-9");
    expect(groupHeader).not.toHaveClass("flex-wrap");
  });

  it("disables Delete everything while Trash is empty", async () => {
    state.listTrashedChats.mockResolvedValue({ sessions: [], total: 0, projectCounts: [] });

    renderPage();

    expect(await screen.findByText("Trash is empty")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete everything" })).toBeDisabled();
  });

  it("deletes every project's Trash after a confirmation that states the total", async () => {
    const alpha = trashedChat(0);
    const beta = trashedChat(1, "project-b");
    const unloaded = trashedChat(34);
    state.listTrashedChats.mockResolvedValue({
      sessions: [alpha, beta],
      total: 36,
      projectCounts,
    });
    state.listAllTrashedChats.mockResolvedValue({
      sessions: [alpha, beta, unloaded],
      total: 3,
      projectCounts,
    });

    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Delete everything" }));
    const dialog = screen.getByRole("alertdialog");
    expect(dialog).toHaveTextContent("permanently deletes all 36 chats in Trash across every project");
    expect(dialog).toHaveTextContent("This cannot be undone.");
    expect(state.permanentlyDeleteChat).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(state.listAllTrashedChats).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete everything" }));
    const confirm = screen.getByRole("button", { name: "Delete everything permanently" });
    expect(confirm).toHaveClass("bg-destructive");
    fireEvent.click(confirm);

    await waitFor(() => expect(state.permanentlyDeleteChat).toHaveBeenCalledTimes(3));
    // One all-projects listing, not one per project group.
    expect(state.listAllTrashedChats).toHaveBeenCalledTimes(1);
    expect(state.listAllTrashedChats).toHaveBeenCalledWith(state.gateway);
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(1, state.gateway, alpha);
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(2, state.gateway, beta);
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(3, state.gateway, unloaded);
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledWith("3 chats permanently deleted"));
  });

  it("reports a partial Delete everything failure the way the per-project path does", async () => {
    const alpha = trashedChat(0);
    const beta = trashedChat(1, "project-b");
    state.listTrashedChats.mockResolvedValue({
      sessions: [alpha, beta],
      total: 2,
      projectCounts,
    });
    state.listAllTrashedChats.mockResolvedValue({
      sessions: [alpha, beta],
      total: 2,
      projectCounts,
    });
    state.permanentlyDeleteChat
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("Transcript verification still found the session file."));

    renderPage();

    fireEvent.click(await screen.findByRole("button", { name: "Delete everything" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Force delete broken chats" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete everything permanently" }));

    await waitFor(() => expect(state.toast.error).toHaveBeenCalledTimes(1));
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(
      2,
      state.gateway,
      beta,
      { forceTrashGeneration: true },
    );
    expect(state.toast.error).toHaveBeenCalledWith(
      "1 chat could not be permanently deleted",
      expect.objectContaining({
        closeButton: true,
        duration: Infinity,
        description: expect.stringContaining("“Beta chat 1” was left in Trash."),
      }),
    );
    expect(state.toast.error.mock.calls[0]?.[1]?.description).toContain("1 chat permanently deleted successfully.");
  });

  it("permanently deletes the complete project group rather than only visible rows", async () => {
    const visible = trashedChat(0);
    const unloaded = trashedChat(34);
    state.listTrashedChats.mockResolvedValue({
      sessions: [visible],
      total: 35,
      projectCounts,
    });
    state.listAllTrashedChats.mockResolvedValue({
      sessions: [visible, unloaded],
      total: 2,
      projectCounts,
    });

    renderPage();

    await screen.findByText("Alpha chat 0");
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    expect(screen.getByText(/all 35 chats in Alpha project/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete all permanently" }));

    await waitFor(() => expect(state.permanentlyDeleteChat).toHaveBeenCalledTimes(2));
    expect(state.listAllTrashedChats).toHaveBeenCalledWith(state.gateway, { projectId: "project-a" });
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(1, state.gateway, visible);
    expect(state.permanentlyDeleteChat).toHaveBeenNthCalledWith(2, state.gateway, unloaded);
  });
});
