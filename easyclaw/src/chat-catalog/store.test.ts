import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { getTrashItem, putTrashItem } from "../trash/store.js";
import { CHAT_TRASH_TYPE, type TrashItemInput } from "../trash/types.js";
import {
  bindChatSessionIdentity,
  closeChatCatalogDbForTests,
  countChats,
  deleteChats,
  getChat,
  getChatCatalogDb,
  importChats,
  listChats,
  recordExternalUserActivity,
  recordEngramSessionContextChat,
  reconcileChatProjectMirror,
  setChatCatalogDbPathForTests,
  updateChat,
} from "./store.js";
import {
  createChatCompactionUsagePatch,
  createChatTranscriptPathUsagePatch,
  createChatUsageResetPatch,
  type ChatImportEntry,
} from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-chat-catalog-"));
  setChatCatalogDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function chat(
  sessionKey: string,
  sessionId: string,
  overrides: Partial<ChatImportEntry> = {},
): ChatImportEntry {
  return {
    sessionKey,
    sessionId,
    agentId: "general",
    title: `Title ${sessionKey}`,
    lastTextAt: "2026-07-01T12:00:00.000Z",
    createdAt: "2026-07-01T10:00:00.000Z",
    updatedAt: "2026-07-01T12:00:00.000Z",
    ...overrides,
  };
}

function trashItem(sessionKey: string, sessionId: string): TrashItemInput<"chat"> {
  return {
    entityType: CHAT_TRASH_TYPE,
    entityKey: sessionKey,
    parentKey: null,
    parentRelation: null,
    projectId: DEFAULT_PROJECT_ID,
    title: `Title ${sessionKey}`,
    deletedAt: "2026-07-02T12:00:00.000Z",
    snapshot: {
      version: 1,
      capturedAt: "2026-07-02T12:00:00.000Z",
      sessionKey,
      agentId: "general",
      currentSessionId: sessionId,
      parent: null,
      generationIds: [sessionId],
      generations: [],
      lineageStatus: "complete",
      missing: [],
      probeErrors: [],
      issues: [],
    },
  };
}

describe("gateway chat catalogue", () => {
  it("persists explicit context-projection provenance through full-row updates", () => {
    const sessionKey = "agent:general:aa:projection-source";
    importChats([chat(sessionKey, "generation-one")]);

    expect(updateChat(sessionKey, createChatTranscriptPathUsagePatch(153_857))).toMatchObject({
      lastTurnPromptTokens: 153_857,
      contextProjectionSource: "transcript-path",
    });
    expect(updateChat(sessionKey, { title: "Still projected" })).toMatchObject({
      lastTurnPromptTokens: 153_857,
      contextProjectionSource: "transcript-path",
    });
    expect(updateChat(sessionKey, createChatCompactionUsagePatch(15_000))).toMatchObject({
      lastTurnPromptTokens: 15_000,
      contextProjectionSource: "compaction",
    });
    expect(updateChat(sessionKey, createChatUsageResetPatch())).toMatchObject({
      contextProjectionSource: null,
    });
  });

  it("records external-user activity on only the exact canonical session", () => {
    const targetKey = "agent:main:aa:target";
    const otherKey = "agent:main:aa:other";
    importChats([
      chat(targetKey, "target-session", { agentId: "main", title: "Keep this title" }),
      chat(otherKey, "other-session", { agentId: "main" }),
    ]);
    const activityAtMs = Date.parse("2026-07-25T12:00:00.000Z");

    expect(
      recordExternalUserActivity({ sessionKey: targetKey, agentId: "main", activityAtMs }),
    ).toBe("2026-07-25T12:00:00.000Z");

    expect(
      getChatCatalogDb()
        .prepare(
          "SELECT sessionKey, lastExternalUserAt FROM session_index WHERE sessionKey IN (?, ?) ORDER BY sessionKey",
        )
        .all(otherKey, targetKey),
    ).toEqual([
      { sessionKey: otherKey, lastExternalUserAt: null },
      { sessionKey: targetKey, lastExternalUserAt: "2026-07-25T12:00:00.000Z" },
    ]);
    expect(getChat(targetKey)?.title).toBe("Keep this title");
  });

  it("seeds an index row when an external user starts a new canonical session", () => {
    const sessionKey = "agent:general:aa:new-chat";

    recordExternalUserActivity({
      sessionKey,
      agentId: "general",
      activityAtMs: Date.parse("2026-07-25T12:01:00.000Z"),
    });

    expect(
      getChatCatalogDb()
        .prepare(
          "SELECT sessionId, agentId, lastExternalUserAt FROM session_index WHERE sessionKey = ?",
        )
        .get(sessionKey),
    ).toEqual({
      sessionId: "",
      agentId: "general",
      lastExternalUserAt: "2026-07-25T12:01:00.000Z",
    });
  });

  it("binds only a live blank identity without changing catalogue metadata", () => {
    const sessionKey = "agent:general:aa:blank-identity";
    importChats([chat(sessionKey, "provisional-generation")]);
    recordExternalUserActivity({
      sessionKey,
      agentId: "general",
      activityAtMs: Date.parse("2026-07-25T12:01:00.000Z"),
    });
    updateChat(sessionKey, {
      title: "Keep this title",
      titleSource: "user",
      isPinned: true,
      unreadAgentCount: 3,
      pinLabel: "Pinned",
      messageCount: 7,
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
      currentPreview: JSON.stringify({ kind: "forge" }),
    });
    getChatCatalogDb()
      .prepare("UPDATE session_index SET sessionId = '' WHERE sessionKey = ?")
      .run(sessionKey);
    const before = getChat(sessionKey);

    expect(
      bindChatSessionIdentity({
        sessionKey,
        sessionId: "generation-one",
        agentId: "different-agent",
      }),
    ).toBe("conflict");
    expect(
      bindChatSessionIdentity({
        sessionKey,
        sessionId: "generation-one",
        agentId: "general",
      }),
    ).toBe("bound_blank");
    expect(getChat(sessionKey)).toEqual({
      ...before,
      sessionId: "generation-one",
    });
    expect(
      bindChatSessionIdentity({
        sessionKey,
        sessionId: "generation-one",
        agentId: "general",
      }),
    ).toBe("same");
    expect(
      bindChatSessionIdentity({
        sessionKey,
        sessionId: "generation-two",
        agentId: "general",
      }),
    ).toBe("conflict");
    expect(
      bindChatSessionIdentity({
        sessionKey: "agent:general:aa:missing",
        sessionId: "generation-one",
        agentId: "general",
      }),
    ).toBe("missing");
  });

  it("keeps a trashed generation immutable while allowing a newer generation", () => {
    const sessionKey = "agent:general:aa:trashed-identity";
    importChats([chat(sessionKey, "generation-one")]);
    expect(putTrashItem(trashItem(sessionKey, "generation-one"))).toBe(true);
    getChatCatalogDb()
      .prepare("UPDATE session_index SET sessionId = '' WHERE sessionKey = ?")
      .run(sessionKey);

    expect(
      bindChatSessionIdentity({
        sessionKey,
        sessionId: "generation-one",
        agentId: "general",
      }),
    ).toBe("conflict");
    expect(
      bindChatSessionIdentity({
        sessionKey,
        sessionId: "generation-two",
        agentId: "general",
      }),
    ).toBe("bound_blank");
    expect(getChat(sessionKey)?.sessionId).toBe("generation-two");
    expect(getTrashItem(CHAT_TRASH_TYPE, sessionKey)?.snapshot).toMatchObject({
      currentSessionId: "generation-one",
    });
  });

  it("records safe Engram activity and preserves existing catalogue metadata", () => {
    const sessionKey = "agent:engram:sleep:legal-memory:run-1";
    const firstActivity = Date.parse("2026-07-22T10:00:00.000Z");
    const first = recordEngramSessionContextChat({
      sessionKey,
      sessionId: "generation-one",
      memorySlug: "legal-memory",
      activityAtMs: firstActivity,
    });

    expect(first).toMatchObject({
      sessionKey,
      sessionId: "generation-one",
      agentId: "engram",
      projectId: DEFAULT_PROJECT_ID,
      title: "Engram sleep: legal-memory",
      titleSource: "system",
      messageCount: 1,
      lastTextAt: "2026-07-22T10:00:00.000Z",
      firstText: null,
      lastText: null,
    });

    updateChat(sessionKey, {
      title: "Operator title",
      titleSource: "user",
      isPinned: true,
      pinLabel: "Pinned",
      messageCount: 4,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      currentPreview: JSON.stringify({ kind: "forge" }),
    });

    const refreshed = recordEngramSessionContextChat({
      sessionKey,
      sessionId: "generation-two",
      memorySlug: "legal-memory",
      activityAtMs: Date.parse("2026-07-22T11:00:00.000Z"),
    });
    expect(refreshed).toMatchObject({
      sessionId: "generation-two",
      projectId: DEFAULT_PROJECT_ID,
      title: "Operator title",
      titleSource: "user",
      isPinned: true,
      pinLabel: "Pinned",
      messageCount: 4,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      currentPreview: JSON.stringify({ kind: "forge" }),
      lastTextAt: "2026-07-22T11:00:00.000Z",
      firstText: null,
      lastText: null,
    });
    expect(() =>
      recordEngramSessionContextChat({
        sessionKey: "agent:main:chat-1",
        sessionId: "generation-one",
        memorySlug: "legal-memory",
        activityAtMs: firstActivity,
      }),
    ).toThrow("engram_chat_session_key_invalid");
    expect(() =>
      recordEngramSessionContextChat({
        sessionKey: "agent:engram:sleep:Legal Memory:run-1",
        sessionId: "generation-one",
        memorySlug: "Legal Memory",
        activityAtMs: firstActivity,
      }),
    ).toThrow("engram_chat_memory_slug_invalid");
    expect(() =>
      recordEngramSessionContextChat({
        sessionKey: "agent:engram:sleep:travel-memory:run-1",
        sessionId: "generation-one",
        memorySlug: "legal-memory",
        activityAtMs: firstActivity,
      }),
    ).toThrow("engram_chat_memory_identity_mismatch");
    expect(() =>
      recordEngramSessionContextChat({
        sessionKey: "agent:engram:sleep:legal-memory:",
        sessionId: "generation-one",
        memorySlug: "legal-memory",
        activityAtMs: firstActivity,
      }),
    ).toThrow("engram_chat_memory_identity_mismatch");
  });

  it("imports full metadata, updates rows, and derives compatibility fields", () => {
    const result = importChats([
      chat("agent:general:alpha", "generation-alpha", {
        title: "Alpha",
        titleSource: "user",
        isPinned: true,
        unread: false,
        unreadAgentCount: 2,
        pinLabel: "Important",
        model: "provider/model",
        modelProvider: "provider",
        messageCount: 4,
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        currentPreview: JSON.stringify({ kind: "forge" }),
      }),
    ]);

    expect(result).toEqual({ processed: 1, created: 1, updated: 0 });
    expect(getChat("agent:general:alpha")).toMatchObject({
      projectId: DEFAULT_PROJECT_ID,
      title: "Alpha",
      titleSource: "user",
      titleSetByUser: true,
      titleSetByAuto: false,
      isPinned: true,
      unread: true,
      unreadAgentCount: 2,
      inputTokens: 100,
      currentPreview: JSON.stringify({ kind: "forge" }),
    });

    expect(
      updateChat("agent:general:alpha", {
        title: "Retitled",
        titleSource: "auto",
        unreadAgentCount: 0,
        updatedAt: "2026-07-03T00:00:00.000Z",
      }),
    ).toMatchObject({
      title: "Retitled",
      titleSource: "auto",
      titleSetByUser: false,
      titleSetByAuto: true,
      unread: false,
      unreadAgentCount: 0,
    });
    expect(importChats([chat("agent:general:alpha", "generation-alpha")])).toEqual({
      processed: 1,
      created: 0,
      updated: 1,
    });
    expect(deleteChats(["agent:general:alpha", "agent:general:missing"])).toBe(1);
    expect(getChat("agent:general:alpha")).toBeNull();
  });

  it("filters archived chats without letting catalogue refreshes clear the flag", () => {
    const sessionKey = "agent:general:archived";
    importChats([chat(sessionKey, "generation-archived")]);
    getChatCatalogDb()
      .prepare("UPDATE session_index SET isArchived = 1 WHERE sessionKey = ?")
      .run(sessionKey);

    expect(getChat(sessionKey)).toMatchObject({ isArchived: true });
    expect(listChats({ isArchived: false })).toEqual([]);
    expect(listChats({ isArchived: true }).map((item) => item.sessionKey)).toEqual([sessionKey]);

    importChats([chat(sessionKey, "generation-archived", { title: "Refreshed" })]);
    expect(getChat(sessionKey)).toMatchObject({ title: "Refreshed", isArchived: true });
  });

  it("joins authoritative Project membership and pages in stable recency order", () => {
    const project = createProject({ name: "Catalogue project" });
    setSessionProjectId("agent:general:bravo", project.id);
    setSessionProjectId("agent:general:charlie", project.id);
    importChats([
      chat("agent:general:charlie", "generation-charlie", {
        isPinned: true,
        unreadAgentCount: 1,
      }),
      chat("agent:general:alpha", "generation-alpha"),
      chat("agent:general:bravo", "generation-bravo", { isPinned: true }),
      chat("agent:other:newest", "generation-newest", {
        agentId: "other",
        lastTextAt: "2026-07-02T00:00:00.000Z",
      }),
    ]);

    expect(listChats({ limit: 2, skip: 1 }).map((item) => item.sessionKey)).toEqual([
      "agent:general:alpha",
      "agent:general:bravo",
    ]);
    expect(listChats({ projectId: project.id }).map((item) => item.sessionKey)).toEqual([
      "agent:general:bravo",
      "agent:general:charlie",
    ]);
    expect(countChats({ projectId: project.id, isPinned: true })).toBe(2);
    expect(countChats({ unread: true })).toBe(1);
    expect(listChats({ agentId: "general", sessionKeys: [] })).toEqual([]);

    getChatCatalogDb()
      .prepare("UPDATE session_index SET projectId = ? WHERE sessionKey = ?")
      .run(DEFAULT_PROJECT_ID, "agent:general:bravo");
    expect(getChat("agent:general:bravo")?.projectId).toBe(project.id);
    expect(reconcileChatProjectMirror()).toBe(1);
    expect(
      getChatCatalogDb()
        .prepare("SELECT projectId FROM session_index WHERE sessionKey = ?")
        .get("agent:general:bravo"),
    ).toEqual({ projectId: project.id });

    setSessionProjectId("agent:general:alpha", project.id);
    expect(
      getChatCatalogDb()
        .prepare("SELECT projectId FROM session_index WHERE sessionKey = ?")
        .get("agent:general:alpha"),
    ).toEqual({ projectId: project.id });
  });

  it("hides only the trashed generation and rejects a second move for a newer generation", () => {
    const sessionKey = "agent:general:reused-key";
    importChats([chat(sessionKey, "generation-one")]);
    expect(putTrashItem(trashItem(sessionKey, "generation-one"))).toBe(true);
    expect(listChats()).toEqual([]);

    expect(
      updateChat(sessionKey, {
        sessionId: "generation-two",
        updatedAt: "2026-07-03T00:00:00.000Z",
      }),
    ).toMatchObject({ sessionId: "generation-two" });
    expect(listChats().map((item) => item.sessionKey)).toEqual([sessionKey]);
    expect(() => putTrashItem(trashItem(sessionKey, "generation-two"))).toThrow(
      `trash_generation_conflict:${sessionKey}`,
    );
  });

  it("validates a complete import before writing any row", () => {
    expect(() =>
      importChats([
        chat("agent:general:valid", "generation-valid"),
        chat("agent:general:invalid", ""),
      ]),
    ).toThrow("chat_session_id_required");
    expect(countChats({ includeTrashed: true })).toBe(0);
  });
});
