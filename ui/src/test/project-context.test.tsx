/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const statusHandlers = new Set<(status: string) => void>();
  const projectChangeHandlers = new Set<() => void>();
  return {
    gateway: {
      status: "connected",
      request: vi.fn(),
      onStatus: vi.fn((handler: (status: string) => void) => {
        statusHandlers.add(handler);
        return () => statusHandlers.delete(handler);
      }),
    },
    statusHandlers,
    projectChangeHandlers,
    autoPublishOnStart: true,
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
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useFeatures: () => state.features,
}));

vi.mock("@/monitors/hooks", () => ({ useMonitor: () => state.snapshot }));
vi.mock("@/monitors/instances", () => ({
  projectsMonitor: {
    start: state.start,
    stop: state.stop,
    on: (_event: string, handler: () => void) => {
      state.projectChangeHandlers.add(handler);
      return () => state.projectChangeHandlers.delete(handler);
    },
    setPinnedProject: state.setPinnedProject,
  },
}));

import { ProjectProvider, useProject } from "@/contexts/ProjectContext";
import {
  ALL_PROJECTS_SCOPE_SENTINEL,
  PROJECT_SCOPE_STORAGE_KEY,
  SELECTED_PROJECT_STORAGE_KEY,
} from "@/lib/project-scope";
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

let initialEntry = "/";

function wrapper({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <ProjectProvider>{children}</ProjectProvider>
    </MemoryRouter>
  );
}

beforeEach(() => {
  localStorage.clear();
  initialEntry = "/";
  state.features = { methods: ["project.list", "project.pin.set"], events: [] };
  state.gateway.status = "connected";
  state.statusHandlers.clear();
  state.projectChangeHandlers.clear();
  state.autoPublishOnStart = true;
  state.snapshot = {
    data: { projects: PROJECTS, pinnedProjectIds: [SECOND_ID] },
    loading: false,
    error: null,
  };
  state.start.mockReset();
  state.start.mockImplementation(() => {
    if (!state.autoPublishOnStart || state.snapshot.data === null) return;
    for (const handler of state.projectChangeHandlers) handler();
  });
  state.stop.mockReset();
  state.setPinnedProject.mockClear();
  state.gateway.request.mockReset();
  state.gateway.request.mockResolvedValue({ ok: true, payload: { ok: true } });
});

afterEach(() => localStorage.clear());

describe("ProjectProvider", () => {
  it("capability-gates project mode and does not start the monitor on older runtimes", () => {
    state.features = { methods: ["health"], events: [] };
    const { result, unmount } = renderHook(() => useProject(), { wrapper });
    expect(result.current.enabled).toBe(false);
    expect(result.current.ready).toBe(true);
    expect(result.current.scopeProjectId).toBeUndefined();
    expect(result.current.requireProjectId()).toBeNull();
    expect(result.current.projects).toEqual([]);
    expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(state.start).not.toHaveBeenCalled();
    unmount();
    expect(state.stop).not.toHaveBeenCalled();
  });

  it("starts and stops the monitor when project.list is advertised", () => {
    const { result, unmount } = renderHook(() => useProject(), { wrapper });
    expect(result.current.enabled).toBe(true);
    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(result.current.ready).toBe(true);
    expect(result.current.allProjects).toBe(false);
    expect(result.current.scopeProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(result.current.requireProjectId()).toBe(DEFAULT_PROJECT_ID);
    expect(result.current.projects).toEqual(PROJECTS);
    expect(result.current.selectedProject?.name).toBe(DEFAULT_PROJECT_NAME);
    expect(result.current.pinnedProjectIds).toEqual(new Set([SECOND_ID]));
    expect(result.current.canPinProjects).toBe(true);
    expect(state.start).toHaveBeenCalledWith(state.gateway);
    unmount();
    expect(state.stop).toHaveBeenCalledOnce();
  });

  it("says when the last read of the project list failed, with or without an earlier list", () => {
    const { result, rerender } = renderHook(() => useProject(), { wrapper });
    expect(result.current.projectsReadFailed).toBe(false);

    state.snapshot = { ...state.snapshot, error: "project.list failed" };
    rerender();
    expect(result.current.projectsReadFailed).toBe(true);
    expect(result.current.projects).toEqual(PROJECTS);

    state.snapshot = { data: null, loading: false, error: "project.list failed" };
    rerender();
    expect(result.current.projectsReadFailed).toBe(true);
    expect(result.current.projects).toEqual([]);

    // Still loading is not a failure.
    state.snapshot = { data: null, loading: true, error: null };
    rerender();
    expect(result.current.projectsReadFailed).toBe(false);
  });

  it("restores a valid stored project and persists user selection", () => {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    const { result } = renderHook(() => useProject(), { wrapper });
    expect(result.current.selectedProject?.name).toBe("Second");

    act(() => result.current.setSelectedProjectId(DEFAULT_PROJECT_ID));
    expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY)).toBe(
      DEFAULT_PROJECT_ID,
    );
    expect(localStorage.getItem(PROJECT_SCOPE_STORAGE_KEY)).toBe(
      DEFAULT_PROJECT_ID,
    );
    expect(
      JSON.parse(localStorage.getItem("aa:recentProjectUsage") ?? "{}"),
    ).toMatchObject({ [DEFAULT_PROJECT_ID]: expect.any(Number) });
  });

  it("resets a stale stored selection after projects load", async () => {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, "deleted-project");
    localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, "deleted-project");
    const { result } = renderHook(() => useProject(), { wrapper });
    await waitFor(() => expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID));
    expect(localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY)).toBe(
      DEFAULT_PROJECT_ID,
    );
    expect(localStorage.getItem(PROJECT_SCOPE_STORAGE_KEY)).toBe(
      DEFAULT_PROJECT_ID,
    );
  });

  it("keeps scope unresolved and consumers unfetchable until features and projects resolve", () => {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    state.snapshot = { data: null, loading: true, error: null };
    const fetchForScope = vi.fn();
    const { result } = renderHook(() => {
      const project = useProject();
      if (project.ready) fetchForScope(project.scopeProjectId);
      return project;
    }, { wrapper });
    expect(result.current.scope).toEqual({ kind: "unresolved" });
    expect(result.current.ready).toBe(false);
    expect(result.current.allProjects).toBe(false);
    expect(result.current.scopeProjectId).toBeUndefined();
    expect(result.current.requireProjectId()).toBeNull();
    expect(result.current.selectedProjectId).toBe(SECOND_ID);
    expect(result.current.loading).toBe(true);
    expect(fetchForScope).not.toHaveBeenCalled();
  });

  it("keeps scope unresolved until runtime capabilities resolve", () => {
    state.features = null;
    const { result } = renderHook(() => useProject(), { wrapper });
    expect(result.current.scope).toEqual({ kind: "unresolved" });
    expect(result.current.ready).toBe(false);
    expect(result.current.loading).toBe(true);
  });

  // A dropped socket must not un-decide a scope the operator already chose.
  // `unresolved` is a boot state: everything gated on `ready` (the chat-surface
  // route guard, seven page bodies, the sidebar's pinned/folder chrome, every
  // project action guard) unmounts and loses its state when it re-appears, and
  // the runtime clears `features` on every disconnect, so re-resolving from
  // scratch tore the app down on each blip.
  it("keeps the resolved scope and its project list across a reconnect", () => {
    const consumeScope = vi.fn();
    const { result, rerender } = renderHook(() => {
      const project = useProject();
      if (project.ready) {
        consumeScope(project.scopeProjectId, project.projects);
      }
      return project;
    }, { wrapper });
    expect(result.current.ready).toBe(true);
    consumeScope.mockClear();

    act(() => {
      state.gateway.status = "disconnected";
      state.features = null;
      for (const handler of state.statusHandlers) handler("disconnected");
    });
    rerender();
    // Held, not re-resolved: `features` is null here, which is what used to
    // reset the scope to `unresolved` and tear every consumer down.
    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(result.current.ready).toBe(true);

    state.autoPublishOnStart = false;
    act(() => {
      state.gateway.status = "connected";
      state.features = {
        methods: ["project.list", "project.pin.set"],
        events: [],
      };
      for (const handler of state.statusHandlers) handler("connected");
    });
    rerender();
    expect(result.current.ready).toBe(true);
    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(result.current.projects).toEqual(PROJECTS);

    act(() => {
      state.snapshot = {
        data: { projects: [...PROJECTS], pinnedProjectIds: [SECOND_ID] },
        loading: false,
        error: null,
      };
      for (const handler of state.projectChangeHandlers) handler();
    });
    expect(result.current.ready).toBe(true);
    expect(result.current.projects).toEqual(PROJECTS);
    expect(result.current.pinnedProjectIds).toEqual(new Set([SECOND_ID]));
    expect(consumeScope).toHaveBeenCalledWith(DEFAULT_PROJECT_ID, PROJECTS);
  });

  // The scope survives a blip, but a selection that no longer exists on the
  // instance still has to be corrected once the fresh list lands.
  it("re-validates the held scope when the reconnected list drops it", () => {
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(PROJECT_SCOPE_STORAGE_KEY, SECOND_ID);
    const { result, rerender } = renderHook(() => useProject(), { wrapper });
    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });

    state.autoPublishOnStart = false;
    act(() => {
      state.gateway.status = "disconnected";
      state.features = null;
      for (const handler of state.statusHandlers) handler("disconnected");
    });
    rerender();
    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });

    act(() => {
      state.gateway.status = "connected";
      state.features = {
        methods: ["project.list", "project.pin.set"],
        events: [],
      };
      for (const handler of state.statusHandlers) handler("connected");
      state.snapshot = {
        data: {
          projects: PROJECTS.filter((project) => project.id !== SECOND_ID),
          pinnedProjectIds: [],
        },
        loading: false,
        error: null,
      };
      for (const handler of state.projectChangeHandlers) handler();
    });
    rerender();
    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: DEFAULT_PROJECT_ID,
    });
  });

  it("restores the explicit all-projects sentinel on reload", () => {
    initialEntry = "/project";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );

    const { result } = renderHook(() => useProject(), { wrapper });

    expect(result.current.scope).toEqual({ kind: "allProjects" });
    expect(result.current.ready).toBe(true);
    expect(result.current.allProjects).toBe(true);
    expect(result.current.scopeProjectId).toBeUndefined();
    expect(result.current.requireProjectId()).toBeNull();
    expect(result.current.lastProjectId).toBe(SECOND_ID);
    expect(result.current.selectedProject).toBeNull();
  });

  it("repairs a stale restore target without evicting all-projects mode", async () => {
    initialEntry = "/project";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, "deleted-project");
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );

    const { result } = renderHook(() => useProject(), { wrapper });

    expect(result.current.scope).toEqual({ kind: "allProjects" });
    expect(result.current.lastProjectId).toBe(DEFAULT_PROJECT_ID);
    await waitFor(() =>
      expect(localStorage.getItem(SELECTED_PROJECT_STORAGE_KEY)).toBe(
        DEFAULT_PROJECT_ID,
      ),
    );
    expect(localStorage.getItem(PROJECT_SCOPE_STORAGE_KEY)).toBe(
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
  });

  it.each([
    "/",
    "/chat",
    "/chat/main",
    "/CHAT",
    "/chat/agent%2Fwith%2Fslash",
    "/chat/%E0%A4%A",
  ])(
    "restores the last concrete project on a blank-chat hard load at %s",
    (pathname) => {
      initialEntry = pathname;
      localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
      localStorage.setItem(
        PROJECT_SCOPE_STORAGE_KEY,
        ALL_PROJECTS_SCOPE_SENTINEL,
      );
      const consumeReadyScope = vi.fn();

      const { result } = renderHook(() => {
        const project = useProject();
        if (project.ready) {
          consumeReadyScope(project.allProjects, project.scopeProjectId);
        }
        return project;
      }, { wrapper });

      expect(result.current.scope).toEqual({
        kind: "project",
        projectId: SECOND_ID,
      });
      expect(consumeReadyScope).toHaveBeenCalled();
      for (const [allProjects, projectId] of consumeReadyScope.mock.calls) {
        expect({ allProjects, projectId }).toEqual({
          allProjects: false,
          projectId: SECOND_ID,
        });
      }
    },
  );

  it.each(["/", "/chat", "/chat/main"])(
    "restores the last concrete project on SPA entry to %s",
    (pathname) => {
      initialEntry = "/project";
      localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
      localStorage.setItem(
        PROJECT_SCOPE_STORAGE_KEY,
        ALL_PROJECTS_SCOPE_SENTINEL,
      );
      const consumeReadyScope = vi.fn();
      const { result } = renderHook(() => {
        const project = useProject();
        if (project.ready) {
          consumeReadyScope(project.allProjects, project.scopeProjectId);
        }
        return { project, navigate: useNavigate() };
      }, { wrapper });
      expect(result.current.project.allProjects).toBe(true);
      consumeReadyScope.mockClear();

      act(() => result.current.navigate(pathname));

      expect(result.current.project.scope).toEqual({
        kind: "project",
        projectId: SECOND_ID,
      });
      expect(consumeReadyScope).toHaveBeenCalled();
      for (const [allProjects, projectId] of consumeReadyScope.mock.calls) {
        expect({ allProjects, projectId }).toEqual({
          allProjects: false,
          projectId: SECOND_ID,
        });
      }
    },
  );

  it("falls back to Default when the blank-chat restore target is stale", () => {
    initialEntry = "/chat";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, "deleted-project");
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );

    const { result } = renderHook(() => useProject(), { wrapper });

    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: DEFAULT_PROJECT_ID,
    });
    expect(result.current.lastProjectId).toBe(DEFAULT_PROJECT_ID);
  });

  it.each([
    "/chat/agent/main/aa/123e4567-e89b-12d3-a456-426614174000",
    "/CHAT/agent/main/aa/id",
    "/chat/%61gent/main/aa/id",
    "/project",
    "/dashboard",
    "/reset",
  ])("preserves All projects on %s", (pathname) => {
    initialEntry = pathname;
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );

    const { result } = renderHook(() => useProject(), { wrapper });

    expect(result.current.scope).toEqual({ kind: "allProjects" });
    expect(result.current.lastProjectId).toBe(SECOND_ID);
  });

  it("lets blank-chat intent win over a legacy scope=all seed", () => {
    initialEntry = "/chat?scope=all";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );

    const { result } = renderHook(() => useProject(), { wrapper });

    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });
  });

  it("lets blank-chat intent win over a legacy scope=all seed on SPA entry", () => {
    initialEntry = "/project";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
    const { result } = renderHook(() => ({
      project: useProject(),
      navigate: useNavigate(),
    }), { wrapper });
    expect(result.current.project.allProjects).toBe(true);

    act(() => result.current.navigate("/chat?scope=all"));

    expect(result.current.project.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });
  });

  it("keeps a manual All-projects choice until a fresh blank navigation", () => {
    initialEntry = "/chat";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
    const { result } = renderHook(() => ({
      project: useProject(),
      location: useLocation(),
      navigate: useNavigate(),
    }), { wrapper });
    const consumedLocationKey = result.current.location.key;
    expect(result.current.project.scopeProjectId).toBe(SECOND_ID);

    act(() => result.current.project.setAllProjects(true));

    expect(result.current.location.key).toBe(consumedLocationKey);
    expect(result.current.project.allProjects).toBe(true);

    act(() => result.current.navigate("/chat"));

    expect(result.current.location.key).not.toBe(consumedLocationKey);
    expect(result.current.project.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });
  });

  it("restores the last project for a same-path replace with a fresh key", () => {
    initialEntry = "/chat";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
    const { result } = renderHook(() => ({
      project: useProject(),
      location: useLocation(),
      navigate: useNavigate(),
    }), { wrapper });
    const consumedLocationKey = result.current.location.key;

    act(() => result.current.project.setAllProjects(true));
    expect(result.current.project.allProjects).toBe(true);

    act(() => result.current.navigate("/chat", { replace: true }));

    expect(result.current.location.key).not.toBe(consumedLocationKey);
    expect(result.current.project.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });
  });

  it("re-arms the same blank location after leaving it", () => {
    initialEntry = "/chat";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
    const { result } = renderHook(() => ({
      project: useProject(),
      location: useLocation(),
      navigate: useNavigate(),
    }), { wrapper });
    const blankLocationKey = result.current.location.key;

    act(() => result.current.project.setAllProjects(true));
    act(() => result.current.navigate("/project"));
    expect(result.current.project.allProjects).toBe(true);

    act(() => result.current.navigate(-1));

    expect(result.current.location.key).toBe(blankLocationKey);
    expect(result.current.project.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });
  });

  it("seeds legacy scope=all on a hard load, except for Search's type scope", () => {
    initialEntry = "/jobs/view/active?scope=all";
    const allResult = renderHook(() => useProject(), { wrapper });
    expect(allResult.result.current.scope).toEqual({ kind: "allProjects" });
    allResult.unmount();

    localStorage.clear();
    initialEntry = "/search?scope=all&q=refund";
    const searchResult = renderHook(() => useProject(), { wrapper });
    expect(searchResult.result.current.scope).toEqual({
      kind: "project",
      projectId: DEFAULT_PROJECT_ID,
    });
  });

  it("seeds Search from projects=all", () => {
    initialEntry = "/search?scope=sessions&projects=all";
    const { result } = renderHook(() => useProject(), { wrapper });
    expect(result.current.scope).toEqual({ kind: "allProjects" });
  });

  it("seeds a decoded by-project route before consumers render", () => {
    initialEntry = `/manage/active-agents/by-project/${encodeURIComponent(SECOND_ID)}?scope=all`;
    const { result } = renderHook(() => useProject(), { wrapper });
    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });
    expect(result.current.scopeProjectId).toBe(SECOND_ID);
    expect(result.current.lastProjectId).toBe(SECOND_ID);
  });

  it("clears a consumed legacy seed so same-owner counter navigation seeds again", () => {
    initialEntry = "/jobs/view/active?scope=all";
    const { result } = renderHook(() => ({
      project: useProject(),
      location: useLocation(),
      navigate: useNavigate(),
    }), { wrapper });
    expect(result.current.project.allProjects).toBe(true);

    act(() => result.current.project.setSelectedProjectId(SECOND_ID));
    expect(result.current.project.scopeProjectId).toBe(SECOND_ID);
    expect(result.current.location.search).toBe("");

    act(() => result.current.navigate("/jobs/view/failed?view=mine"));
    expect(result.current.project.scopeProjectId).toBe(SECOND_ID);

    act(() => result.current.navigate("/jobs/view/active?scope=all&view=mine"));
    expect(result.current.project.allProjects).toBe(true);
  });

  it("does not re-seed a consumed by-project intent for filter changes, but re-arms after leaving", () => {
    initialEntry = `/manage/active-agents/by-project/${DEFAULT_PROJECT_ID}?tab=active`;
    const { result } = renderHook(() => ({
      project: useProject(),
      navigate: useNavigate(),
    }), { wrapper });
    expect(result.current.project.scopeProjectId).toBe(DEFAULT_PROJECT_ID);

    act(() => result.current.project.setSelectedProjectId(SECOND_ID));
    act(() =>
      result.current.navigate(
        `/manage/active-agents/by-project/${DEFAULT_PROJECT_ID}?tab=inactive`,
      ),
    );
    expect(result.current.project.scopeProjectId).toBe(SECOND_ID);

    act(() => result.current.navigate("/dashboard"));
    act(() =>
      result.current.navigate(
        `/manage/active-agents/by-project/${DEFAULT_PROJECT_ID}?tab=active`,
      ),
    );
    expect(result.current.project.scopeProjectId).toBe(DEFAULT_PROJECT_ID);
  });

  it("clears Search's project seed without disturbing its result-type filter", () => {
    initialEntry = "/search?scope=sessions&projects=all&q=refund";
    const { result } = renderHook(() => ({
      project: useProject(),
      location: useLocation(),
    }), { wrapper });

    act(() => result.current.project.setAllProjects(false));

    expect(result.current.project.scopeProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(result.current.location.search).toBe("?scope=sessions&q=refund");
  });

  it("seeds a different encoded counter path during SPA navigation", () => {
    initialEntry = "/jobs/view/active?scope=all";
    const { result } = renderHook(() => ({
      project: useProject(),
      navigate: useNavigate(),
    }), { wrapper });

    act(() => result.current.project.setSelectedProjectId(SECOND_ID));
    expect(result.current.project.scopeProjectId).toBe(SECOND_ID);

    act(() => result.current.navigate("/cron?scope=all"));
    expect(result.current.project.allProjects).toBe(true);
  });

  it("mounts ProjectProvider inside the application router", () => {
    const app = readFileSync("src/App.tsx", "utf8");
    expect(app.indexOf("<BrowserRouter")).toBeLessThan(
      app.indexOf("<ProjectProvider>"),
    );
    expect(app.indexOf("</ProjectProvider>")).toBeLessThan(
      app.indexOf("</BrowserRouter>"),
    );
  });

  it("restores lastProjectId when leaving all-projects mode", () => {
    initialEntry = "/project";
    localStorage.setItem(SELECTED_PROJECT_STORAGE_KEY, SECOND_ID);
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
    const { result } = renderHook(() => useProject(), { wrapper });

    act(() => result.current.setAllProjects(false));

    expect(result.current.scope).toEqual({
      kind: "project",
      projectId: SECOND_ID,
    });
    expect(result.current.selectedProjectId).toBe(SECOND_ID);
    expect(localStorage.getItem(PROJECT_SCOPE_STORAGE_KEY)).toBe(SECOND_ID);
  });

  it("warns once in development when selectedProjectId is read in all-projects mode", () => {
    initialEntry = "/project";
    localStorage.setItem(
      PROJECT_SCOPE_STORAGE_KEY,
      ALL_PROJECTS_SCOPE_SENTINEL,
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { result } = renderHook(() => useProject(), { wrapper });

    expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(result.current.selectedProjectId).toBe(DEFAULT_PROJECT_ID);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Use scopeProjectId for reads"),
    );
    warn.mockRestore();
  });

  it("optimistically persists project pins through the runtime", async () => {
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
