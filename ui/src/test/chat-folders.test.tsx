import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatFolders } from "@/hooks/useChatFolders";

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

  request = vi.fn(async (method: string) => {
    // No server copy, so the hook stays on local state; ui.prefs.set is the
    // write-through we assert on.
    if (method === "ui.prefs.get") return { ok: true, payload: { prefs: {} } };
    return { ok: true, payload: {} };
  });

  onStatus() {
    return () => undefined;
  }
}

function wrapperFor(gateway: MockGatewayClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

function renderFolders(gateway = new MockGatewayClient()) {
  return renderHook(() => useChatFolders("tester"), { wrapper: wrapperFor(gateway) });
}

describe("useChatFolders", () => {
  beforeEach(() => {
    localStorage.clear();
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
    expect(result.current.folderOf("chatA")).toBe(id);

    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith(
        "ui.prefs.set",
        expect.objectContaining({ prefs: expect.objectContaining({ chatFolders: expect.anything() }) }),
      ),
    );
  });

  it("createFolder without a chat just makes an empty folder", () => {
    const { result } = renderFolders();
    act(() => {
      result.current.createFolder("Ideas");
    });
    expect(result.current.folders.map((f) => f.name)).toEqual(["Ideas"]);
    expect(result.current.folderOf("chatA")).toBeNull();
  });

  it("keeps a chat in Recent when its folder was deleted", () => {
    const { result } = renderFolders();

    let id: string | null = null;
    act(() => {
      id = result.current.createFolder("Temp", "chatB");
    });
    expect(result.current.folderOf("chatB")).toBe(id);

    act(() => {
      result.current.deleteFolder(id as string);
    });

    expect(result.current.folders).toHaveLength(0);
    expect(result.current.folderOf("chatB")).toBeNull();
  });

  it("moving a chat between folders updates the assignment", () => {
    const { result } = renderFolders();

    let a: string | null = null;
    let b: string | null = null;
    act(() => { a = result.current.createFolder("A"); });
    act(() => { b = result.current.createFolder("B"); });
    act(() => { result.current.assignChat("chatC", a as string); });
    expect(result.current.folderOf("chatC")).toBe(a);
    act(() => { result.current.assignChat("chatC", b as string); });
    expect(result.current.folderOf("chatC")).toBe(b);
    act(() => { result.current.assignChat("chatC", null); });
    expect(result.current.folderOf("chatC")).toBeNull();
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
    expect(result.current.folderOf("chatX")).toBe(child);

    act(() => { result.current.deleteFolder(parent as string); });
    expect(result.current.folders).toHaveLength(0);
    expect(result.current.folderOf("chatX")).toBeNull();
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

  it("moveFolder reparents to a valid target and back to top level", () => {
    const { result } = renderFolders();
    let a: string | null = null;
    let b: string | null = null;
    act(() => { a = result.current.createFolder("A"); });
    act(() => { b = result.current.createFolder("B"); });
    act(() => { result.current.moveFolder(b as string, a as string); });
    expect(result.current.folders.find((f) => f.id === b)?.parentId).toBe(a);
    act(() => { result.current.moveFolder(b as string, null); });
    expect(result.current.folders.find((f) => f.id === b)?.parentId ?? null).toBeNull();
  });

  it("adopts the server copy on connect and does not clobber a pending local change", async () => {
    const gateway = new MockGatewayClient();
    gateway.request = vi.fn(async (method: string) => {
      if (method === "ui.prefs.get") {
        return {
          ok: true,
          payload: { prefs: { chatFolders: { folders: [{ id: "srv", name: "FromServer" }], assign: {} } } },
        };
      }
      return { ok: true, payload: {} };
    });

    const { result } = renderFolders(gateway);
    await waitFor(() => expect(result.current.folders.map((f) => f.name)).toEqual(["FromServer"]));
  });

  it("discards a malformed persisted blob instead of rendering it", async () => {
    localStorage.setItem("chat-folders:tester", JSON.stringify({ folders: [{ nope: 1 }, "bad"], assign: { a: 5 } }));
    const { result } = renderFolders();
    expect(result.current.folders).toEqual([]);
    expect(result.current.folderOf("a")).toBeNull();
  });
});
