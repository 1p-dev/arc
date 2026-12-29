/** @vitest-environment jsdom */

import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  noteExplicitProjectChoice,
  requestChatProjectAdoption,
  resetChatProjectAdoptionForTests,
} from "@/lib/chat-project-adoption";
import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";

const state = vi.hoisted(() => ({
  project: {} as Record<string, unknown>,
  rows: new Map<string, { projectId?: string } | null>(),
  loads: [] as string[],
  loadRejects: false,
  deferred: null as {
    promise: Promise<{ projectId?: string } | null>;
    resolve: (row: { projectId?: string } | null) => void;
  } | null,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ id: "gateway" }) }));
vi.mock("@/gateway/sessionIndexReadCache", () => ({
  loadSessionIndexEntry: (_gateway: unknown, sessionKey: string) => {
    state.loads.push(sessionKey);
    if (state.loadRejects) return Promise.reject(new Error("no index row"));
    if (state.deferred) return state.deferred.promise;
    return Promise.resolve(state.rows.get(sessionKey) ?? null);
  },
}));

import { useAdoptChatProject } from "@/hooks/useAdoptChatProject";

const CHAT_IN_ALPHA = "agent:main:aa:chat-alpha";
const CHAT_IN_BETA = "agent:main:aa:chat-beta";

function Probe({ sessionKey }: { sessionKey: string | null }) {
  useAdoptChatProject(sessionKey);
  return null;
}

function setSelected(projectId: string, options: { explicit?: boolean } = {}) {
  if (options.explicit) noteExplicitProjectChoice();
  state.project = {
    ...state.project,
    allProjects: false,
    selectedProjectId: projectId,
    lastProjectId: projectId,
  };
}

beforeEach(() => {
  localStorage.clear();
  resetChatProjectAdoptionForTests();
  state.loads = [];
  state.loadRejects = false;
  state.deferred = null;
  state.rows = new Map([
    [CHAT_IN_ALPHA, { projectId: "project-alpha" }],
    [CHAT_IN_BETA, { projectId: "project-beta" }],
  ]);
  state.project = {
    enabled: true,
    allProjects: false,
    loading: false,
    projects: [
      { id: "project-alpha" },
      { id: "project-beta" },
      { id: "project-gamma" },
    ],
    selectedProjectId: "project-beta",
    lastProjectId: "project-beta",
    setSelectedProjectId: vi.fn((projectId: string) => setSelected(projectId)),
  };
});

describe("useAdoptChatProject", () => {
  it("moves the header to the project of a chat opened from elsewhere", async () => {
    render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await waitFor(() =>
      expect(state.project.setSelectedProjectId).toHaveBeenCalledWith("project-alpha"),
    );
  });

  it("leaves the selection alone when the chat is already in that project", async () => {
    render(<Probe sessionKey={CHAT_IN_BETA} />);

    await waitFor(() => expect(state.loads).toContain(CHAT_IN_BETA));
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("keeps a hand-made switch made while reading the same chat", async () => {
    const view = render(<Probe sessionKey={CHAT_IN_ALPHA} />);
    await waitFor(() =>
      expect(state.project.setSelectedProjectId).toHaveBeenCalledWith("project-alpha"),
    );

    // The operator switches away by hand; the chat must not drag them back.
    (state.project.setSelectedProjectId as ReturnType<typeof vi.fn>).mockClear();
    setSelected("project-beta", { explicit: true });
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await waitFor(() => expect(state.loads.length).toBeGreaterThan(0));
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("adopts again once a different chat is opened", async () => {
    const view = render(<Probe sessionKey={CHAT_IN_BETA} />);
    await waitFor(() => expect(state.loads).toContain(CHAT_IN_BETA));

    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await waitFor(() =>
      expect(state.project.setSelectedProjectId).toHaveBeenCalledWith("project-alpha"),
    );
  });

  it("ignores a project the operator cannot select", async () => {
    state.rows.set(CHAT_IN_ALPHA, { projectId: "project-deleted" });

    render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await waitFor(() => expect(state.loads).toContain(CHAT_IN_ALPHA));
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("does nothing on a new chat, or when projects are unavailable", async () => {
    const view = render(<Probe sessionKey={null} />);
    state.project = { ...state.project, enabled: false };
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);
    state.project = { ...state.project, enabled: true, loading: true };
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);
    state.project = { ...state.project, loading: false, projects: [] };
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await Promise.resolve();
    expect(state.loads).toEqual([]);
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("does not adopt a chat project while All projects is active", async () => {
    state.project = { ...state.project, allProjects: true };

    render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await Promise.resolve();
    expect(state.loads).toEqual([]);
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("does not overrule a project clicked after opening a chat under All projects", async () => {
    state.project = { ...state.project, allProjects: true };
    act(() => requestChatProjectAdoption(CHAT_IN_ALPHA));
    const view = render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await Promise.resolve();
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();

    // Operator leaves All by clicking project-gamma while the chat stays open.
    act(() => {
      writeSidebarProjectScope("project");
      setSelected("project-gamma", { explicit: true });
    });
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await Promise.resolve();
    await Promise.resolve();
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
    expect(state.project.lastProjectId).toBe("project-gamma");
  });

  it("leaves an untouched all-projects sidebar list on All when a chat is pressed, and does not overrule a later project click", async () => {
    // Untouched browser default: sidebarProjectScope is "all", ProjectContext holds a concrete project.
    expect(localStorage.getItem("aa:sidebarProjectScope")).toBeNull();
    act(() => requestChatProjectAdoption(CHAT_IN_ALPHA));
    const view = render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await Promise.resolve();
    expect(state.loads).toEqual([]);
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();

    act(() => {
      writeSidebarProjectScope("project");
      setSelected("project-gamma", { explicit: true });
    });
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await Promise.resolve();
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("brings a single-project list back to the already-open chat's project when that chat is pressed again", async () => {
    writeSidebarProjectScope("project");
    const view = render(<Probe sessionKey={CHAT_IN_ALPHA} />);
    await waitFor(() =>
      expect(state.project.setSelectedProjectId).toHaveBeenCalledWith("project-alpha"),
    );

    // Operator clicks project-gamma; the chat stays open.
    (state.project.setSelectedProjectId as ReturnType<typeof vi.fn>).mockClear();
    act(() => setSelected("project-gamma", { explicit: true }));
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);
    await Promise.resolve();
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();

    // Operator presses the already-open chat again: last pressed decides.
    act(() => requestChatProjectAdoption(CHAT_IN_ALPHA));
    await waitFor(() =>
      expect(state.project.setSelectedProjectId).toHaveBeenCalledWith("project-alpha"),
    );
  });

  it("keeps All projects when an already-open chat is pressed again under All", async () => {
    state.project = { ...state.project, allProjects: true };
    render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    act(() => requestChatProjectAdoption(CHAT_IN_ALPHA));
    await Promise.resolve();
    expect(state.loads).toEqual([]);
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });

  it("does not overrule a project clicked while the chat row read is still in flight", async () => {
    writeSidebarProjectScope("project");
    let resolveRead!: (row: { projectId?: string } | null) => void;
    state.deferred = {
      promise: new Promise((resolve) => {
        resolveRead = resolve;
      }),
      resolve: (row) => resolveRead(row),
    };

    act(() => requestChatProjectAdoption(CHAT_IN_ALPHA));
    const view = render(<Probe sessionKey={CHAT_IN_ALPHA} />);
    await waitFor(() => expect(state.loads).toEqual([CHAT_IN_ALPHA]));

    // Operator clicks project-gamma before session_index.get finishes.
    act(() => setSelected("project-gamma", { explicit: true }));
    view.rerender(<Probe sessionKey={CHAT_IN_ALPHA} />);

    // Now the earlier chat read resolves: the later project choice must win.
    await act(async () => {
      resolveRead({ projectId: "project-alpha" });
      await Promise.resolve();
    });
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
    expect(state.project.lastProjectId).toBe("project-gamma");
  });

  it("does not overrule a project clicked before a deferred chat navigation commits", async () => {
    writeSidebarProjectScope("project");
    // Chat press recorded first, then a project click lands before the chat route mounts.
    act(() => {
      requestChatProjectAdoption(CHAT_IN_ALPHA);
      setSelected("project-gamma", { explicit: true });
    });

    render(<Probe sessionKey={CHAT_IN_ALPHA} />);
    await Promise.resolve();
    await Promise.resolve();

    expect(state.loads).toEqual([]);
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
    expect(state.project.lastProjectId).toBe("project-gamma");
  });

  it("still opens the chat when the index row cannot be read", async () => {
    state.loadRejects = true;

    render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await waitFor(() => expect(state.loads).toContain(CHAT_IN_ALPHA));
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });
});
