/** @vitest-environment jsdom */

import { createElement, type ReactNode } from "react";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayContext } from "@/gateway/store";
import { chatFolderKey } from "@/hooks/useChatFolders";
import { useSidebarFolderPages } from "@/components/sidebar/recent-chats/useSidebarFolderPages";

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));

const request = vi.fn();
const gateway = {
  status: "connected",
  request,
  on: vi.fn(() => () => undefined),
};

function wrapper({ children }: { children: ReactNode }) {
  return createElement(GatewayContext.Provider, { value: gateway as never }, children);
}

function row(sessionKey: string, projectId: string) {
  return {
    sessionKey,
    projectId,
    agentId: "main",
    title: sessionKey,
    isPinned: false,
    pinLabel: null,
    kind: "direct",
    lastTextAt: null,
    updatedAt: "2026-08-19T10:00:00.000Z",
  };
}

describe("all-projects sidebar folder pages", () => {
  beforeEach(() => {
    request.mockReset().mockImplementation((_method: string, params: {
      folder: { projectId: string; folderId: string };
    }) => Promise.resolve({
      ok: true,
      payload: {
        sessions: [row(`${params.folder.projectId}-chat`, params.folder.projectId)],
        nextCursor: null,
      },
    }));
  });

  it("keeps identical raw folder ids in separate owner-scoped pages", async () => {
    const projectAFolder = { projectId: "project-a", folderId: "same" };
    const projectBFolder = { projectId: "project-b", folderId: "same" };
    const { result } = renderHook(() => useSidebarFolderPages({
      agents: [{ id: "main" }],
      filterAgentId: null,
      projectId: "project-a",
      allProjects: true,
      allProjectFolders: true,
      filter: DEFAULT_SIDEBAR_FILTER,
      scopeReady: true,
      membershipRevision: 0,
      prefetchedPages: {},
      prefetching: false,
      prefetchFolders: [],
    }), { wrapper });

    act(() => {
      result.current.ensureFolder(chatFolderKey(projectAFolder));
      result.current.ensureFolder(chatFolderKey(projectBFolder));
    });

    await waitFor(() => expect(result.current.folderSessions).toHaveLength(2));
    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({
      projectId: "project-a",
      allProjects: true,
      allProjectFolders: true,
      folder: projectAFolder,
    }));
    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({
      projectId: "project-a",
      allProjects: true,
      allProjectFolders: true,
      folder: projectBFolder,
    }));
    expect(result.current.folderPageStatus).toEqual({
      [chatFolderKey(projectAFolder)]: expect.objectContaining({ loaded: true }),
      [chatFolderKey(projectBFolder)]: expect.objectContaining({ loaded: true }),
    });
  });

  it("clears loaded pages synchronously while scope is unresolved", async () => {
    const folder = { projectId: "project-a", folderId: "same" };
    const { result, rerender } = renderHook(({ ready }: { ready: boolean }) => (
      useSidebarFolderPages({
        agents: [{ id: "main" }],
        filterAgentId: null,
        projectId: "project-a",
        allProjects: true,
        allProjectFolders: true,
        filter: DEFAULT_SIDEBAR_FILTER,
        scopeReady: ready,
        membershipRevision: 0,
        prefetchedPages: {},
        prefetching: false,
        prefetchFolders: [],
      })
    ), { wrapper, initialProps: { ready: true } });

    act(() => result.current.ensureFolder(chatFolderKey(folder)));
    await waitFor(() => expect(result.current.folderSessions).toHaveLength(1));
    rerender({ ready: false });
    expect(result.current.folderSessions).toEqual([]);
    expect(result.current.folderPageStatus).toEqual({});
  });

  it("builds the concrete owner tuple and rejects a foreign composite id", async () => {
    const { result } = renderHook(() => useSidebarFolderPages({
      agents: [{ id: "main" }],
      filterAgentId: null,
      projectId: "project-a",
      allProjects: false,
      allProjectFolders: false,
      filter: DEFAULT_SIDEBAR_FILTER,
      scopeReady: true,
      membershipRevision: 0,
      prefetchedPages: {},
      prefetching: false,
      prefetchFolders: [],
    }), { wrapper });

    act(() => result.current.ensureFolder(chatFolderKey({
      projectId: "project-b",
      folderId: "same",
    })));
    expect(request).not.toHaveBeenCalled();

    act(() => result.current.ensureFolder("same"));
    expect(request).toHaveBeenCalledWith("sidebar.chats.list", expect.objectContaining({
      projectId: "project-a",
      allProjects: false,
      allProjectFolders: false,
      folder: { projectId: "project-a", folderId: "same" },
    }));
    await waitFor(() => expect(result.current.folderSessions).toHaveLength(1));
  });
});
