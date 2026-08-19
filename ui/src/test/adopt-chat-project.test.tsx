/** @vitest-environment jsdom */

import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  project: {} as Record<string, unknown>,
  rows: new Map<string, { projectId?: string } | null>(),
  loads: [] as string[],
  loadRejects: false,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.project }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ id: "gateway" }) }));
vi.mock("@/gateway/sessionIndexReadCache", () => ({
  loadSessionIndexEntry: (_gateway: unknown, sessionKey: string) => {
    state.loads.push(sessionKey);
    if (state.loadRejects) return Promise.reject(new Error("no index row"));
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

function setSelected(projectId: string) {
  state.project = { ...state.project, selectedProjectId: projectId, lastProjectId: projectId };
}

beforeEach(() => {
  state.loads = [];
  state.loadRejects = false;
  state.rows = new Map([
    [CHAT_IN_ALPHA, { projectId: "project-alpha" }],
    [CHAT_IN_BETA, { projectId: "project-beta" }],
  ]);
  state.project = {
    enabled: true,
    allProjects: false,
    loading: false,
    projects: [{ id: "project-alpha" }, { id: "project-beta" }],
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
    setSelected("project-beta");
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

  it("still opens the chat when the index row cannot be read", async () => {
    state.loadRejects = true;

    render(<Probe sessionKey={CHAT_IN_ALPHA} />);

    await waitFor(() => expect(state.loads).toContain(CHAT_IN_ALPHA));
    expect(state.project.setSelectedProjectId).not.toHaveBeenCalled();
  });
});
