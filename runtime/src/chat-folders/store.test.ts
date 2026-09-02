import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { closeEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  assignChatsToFolder,
  createChatFolder,
  deleteChatFolder,
  listChatFolderChats,
  listChatFolders,
  moveChatFolder,
  readChatFolders,
  renameChatFolder,
} from "./store.js";

function addChat(sessionKey: string, minute: number): void {
  const timestamp = new Date(Date.UTC(2026, 6, 29, 12, 0, 0) + minute * 60_000).toISOString();
  importChats([
    {
      sessionKey,
      sessionId: `${sessionKey}-id`,
      agentId: "main",
      title: sessionKey,
      messageCount: 2,
      lastTextAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ]);
}

beforeEach(() => {
  setEasyDbPathForTests(":memory:");
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
});

describe("chat folder store", () => {
  it("creates unique names, truncates to 40 characters, and assigns atomically", () => {
    addChat("agent:main:main", 1);
    const longName = "A".repeat(50);

    const first = createChatFolder(DEFAULT_PROJECT_ID, {
      name: longName,
      sessionKeys: ["agent:main:main"],
    });
    const second = createChatFolder(DEFAULT_PROJECT_ID, { name: longName });

    expect(first.folder.name).toBe("A".repeat(40));
    expect(second.folder.name).toBe(`${"A".repeat(38)} 2`);
    expect(readChatFolders(DEFAULT_PROJECT_ID).assign).toEqual({
      "agent:main:main": first.folder.id,
    });
  });

  it("renames with a numeric suffix and accepts an exact folder name as a reference", () => {
    const work = createChatFolder(DEFAULT_PROJECT_ID, { name: "Work" }).folder;
    const ideas = createChatFolder(DEFAULT_PROJECT_ID, { name: "Ideas" }).folder;

    const state = renameChatFolder(DEFAULT_PROJECT_ID, ideas.name, "work");

    expect(state.folders).toEqual([
      expect.objectContaining({ id: work.id, name: "Work" }),
      expect.objectContaining({ id: ideas.id, name: "work 2" }),
    ]);
  });

  it("deletes a complete subtree and moves every assigned chat back to unfiled", () => {
    addChat("agent:main:one", 1);
    addChat("agent:main:two", 2);
    const parent = createChatFolder(DEFAULT_PROJECT_ID, { name: "Parent" }).folder;
    const child = createChatFolder(DEFAULT_PROJECT_ID, {
      name: "Child",
      parent: parent.id,
      sessionKeys: ["agent:main:one", "agent:main:two"],
    }).folder;

    const result = deleteChatFolder(DEFAULT_PROJECT_ID, parent.id);

    expect(new Set(result.deletedFolderIds)).toEqual(new Set([parent.id, child.id]));
    expect(result.unfiledSessionKeys).toEqual(["agent:main:one", "agent:main:two"]);
    expect(result.state.folders).toEqual([]);
    expect(result.state.assign).toEqual({});
  });

  it("rejects folder cycles without changing the stored hierarchy", () => {
    const parent = createChatFolder(DEFAULT_PROJECT_ID, { name: "Parent" }).folder;
    const child = createChatFolder(DEFAULT_PROJECT_ID, {
      name: "Child",
      parent: parent.id,
    }).folder;

    expect(() => moveChatFolder(DEFAULT_PROJECT_ID, parent.id, child.id)).toThrow(
      "chat_folder_cycle",
    );
    expect(readChatFolders(DEFAULT_PROJECT_ID).folders).toEqual([
      expect.objectContaining({ id: parent.id, parentId: null }),
      expect.objectContaining({ id: child.id, parentId: parent.id }),
    ]);
  });

  it("rejects assignments for chats outside the current Project", () => {
    addChat("agent:main:default", 1);
    addChat("agent:main:other", 2);
    const otherProject = createProject({ name: "Other" });
    setSessionProjectId("agent:main:other", otherProject.id);
    const folder = createChatFolder(DEFAULT_PROJECT_ID, { name: "Work" }).folder;

    expect(() =>
      assignChatsToFolder(
        DEFAULT_PROJECT_ID,
        ["agent:main:default", "agent:main:other"],
        folder.id,
      ),
    ).toThrow("chat_folder_sessions_outside_project:agent:main:other");
    expect(readChatFolders(DEFAULT_PROJECT_ID).assign).toEqual({});
  });

  it("pages folder chats through the existing bounded sidebar query", () => {
    const folder = createChatFolder(DEFAULT_PROJECT_ID, { name: "Large" }).folder;
    const sessionKeys: string[] = [];
    for (let index = 0; index < 45; index += 1) {
      const sessionKey = `agent:main:folder-${index}`;
      sessionKeys.push(sessionKey);
      addChat(sessionKey, index);
    }
    assignChatsToFolder(DEFAULT_PROJECT_ID, sessionKeys, folder.id);

    const first = listChatFolderChats(DEFAULT_PROJECT_ID, {
      folder: "Large",
      limit: 40,
    });
    const second = listChatFolderChats(DEFAULT_PROJECT_ID, {
      folder: folder.id,
      limit: 40,
      cursor: first.nextCursor!,
    });

    expect(first.sessions).toHaveLength(40);
    expect(first.nextCursor).not.toBeNull();
    expect(second.sessions).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    expect(listChatFolders(DEFAULT_PROJECT_ID).folders).toEqual([
      expect.objectContaining({
        id: folder.id,
        directChatCount: 45,
        directUnreadCount: 0,
      }),
    ]);
  });
});
