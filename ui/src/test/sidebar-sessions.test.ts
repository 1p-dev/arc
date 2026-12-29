/** @vitest-environment jsdom */

import { createElement, type ReactNode } from "react";
import { DEFAULT_SIDEBAR_FILTER, type SidebarFilter } from "@/lib/sidebarFilter";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  isInternalPassthroughSession,
  isSidebarSessionKeyVisible,
  isSidebarSessionVisible,
  SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS,
  SIDEBAR_HIDDEN_AGENTS,
  SIDEBAR_HIDDEN_KEY_FRAGMENTS,
  isEngramTerminalSessionChange,
} from "@/lib/sidebarSessions";
import { GatewayContext } from "@/gateway/store";
import {
  SIDEBAR_SCOPE_CACHE,
  partitionOrganisedSidebarSessions,
  recentDropCandidateKeys,
  markSidebarRowsReadInScope,
  rowToSidebarSession,
  sessionRowActions,
  sidebarReadPatchFromIndexEvent,
} from "@/components/sidebar/recent-chats/session-rows";
import { useSidebarSessions } from "@/components/sidebar/recent-chats/useSidebarSessions";

// The sidebar's live-event handler, captured so a test can deliver an event the
// way the gateway does; every other test simply never calls it.
const orchestration = vi.hoisted(() => ({
  handler: undefined as undefined | ((event: { type: string; entityId?: string; payload?: unknown }) => void),
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: typeof orchestration.handler) => {
    orchestration.handler = handler;
  },
}));

/** The pinned rows come from the same method as the list, asked for on their own. */
const isPinnedRead = (method: string, params?: Record<string, unknown>) => method === "sidebar.chats.list" && params?.pinnedOnly === true;
const isListRead = (method: string, params?: Record<string, unknown>) => method === "sidebar.chats.list" && params?.pinnedOnly !== true;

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

function row(sessionKey: string, projectId = "project-a") {
  return {
    sessionKey,
    projectId,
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
  allProjectFolders: boolean;
  projectOrganisation: boolean;
  agentId: string | null;
  filter: SidebarFilter;
  ready: boolean;
};

const projectScope: ScopeProps = {
  projectId: "project-a",
  allProjects: false,
  allProjectFolders: false,
  projectOrganisation: true,
  agentId: null,
  filter: DEFAULT_SIDEBAR_FILTER,
  ready: true,
};

function useScope(props: ScopeProps) {
  return useSidebarSessions(
    [{ id: "main" }, { id: "support" }],
    props.agentId,
    props.projectId,
    props.allProjects,
    props.allProjectFolders,
    props.projectOrganisation,
    props.filter,
    props.ready,
    0,
    [{ projectId: props.projectId, folderId: "folder-a" }],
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
    if (isListRead(method, params)) {
      return Promise.resolve({
        ok: true,
        payload: {
          sessions: [row(params.allProjects === true ? "global-row" : "project-row")],
          folderStats: [{
            projectId: "project-a",
            folderId: "folder-a",
            chatCount: 1,
            unreadCount: 0,
          }],
          folderPages: [],
        },
      });
    }
    const pinnedProjectId = params.allProjects === true ? "project-b" : params.projectId as string;
    return Promise.resolve({
      ok: true,
      payload: { sessions: [row("pinned-row", pinnedProjectId)] },
    });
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

  it("shows Engram sleep runs and the operator's own passthrough chats", () => {
    expect(SIDEBAR_HIDDEN_AGENTS).not.toContain("engram");
    expect(SIDEBAR_HIDDEN_AGENTS).not.toContain("passthrough");
    expect(isSidebarSessionVisible("agent:engram:sleep:run-1", "engram")).toBe(true);
    expect(isSidebarSessionVisible("agent:engram:sleep:run-2", null)).toBe(true);
    expect(isSidebarSessionVisible("agent:passthrough:aa:title-1", "passthrough")).toBe(true);
    expect(isSidebarSessionVisible("agent:main:aa:chat-1", "main")).toBe(true);
  });

  // The passthrough agent is one agent serving many callers: Fold's file
  // summaries, the chat auto-titler, provider probes, the flowdown lint. Only
  // `aa` is the operator's own chat surface, so the sidebar keys on the session
  // key's SCOPE segment and not on the agent id. Every internal scope observed
  // on a live instance is named here, so a new one is a deliberate decision.
  it("shows an operator passthrough chat and hides every internal passthrough scope", () => {
    expect(isSidebarSessionVisible("agent:passthrough:aa:614f32bc-40aa", "passthrough")).toBe(true);
    for (const scope of ["openai", "auto-title", "test", "prepared-task", "summarise-file", "flow-runtime"]) {
      expect(isSidebarSessionVisible(`agent:passthrough:${scope}:run-1`, "passthrough")).toBe(false);
    }
    // A scope-less key is not the chat surface: its tail is a name, not a scope.
    expect(isSidebarSessionVisible("agent:passthrough:blank-catalogue", "passthrough")).toBe(false);
    // A different agent whose id merely begins with the same letters.
    expect(isSidebarSessionVisible("agent:passthrough-audit:aa:x", "passthrough-audit")).toBe(true);
  });

  // The dashboard's Recent chats asks this rather than isSidebarSessionVisible:
  // it lists subagent, cron and flowdown rows today and this change is not about
  // them. Same two constants, so there is one list of scopes in the UI.
  it("names an internal passthrough session without the structural hides", () => {
    expect(isInternalPassthroughSession("agent:passthrough:aa:614f32bc-40aa")).toBe(false);
    for (const scope of ["openai", "auto-title", "test", "prepared-task", "summarise-file", "flow-runtime"]) {
      expect(isInternalPassthroughSession(`agent:passthrough:${scope}:run-1`)).toBe(true);
    }
    expect(isInternalPassthroughSession("agent:passthrough:blank-catalogue")).toBe(true);
    expect(isInternalPassthroughSession("agent:passthrough-audit:aa:x")).toBe(false);
    // The structural hides are NOT its business: a cron run is not a passthrough
    // session, and this predicate must not be the one that hides it.
    expect(isInternalPassthroughSession("agent:main:cron:job-1")).toBe(false);
    expect(isInternalPassthroughSession("agent:general:subagent:ordinary-child")).toBe(false);
    expect(isInternalPassthroughSession("agent:main:aa:chat-1")).toBe(false);
  });

  it("keeps the client guard aligned with the session-index query exceptions", () => {
    expect(SIDEBAR_HIDDEN_KEY_FRAGMENTS).toContain(":subagent:");
    expect(SIDEBAR_HIDDEN_KEY_FRAGMENTS).toContain("agent:passthrough:");
    expect(SIDEBAR_ALLOWED_HIDDEN_KEY_FRAGMENTS).toEqual([
      ":subagent:a2a-",
      ":subagent:job-",
      "agent:passthrough:aa:",
    ]);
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

describe("the room marker on a sidebar row", () => {
  it("keeps the runtime's marker for a chat other instances are in, and adds nothing to any other", () => {
    expect(rowToSidebarSession({ ...row("agent:main:a2a:0123456789abcdef"), room: "team" }).room).toBe("team");
    expect(rowToSidebarSession(row("agent:main:main"))).not.toHaveProperty("room");
  });
});

describe("all-projects sidebar scope", () => {
  it("renders each loaded chat once with pin, folder, then Recent precedence", () => {
    const pinned = rowToSidebarSession({ ...row("pinned", "project-a"), isPinned: true });
    const foldered = rowToSidebarSession(row("foldered", "project-b"));
    const recent = rowToSidebarSession(row("recent", "project-a"));
    const result = partitionOrganisedSidebarSessions(
      [pinned, foldered, foldered, recent],
      new Set([pinned.key]),
      (sessionKey, projectId) => sessionKey === foldered.key && projectId === "project-b"
        ? '["project-b","same"]'
        : null,
      true,
    );

    expect(result.rowsByFolder.get('["project-b","same"]')).toEqual([foldered]);
    expect(result.recent).toEqual([recent]);
  });

  it("keeps a moved chat in Recent when only its former project still assigns it", () => {
    const moved = rowToSidebarSession(row("moved", "project-b"));
    const result = partitionOrganisedSidebarSessions(
      [moved],
      new Set(),
      (sessionKey, projectId) => sessionKey === moved.key && projectId === "project-a"
        ? '["project-a","stale"]'
        : null,
      true,
    );

    expect(result.rowsByFolder.size).toBe(0);
    expect(result.recent).toEqual([moved]);
  });

  it("keeps legacy concrete folders while another project's assigned global row stays Recent", () => {
    const local = rowToSidebarSession(row("local", "project-a"));
    const global = rowToSidebarSession(row("global-from-b", "project-b"));
    const result = partitionOrganisedSidebarSessions(
      [local, global],
      new Set(),
      (sessionKey, projectId) => sessionKey === local.key && projectId === "project-a"
        ? "folder-a"
        : null,
      true,
    );

    expect(result.rowsByFolder.get("folder-a")).toEqual([local]);
    expect(result.recent).toEqual([global]);
  });

  it("keeps the concrete project, folder prefetch and pinned request together", async () => {
    const { result } = renderHook(() => useScope(projectScope), { wrapper });

    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual(["project-row"]));

    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({
      projectId: "project-a",
      allProjects: false,
      allProjectFolders: false,
      includeFolderStats: true,
      folder: null,
      prefetchFolders: [{ projectId: "project-a", folderId: "folder-a" }],
    }));
    const pinnedCall = request.mock.calls.find(([method, params]) => isPinnedRead(method, params));
    expect(pinnedCall?.[1]).toEqual(expect.objectContaining({ projectId: "project-a", allProjects: false, folder: null }));
    expect(result.current.pinned.map((session) => session.key)).toEqual(["pinned-row"]);
    expect(result.current.folderStats).toEqual({
      "folder-a": { chatCount: 1, unreadCount: 0 },
    });
  });

  it("keeps agent and unread filters independent while showing global organisation", async () => {
    const { result } = renderHook(() => useScope({
      ...projectScope,
      allProjects: true,
      allProjectFolders: true,
      projectOrganisation: true,
      agentId: "support",
      filter: { chats: "lead", status: "unread" },
    }), { wrapper });

    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual(["global-row"]));

    const sidebarCall = request.mock.calls.find(([method, params]) => isListRead(method, params));
    expect(sidebarCall?.[1]).toEqual(expect.objectContaining({
      projectId: "project-a",
      allProjects: true,
      allProjectFolders: true,
      agentId: "support",
      // The boolean became two axes: Lead sends kinds, Unread sends a state.
      kinds: ["chat"],
      unreadState: "unread",
    }));
    expect(sidebarCall?.[1]).toEqual(expect.objectContaining({
      folder: null,
      includeFolderStats: true,
      prefetchFolders: [{ projectId: "project-a", folderId: "folder-a" }],
    }));
    const pinnedCall = request.mock.calls.find(([method, params]) => isPinnedRead(method, params));
    expect(pinnedCall?.[1]).toHaveProperty("allProjects", true);
    expect(result.current.pinned.map((session) => session.key)).toEqual(["pinned-row"]);
    expect(result.current.pinned[0]?.projectId).toBe("project-b");
    expect(result.current.folderStats).toEqual({
      '["project-a","folder-a"]': { chatCount: 1, unreadCount: 0 },
    });
  });

  it("keeps the explicit All-projects scope while paginating", async () => {
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (!isListRead(method, params)) {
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
      allProjectFolders: true,
      projectOrganisation: true,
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
        allProjectFolders: true,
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
      if (isListRead(method, params) && params.allProjects === true) return allResponse.promise;
      return Promise.resolve({ ok: true, payload: { sessions: [] } });
    });

    rerender({
      ...projectScope,
      allProjects: true,
      allProjectFolders: true,
      projectOrganisation: true,
    });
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
    rerender({
      ...projectScope,
      allProjects: true,
      allProjectFolders: true,
      projectOrganisation: true,
      ready: false,
    });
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
      allProjectFolders: false,
      projectOrganisation: true,
    }), { wrapper });

    await waitFor(() => expect(result.current.sessions[0]?.key).toBe("global-row"));
    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({
      projectId: "project-a",
      allProjects: true,
      allProjectFolders: false,
      includeFolderStats: true,
      folder: null,
    }));
    const pinnedCall = request.mock.calls.find(([method, params]) => isPinnedRead(method, params));
    expect(pinnedCall?.[1]).toHaveProperty("allProjects", true);
    expect(result.current.pinned[0]?.key).toBe("pinned-row");
    expect(result.current.pinned[0]?.projectId).toBe("project-b");
  });

  it("does not reuse legacy-folder cache rows when All-project folders become active", async () => {
    const legacyScope = {
      ...projectScope,
      allProjects: true,
      allProjectFolders: false,
      projectOrganisation: true,
    };
    const { result, rerender } = renderHook((props: ScopeProps) => useScope(props), {
      wrapper,
      initialProps: legacyScope,
    });
    await waitFor(() => expect(result.current.sessions[0]?.key).toBe("global-row"));

    const allFolderResponse = deferred<{
      ok: true;
      payload: { sessions: ReturnType<typeof row>[] };
    }>();
    request.mockClear();
    request.mockImplementation((method: string, params: Record<string, unknown>) => isListRead(method, params)
      ? allFolderResponse.promise
      : Promise.resolve({ ok: true, payload: { sessions: [] } }));

    rerender({ ...legacyScope, allProjectFolders: true });
    expect(result.current.sessions).toEqual([]);
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "sidebar.chats.list",
      expect.objectContaining({ allProjects: true, allProjectFolders: true }),
    ));

    await act(async () => {
      allFolderResponse.resolve({ ok: true, payload: { sessions: [row("all-folder-row")] } });
      await allFolderResponse.promise;
    });
    await waitFor(() => expect(result.current.sessions[0]?.key).toBe("all-folder-row"));
  });

  it("can remove pinning without changing the remaining row actions", () => {
    const keys = sessionRowActions("agent:main:aa:chat-1", false, vi.fn(), [], { includePin: false }).map(
      (action) => action.key,
    );
    expect(keys).not.toContain("pin");
    expect(keys).toEqual(["select", "rename", "picture", "fork", "hide", "delete"]);
  });

  it("offers no Fork on a coding-harness chat's row and keeps every other action", () => {
    const keys = (sessionKey: string) =>
      sessionRowActions(sessionKey, false, vi.fn()).map((action) => action.key);

    expect(keys("agent:claude:acp:chat-1")).toEqual(["select", "pin", "rename", "picture", "hide", "delete"]);
    expect(keys("agent:robin:acp:chat-1")).not.toContain("fork");
    expect(keys("agent:main:aa:chat-1")).toEqual(["select", "pin", "rename", "picture", "fork", "hide", "delete"]);
  });
});

describe("opening a chat keeps it in its folder (#779)", () => {
  // The runtime answers folderPages only when the request names folders to
  // prefetch. A refresh that does not re-prefetch reuses the scope cache's
  // folder pages, so whatever opening a chat does to that cache is what the
  // folder shows after the next refresh.
  function mockFolderedScope() {
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (isListRead(method, params)) {
        return Promise.resolve({
          ok: true,
          payload: {
            sessions: [row("recent")],
            folderStats: [{ projectId: "project-a", folderId: "folder-a", chatCount: 2, unreadCount: 0 }],
            ...(params.prefetchFolders
              ? {
                  folderPages: [{
                    projectId: "project-a",
                    folderId: "folder-a",
                    sessions: [row("in-folder-a"), row("in-folder-b")],
                    nextCursor: null,
                  }],
                }
              : {}),
          },
        });
      }
      return Promise.resolve({ ok: true, payload: { sessions: [] } });
    });
  }

  function folderKeys(pages: Record<string, { sessions: Array<{ key: string }> }>) {
    return (pages["folder-a"]?.sessions ?? []).map((session) => session.key);
  }

  async function openAndRefresh(
    result: { current: ReturnType<typeof useScope> },
    sessionKey: string,
  ) {
    const callsBefore = request.mock.calls.filter(([method, params]) => isListRead(method, params)).length;
    act(() => result.current.markReadLocal(sessionKey));
    act(() => result.current.refetch());
    await waitFor(() => expect(
      request.mock.calls.filter(([method, params]) => isListRead(method, params)).length,
    ).toBe(callsBefore + 1));
    await waitFor(() => expect(result.current.loading).toBe(false));
  }

  it("keeps an opened chat in its folder under the default Lead view", async () => {
    mockFolderedScope();
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(folderKeys(result.current.prefetchedFolderPages)).toEqual(["in-folder-a", "in-folder-b"]));

    await openAndRefresh(result, "in-folder-a");

    // The refresh reused the cached folder page rather than prefetching again.
    const lastCall = request.mock.calls.filter(([method, params]) => isListRead(method, params)).at(-1);
    expect(lastCall?.[1]).toEqual(expect.objectContaining({ prefetchFolders: undefined }));
    expect(folderKeys(result.current.prefetchedFolderPages)).toEqual(["in-folder-a", "in-folder-b"]);
  });

  it("keeps an opened chat in its folder under All, whatever status the cog remembers", async () => {
    mockFolderedScope();
    const { result } = renderHook(() => useScope({
      ...projectScope,
      // All greys the Status axis without clearing it: the view is unfiltered.
      filter: { chats: "all", status: "unread" },
    }), { wrapper });
    await waitFor(() => expect(folderKeys(result.current.prefetchedFolderPages)).toEqual(["in-folder-a", "in-folder-b"]));

    // Recent is refetched on every refresh, so look before one can hide it.
    act(() => result.current.markReadLocal("recent"));
    expect(result.current.sessions.map((session) => session.key)).toEqual(["recent"]);

    await openAndRefresh(result, "in-folder-a");

    expect(folderKeys(result.current.prefetchedFolderPages)).toEqual(["in-folder-a", "in-folder-b"]);
  });

  // The customer's report (#804): after a chat in a folder was retitled, the
  // chats they had opened vanished from that folder while they stayed open.
  // The title write is what triggers the refresh that reuses the cached pages.
  it("keeps the opened chats in their folder when another chat's title changes (#804)", async () => {
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (isListRead(method, params)) {
        return Promise.resolve({
          ok: true,
          payload: {
            sessions: [row("recent")],
            folderStats: [{ projectId: "project-a", folderId: "folder-a", chatCount: 3, unreadCount: 0 }],
            ...(params.prefetchFolders
              ? {
                  folderPages: [{
                    projectId: "project-a",
                    folderId: "folder-a",
                    sessions: [row("in-folder-a"), row("in-folder-b"), row("in-folder-c")],
                    nextCursor: null,
                  }],
                }
              : {}),
          },
        });
      }
      return Promise.resolve({ ok: true, payload: { sessions: [] } });
    });
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(folderKeys(result.current.prefetchedFolderPages))
      .toEqual(["in-folder-a", "in-folder-b", "in-folder-c"]));

    act(() => result.current.markReadLocal("in-folder-a"));
    act(() => result.current.markReadLocal("in-folder-b"));
    const callsBefore = request.mock.calls.filter(([method, params]) => isListRead(method, params)).length;
    act(() => orchestration.handler?.({
      type: "session_index.updated",
      entityId: "in-folder-c",
      payload: { action: "title", title: "Deliberate" },
    }));
    // The rename is patched in place; it no longer re-reads the list.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(request.mock.calls.filter(([method, params]) => isListRead(method, params)).length).toBe(callsBefore);
    expect(result.current.prefetchedFolderPages["folder-a"]?.sessions.find((s) => s.key === "in-folder-c")?.label)
      .toBe("Deliberate");

    // And the next refresh, which reuses the cached pages, still keeps them.
    act(() => result.current.refetch());
    await waitFor(() => expect(
      request.mock.calls.filter(([method, params]) => isListRead(method, params)).length,
    ).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(folderKeys(result.current.prefetchedFolderPages)).toEqual(["in-folder-a", "in-folder-b", "in-folder-c"]);
  });

  it("still drops an opened chat from its folder when the view shows only unread chats", async () => {
    mockFolderedScope();
    const { result } = renderHook(() => useScope({
      ...projectScope,
      filter: { chats: "lead", status: "unread" },
    }), { wrapper });
    await waitFor(() => expect(folderKeys(result.current.prefetchedFolderPages)).toEqual(["in-folder-a", "in-folder-b"]));

    await openAndRefresh(result, "in-folder-a");

    expect(folderKeys(result.current.prefetchedFolderPages)).toEqual(["in-folder-b"]);
  });
});

describe("the Pinned section and the chat list agree on what a pinned chat is (#766)", () => {
  // The gateway's two list methods hide by key shape the same way: a standing
  // `excludeSessionKeyContains` list, lifted by an explicit kinds ask. This
  // mock applies that rule so the test sees what an install sees.
  function hiddenByKeyShape(sessionKey: string, params: Record<string, unknown>): boolean {
    if (Array.isArray(params.kinds) && params.kinds.length > 0) return false;
    const excluded = (params.excludeSessionKeyContains as string[] | undefined) ?? [];
    const allowed = (params.allowSessionKeyContains as string[] | undefined) ?? [];
    return excluded.some((fragment) => sessionKey.includes(fragment))
      && !allowed.some((fragment) => sessionKey.includes(fragment));
  }

  // Ticket 3313: the chat the operator pinned had a key the standing hiding
  // names (a cron run kept as a chat; a top-level `:subagent:` chat is the same
  // case today). The default "Chats" filter asks by kind, so the list showed
  // it; the pinned query asked with the key hiding, so once pinned it was in
  // neither list and vanished from the sidebar.
  it("keeps a pinned chat the default list can show in Pinned, whatever its key", async () => {
    const pinnedKey = "agent:main:subagent:ordinary-child";
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      const rows = isListRead(method, params)
        ? [row("agent:main:aa:recent")]
        : [row(pinnedKey)];
      return Promise.resolve({
        ok: true,
        payload: {
          sessions: rows.filter((candidate) => !hiddenByKeyShape(candidate.sessionKey, params)),
          folderStats: [],
          folderPages: [],
        },
      });
    });

    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual(["agent:main:aa:recent"]));

    const sidebarCall = request.mock.calls.find(([method, params]) => isListRead(method, params));
    expect(sidebarCall?.[1]).toEqual(expect.objectContaining({ participated: true }));
    expect(result.current.pinned.map((session) => session.key)).toEqual([pinnedKey]);
    // Hidden agents stay hidden from Pinned; only the key-shape hiding is gone.
    const pinnedCall = request.mock.calls.find(([method, params]) => isPinnedRead(method, params));
    expect(pinnedCall?.[1]).toEqual(expect.objectContaining({ excludeAgentIds: SIDEBAR_HIDDEN_AGENTS }));
  });
});

describe("a read made in another window reaches this sidebar live", () => {
  // The Sidekick panels and the web app are separate clients of one gateway. A
  // chat read in a panel is announced as a session_index.read event, and this
  // sidebar has to show it read without a reload, loaded folder rows included:
  // a loaded folder page is never refetched within its scope.
  const unread = (sessionKey: string) => ({ ...row(sessionKey), unread: true, unreadAgentCount: 1 });

  function mockUnreadFolderedScope() {
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (isListRead(method, params)) {
        return Promise.resolve({
          ok: true,
          payload: {
            sessions: [unread("recent")],
            folderStats: [{ projectId: "project-a", folderId: "folder-a", chatCount: 2, unreadCount: 2 }],
            ...(params.prefetchFolders
              ? {
                  folderPages: [{
                    projectId: "project-a",
                    folderId: "folder-a",
                    sessions: [unread("in-folder-a"), unread("in-folder-b")],
                    nextCursor: null,
                  }],
                }
              : {}),
          },
        });
      }
      return Promise.resolve({ ok: true, payload: { sessions: [] } });
    });
  }

  async function refetchedAfter(deliver: () => void) {
    const callsBefore = request.mock.calls.filter(([method, params]) => isListRead(method, params)).length;
    act(deliver);
    await waitFor(() => expect(
      request.mock.calls.filter(([method, params]) => isListRead(method, params)).length,
    ).toBeGreaterThan(callsBefore));
  }

  it("clears the unread mark on a folder row when the read event names its chat", async () => {
    mockUnreadFolderedScope();
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.prefetchedFolderPages["folder-a"]?.sessions.map((s) => s.unread)).toEqual([true, true]));

    await refetchedAfter(() => orchestration.handler?.({ type: "session_index.read", entityId: "in-folder-a" }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    const folder = result.current.prefetchedFolderPages["folder-a"]?.sessions ?? [];
    expect(folder.find((s) => s.key === "in-folder-a")?.unread).toBe(false);
    expect(folder.find((s) => s.key === "in-folder-b")?.unread).toBe(true);
  });

  it("keeps a folder row read across the refetch after a Mark all read made elsewhere", async () => {
    mockUnreadFolderedScope();
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.prefetchedFolderPages["folder-a"]?.sessions.map((s) => s.unread)).toEqual([true, true]));

    await refetchedAfter(() => orchestration.handler?.({
      type: "session_index.read_scope",
      entityId: "project:project-a|all-agents",
      payload: { scope: { projectId: "project-a", count: 3 } },
    }));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.prefetchedFolderPages["folder-a"]?.sessions.map((s) => s.unread)).toEqual([false, false]);
  });

  it("reads a read event and a Mark all read scope into what to clear", () => {
    expect(sidebarReadPatchFromIndexEvent({ type: "session_index.read", entityId: "k" })).toEqual({ sessionKey: "k" });
    expect(sidebarReadPatchFromIndexEvent({ type: "session_index.read", entityId: "*" })).toBeNull();
    expect(sidebarReadPatchFromIndexEvent({ type: "session_index.updated", entityId: "k" })).toBeNull();
    expect(sidebarReadPatchFromIndexEvent({
      type: "session_index.read_scope",
      entityId: "project:p|all-agents",
      payload: { scope: { projectId: "p", kinds: ["direct"], count: 2 } },
    })).toEqual({ scope: { projectId: "p", agentId: undefined, kinds: ["direct"] } });
  });

  it("clears only the rows a Mark all read scope covered", () => {
    const rows = [
      rowToSidebarSession({ ...unread("a"), projectId: "p", agentId: "main" } as never),
      rowToSidebarSession({ ...unread("b"), projectId: "q", agentId: "main" } as never),
      rowToSidebarSession({ ...unread("c"), projectId: "p", agentId: "support" } as never),
    ];
    const next = markSidebarRowsReadInScope(rows, { projectId: "p", agentId: "main" });
    expect(next.map((r) => r.unread)).toEqual([false, true, true]);
    expect(markSidebarRowsReadInScope(next, { projectId: "p", agentId: "main" })).toBe(next);
  });
});

// The agent a chat is listed under is the gateway's answer for the picked agent (`agentScopeCondition`), never a
// regrouping by the chat that started it: a harness agent's chat lists under that agent, and the list holds the rows
// as they come (operator, 2026-11-24: Claude Code chats listed under the main agent instead of their own).
describe("the list under a picked agent", () => {
  const LEAD_CHAT = "agent:main:aa:lead";
  const HARNESS_CHAT = "agent:arc-coder:acp:11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    request.mockReset().mockImplementation((method: string, params: Record<string, unknown>) => {
      const harnessAgent = params.agentId === "arc-coder";
      const sessions = isListRead(method, params)
        ? [harnessAgent ? { ...row(HARNESS_CHAT), agentId: "arc-coder" } : row(LEAD_CHAT)]
        : [];
      return Promise.resolve({ ok: true, payload: { sessions, folderStats: [], folderPages: [] } });
    });
  });

  it("asks the gateway for the picked harness agent and lists its chat under it", async () => {
    const { result } = renderHook(() => useScope({ ...projectScope, agentId: "arc-coder" }), { wrapper });

    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual([HARNESS_CHAT]));

    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({ agentId: "arc-coder" }));
    expect(result.current.sessions[0]?.agentId).toBe("arc-coder");
  });

  it("lists the picked agent's rows as they come, with none added for a chat it started", async () => {
    const { result } = renderHook(() => useScope({ ...projectScope, agentId: "main" }), { wrapper });

    await waitFor(() => expect(result.current.sessions.map((session) => session.key)).toEqual([LEAD_CHAT]));

    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({ agentId: "main" }));
    expect(request).not.toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({ agentId: "arc-coder" }));
  });
});

describe("a message updates its own row, not the whole list (whole-scan audit row 5)", () => {
  const listCalls = () => request.mock.calls.filter(([method, params]) => isListRead(method, params)).length;
  const getCalls = () => request.mock.calls.filter(([method]) => method === "sidebar.chats.get").length;
  const settle = (ms = 450) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
  const message = (entityId: string, payload: Record<string, unknown> = {}) =>
    orchestration.handler?.({
      type: "session_index.updated",
      entityId,
      payload: { action: "message", agentId: "main", leadKey: null, rootKey: entityId, ...payload },
    });

  function mockScope(listed: string[]) {
    const index = new Map<string, ReturnType<typeof row> & { lastText: string | null; lastTextAt: string | null }>();
    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (isListRead(method, params)) {
        return Promise.resolve({ ok: true, payload: { sessions: listed.map((key) => index.get(key) ?? row(key)) } });
      }
      if (method === "sidebar.chats.get") {
        const key = params.sessionKey as string;
        return Promise.resolve({ ok: true, payload: { session: index.get(key) ?? row(key) } });
      }
      return Promise.resolve({ ok: true, payload: { sessions: [] } });
    });
    return index;
  }

  it("re-reads only the row a message is about and moves it to the top", async () => {
    const index = mockScope(["agent:main:a", "agent:main:b", "agent:main:c"]);
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions.map((s) => s.key)).toEqual(["agent:main:a", "agent:main:b", "agent:main:c"]));
    const listsBefore = listCalls();

    index.set("agent:main:c", {
      ...row("agent:main:c"),
      lastText: "the newest answer",
      lastTextAt: "2026-12-01T09:00:00.000Z",
      unread: true,
      unreadAgentCount: 1,
    } as never);
    act(() => {
      for (let i = 0; i < 20; i += 1) message("agent:main:c");
    });
    await waitFor(() => expect(result.current.sessions[0]?.key).toBe("agent:main:c"));
    await settle();

    expect(listCalls()).toBe(listsBefore);
    expect(getCalls()).toBe(1);
    expect(result.current.sessions[0]).toEqual(expect.objectContaining({
      lastMessagePreview: "the newest answer",
      unread: true,
      projectId: "project-a",
    }));
  });

  it("ignores helpers' messages in a lead view and hidden keys in an all view", async () => {
    mockScope(["agent:main:a"]);
    const lead = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(lead.result.current.sessions).toHaveLength(1));
    const before = request.mock.calls.length;
    act(() => {
      for (let i = 0; i < 300; i += 1) {
        const agent = `a${i % 116}`;
        message(`agent:${agent}:subagent:${i}`, { agentId: agent, leadKey: `agent:${agent}:main` });
      }
    });
    await settle();
    expect(request.mock.calls.length).toBe(before);
    lead.unmount();

    const all = renderHook(() => useScope({ ...projectScope, filter: { chats: "all", status: "any" } }), { wrapper });
    await waitFor(() => expect(all.result.current.sessions).toHaveLength(1));
    const beforeAll = request.mock.calls.length;
    act(() => {
      for (let i = 0; i < 300; i += 1) message(`agent:a${i % 116}:subagent:${i}`, { agentId: `a${i % 116}` });
    });
    await settle();
    expect(request.mock.calls.length).toBe(beforeAll);
  });

  it("reads the list once for a chat it does not hold in Lead view, then ignores that chat when the read did not list it", async () => {
    mockScope(["agent:main:a"]);
    const { result } = renderHook(() => useScope({ ...projectScope, filter: { chats: "lead", status: "any" } }), { wrapper });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    await settle();
    const before = listCalls();

    act(() => message("agent:main:elsewhere"));
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    await waitFor(() => expect(result.current.loading).toBe(false));

    // Past the throttle window: still nothing, the chat is known not to be here.
    await settle(3_200);
    act(() => {
      for (let i = 0; i < 50; i += 1) message("agent:main:elsewhere");
    });
    await settle();
    expect(listCalls()).toBe(before + 1);
    expect(getCalls()).toBe(0);
  }, 10_000);

  it("in My chats, ignores unloaded agent chatter but refreshes on an operator_message event", async () => {
    mockScope(["agent:main:a"]);
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    await settle();
    const before = listCalls();

    act(() => message("agent:main:agent-opened-background"));
    await settle();
    expect(listCalls()).toBe(before);

    act(() => {
      orchestration.handler?.({
        type: "session_index.updated",
        entityId: "agent:main:newly-written",
        payload: { action: "operator_message", agentId: "main", operatorMessage: true },
      });
    });
    await waitFor(() => expect(listCalls()).toBe(before + 1));
  }, 10_000);

  it("in My chats, lists a new chat whose first message is stored after the send was accepted", async () => {
    const listed = ["agent:main:a"];
    mockScope(listed);
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    await settle();
    const before = listCalls();

    // The send is accepted: the write is announced while the chat has no message, so the list leaves it out.
    act(() => message("agent:main:aa:new", { action: "operator_message", operatorMessage: true }));
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    await settle();
    expect(result.current.sessions.map((s) => s.key)).toEqual(["agent:main:a"]);

    listed.unshift("agent:main:aa:new");
    act(() => message("agent:main:aa:new"));
    await waitFor(() => expect(result.current.sessions.map((s) => s.key)).toContain("agent:main:aa:new"), { timeout: 5_000 });
  }, 15_000);

  it("in My chats, reads the list only once more for a chat written in that the view still does not list", async () => {
    mockScope(["agent:main:a"]);
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    await settle();
    const before = listCalls();

    act(() => message("agent:main:aa:elsewhere", { action: "operator_message", operatorMessage: true }));
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    act(() => message("agent:main:aa:elsewhere"));
    await waitFor(() => expect(listCalls()).toBe(before + 2), { timeout: 5_000 });
    act(() => {
      for (let i = 0; i < 20; i += 1) message("agent:main:aa:elsewhere");
    });
    await settle(3_500);
    expect(listCalls()).toBe(before + 2);
  }, 20_000);

  it("reads the list once for a burst of structural changes", async () => {
    mockScope(["agent:main:a"]);
    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions).toHaveLength(1));
    await settle();
    const before = listCalls();
    act(() => {
      for (const key of ["agent:main:a", "agent:main:b", "agent:main:c"]) {
        orchestration.handler?.({ type: "session_index.updated", entityId: key, payload: { action: "pin" } });
      }
    });
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    await settle();
    expect(listCalls()).toBe(before + 1);
  }, 10_000);
});

describe("hidden pinned chats in Recent (T-1215)", () => {
  it("Show mode: drops only the 6 visible pins and keeps hidden pins (even with a live folder) in Recent by activity", () => {
    const pins = Array.from({ length: 8 }, (_, index) =>
      rowToSidebarSession({
        ...row(`agent:main:aa:pin-${index + 1}`, "project-a"),
        isPinned: true,
        lastTextAt: `2026-12-15T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
        updatedAt: `2026-12-15T10:${String(10 + index).padStart(2, "0")}:00.000Z`,
      }),
    );
    const recent = rowToSidebarSession({
      ...row("agent:main:aa:recent", "project-a"),
      lastTextAt: "2026-12-15T10:16:30.000Z",
      updatedAt: "2026-12-15T10:16:30.000Z",
    });
    const foldered = rowToSidebarSession({
      ...row("agent:main:aa:foldered", "project-a"),
      lastTextAt: "2026-12-15T10:15:30.000Z",
      updatedAt: "2026-12-15T10:15:30.000Z",
    });

    const allPinnedKeys = new Set(pins.map((p) => p.key));
    const visiblePinKeys = new Set(pins.slice(0, 6).map((p) => p.key));
    // Server returns qualifying rows newest-first, including pinned rows and a pinned row filed in a live folder.
    const serverRows = [pins[7], recent, pins[6], foldered, ...pins.slice(0, 6)];
    const folderOf = (sessionKey: string) =>
      sessionKey === pins[7].key || sessionKey === foldered.key ? "folder-work" : null;

    const result = partitionOrganisedSidebarSessions(
      serverRows,
      allPinnedKeys,
      folderOf,
      true,
      visiblePinKeys,
    );

    // Pins 1..6 are visible in Pinned so they never repeat in Recent or folders.
    // Pin 8 (hidden, even though filed in a live folder) and pin 7 (hidden) land in Recent in server activity order.
    expect(result.recent.map((s) => s.key)).toEqual([
      pins[7].key,
      recent.key,
      pins[6].key,
    ]);
    expect(result.rowsByFolder.get("folder-work")?.map((s) => s.key)).toEqual([foldered.key]);
  });

  it("All mode: drops every pin from Recent so nothing repeats", () => {
    const pin1 = rowToSidebarSession({ ...row("agent:main:aa:pin-1"), isPinned: true });
    const pin7 = rowToSidebarSession({ ...row("agent:main:aa:pin-7"), isPinned: true });
    const recent = rowToSidebarSession(row("agent:main:aa:recent"));
    const allPinnedKeys = new Set([pin1.key, pin7.key]);

    const result = partitionOrganisedSidebarSessions(
      [pin7, recent, pin1],
      allPinnedKeys,
      () => null,
      true,
      allPinnedKeys,
    );

    expect(result.recent.map((s) => s.key)).toEqual([recent.key]);
  });

  it("Hidden mode: every qualifying pin lands in Recent by activity and bypasses folders", () => {
    const pin1 = rowToSidebarSession({ ...row("agent:main:aa:pin-1"), isPinned: true });
    const pin2 = rowToSidebarSession({ ...row("agent:main:aa:pin-2"), isPinned: true });
    const recent = rowToSidebarSession(row("agent:main:aa:recent"));
    const allPinnedKeys = new Set([pin1.key, pin2.key]);

    const result = partitionOrganisedSidebarSessions(
      [pin2, recent, pin1],
      allPinnedKeys,
      (key) => (key === pin1.key ? "folder-work" : null),
      true,
      new Set(),
    );

    expect(result.recent.map((s) => s.key)).toEqual([pin2.key, recent.key, pin1.key]);
    expect(result.rowsByFolder.size).toBe(0);
  });

  it("My chats mode: maps hidden pins using lastOperatorAt and keeps only server-qualified rows", () => {
    const accounts = rowToSidebarSession(
      {
        ...row("agent:main:aa:accounts"),
        isPinned: true,
        lastTextAt: "2026-12-15T08:00:00.000Z",
        updatedAt: "2026-12-15T08:00:00.000Z",
        lastOperatorAt: "2026-12-15T10:46:32.000Z",
      },
      { sortByOperator: true },
    );
    const weekly = rowToSidebarSession(
      {
        ...row("agent:main:aa:weekly"),
        lastTextAt: "2026-12-15T10:30:00.000Z",
        updatedAt: "2026-12-15T10:30:00.000Z",
        lastOperatorAt: "2026-12-15T10:30:00.000Z",
      },
      { sortByOperator: true },
    );
    const visiblePin = rowToSidebarSession(
      {
        ...row("agent:main:aa:pin-1"),
        isPinned: true,
        lastOperatorAt: "2026-12-15T10:50:00.000Z",
      },
      { sortByOperator: true },
    );

    expect(accounts.updatedAt).toBe(Date.parse("2026-12-15T10:46:32.000Z"));
    const result = partitionOrganisedSidebarSessions(
      [visiblePin, accounts, weekly],
      new Set([visiblePin.key, accounts.key, "agent:main:aa:pin-unwritten"]),
      () => null,
      true,
      new Set([visiblePin.key]),
    );
    expect(result.recent.map((s) => s.key)).toEqual([accounts.key, weekly.key]);
  });

  it("drag-and-drop guard: rejects hidden pins in Recent while keeping visible pins and foldered unpinned chats droppable", () => {
    const visiblePinKeys = new Set(["agent:main:aa:pin-1"]);
    const effectivePinnedKeys = new Set(["agent:main:aa:pin-1", "agent:main:aa:pin-7"]);
    const folderedKeys = new Set(["agent:main:aa:foldered", "agent:main:aa:pin-7"]);
    const opts = {
      visiblePinKeys,
      effectivePinnedKeys,
      isFoldered: (key: string) => folderedKeys.has(key),
    };

    // A hidden pin already in Recent cannot be dropped onto Recent / itself (even with a stale folder).
    expect(recentDropCandidateKeys(["agent:main:aa:pin-7"], opts)).toEqual([]);
    // A visible pin dragged out of Pinned is accepted (to unpin).
    expect(recentDropCandidateKeys(["agent:main:aa:pin-1"], opts)).toEqual(["agent:main:aa:pin-1"]);
    // An unpinned foldered chat is accepted (to unfile).
    expect(recentDropCandidateKeys(["agent:main:aa:foldered"], opts)).toEqual(["agent:main:aa:foldered"]);
    // An ordinary unpinned Recent chat is not accepted onto itself.
    expect(recentDropCandidateKeys(["agent:main:aa:recent"], opts)).toEqual([]);
    // Mixed drag keeps only valid targets.
    expect(
      recentDropCandidateKeys(
        ["agent:main:aa:pin-7", "agent:main:aa:pin-1", "agent:main:aa:foldered", "agent:main:aa:recent"],
        opts,
      ),
    ).toEqual(["agent:main:aa:pin-1", "agent:main:aa:foldered"]);
  });

  it("requests includePinned: true and keeps cursor loadMore working even when dropping 6 visible pins leaves a short page", async () => {
    const page1Pins = Array.from({ length: 6 }, (_, i) => ({
      ...row(`agent:main:aa:pin-${i + 1}`, "project-a"),
      isPinned: true,
      lastOperatorAt: `2026-12-15T10:${String(50 - i).padStart(2, "0")}:00.000Z`,
    }));
    const page2Rows = [
      {
        ...row("agent:main:aa:pin-7", "project-a"),
        isPinned: true,
        lastOperatorAt: "2026-12-15T10:40:00.000Z",
      },
      {
        ...row("agent:main:aa:recent-1", "project-a"),
        lastOperatorAt: "2026-12-15T10:35:00.000Z",
      },
    ];
    const cursor1 = { sortAt: "2026-12-15T10:45:00.000Z", sessionKey: "agent:main:aa:pin-6" };

    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (isListRead(method, params)) {
        if (!params.cursor) {
          return Promise.resolve({
            ok: true,
            payload: { sessions: page1Pins, nextCursor: cursor1, folderStats: [], folderPages: [] },
          });
        }
        return Promise.resolve({
          ok: true,
          payload: { sessions: page2Rows, nextCursor: null },
        });
      }
      return Promise.resolve({ ok: true, payload: { sessions: page1Pins } });
    });

    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions).toHaveLength(6));

    expect(request).toHaveBeenCalledWith(
      "sidebar.chats.list",
      expect.objectContaining({ includePinned: true, folder: null }),
    );
    // Dropping all 6 visible pins leaves 0 Recent rows on page 1, yet hasMore stays true from the cursor.
    const visiblePinKeys = new Set(page1Pins.map((p) => p.sessionKey));
    const afterPage1 = partitionOrganisedSidebarSessions(
      result.current.sessions,
      visiblePinKeys,
      () => null,
      true,
      visiblePinKeys,
    );
    expect(afterPage1.recent).toEqual([]);
    expect(result.current.hasMore).toBe(true);

    // Loading more sends cursor + includePinned: true and brings in page 2 cleanly.
    act(() => result.current.loadMore());
    await waitFor(() => expect(result.current.sessions).toHaveLength(8));
    expect(request).toHaveBeenCalledWith(
      "sidebar.chats.list",
      expect.objectContaining({ includePinned: true, cursor: cursor1 }),
    );
    expect(result.current.hasMore).toBe(false);

    const afterPage2 = partitionOrganisedSidebarSessions(
      result.current.sessions,
      new Set([...visiblePinKeys, "agent:main:aa:pin-7"]),
      () => null,
      true,
      visiblePinKeys,
    );
    expect(afterPage2.recent.map((s) => s.key)).toEqual(["agent:main:aa:pin-7", "agent:main:aa:recent-1"]);
  });

  it("inserts an older pinned chat into Recent in place when an operator_message patch lands", async () => {
    const existingRecent = {
      ...row("agent:main:aa:recent", "project-a"),
      lastOperatorAt: "2026-12-15T10:00:00.000Z",
    };
    const hiddenPin = {
      ...row("agent:main:aa:accounts", "project-a"),
      isPinned: true,
      lastTextAt: "2026-12-15T10:46:00.000Z",
      updatedAt: "2026-12-15T10:46:00.000Z",
      lastOperatorAt: "2026-12-15T10:46:00.000Z",
    };

    request.mockImplementation((method: string, params: Record<string, unknown>) => {
      if (isListRead(method, params)) {
        return Promise.resolve({
          ok: true,
          payload: { sessions: [existingRecent], nextCursor: null, folderStats: [], folderPages: [] },
        });
      }
      if (method === "sidebar.chats.get" && params.sessionKey === hiddenPin.sessionKey) {
        return Promise.resolve({ ok: true, payload: { session: hiddenPin } });
      }
      return Promise.resolve({ ok: true, payload: { sessions: [hiddenPin] } });
    });

    const { result } = renderHook(() => useScope(projectScope), { wrapper });
    await waitFor(() => expect(result.current.sessions.map((s) => s.key)).toEqual([existingRecent.sessionKey]));

    act(() => {
      orchestration.handler?.({
        type: "session_index.updated",
        entityId: hiddenPin.sessionKey,
        payload: { action: "operator_message", agentId: "main", operatorMessage: true },
      });
    });

    await waitFor(() =>
      expect(result.current.sessions.map((s) => s.key)).toEqual([hiddenPin.sessionKey, existingRecent.sessionKey]),
    );
    expect(result.current.sessions[0].updatedAt).toBe(Date.parse("2026-12-15T10:46:00.000Z"));
  });
});

