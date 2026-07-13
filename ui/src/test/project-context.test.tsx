/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: { status: "connected", request: vi.fn() },
  features: { methods: ["project.list", "project.pin.set"], events: [] } as { methods: string[]; events: string[] } | null,
  snapshot: { data: null, loading: false, error: null } as {
    data: {
      projects: Array<{ id: string; name: string; description: null; createdAt: string; updatedAt: string; counts: { agent: number; workspace: number; memory: number; job: number; flow: number; scheduled_task: number; contact_list: number } }>;
      pinnedProjectIds: string[];
    } | null;
    loading: boolean;
    error: string | null;
  },
  start: vi.fn(),
  stop: vi.fn(),
  setPinnedProject: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useFeatures: () => state.features,
}));

vi.mock("@/monitors/hooks", () => ({ useMonitor: () => state.snapshot }));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: {
    start: state.start,
    stop: state.stop,
    setPinnedProject: state.setPinnedProject,
  },
}));

import { ProjectProvider, useProject } from "@/contexts/ProjectContext";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";

const SECOND_ID = "11111111-1111-1111-1111-111111111111";
const PROJECTS = [
  {
    id: DEFAULT_PROJECT_ID,
    name: DEFAULT_PROJECT_NAME,
    description: null,
    createdAt: "2026-07-11T00:00:00.000Z",
    updatedAt: "2026-07-11T00:00:00.000Z",
    counts: { agent: 0, workspace: 0, memory: 0, job: 0, flow: 0, scheduled_task: 0, contact_list: 0 },
  },
  {
    id: SECOND_ID,
    name: "Second",
    description: null,
    createdAt: "2026-07-11T00:00:00.000Z",
    updatedAt: "2026-07-11T00:00:00.000Z",
    counts: { agent: 1, workspace: 2, memory: 3, job: 4, flow: 5, scheduled_task: 6, contact_list: 7 },
  },
];

function wrapper({ children }: { children: ReactNode }) {
  return <ProjectProvider>{children}</ProjectProvider>;
}

beforeEach(() => {
  localStorage.clear();
  state.features = { methods: ["project.list", "project.pin.set"], events: [] };
  state.snapshot = {
    data: { projects: PROJECTS, pinnedProjectIds: [SECOND_ID] },
    loading: false,
    error: null,
  };
  state.start.mockClear();
  state.stop.mockClear();
  state.setPinnedProject.mockClear();
  state.gateway.request.mockReset();
  state.gateway.request.mockResolvedValue({ ok: true, payload: { ok: true } });
});

afterEach(() => localStorage.clear());

describe("ProjectProvider", () => {
  it("capability-gates project mode and does not start the monitor on older gateways", () => {
    state.features = { methods: ["health"], events: [] };
    const { result, unmount } = renderHook(() => useProject(), { wrapper });
    expect(result.current.enabled).toBe(false);
    expect(result.current.projects).toEqual([]);
    expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(state.start).not.toHaveBeenCalled();
    unmount();
    expect(state.stop).not.toHaveBeenCalled();
  });

  it("starts and stops the monitor when project.list is advertised", () => {
    const { result, unmount } = renderHook(() => useProject(), { wrapper });
    expect(result.current.enabled).toBe(true);
    expect(result.current.projects).toEqual(PROJECTS);
    expect(result.current.selectedProject?.name).toBe(DEFAULT_PROJECT_NAME);
    expect(result.current.pinnedProjectIds).toEqual(new Set([SECOND_ID]));
    expect(result.current.canPinProjects).toBe(true);
    expect(state.start).toHaveBeenCalledWith(state.gateway);
    unmount();
    expect(state.stop).toHaveBeenCalledOnce();
  });

  it("restores a valid stored project and persists user selection", () => {
    localStorage.setItem("aa:selectedProjectId", SECOND_ID);
    const { result } = renderHook(() => useProject(), { wrapper });
    expect(result.current.selectedProject?.name).toBe("Second");

    act(() => result.current.setSelectedProjectId(DEFAULT_PROJECT_ID));
    expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(localStorage.getItem("aa:selectedProjectId")).toBe(DEFAULT_PROJECT_ID);
    expect(
      JSON.parse(localStorage.getItem("aa:recentProjectUsage") ?? "{}"),
    ).toMatchObject({ [DEFAULT_PROJECT_ID]: expect.any(Number) });
  });

  it("resets a stale stored selection after projects load", async () => {
    localStorage.setItem("aa:selectedProjectId", "deleted-project");
    const { result } = renderHook(() => useProject(), { wrapper });
    await waitFor(() => expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID));
    expect(localStorage.getItem("aa:selectedProjectId")).toBe(DEFAULT_PROJECT_ID);
  });

  it("waits for the first loaded snapshot before validating stored selection", () => {
    localStorage.setItem("aa:selectedProjectId", SECOND_ID);
    state.snapshot = { data: null, loading: true, error: null };
    const { result } = renderHook(() => useProject(), { wrapper });
    expect(result.current.selectedProjectId).toBe(SECOND_ID);
    expect(result.current.loading).toBe(true);
  });

  it("optimistically persists project pins through the gateway", async () => {
    const { result } = renderHook(() => useProject(), { wrapper });

    await act(() => result.current.setProjectPinned(DEFAULT_PROJECT_ID, true));

    expect(state.setPinnedProject).toHaveBeenCalledWith(DEFAULT_PROJECT_ID, true);
    expect(state.gateway.request).toHaveBeenCalledWith("project.pin.set", {
      projectId: DEFAULT_PROJECT_ID,
      pinned: true,
    });
  });

  it("rolls an optimistic pin back when the server rejects it", async () => {
    state.gateway.request.mockResolvedValue({
      ok: false,
      error: { message: "pin rejected" },
    });
    const { result } = renderHook(() => useProject(), { wrapper });

    let rejection: unknown;
    await act(async () => {
      try {
        await result.current.setProjectPinned(DEFAULT_PROJECT_ID, true);
      } catch (error) {
        rejection = error;
      }
    });

    expect(rejection).toEqual(expect.objectContaining({ message: "pin rejected" }));
    expect(state.setPinnedProject.mock.calls).toEqual([
      [DEFAULT_PROJECT_ID, true],
      [DEFAULT_PROJECT_ID, false],
    ]);
  });
});
