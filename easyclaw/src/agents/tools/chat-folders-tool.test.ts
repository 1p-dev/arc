import { describe, expect, it, vi } from "vitest";

import type { OpenClawConfig } from "../../config/config.js";
import { createChatFoldersTool, type ChatFoldersToolDependencies } from "./chat-folders-tool.js";

function readJsonResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const text = content.find((entry) => entry.type === "text")?.text;
  if (!text) throw new Error("chat_folders returned no JSON text");
  return JSON.parse(text) as Record<string, unknown>;
}

function dependencies(
  overrides: Partial<ChatFoldersToolDependencies> = {},
): ChatFoldersToolDependencies {
  return {
    loadConfig: () => ({}) as OpenClawConfig,
    getSessionProjectId: vi.fn(() => "project-a"),
    listChatFolders: vi.fn(() => ({ projectId: "project-a", folders: [] })),
    listChatFolderChats: vi.fn(() => ({
      folderId: null,
      sessions: [],
      nextCursor: null,
    })),
    createChatFolder: vi.fn(),
    renameChatFolder: vi.fn(),
    moveChatFolder: vi.fn(),
    reorderChatFolder: vi.fn(),
    deleteChatFolder: vi.fn(),
    assignChatsToFolder: vi.fn(),
    ...overrides,
  };
}

describe("chat_folders agent tool", () => {
  it("scopes reads to the caller's current Project", async () => {
    const deps = dependencies();
    const tool = createChatFoldersTool(
      { agentSessionKey: "agent:main:main" },
      deps,
    );

    const payload = readJsonResult(await tool.execute("test", { action: "list" }));

    expect(deps.getSessionProjectId).toHaveBeenCalledWith("agent:main:main");
    expect(deps.listChatFolders).toHaveBeenCalledWith("project-a");
    expect(payload).toEqual({ projectId: "project-a", folders: [] });
  });

  it("uses an omitted folder to move exact chats back to unfiled", async () => {
    const assignChatsToFolder = vi.fn(() => ({
      folders: [],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default" as const,
      foldersHidden: false,
    }));
    const deps = dependencies({ assignChatsToFolder });
    const tool = createChatFoldersTool(
      { agentSessionKey: "agent:main:main" },
      deps,
    );

    const payload = readJsonResult(
      await tool.execute("test", {
        action: "assign",
        sessionKeys: ["agent:main:one", "agent:main:two"],
      }),
    );

    expect(assignChatsToFolder).toHaveBeenCalledWith(
      "project-a",
      ["agent:main:one", "agent:main:two"],
      null,
    );
    expect(payload).toMatchObject({
      ok: true,
      projectId: "project-a",
      folderId: null,
      assignedChatCount: 2,
    });
  });

  it("requires explicit confirmation before deleting a folder subtree", async () => {
    const deleteChatFolder = vi.fn();
    const deps = dependencies({ deleteChatFolder });
    const tool = createChatFoldersTool(
      { agentSessionKey: "agent:main:main" },
      deps,
    );

    await expect(
      tool.execute("test", { action: "delete", folder: "Work" }),
    ).rejects.toThrow("delete requires confirm=true");
    expect(deleteChatFolder).not.toHaveBeenCalled();
  });

  it("requires a current chat so no all-Projects scope is possible", async () => {
    const tool = createChatFoldersTool(undefined, dependencies());

    await expect(tool.execute("test", { action: "list" })).rejects.toThrow(
      "chat_folders requires a current chat session",
    );
  });
});
