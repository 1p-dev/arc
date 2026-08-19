/** @vitest-environment jsdom */

import { createElement, type ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  isSidebarSessionKeyVisible,
  isSidebarSessionVisible,
  SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
  SIDEBAR_HIDDEN_AGENTS,
  SIDEBAR_HIDDEN_KEY_FRAGMENTS,
  isEngramTerminalSessionChange,
} from "@/lib/sidebarSessions";
import { GatewayContext } from "@/gateway/store";
import { SIDEBAR_SCOPE_CACHE, sessionRowActions } from "@/components/sidebar/recent-chats/session-rows";
import { useSidebarSessions } from "@/components/sidebar/recent-chats/useSidebarSessions";

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));

const request = vi.fn();
const gateway = {
  status: "connected",
  request,
  onStatus: vi.fn(() => () => undefined),
  on: vi.fn(() => () => undefined),
};

function wrapper({ children }: { children: ReactNode }) {
  return createElement(GatewayContext.Provider, { value: gateway as never }, children);
}

function row(sessionKey: string) {
  return {
    sessionKey,
    agentId: "main",
    title: sessionKey,
    isPinned: false,
    pinLabel: null,
    kind: "direct",
    model: null,
    lastText: null,
    lastTextAt: null,
    updatedAt: "2026-08-19T10:00:00.000Z",
    createdAt: "2026-08-19T10:00:00.000Z",
  };
}

type ScopeProps = {
  projectId: string;
  allProjects: boolean;
  projectOrganisation: boolean;
  agentId: string | null;
  unreadOnly: boolean;
  ready: boolean;
};

const projectScope: ScopeProps = {
  projectId: "project-a",
  allProjects: false,
  projectOrganisation: true,
  agentId: null,
  unreadOnly: false,
  ready: true,
};

function useScope(props: ScopeProps) {
  return useSidebarSessions(
    [{ id: "main" }, { id: "support" }],
    props.agentId,
    props.projectId,
    props.allProjects,
    props.projectOrganisation,
    props.unreadOnly,
    props.ready,
    0,
    ["folder-a"],
    false,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  SIDEBAR_SCOPE_CACHE.clear();
  request.mockReset().mockImplementation((method: string, params: Record<string, unknown>) => {
    if (method === "sidebar.chats.list") {
      return Promise.resolve({
        ok: true,
        payload: {
          sessions: [row(params.allProjects === true ? "global-row" : "project-row")],
          folderStats: { "folder-a": { chatCount: 1, unreadCount: 0 } },
          folderPages: {},
        },
      });
    }
    return Promise.resolve({ ok: true, payload: { sessions: [row("pinned-row")] } });
  });
  gateway.onStatus.mockClear();
  gateway.on.mockClear();
});

describe("sidebar session visibility", () => {
  it("keeps pair-thread and job-worker chats in the owning agent's list", () => {
    expect(isSidebarSessionKeyVisible("agent:general:subagent:a2a-thread-1")).toBe(true);
    expect(isSidebarSessionKeyVisible("agent:coder:subagent:job-job-1-run-1")).toBe(true);
  });

  it("still hides ordinary subagents and background session types", () => {
    expect(isSidebarSessionKeyVisible("agent:general:subagent:ordinary-child")).toBe(false);
    expect(isSidebarSessionKeyVisible("agent:main:flowdown:run-1")).toBe(false);
    expect(isSidebarSessionKeyVisible("agent:main:cron:job-1")).toBe(false);
    expect(isSidebarSessionKeyVisible("agent:main:aa:chat-1")).toBe(true);
  });

  it("shows Engram sleep runs while keeping passthrough sessions hidden", () => {
    expect(SIDEBAR_HIDDEN_AGENTS).not.toContain("engram");
    expect(SIDEBAR_HIDDEN_AGENTS).toContain("passthrough");
    expect(isSidebarSessionVisible("agent:engram:sleep:run-1", "engram")).toBe(true);
    expect(isSidebarSessionVisible("agent:engram:sleep:run-2", null)).toBe(true);
    expect(isSidebarSessionVisible("agent:passthrough:aa:title-1", "passthrough")).toBe(false);
    expect(isSidebarSessionVisible("agent:main:aa:chat-1", "main")).toBe(true);
  });

  it("keeps the client guard aligned with the session-index query exceptions", () => {
    expect(SIDEBAR_HIDDEN_KEY_FRAGMENTS).toContain(":subagent:");
    expect(SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS).toEqual([":subagent:a2a-", ":subagent:job-"]);
  });
});

describe("Engram sidebar refresh events", () => {
  it("accepts only terminal Engram lifecycle changes", () => {
    expect(
      isEngramTerminalSessionChange({
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
        phase: "end",
      }),
    ).toBe(true);
    expect(
      isEngramTerminalSessionChange({
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
        phase: "error",
      }),
    ).toBe(true);
    expect(
      isEngramTerminalSessionChange({
        sessionKey: "agent:engram:sleep:legal-memory:run-1",
        phase: "start",
      }),
    ).toBe(false);
    expect(
      isEngramTerminalSessionChange({ sessionKey: "agent:main:chat-1", phase: "end" }),
    ).toBe(false);
    expect(
      isEngramTerminalSessionChange({ sessionKey: "agent:engram:other:run-1", phase: "end" }),
    ).toBe(false);
    expect(
      isEngramTerminalSessionChange({ sessionKey: "agent:engram:sleep:", phase: "end" }),
    ).toBe(false);
  });
});

describe("all-projects sidebar scope", () => {
  it("keeps the concrete project, folder prefetch and pinned request together", async () => {
    const { result } = renderHook(() => useScope(projectScope), { wrapper });

    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual(["project-row"]));

    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({
      projectId: "project-a",
      allProjects: false,
      includeFolderStats: true,
      prefetchFolderIds: ["folder-a"],
    }));
    expect(request).toHaveBeenCalledWith("session_index.list", expect.objectContaining({
      projectId: "project-a",
      isPinned: true,
    }));
    expect(result.current.pinned.map((session) => session.key)).toEqual(["pinned-row"]);
  });

  it("keeps agent and unread filters independent while hiding project organisation", async () => {
    const { result } = renderHook(() => useScope({
      ...projectScope,
      allProjects: true,
      projectOrganisation: false,
      agentId: "support",
      unreadOnly: true,
    }), { wrapper });

    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual(["global-row"]));

    const sidebarCall = request.mock.calls.find(([method]) => method === "sidebar.chats.list");
    expect(sidebarCall?.[1]).toEqual(expect.objectContaining({
      projectId: "project-a",
      allProjects: true,
      agentId: "support",
      unreadOnly: true,
    }));
    expect(sidebarCall?.[1]).not.toHaveProperty("includeFolderStats");
    expect(sidebarCall?.[1]).not.toHaveProperty("prefetchFolderIds");
    expect(request.mock.calls.some(([method]) => method === "session_index.list")).toBe(false);
    expect(result.current.pinned).toEqual([]);
    expect(result.current.folderStats).toEqual({});
  });

  it("keeps the explicit All-projects scope while paginating", async () => {
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method !== "sidebar.chats.list") {
        return Promise.resolve({ ok: true, payload: { sessions: [] } });
      }
      return Promise.resolve({
        ok: true,
        payload: {
          sessions: [row(params.cursor ? "global-row-2" : "global-row-1")],
          nextCursor: params.cursor
            ? null
            : { sortAt: "2026-08-19T10:00:00.000Z", sessionKey: "global-row-1" },
        },
      });
    });
    const { result } = renderHook(() => useScope({
      ...projectScope,
      allProjects: true,
      projectOrganisation: false,
    }), { wrapper });

    await waitFor(() => expect(result.current.hasMore).toBe(true));
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual([
      "global-row-1",
      "global-row-2",
    ]));

    const paginatedCall = request.mock.calls.find(([, params]) => params.cursor !== undefined);
    expect(paginatedCall).toEqual([
      "sidebar.chats.list",
      expect.objectContaining({
        projectId: "project-a",
        allProjects: true,
        cursor: { sortAt: "2026-08-19T10:00:00.000Z", sessionKey: "global-row-1" },
      }),
    ]);
  });

  it("drops stale rows synchronously across project, All and unresolved changes", async () => {
    const { result, rerender } = renderHook((props: ScopeProps) => useScope(props), {
      wrapper,
      initialProps: projectScope,
    });
    await waitFor(() => expect(result.current.sessions[0]?.key).toBe("project-row"));

    const allResponse = deferred<{ ok: true; payload: { sessions: ReturnType<typeof row>[] } }>();
    request.mockClear();
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (method === "sidebar.chats.list" && params.allProjects === true) return allResponse.promise;
      return Promise.resolve({ ok: true, payload: { sessions: [] } });
    });

    rerender({ ...projectScope, allProjects: true, projectOrganisation: false });
    expect(result.current.sessions).toEqual([]);
    expect(result.current.pinned).toEqual([]);
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "sidebar.chats.list",
      expect.objectContaining({ allProjects: true }),
    ));

    await act(async () => {
      allResponse.resolve({ ok: true, payload: { sessions: [row("global-row")] } });
      await allResponse.promise;
    });
    await waitFor(() => expect(result.current.sessions[0]?.key).toBe("global-row"));

    request.mockClear();
    rerender({ ...projectScope, allProjects: true, projectOrganisation: false, ready: false });
    expect(result.current.sessions).toEqual([]);
    expect(result.current.pinned).toEqual([]);
    expect(result.current.loading).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request).not.toHaveBeenCalled();

    rerender(projectScope);
    expect(result.current.sessions[0]?.key).toBe("project-row");
  });

  it("keeps Projects-disabled legacy global data with project organisation chrome", async () => {
    const { result } = renderHook(() => useScope({
      ...projectScope,
      allProjects: true,
      projectOrganisation: true,
    }), { wrapper });

    await waitFor(() => expect(result.current.sessions[0]?.key).toBe("global-row"));
    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({
      projectId: "project-a",
      allProjects: true,
      includeFolderStats: true,
    }));
    const pinnedCall = request.mock.calls.find(([method]) => method === "session_index.list");
    expect(pinnedCall?.[1]).not.toHaveProperty("projectId");
    expect(result.current.pinned[0]?.key).toBe("pinned-row");
  });

  it("can remove pinning without changing the remaining row actions", () => {
    const keys = sessionRowActions(false, vi.fn(), [], { includePin: false }).map((action) => action.key);
    expect(keys).not.toContain("pin");
    expect(keys).toEqual(["select", "rename", "fork", "hide", "delete"]);
  });
});
