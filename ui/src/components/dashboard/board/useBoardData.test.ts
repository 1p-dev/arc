/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JournalBoardResponse } from "./board-api";

const state = vi.hoisted(() => {
  const gatewayRequest = vi.fn();
  const gatewayOn = vi.fn(() => () => {});
  const listPage = vi.fn(async () => ({ ok: true, requests: [], hasMore: false, nextCursor: null }));
  return {
    projectId: "proj-a",
    gatewayRequest,
    gatewayOn,
    listPage,
    gateway: { request: gatewayRequest, on: gatewayOn },
    inboxApi: { listPage },
  };
});

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: state.projectId,
  }),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/gateway/inboxApi", () => ({
  useInboxApi: () => state.inboxApi,
}));

import { writeSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { useBoardData } from "./useBoardData";

function makeBoard(taskId: string, project: string): JournalBoardResponse {
  return {
    ok: true,
    open: [
      {
        id: 1,
        at: Date.now() - 60_000,
        taskId,
        project,
        sessionKey: "agent:ada:web:1",
        who: "Ada",
        status: "active",
        headline: taskId,
        note: "Working",
        urgency: "routine",
      },
    ],
    openTotal: 1,
    openTruncated: false,
    doneTodayTotal: 0,
    doneToday: [],
    sevenDays: [{ key: "2026-12-28", moves: 1, completed: 0, partial: false }],
    journalOldestAtMs: Date.now() - 86_400_000,
    cacheHit: true,
  };
}

beforeEach(() => {
  localStorage.clear();
  state.projectId = "proj-a";
  state.gatewayRequest.mockReset();
  state.listPage.mockClear();
});

afterEach(cleanup);

describe("useBoardData", () => {
  it("immediately reads the new project when switched while an older project read is still in flight", async () => {
    let resolveProjA!: (val: { ok: true; payload: JournalBoardResponse }) => void;
    state.gatewayRequest.mockImplementation((method: string, params: { project?: string }) => {
      if (method === "journal.board" && params.project === "proj-a") {
        return new Promise((resolve) => {
          resolveProjA = resolve;
        });
      }
      if (method === "journal.board" && params.project === "proj-b") {
        return Promise.resolve({ ok: true, payload: makeBoard("task-from-b", "proj-b") });
      }
      if (method === "todo.summary") {
        return Promise.resolve({ ok: true, payload: { summaries: {} } });
      }
      return Promise.resolve({ ok: true, payload: {} });
    });

    const { result, rerender } = renderHook(() =>
      useBoardData({ enabled: true, extraSessionKeys: [], queuedSessionKeys: [] }),
    );

    // First read for proj-a is now in flight.
    await waitFor(() => expect(state.gatewayRequest).toHaveBeenCalledWith("journal.board", expect.objectContaining({ project: "proj-a" })));
    expect(result.current.loading).toBe(true);

    // Operator switches to proj-b BEFORE proj-a answers.
    state.projectId = "proj-b";
    rerender();

    // Now proj-a finally resolves late; hook must discard it and immediately read proj-b via latest ref!
    await act(async () => {
      resolveProjA({ ok: true, payload: makeBoard("stale-task-a", "proj-a") });
    });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.board?.open.map((c) => c.taskId)).toEqual(["task-from-b"]);
  });

  it("paints board without waiting on a slow inbox call, exposes inboxHasMore, and clears initial error on retry", async () => {
    let resolveInbox!: (val: { ok: true; requests: []; hasMore: boolean; nextCursor: null }) => void;
    state.listPage.mockImplementationOnce(() => new Promise((r) => { resolveInbox = r; }));
    let failFirst = true;
    state.gatewayRequest.mockImplementation((method: string) => {
      if (method === "journal.board") {
        if (failFirst) {
          failFirst = false;
          return Promise.resolve({ ok: false, error: { message: "boom" } });
        }
        return Promise.resolve({ ok: true, payload: makeBoard("recovered", "proj-a") });
      }
      return Promise.resolve({ ok: true, payload: { summaries: {} } });
    });

    const { result } = renderHook(() =>
      useBoardData({ enabled: true, extraSessionKeys: [], queuedSessionKeys: [] }),
    );
    await waitFor(() => expect(result.current.boardError).toBe("boom"));
    expect(result.current.loading).toBe(false);

    // Clicking retry clears boardError immediately and loads board even while inbox is still pending!
    state.listPage.mockImplementationOnce(() => new Promise((r) => { resolveInbox = r; }));
    act(() => { result.current.retry(); });
    await waitFor(() => expect(result.current.board?.open.map((c) => c.taskId)).toEqual(["recovered"]));
    expect(result.current.boardError).toBeNull();

    // When inbox resolves with hasMore: true, inboxHasMore reflects it.
    await act(async () => { resolveInbox({ ok: true, requests: [], hasMore: true, nextCursor: null }); });
    expect(result.current.inboxHasMore).toBe(true);
  });

  it("scopes the waiting list to the project picker without changing the board's own project", async () => {
    state.gatewayRequest.mockImplementation((method: string) => {
      if (method === "journal.board") return Promise.resolve({ ok: true, payload: makeBoard("task-a", "proj-a") });
      return Promise.resolve({ ok: true, payload: { summaries: {} } });
    });

    renderHook(() => useBoardData({ enabled: true, extraSessionKeys: [], queuedSessionKeys: [] }));

    await waitFor(() =>
      expect(state.listPage).toHaveBeenCalledWith(
        expect.objectContaining({ view: "waiting", scope: { allProjects: true, projectId: null } }),
      ),
    );
    expect(state.gatewayRequest).toHaveBeenCalledWith("journal.board", expect.objectContaining({ project: "proj-a" }));

    state.listPage.mockClear();
    act(() => {
      writeSidebarProjectScope("project");
    });

    await waitFor(() =>
      expect(state.listPage).toHaveBeenCalledWith(
        expect.objectContaining({ view: "waiting", scope: { allProjects: false, projectId: "proj-a" } }),
      ),
    );
    expect(state.gatewayRequest).toHaveBeenCalledWith("journal.board", expect.objectContaining({ project: "proj-a" }));
    expect(state.gatewayRequest).not.toHaveBeenCalledWith("journal.board", expect.objectContaining({ project: "all" }));
  });
});
