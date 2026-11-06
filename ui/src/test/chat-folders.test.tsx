import { useRef, type ReactNode } from "react";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";
import { act, createEvent, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FolderPickerPanel } from "@/components/sidebar/recent-chats/FolderPicker";
import { FolderTree } from "@/components/sidebar/recent-chats/FolderTree";
import { useSidebarFolderPages } from "@/components/sidebar/recent-chats/useSidebarFolderPages";
import {
  partitionOrganisedSidebarSessions,
  rowToSidebarSession,
} from "@/components/sidebar/recent-chats/session-rows";
import { GatewayContext } from "@/gateway/store";
import {
  aggregateProjectChatFolders,
  aggregateFolderStats,
  chatFolderKey,
  moveKeysAroundTarget,
  nextPinnedDisplayMode,
  orderRowsByKeys,
  reorderFolders,
  useAllProjectChatFolders,
  useChatFolders,
  visibleFolderIds,
  type UseChatFolders,
} from "@/hooks/useChatFolders";

// Regression tests for sidebar chat folders. The original bug: creating a folder
// from a chat's menu made the chat "disappear". Two back-to-back mutators
// (createFolder then assignChat) both read the same stale state closure, so the
// second clobbered the first -- the folder was dropped and the chat was left
// assigned to a folder id that no longer existed, so it rendered nowhere.
// These pin the atomic create+assign and the folderOf() guard that keeps a chat
// visible in Recent when its assignment is dangling.

class MockGatewayClient {
  status = "connected";
  error: string | null = null;
  prefs: Record<string, unknown> = {};
  eventHandlers = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    // No server copy, so the hook stays on local state; ui.prefs.set is the
    // write-through we assert on.
    if (method === "ui.prefs.get") return { ok: true, payload: { prefs: this.prefs } };
    return { ok: true, payload: {} };
  });

  onStatus() {
    return () => undefined;
  }

  on(event: string, handler: (payload: unknown) => void) {
    const handlers = this.eventHandlers.get(event) ?? new Set();
    handlers.add(handler);
    this.eventHandlers.set(event, handlers);
    return () => handlers.delete(handler);
  }

  emit(event: string, payload: unknown) {
    for (const handler of this.eventHandlers.get(event) ?? []) handler(payload);
  }
}

class DOMRectMock {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  right: number;
  bottom: number;
  left: number;

  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    this.top = y;
    this.right = x + width;
    this.bottom = y + height;
    this.left = x;
  }

  static fromRect(rect: DOMRectInit = {}) {
    return new DOMRectMock(
      rect.x ?? 0,
      rect.y ?? 0,
      rect.width ?? 0,
      rect.height ?? 0,
    );
  }

  toJSON() {
    return { ...this };
  }
}

function wrapperFor(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

function renderFolders(
  gateway = new MockGatewayClient(),
  projectId = "project-a",
  enabled = true,
) {
  return renderHook(() => useChatFolders("tester", projectId, enabled), {
    wrapper: wrapperFor(gateway),
  });
}

function renderAllFolders(
  gateway = new MockGatewayClient(),
  projectIds: readonly string[] = ["project-a", "project-b"],
  enabled = true,
) {
  return renderHook(() => useAllProjectChatFolders("tester", projectIds, enabled), {
    wrapper: wrapperFor(gateway),
  });
}

function fireDragAt(
  target: Element,
  type: "dragOver" | "drop",
  clientY: number,
  dataTransfer: Record<string, unknown>,
) {
  const event = type === "dragOver"
    ? createEvent.dragOver(target, { dataTransfer })
    : createEvent.drop(target, { dataTransfer });
  Object.defineProperty(event, "clientY", { value: clientY });
  fireEvent(target, event);
}

describe("useChatFolders", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("PointerEvent", MouseEvent);
    vi.stubGlobal("DOMRect", DOMRectMock);
  });

  it("namespaces duplicate folder ids while preserving each project's tree and names", () => {
    const aggregated = aggregateProjectChatFolders([
      {
        projectId: "project-a",
        state: {
          folders: [
            { id: "same", name: "Work", parentId: null },
            { id: "child", name: "Today", parentId: "same" },
          ],
          assign: { "agent:a:one": "child" },
          pinnedOrder: [],
          pinnedMode: "default",
          foldersHidden: false,
        },
      },
      {
        projectId: "project-b",
        state: {
          folders: [
            { id: "same", name: "Work", parentId: null },
            { id: "child", name: "Today", parentId: "same" },
          ],
          assign: { "agent:b:one": "child" },
          pinnedOrder: [],
          pinnedMode: "default",
          foldersHidden: false,
        },
      },
    ]);

    expect(aggregated.folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      parentId: folder.parentId,
      projectId: folder.projectId,
      folderId: folder.folderId,
    }))).toEqual([
      {
        id: chatFolderKey({ projectId: "project-a", folderId: "same" }),
        name: "Work",
        parentId: null,
        projectId: "project-a",
        folderId: "same",
      },
      {
        id: chatFolderKey({ projectId: "project-a", folderId: "child" }),
        name: "Today",
        parentId: chatFolderKey({ projectId: "project-a", folderId: "same" }),
        projectId: "project-a",
        folderId: "child",
      },
      {
        id: chatFolderKey({ projectId: "project-b", folderId: "same" }),
        name: "Work",
        parentId: null,
        projectId: "project-b",
        folderId: "same",
      },
      {
        id: chatFolderKey({ projectId: "project-b", folderId: "child" }),
        name: "Today",
        parentId: chatFolderKey({ projectId: "project-b", folderId: "same" }),
        projectId: "project-b",
        folderId: "child",
      },
    ]);
    expect(aggregated.assign).toEqual({
      "agent:a:one": chatFolderKey({ projectId: "project-a", folderId: "child" }),
      "agent:b:one": chatFolderKey({ projectId: "project-b", folderId: "child" }),
    });
  });

  it("routes All-project folder and display mutations to their owning preferences", async () => {
    const gateway = new MockGatewayClient();
    gateway.prefs = {
      "chatFolders:project-a": {
        folders: [{ id: "same", name: "Project A folder", parentId: null }],
        assign: { "agent:a:one": "same" },
      },
      "chatFolders:project-b": {
        folders: [{ id: "same", name: "Project B folder", parentId: null }],
        assign: { "agent:b:one": "same" },
      },
    };
    const { result } = renderAllFolders(gateway);
    await waitFor(() => expect(result.current.folders).toHaveLength(2));

    act(() => {
      result.current.renameFolder(
        chatFolderKey({ projectId: "project-b", folderId: "same" }),
        "Renamed",
      );
    });
    expect(gateway.request).toHaveBeenLastCalledWith("ui.prefs.set", expect.objectContaining({
      prefs: {
        "chatFolders:project-b": expect.objectContaining({
          folders: [expect.objectContaining({ id: "same", name: "Renamed" })],
        }),
      },
    }));

    act(() => result.current.setPinnedMode("expanded"));
    expect(gateway.request).toHaveBeenLastCalledWith("ui.prefs.set", expect.objectContaining({
      prefs: {
        "chatFoldersView:allProjects": expect.objectContaining({ pinnedMode: "expanded" }),
      },
    }));

    act(() => {
      result.current.createFolder(
        "Nested",
        undefined,
        chatFolderKey({ projectId: "project-b", folderId: "same" }),
      );
    });
    expect(gateway.request).toHaveBeenLastCalledWith("ui.prefs.set", expect.objectContaining({
      prefs: {
        "chatFolders:project-b": expect.objectContaining({
          folders: expect.arrayContaining([
            expect.objectContaining({ name: "Nested", parentId: "same" }),
          ]),
        }),
      },
    }));

    gateway.request.mockClear();
    act(() => {
      result.current.moveFolder(
        chatFolderKey({ projectId: "project-a", folderId: "same" }),
        chatFolderKey({ projectId: "project-b", folderId: "same" }),
      );
      result.current.assignScopedChats(
        [
          { sessionKey: "agent:a:one", projectId: "project-a" },
          { sessionKey: "agent:b:one", projectId: "project-b" },
        ],
        chatFolderKey({ projectId: "project-b", folderId: "same" }),
      );
    });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("matches aggregate assignments only against the row's authoritative owner", async () => {
    const gateway = new MockGatewayClient();
    gateway.prefs = {
      "chatFolders:project-a": {
        folders: [{ id: "same", name: "Project A folder" }],
        assign: { moved: "same" },
      },
      "chatFolders:project-b": {
        folders: [{ id: "same", name: "Project B folder" }],
        assign: {},
      },
    };
    const { result } = renderAllFolders(gateway);
    await waitFor(() => expect(result.current.folders).toHaveLength(2));

    expect(result.current.folderOf("moved", "project-a")).toBe(
      chatFolderKey({ projectId: "project-a", folderId: "same" }),
    );
    expect(result.current.folderOf("moved", "project-b")).toBeNull();
    expect(result.current.folderOf("moved")).toBeNull();
  });

  it("does not load, subscribe to, or mutate project folder preferences while disabled", async () => {
    const gateway = new MockGatewayClient();
    localStorage.setItem("chat-folders:tester:project-a", JSON.stringify({
      folders: [{ id: "hidden", name: "Hidden project folder", parentId: null }],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
    }));
    const { result, rerender } = renderHook(
      ({ enabled }) => useChatFolders("tester", "project-a", enabled),
      {
        initialProps: { enabled: false },
        wrapper: wrapperFor(gateway),
      },
    );

    await act(async () => { await Promise.resolve(); });
    expect(result.current.folders).toEqual([]);
    expect(result.current.createFolder("Hidden")).toBeNull();
    expect(gateway.request).not.toHaveBeenCalled();
    expect(gateway.eventHandlers.get("ui.prefs.updated")?.size ?? 0).toBe(0);

    gateway.prefs = {
      "chatFolders:project-a": {
        folders: [{ id: "initial", name: "Initial server folder", parentId: null }],
        assign: {},
        pinnedOrder: [],
        pinnedMode: "default",
        foldersHidden: false,
      },
    };
    rerender({ enabled: true });
    await waitFor(() => {
      expect(gateway.request).toHaveBeenCalledWith("ui.prefs.get", {});
      expect(result.current.folders.map((folder) => folder.name)).toEqual([
        "Initial server folder",
      ]);
    });
    expect(gateway.eventHandlers.get("ui.prefs.updated")?.size).toBe(1);
    act(() => {
      result.current.createFolder("Local before hiding");
    });
    expect(result.current.folders.map((folder) => folder.name)).toEqual([
      "Initial server folder",
      "Local before hiding",
    ]);

    rerender({ enabled: false });
    expect(result.current.folders).toEqual([]);
    expect(gateway.eventHandlers.get("ui.prefs.updated")?.size ?? 0).toBe(0);

    const getCallsBeforeResume = gateway.request.mock.calls.filter(
      ([method]) => method === "ui.prefs.get",
    ).length;
    gateway.prefs = {
      "chatFolders:project-a": {
        folders: [{ id: "updated", name: "Updated while hidden", parentId: null }],
        assign: {},
        pinnedOrder: [],
        pinnedMode: "default",
        foldersHidden: false,
      },
    };
    rerender({ enabled: true });
    await waitFor(() => {
      expect(gateway.request.mock.calls.filter(
        ([method]) => method === "ui.prefs.get",
      )).toHaveLength(getCallsBeforeResume + 1);
      expect(result.current.folders.map((folder) => folder.name)).toEqual([
        "Updated while hidden",
      ]);
    });
  });

  it("stabilises aggregate membership across the concrete-to-All render", () => {
    const gateway = new MockGatewayClient();
    gateway.status = "disconnected";
    const { result, rerender } = renderHook(
      ({ allProjects }) => {
        const concrete = useChatFolders("tester", "project-a", !allProjects);
        const aggregate = useAllProjectChatFolders(
          "tester",
          ["project-a", "project-b"],
          allProjects,
        );
        const folders = allProjects ? aggregate : concrete;
        const folderIdsKey = folders.folders.map((folder) => folder.id).join("\0");
        const membership = useRef({
          assign: folders.assign,
          folderIdsKey,
          revision: 0,
        });
        if (
          membership.current.assign !== folders.assign
          || membership.current.folderIdsKey !== folderIdsKey
        ) {
          membership.current = {
            assign: folders.assign,
            folderIdsKey,
            revision: membership.current.revision + 1,
          };
        }
        useSidebarFolderPages({
          agents: [],
          filterAgentId: null,
          projectId: "project-a",
          allProjects,
          allProjectFolders: allProjects,
          filter: DEFAULT_SIDEBAR_FILTER,
          scopeReady: true,
          membershipRevision: membership.current.revision,
          prefetchedPages: {},
          prefetching: false,
          prefetchFolders: [],
        });
        return folders;
      },
      {
        initialProps: { allProjects: false },
        wrapper: wrapperFor(gateway),
      },
    );

    expect(result.current.folders).toEqual([]);
    expect(() => act(() => rerender({ allProjects: true }))).not.toThrow();
    expect(result.current.folders).toEqual([]);
    const aggregateAssignments = result.current.assign;
    act(() => rerender({ allProjects: true }));
    expect(result.current.assign).toBe(aggregateAssignments);
  });

  it("creates a folder and assigns the chat atomically (no clobber, no disappear)", async () => {
    const gateway = new MockGatewayClient();
    const { result } = renderFolders(gateway);

    let id: string | null = null;
    act(() => {
      id = result.current.createFolder("Work", "chatA");
    });

    expect(id).toBeTruthy();
    // The folder survives -- the old two-call flow dropped it.
    expect(result.current.folders).toHaveLength(1);
    expect(result.current.folders[0].id).toBe(id);
    expect(result.current.folders[0].name).toBe("Work");
    // The chat is in a folder that actually exists, so it renders there.
    expect(result.current.folderOf("chatA", "project-a")).toBe(id);

    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith(
        "ui.prefs.set",
        expect.objectContaining({
          prefs: expect.objectContaining({ "chatFolders:project-a": expect.anything() }),
        }),
      ),
    );
  });

  it("createFolder without a chat just makes an empty folder", () => {
    const { result } = renderFolders();
    act(() => {
      result.current.createFolder("Ideas");
    });
    expect(result.current.folders.map((f) => f.name)).toEqual(["Ideas"]);
    expect(result.current.folderOf("chatA", "project-a")).toBeNull();
  });

  it("keeps a chat in Recent when its folder was deleted", () => {
    const { result } = renderFolders();

    let id: string | null = null;
    act(() => {
      id = result.current.createFolder("Temp", "chatB");
    });
    expect(result.current.folderOf("chatB", "project-a")).toBe(id);

    act(() => {
      result.current.deleteFolder(id as string);
    });

    expect(result.current.folders).toHaveLength(0);
    expect(result.current.folderOf("chatB", "project-a")).toBeNull();
  });

  it("moving a chat between folders updates the assignment", () => {
    const { result } = renderFolders();

    let a: string | null = null;
    let b: string | null = null;
    act(() => { a = result.current.createFolder("A"); });
    act(() => { b = result.current.createFolder("B"); });
    act(() => { result.current.assignChat("chatC", a as string); });
    expect(result.current.folderOf("chatC", "project-a")).toBe(a);
    act(() => { result.current.assignChat("chatC", b as string); });
    expect(result.current.folderOf("chatC", "project-a")).toBe(b);
    act(() => { result.current.assignChat("chatC", null); });
    expect(result.current.folderOf("chatC", "project-a")).toBeNull();
  });

  it("moves several selected chats in one state update", () => {
    const { result } = renderFolders();
    let folderId: string | null = null;
    act(() => { folderId = result.current.createFolder("Selected"); });

    act(() => {
      result.current.assignChats(["chatA", "chatB"], folderId);
    });
    expect(result.current.folderOf("chatA", "project-a")).toBe(folderId);
    expect(result.current.folderOf("chatB", "project-a")).toBe(folderId);

    act(() => {
      result.current.assignChats(["chatA", "chatB"], null);
    });
    expect(result.current.folderOf("chatA", "project-a")).toBeNull();
    expect(result.current.folderOf("chatB", "project-a")).toBeNull();
  });

  it("creates a folder and moves several selected chats atomically", () => {
    const { result } = renderFolders();
    let folderId: string | null = null;

    act(() => {
      folderId = result.current.createFolder("Selected", ["chatA", "chatB"]);
    });

    expect(result.current.folderOf("chatA", "project-a")).toBe(folderId);
    expect(result.current.folderOf("chatB", "project-a")).toBe(folderId);
  });

  it("creates a subfolder nested under a parent", () => {
    const { result } = renderFolders();
    let parent: string | null = null;
    let child: string | null = null;
    act(() => { parent = result.current.createFolder("Parent"); });
    act(() => { child = result.current.createFolder("Child", undefined, parent as string); });
    expect(result.current.folders.find((f) => f.id === child)?.parentId).toBe(parent);
  });

  it("ignores an invalid parentId (falls back to top level)", () => {
    const { result } = renderFolders();
    let id: string | null = null;
    act(() => { id = result.current.createFolder("Orphan-parent", undefined, "does-not-exist"); });
    expect(result.current.folders.find((f) => f.id === id)?.parentId).toBeNull();
  });

  it("deleting a parent cascades to subfolders and frees their chats", () => {
    const { result } = renderFolders();
    let parent: string | null = null;
    let child: string | null = null;
    act(() => { parent = result.current.createFolder("Parent"); });
    act(() => { child = result.current.createFolder("Child", "chatX", parent as string); });
    expect(result.current.folderOf("chatX", "project-a")).toBe(child);

    act(() => { result.current.deleteFolder(parent as string); });
    expect(result.current.folders).toHaveLength(0);
    expect(result.current.folderOf("chatX", "project-a")).toBeNull();
  });

  it("moveFolder rejects a cycle (moving a folder into its own descendant)", () => {
    const { result } = renderFolders();
    let parent: string | null = null;
    let child: string | null = null;
    act(() => { parent = result.current.createFolder("Parent"); });
    act(() => { child = result.current.createFolder("Child", undefined, parent as string); });
    act(() => { result.current.moveFolder(parent as string, child as string); });
    expect(result.current.folders.find((f) => f.id === parent)?.parentId ?? null).toBeNull();
  });

  it("moveFolder reparents to a valid target, opens it, and moves back to top level", () => {
    const { result } = renderFolders();
    let a: string | null = null;
    let b: string | null = null;
    act(() => { a = result.current.createFolder("A"); });
    act(() => { b = result.current.createFolder("B"); });
    act(() => { result.current.toggleCollapsed(a as string); });
    act(() => { result.current.moveFolder(b as string, a as string); });
    expect(result.current.folders.find((f) => f.id === b)?.parentId).toBe(a);
    expect(result.current.folders.find((f) => f.id === a)?.collapsed).toBe(false);
    act(() => { result.current.moveFolder(b as string, null); });
    expect(result.current.folders.find((f) => f.id === b)?.parentId ?? null).toBeNull();
  });

  it("reorders folders around visible rows without detaching their children", () => {
    const folders = [
      { id: "one", name: "One", parentId: null },
      { id: "child", name: "Child", parentId: "one" },
      { id: "two", name: "Two", parentId: null },
    ];

    const reordered = reorderFolders(folders, "one", "two", "after");

    expect(reordered.map((folder) => folder.id)).toEqual(["child", "two", "one"]);
    expect(reordered.find((folder) => folder.id === "child")?.parentId).toBe("one");
    expect(reordered.find((folder) => folder.id === "one")?.parentId).toBeNull();
  });

  it("reparents a folder beside a nested target but rejects descendant cycles", () => {
    const folders = [
      { id: "parent", name: "Parent", parentId: null },
      { id: "child", name: "Child", parentId: "parent" },
      { id: "other", name: "Other", parentId: null },
    ];

    const nested = reorderFolders(folders, "other", "child", "before");
    expect(nested.find((folder) => folder.id === "other")?.parentId).toBe("parent");
    expect(reorderFolders(folders, "parent", "child", "after")).toBe(folders);
  });

  it("orders pinned rows from preferences and preserves hidden filtered keys when moving", () => {
    const rows = [{ key: "b" }, { key: "a" }, { key: "new" }];
    // A pin the stored order does not know was made under another scope and
    // goes on top, as a pin made here does (#761).
    expect(orderRowsByKeys(rows, ["a", "hidden", "b"]).map((row) => row.key))
      .toEqual(["new", "a", "b"]);

    expect(moveKeysAroundTarget(
      ["a", "hidden", "b", "c"],
      ["a", "b", "c"],
      ["c"],
      "a",
      "before",
    )).toEqual(["c", "a", "hidden", "b"]);
  });

  it("cycles the pinned section through default, all, and hidden views", () => {
    expect(nextPinnedDisplayMode("default")).toBe("expanded");
    expect(nextPinnedDisplayMode("default", false)).toBe("minimized");
    expect(nextPinnedDisplayMode("expanded")).toBe("minimized");
    expect(nextPinnedDisplayMode("minimized")).toBe("default");
  });

  it("keeps names unique with numeric suffixes on create and rename", () => {
    const { result } = renderFolders();
    let ideas: string | null = null;

    act(() => { result.current.createFolder("Work"); });
    act(() => { result.current.createFolder("work"); });
    act(() => { result.current.createFolder("Work"); });
    act(() => { ideas = result.current.createFolder("Ideas"); });

    expect(result.current.folders.map((folder) => folder.name)).toEqual([
      "Work",
      "work 2",
      "Work 3",
      "Ideas",
    ]);

    act(() => { result.current.renameFolder(ideas as string, "WORK"); });
    expect(result.current.folders.at(-1)?.name).toBe("WORK 4");
  });

  it("limits folder names to 40 characters, including a uniqueness suffix", () => {
    const { result } = renderFolders();
    const longName = "x".repeat(50);

    act(() => { result.current.createFolder(longName); });
    act(() => { result.current.createFolder(longName); });

    expect(result.current.folders[0].name).toBe("x".repeat(40));
    expect(result.current.folders[1].name).toBe(`${"x".repeat(38)} 2`);
  });

  it("keeps folder state separate for each selected project", () => {
    const gateway = new MockGatewayClient();
    const { result, rerender } = renderHook(
      ({ projectId }) => useChatFolders("tester", projectId),
      {
        initialProps: { projectId: "project-a" },
        wrapper: wrapperFor(gateway),
      },
    );

    act(() => { result.current.createFolder("Project A"); });
    rerender({ projectId: "project-b" });
    expect(result.current.folders).toEqual([]);

    act(() => { result.current.createFolder("Project B"); });
    rerender({ projectId: "project-a" });
    expect(result.current.folders.map((folder) => folder.name)).toEqual(["Project A"]);

    expect(gateway.request).toHaveBeenCalledWith(
      "ui.prefs.set",
      expect.objectContaining({
        prefs: { "chatFolders:project-a": expect.anything() },
        sourceId: expect.any(String),
      }),
    );
    expect(gateway.request).toHaveBeenCalledWith(
      "ui.prefs.set",
      expect.objectContaining({
        prefs: { "chatFolders:project-b": expect.anything() },
        sourceId: expect.any(String),
      }),
    );
  });

  it("ignores another project's cached assignment in the legacy concrete folder view", () => {
    localStorage.setItem("chat-folders:tester:project-a", JSON.stringify({
      folders: [{ id: "local", name: "Local" }],
      assign: { "local-chat": "local" },
    }));
    localStorage.setItem("chat-folders:tester:project-b", JSON.stringify({
      folders: [{ id: "foreign", name: "Foreign" }],
      assign: { "global-chat": "foreign" },
    }));

    const { result } = renderFolders(new MockGatewayClient(), "project-a");
    expect(result.current.folderOf("local-chat", "project-a")).toBe("local");
    expect(result.current.folderOf("global-chat", "project-b")).toBeNull();

    const row = (sessionKey: string, projectId: string) => rowToSidebarSession({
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
    });
    const local = row("local-chat", "project-a");
    const global = row("global-chat", "project-b");
    const partition = partitionOrganisedSidebarSessions(
      [local, global],
      new Set(),
      result.current.folderOf,
      true,
    );
    expect(partition.rowsByFolder.get("local")).toEqual([local]);
    expect(partition.recent).toEqual([global]);
  });

  it("remembers the pinned section mode separately for each project", () => {
    const gateway = new MockGatewayClient();
    const { result, rerender } = renderHook(
      ({ projectId }) => useChatFolders("tester", projectId),
      {
        initialProps: { projectId: "project-a" },
        wrapper: wrapperFor(gateway),
      },
    );

    expect(result.current.pinnedMode).toBe("default");
    act(() => { result.current.setPinnedMode("expanded"); });
    expect(result.current.pinnedMode).toBe("expanded");

    rerender({ projectId: "project-b" });
    expect(result.current.pinnedMode).toBe("default");
    act(() => { result.current.setPinnedMode("minimized"); });
    expect(result.current.pinnedMode).toBe("minimized");

    rerender({ projectId: "project-a" });
    expect(result.current.pinnedMode).toBe("expanded");
    rerender({ projectId: "project-b" });
    expect(result.current.pinnedMode).toBe("minimized");
  });

  it("remembers folder section visibility separately for each project", () => {
    const gateway = new MockGatewayClient();
    const { result, rerender } = renderHook(
      ({ projectId }) => useChatFolders("tester", projectId),
      {
        initialProps: { projectId: "project-a" },
        wrapper: wrapperFor(gateway),
      },
    );

    expect(result.current.foldersHidden).toBe(false);
    act(() => { result.current.setFoldersHidden(true); });
    expect(result.current.foldersHidden).toBe(true);

    rerender({ projectId: "project-b" });
    expect(result.current.foldersHidden).toBe(false);
    rerender({ projectId: "project-a" });
    expect(result.current.foldersHidden).toBe(true);
  });

  it("mirrors organisation changes between mounted surfaces in the same tab", () => {
    const gateway = new MockGatewayClient();
    const sidebar = renderFolders(gateway);
    const chatHeader = renderFolders(gateway);

    act(() => {
      sidebar.result.current.createFolder("Shared");
    });
    expect(chatHeader.result.current.folders.map((folder) => folder.name)).toEqual(["Shared"]);

    act(() => {
      chatHeader.result.current.setPinnedOrder(["chat-one", "chat-two"]);
    });
    expect(sidebar.result.current.pinnedOrder).toEqual(["chat-one", "chat-two"]);
  });

  it("ignores its own persisted collapse echo so the folder does not bounce", () => {
    const gateway = new MockGatewayClient();
    const { result } = renderFolders(gateway);
    let folderId = "";

    act(() => {
      folderId = result.current.createFolder("Work") ?? "";
    });
    act(() => {
      result.current.toggleCollapsed(folderId);
    });
    const collapsedWrite = gateway.request.mock.calls
      .filter(([method]) => method === "ui.prefs.set")
      .at(-1)?.[1] as {
        prefs: Record<string, unknown>;
        sourceId: string;
      };
    expect(collapsedWrite.sourceId).toEqual(expect.any(String));

    act(() => {
      result.current.toggleCollapsed(folderId);
    });
    expect(result.current.folders[0].collapsed).toBe(false);

    act(() => {
      gateway.emit("ui.prefs.updated", {
        prefs: collapsedWrite.prefs,
        sourceId: collapsedWrite.sourceId,
      });
    });

    expect(result.current.folders[0].collapsed).toBe(false);
  });

  it("shares the preference bucket between mounted and remounted surfaces", async () => {
    const gateway = new MockGatewayClient();
    const sidebar = renderFolders(gateway);
    const chatHeader = renderFolders(gateway);
    const prefsReads = () => gateway.request.mock.calls.filter(
      ([method]) => method === "ui.prefs.get",
    );

    await waitFor(() => expect(prefsReads()).toHaveLength(1));

    act(() => {
      gateway.emit("ui.prefs.updated", {
        prefs: {
          "chatFolders:project-a": {
            folders: [{ id: "shared", name: "Shared from server" }],
            assign: {},
          },
        },
      });
    });

    expect(sidebar.result.current.folders.map((folder) => folder.name)).toEqual([
      "Shared from server",
    ]);
    expect(chatHeader.result.current.folders.map((folder) => folder.name)).toEqual([
      "Shared from server",
    ]);

    const remountedHeader = renderFolders(gateway);
    await waitFor(() => {
      expect(remountedHeader.result.current.folders.map((folder) => folder.name)).toEqual([
        "Shared from server",
      ]);
    });
    expect(prefsReads()).toHaveLength(1);

    act(() => {
      gateway.emit("ui.prefs.updated", {
        prefs: { "chatFolders:project-a": null },
      });
    });
    expect(remountedHeader.result.current.folders).toEqual([]);
  });

  it("adopts folder changes broadcast by an agent tool", async () => {
    const gateway = new MockGatewayClient();
    const { result } = renderFolders(gateway);
    await act(async () => {
      await Promise.resolve();
    });

    act(() => {
      gateway.emit("ui.prefs.updated", {
        prefs: {
          "chatFolders:project-a": {
            folders: [{ id: "agent", name: "Created by agent" }],
            assign: { "agent:main:main": "agent" },
          },
        },
      });
    });

    expect(result.current.folders).toEqual([
      expect.objectContaining({ id: "agent", name: "Created by agent" }),
    ]);
    expect(result.current.folderOf("agent:main:main", "project-a")).toBe("agent");
  });

  it("adopts the server copy on connect and does not clobber a pending local change", async () => {
    const gateway = new MockGatewayClient();
    let resolvePrefs!: (response: {
      ok: true;
      payload: { prefs: Record<string, unknown> };
    }) => void;
    gateway.request = vi.fn((method: string) => {
      if (method === "ui.prefs.get") {
        return new Promise((resolve) => { resolvePrefs = resolve; });
      }
      return Promise.resolve({ ok: true, payload: {} });
    });

    const { result } = renderFolders(gateway);
    act(() => {
      result.current.createFolder("Local while loading");
    });
    await act(async () => {
      resolvePrefs({
        ok: true,
        payload: {
          prefs: {
            "chatFolders:project-a": {
              folders: [{ id: "srv", name: "FromServer" }],
              assign: {},
            },
          },
        },
      });
      await Promise.resolve();
    });

    expect(result.current.folders.map((folder) => folder.name)).toEqual([
      "Local while loading",
    ]);
  });

  it("discards a malformed persisted blob instead of rendering it", async () => {
    localStorage.setItem(
      "chat-folders:tester:project-a",
      JSON.stringify({ folders: [{ nope: 1 }, "bad"], assign: { a: 5 } }),
    );
    const { result } = renderFolders();
    expect(result.current.folders).toEqual([]);
    expect(result.current.folderOf("a", "project-a")).toBeNull();
  });

  it("orders only chats visible inside expanded folders for range selection", () => {
    const folders = [
      { id: "parent", name: "Parent", parentId: null },
      { id: "child", name: "Child", parentId: "parent" },
      { id: "closed", name: "Closed", parentId: null, collapsed: true },
    ];

    expect(visibleFolderIds(folders)).toEqual(["child", "parent"]);
    expect(visibleFolderIds([{ ...folders[0], collapsed: true }, ...folders.slice(1)])).toEqual([]);
  });

  it("rolls exact unread and chat counts through nested folders", () => {
    const folders = [
      { id: "parent", name: "Parent", parentId: null },
      { id: "child", name: "Child", parentId: "parent" },
    ];

    expect(aggregateFolderStats(folders, {
      parent: { chatCount: 2, unreadCount: 3 },
      child: { chatCount: 5, unreadCount: 7 },
    })).toEqual({
      parent: { chatCount: 7, unreadCount: 10 },
      child: { chatCount: 5, unreadCount: 7 },
    });
  });

  it("keeps folder chat rows visible while folder management is disabled for selection", () => {
    const folders: UseChatFolders = {
      folders: [{ id: "work", name: "Work", parentId: null }],
      assign: { "folder-chat": "work" },
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder: vi.fn(),
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => "work"),
    };

    render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map([["work", ["Folder chat"]]])}
        renderChatRow={(row, depthPadding) => (
          <button key={row} type="button" data-depth-padding={depthPadding}>{row}</button>
        )}
        managementDisabled
      />,
    );

    // A filed chat starts on the folder name's edge: the folder chevron sits in
    // the nav rows' 16px icon column (private-repo/1p/plans/ui-shell/ B37).
    expect(screen.getByRole("button", { name: "Folder chat" })).toHaveAttribute("data-depth-padding", "26");
    expect(screen.queryByRole("button", { name: "Work folder actions" })).not.toBeInTheDocument();
  });

  it("expands a collapsed folder before opening its new-subfolder editor", async () => {
    const toggleCollapsed = vi.fn();
    const folders: UseChatFolders = {
      folders: [{ id: "work", name: "Work", parentId: null, collapsed: true }],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed,
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder: vi.fn(),
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };

    render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map()}
        renderChatRow={() => null}
      />,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: "Work folder actions" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "New subfolder" }));

    expect(toggleCollapsed).toHaveBeenCalledWith("work");
  });

  it("offers folder management actions on right-click", async () => {
    const deleteFolder = vi.fn();
    const folders: UseChatFolders = {
      folders: [{ id: "work", name: "Work", parentId: null }],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder,
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder: vi.fn(),
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };

    render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map()}
        renderChatRow={() => null}
      />,
    );

    fireEvent.contextMenu(screen.getByText("Work").closest("button") as HTMLButtonElement);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete folder" }));

    expect(deleteFolder).toHaveBeenCalledWith("work");
  });

  it("marks only the collapsed folder hiding the active chat", () => {
    const folders: UseChatFolders = {
      folders: [
        { id: "work", name: "Work", parentId: null },
        { id: "today", name: "Today", parentId: "work", collapsed: true },
      ],
      assign: { "chat-one": "today" },
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder: vi.fn(),
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => "today"),
    };

    const { container } = render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map()}
        renderChatRow={() => null}
        activeFolderId="today"
      />,
    );

    expect(container.querySelector("[data-folder-id='work']")).not.toHaveClass("bg-sidebar-primary");
    expect(container.querySelector("[data-folder-id='today']")).toHaveClass("bg-sidebar-primary");
    expect(screen.getByText("Work").closest("button")).toHaveClass("text-sidebar-foreground");
    expect(screen.getByText("Today").closest("button")).toHaveClass("text-sidebar-primary-foreground");
  });

  it("drags a folder row after another folder without treating it as a chat drop", () => {
    const reorderFolder = vi.fn();
    const folders: UseChatFolders = {
      folders: [
        { id: "one", name: "One", parentId: null },
        { id: "two", name: "Two", parentId: null },
      ],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder: vi.fn(),
      reorderFolder,
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };
    const dataTransfer = {
      dropEffect: "none",
      effectAllowed: "none",
      setData: vi.fn(),
    };

    const { container } = render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map()}
        renderChatRow={() => null}
      />,
    );
    const one = container.querySelector<HTMLElement>("[data-folder-id='one']");
    const two = container.querySelector<HTMLElement>("[data-folder-id='two']");
    vi.spyOn(two as HTMLElement, "getBoundingClientRect")
      .mockReturnValue(new DOMRectMock(0, 0, 100, 40) as DOMRect);

    fireEvent.dragStart(one as HTMLElement, { dataTransfer });
    fireDragAt(two as HTMLElement, "dragOver", 39, dataTransfer);
    expect(two).toHaveAttribute("data-folder-order-target", "after");
    fireDragAt(two as HTMLElement, "drop", 39, dataTransfer);

    expect(reorderFolder).toHaveBeenCalledWith("one", "two", "after");
  });

  it("drags a folder into another folder through the centre drop zone", () => {
    const moveFolder = vi.fn();
    const reorderFolder = vi.fn();
    const folders: UseChatFolders = {
      folders: [
        { id: "child", name: "Child", parentId: null },
        { id: "parent", name: "Parent", parentId: null },
      ],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder,
      reorderFolder,
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };
    const dataTransfer = {
      dropEffect: "none",
      effectAllowed: "none",
      setData: vi.fn(),
    };

    const { container } = render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map()}
        renderChatRow={() => null}
      />,
    );
    const child = container.querySelector<HTMLElement>("[data-folder-id='child']");
    const parent = container.querySelector<HTMLElement>("[data-folder-id='parent']");
    vi.spyOn(parent as HTMLElement, "getBoundingClientRect")
      .mockReturnValue(new DOMRectMock(0, 0, 100, 40) as DOMRect);

    fireEvent.dragStart(child as HTMLElement, { dataTransfer });
    fireDragAt(parent as HTMLElement, "dragOver", 20, dataTransfer);
    expect(parent).toHaveAttribute("data-folder-order-target", "inside");
    fireDragAt(parent as HTMLElement, "drop", 20, dataTransfer);

    expect(moveFolder).toHaveBeenCalledWith("child", "parent");
    expect(reorderFolder).not.toHaveBeenCalled();
  });

  it("does not allow a folder to be dropped into its own descendant", () => {
    const moveFolder = vi.fn();
    const folders: UseChatFolders = {
      folders: [
        { id: "parent", name: "Parent", parentId: null },
        { id: "child", name: "Child", parentId: "parent" },
      ],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats: vi.fn(),
      moveFolder,
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };
    const dataTransfer = {
      dropEffect: "none",
      effectAllowed: "none",
      setData: vi.fn(),
    };

    const { container } = render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map()}
        renderChatRow={() => null}
      />,
    );
    const parent = container.querySelector<HTMLElement>("[data-folder-id='parent']");
    const child = container.querySelector<HTMLElement>("[data-folder-id='child']");
    vi.spyOn(child as HTMLElement, "getBoundingClientRect")
      .mockReturnValue(new DOMRectMock(0, 0, 100, 40) as DOMRect);

    fireEvent.dragStart(parent as HTMLElement, { dataTransfer });
    fireDragAt(child as HTMLElement, "dragOver", 20, dataTransfer);
    expect(child).not.toHaveAttribute("data-folder-order-target");
    fireDragAt(child as HTMLElement, "drop", 20, dataTransfer);

    expect(moveFolder).not.toHaveBeenCalled();
  });

  it("moves a dragged selection into a folder while management is disabled", () => {
    const assignChats = vi.fn();
    const folders: UseChatFolders = {
      folders: [{ id: "work", name: "Work", parentId: null }],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(() => null),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats,
      moveFolder: vi.fn(),
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };

    const { container } = render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map()}
        renderChatRow={() => null}
        draggedChatKeys={["chat-one", "chat-two"]}
        managementDisabled
      />,
    );

    const folderRow = container.querySelector<HTMLElement>("[data-folder-id='work']");
    expect(folderRow).not.toBeNull();

    fireEvent.dragEnter(folderRow as HTMLElement);
    expect(folderRow).toHaveAttribute("data-drop-target", "true");

    fireEvent.drop(folderRow as HTMLElement);
    expect(assignChats).toHaveBeenCalledWith(["chat-one", "chat-two"], "work");
    expect(folderRow).not.toHaveAttribute("data-drop-target");
  });

  it("accepts a dragged chat over another chat inside the folder", () => {
    const assignChats = vi.fn();
    const folders: UseChatFolders = {
      folders: [{ id: "work", name: "Work", parentId: null }],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
      createFolder: vi.fn(),
      renameFolder: vi.fn(),
      deleteFolder: vi.fn(),
      toggleCollapsed: vi.fn(),
      assignChat: vi.fn(),
      assignChats,
      moveFolder: vi.fn(),
      reorderFolder: vi.fn(),
      setPinnedOrder: vi.fn(),
      setPinnedMode: vi.fn(),
      setFoldersHidden: vi.fn(),
      folderOf: vi.fn(() => null),
    };

    render(
      <FolderTree
        folders={folders}
        rowsByFolder={new Map([["work", [{ key: "existing-chat" }]]])}
        renderChatRow={(row) => <div key={row.key} data-testid="folder-chat">Existing chat</div>}
        draggedChatKeys={["dragged-chat"]}
      />,
    );

    const folderChat = screen.getByTestId("folder-chat");
    const folderRow = document.querySelector('[data-folder-id="work"]');
    fireEvent.dragEnter(folderChat);
    expect(folderRow).toHaveAttribute("data-drop-target", "true");

    fireEvent.drop(folderChat);
    expect(assignChats).toHaveBeenCalledWith(["dragged-chat"], "work");
  });
});

describe("FolderPickerPanel", () => {
  const folders = [
    { id: "work", name: "Work", parentId: null },
    { id: "ideas", name: "Ideas", parentId: null },
  ];

  it("shows and changes the chat's current folder assignment", () => {
    const onChange = vi.fn();
    const onRequestClose = vi.fn();

    render(
      <FolderPickerPanel
        folders={folders}
        value="work"
        onChange={onChange}
        onCreate={vi.fn(() => null)}
        onRequestClose={onRequestClose}
      />,
    );

    expect(screen.getByRole("button", { name: "Work" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "No folder" })).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(screen.getByRole("button", { name: "No folder" }));
    expect(onChange).toHaveBeenCalledWith(null);
    expect(onRequestClose).toHaveBeenCalledOnce();
  });

  it("searches folders and creates a new one from the same selector", () => {
    const onCreate = vi.fn(() => "new-folder");
    const onRequestClose = vi.fn();

    render(
      <FolderPickerPanel
        folders={folders}
        value={null}
        onChange={vi.fn()}
        onCreate={onCreate}
        onRequestClose={onRequestClose}
      />,
    );

    fireEvent.change(screen.getByRole("searchbox", { name: "Search folders" }), {
      target: { value: "ide" },
    });
    expect(screen.getByRole("button", { name: "Ideas" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Work" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    const input = screen.getByRole("textbox", { name: "New folder name" });
    fireEvent.change(input, { target: { value: "Planning" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onCreate).toHaveBeenCalledWith("Planning");
    expect(onRequestClose).toHaveBeenCalledOnce();
  });
});
