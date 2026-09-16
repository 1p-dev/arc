/** @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";

import {
  chatFoldersStorageKey,
  chatFoldersViewStorageKey,
  loadChatFoldersCache,
  loadChatFoldersViewCache,
  saveChatFoldersCache,
  saveChatFoldersViewCache,
} from "@/hooks/useChatFolders";

/**
 * The sidebar's first-paint cache keeps only what a project actually has. An
 * untouched project used to leave `{"folders":[],"assign":{},"pinnedOrder":[],
 * "pinnedMode":"default","foldersHidden":false}` behind, one entry per project
 * per user, and the browser filled up with them (operator, 2026-09-16).
 */

const USER = "someone@host.example.com";
const PROJECT = "proj-1";
const KEY = chatFoldersStorageKey(USER, PROJECT);
const VIEW_KEY = chatFoldersViewStorageKey(USER);
const EMPTY_ENTRY = '{"folders":[],"assign":{},"pinnedOrder":[],"pinnedMode":"default","foldersHidden":false}';

afterEach(() => localStorage.clear());

describe("the chat-folders cache", () => {
  it("removes the key rather than writing an untouched project's state", () => {
    localStorage.setItem(KEY, EMPTY_ENTRY);
    saveChatFoldersCache(USER, PROJECT, {
      folders: [],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
    });
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("still keeps a project with something to remember, and hands it back", () => {
    const state = {
      folders: [{ id: "f1", name: "Clients", collapsed: false, parentId: null }],
      assign: { "agent:main:chat:one": "f1" },
      pinnedOrder: ["agent:main:chat:one"],
      pinnedMode: "expanded" as const,
      foldersHidden: false,
    };
    saveChatFoldersCache(USER, PROJECT, state);
    expect(localStorage.getItem(KEY)).not.toBeNull();
    expect(loadChatFoldersCache(USER, PROJECT)).toEqual(state);
    // The round trip left it in place: only an empty state clears the key.
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });

  it("clears an empty entry already in the browser on the next read", () => {
    localStorage.setItem(KEY, EMPTY_ENTRY);
    expect(loadChatFoldersCache(USER, PROJECT)).toEqual({
      folders: [],
      assign: {},
      pinnedOrder: [],
      pinnedMode: "default",
      foldersHidden: false,
    });
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("reads a key that was never written as the empty state", () => {
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(loadChatFoldersCache(USER, PROJECT).folders).toEqual([]);
    expect(loadChatFoldersCache(USER, PROJECT).pinnedMode).toBe("default");
  });

  it("holds the All projects view to the same rule", () => {
    saveChatFoldersViewCache(USER, { pinnedOrder: [], pinnedMode: "default", foldersHidden: false });
    expect(localStorage.getItem(VIEW_KEY)).toBeNull();
    const view = { pinnedOrder: ["agent:main:chat:one"], pinnedMode: "minimized" as const, foldersHidden: true };
    saveChatFoldersViewCache(USER, view);
    expect(loadChatFoldersViewCache(USER)).toEqual(view);
    localStorage.setItem(VIEW_KEY, '{"pinnedOrder":[],"pinnedMode":"default","foldersHidden":false}');
    loadChatFoldersViewCache(USER);
    expect(localStorage.getItem(VIEW_KEY)).toBeNull();
  });

  it("says nothing when the browser refuses storage", () => {
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.getItem = () => { throw new Error("denied"); };
    Storage.prototype.setItem = () => { throw new Error("denied"); };
    try {
      expect(() => saveChatFoldersCache(USER, PROJECT, {
        folders: [{ id: "f1", name: "Clients", collapsed: false, parentId: null }],
        assign: {},
        pinnedOrder: [],
        pinnedMode: "default",
        foldersHidden: false,
      })).not.toThrow();
      expect(loadChatFoldersCache(USER, PROJECT).folders).toEqual([]);
    } finally {
      Storage.prototype.getItem = getItem;
      Storage.prototype.setItem = setItem;
    }
  });
});
