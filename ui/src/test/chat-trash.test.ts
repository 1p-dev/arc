import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import {
  getChatTrashCount,
  listAllTrashedChats,
  listTrashedChats,
  moveChatToTrash,
  permanentlyDeleteChat,
  prepareTrashedChatForView,
  restoreChatFromTrash,
} from "@/lib/chat-trash";

function gatewayWith(request: ReturnType<typeof vi.fn>): GatewayClient {
  return { request } as unknown as GatewayClient;
}

function trashedChat(overrides: Partial<{
  sessionKey: string;
  sessionId: string;
  parentKey: string | null;
  parentRelation: "spawnedBy" | "parentSessionKey" | null;
  title: string | null;
}> = {}) {
  const sessionKey = overrides.sessionKey ?? "agent:main:aa:chat";
  return {
    type: "chat" as const,
    key: sessionKey,
    sessionKey,
    sessionId: overrides.sessionId ?? "session-chat",
    agentId: "main",
    projectId: "default",
    title: overrides.title ?? "Chat",
    deletedAt: "2026-07-18T12:00:00.000Z",
    generationIds: [overrides.sessionId ?? "session-chat"],
    lineageStatus: "complete" as const,
    parentKey: overrides.parentKey ?? null,
    parentRelation: overrides.parentRelation ?? null,
  };
}

describe("chat trash lifecycle", () => {
  it("moves a chat to trash without deleting its session or transcript", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          activeKey: "agent:main:aa:chat-1",
          members: [{
            key: "agent:main:aa:chat-1",
            sessionId: "session-1",
            agentId: "main",
            childKeys: [],
          }],
        },
      })
      .mockResolvedValueOnce({ ok: true, payload: { moved: true, items: [] } });

    await moveChatToTrash(gatewayWith(request), "agent:main:aa:chat-1");

    expect(request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:aa:chat-1" }],
      ["session_group.get", { key: "agent:main:aa:chat-1" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:chat-1",
        items: [{
          key: "agent:main:aa:chat-1",
          parentKey: null,
          parentRelation: null,
          sessionId: "session-1",
          agentId: "main",
          title: null,
        }],
      }],
    ]);
  });

  it("treats an authoritatively missing transcript as verified stale cleanup", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          activeKey: "agent:main:aa:missing",
          members: [{ key: "agent:main:aa:missing", sessionId: "session-missing", childKeys: [] }],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          moved: false,
          alreadyAbsent: true,
          alreadyAbsentKeys: ["agent:main:aa:missing"],
          alreadyAbsentItems: [{
            key: "agent:main:aa:missing",
            sessionId: "session-missing",
            parentKey: null,
            parentRelation: null,
          }],
          items: [],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          purgeOutcome: "already_absent",
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          cleaned: true,
          sessionKeys: ["agent:main:aa:missing"],
        },
      });

    await moveChatToTrash(gatewayWith(request), "agent:main:aa:missing");

    expect(request).toHaveBeenNthCalledWith(4, "sessions.delete", {
      key: "agent:main:aa:missing",
      purgeTranscript: true,
      sessionId: "session-missing",
      internalDeleteKind: "stale_absent",
    });
    expect(request).toHaveBeenLastCalledWith("trash.cleanupAbsent", {
      type: "chat",
      key: "agent:main:aa:missing",
      items: [expect.objectContaining({
        key: "agent:main:aa:missing",
        sessionId: "session-missing",
      })],
      verifiedSessionKeys: ["agent:main:aa:missing"],
    });
  });

  it("removes an orphaned empty chat row with no session id, without a transcript delete", async () => {
    const key = "agent:main:aa:new-chat";
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({ ok: true, payload: { activeKey: key, members: [] } })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          moved: false,
          alreadyAbsent: true,
          alreadyAbsentKeys: [key],
          alreadyAbsentItems: [{ key, sessionId: "", parentKey: null, parentRelation: null, title: "New chat" }],
          items: [],
        },
      })
      .mockResolvedValueOnce({ ok: true, payload: { cleaned: true, sessionKeys: [key] } });

    await moveChatToTrash(gatewayWith(request), key);

    expect(request.mock.calls.map(([method]) => method)).not.toContain("sessions.delete");
    expect(request).toHaveBeenLastCalledWith("trash.cleanupAbsent", {
      type: "chat",
      key,
      items: [expect.objectContaining({ key, sessionId: "" })],
      verifiedSessionKeys: [key],
    });
  });

  it("restores a chat from trash", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({ ok: true, payload: { activeKey: "agent:main:aa:chat-2", members: [] } })
      .mockResolvedValueOnce({ ok: true, payload: { moved: true, items: [trashedChat({ sessionKey: "agent:main:aa:chat-2", sessionId: "session-2" })] } })
      .mockResolvedValueOnce({ ok: true, payload: { created: false } })
      .mockResolvedValueOnce({ ok: true, payload: { restored: true, sessionKeys: ["agent:main:aa:chat-2"] } });

    await restoreChatFromTrash(gatewayWith(request), trashedChat({
      sessionKey: "agent:main:aa:chat-2",
      sessionId: "session-2",
    }));

    expect(request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:aa:chat-2" }],
      ["session_group.get", { key: "agent:main:aa:chat-2" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:chat-2",
        items: [expect.objectContaining({ key: "agent:main:aa:chat-2", sessionId: "session-2" })],
      }],
      ["sessions.repoint", {
        key: "agent:main:aa:chat-2",
        sessionId: "session-2",
        create: true,
        restoreDeletedArchive: true,
      }],
      ["trash.restore", { type: "chat", key: "agent:main:aa:chat-2" }],
    ]);
  });

  it("restores linked chats parent-first and recreates their relationship", async () => {
    const root = trashedChat({ sessionKey: "agent:main:aa:restore-root", sessionId: "restore-root" });
    const child = trashedChat({
      sessionKey: "agent:worker:subagent:restore-child",
      sessionId: "restore-child",
      parentKey: root.sessionKey,
      parentRelation: "spawnedBy",
    });
    const request = vi.fn(async (method: string) => {
      if (method === "chat.abort") return { ok: true, payload: { aborted: false } };
      if (method === "session_group.get") {
        return {
          ok: true,
          payload: {
          activeKey: root.sessionKey,
          members: [
            { key: root.sessionKey, sessionId: root.sessionId, childKeys: [child.sessionKey] },
            {
              key: child.sessionKey,
              sessionId: child.sessionId,
              parentKey: root.sessionKey,
              parentRelation: "spawnedBy",
              childKeys: [],
            },
          ],
          },
        };
      }
      if (method === "trash.move") return { ok: true, payload: { moved: true, items: [child, root] } };
      if (method === "sessions.repoint") return { ok: true, payload: { linksVerified: true } };
      if (method === "trash.restore") {
        return {
          ok: true,
          payload: { restored: true, sessionKeys: [root.sessionKey, child.sessionKey] },
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    await expect(restoreChatFromTrash(gatewayWith(request), root)).resolves.toBe(2);
    expect(request.mock.calls.filter(([method]) => method === "sessions.repoint" || method === "trash.restore")).toEqual([
      ["sessions.repoint", {
        key: root.sessionKey,
        sessionId: root.sessionId,
        create: true,
        restoreDeletedArchive: true,
      }],
      ["sessions.repoint", {
        key: child.sessionKey,
        sessionId: child.sessionId,
        create: true,
        restoreDeletedArchive: true,
        spawnedBy: root.sessionKey,
      }],
      ["trash.restore", { type: "chat", key: root.sessionKey }],
    ]);
  });

  it("prepares a legacy trashed chat for viewing without restoring it", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, payload: { created: true } });

    await prepareTrashedChatForView(gatewayWith(request), {
      sessionKey: "agent:main:aa:legacy",
      sessionId: "legacy-session",
    });

    expect(request).toHaveBeenCalledWith("sessions.repoint", {
      key: "agent:main:aa:legacy",
      sessionId: "legacy-session",
      create: true,
      restoreDeletedArchive: true,
    });
  });

  it("purges the runtime session before removing the trash row", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({ ok: true, payload: { activeKey: "agent:main:aa:chat-3", members: [] } })
      .mockResolvedValueOnce({ ok: true, payload: { moved: true, items: [trashedChat({ sessionKey: "agent:main:aa:chat-3", sessionId: "session-3" })] } })
      .mockResolvedValueOnce({ ok: true, payload: { deleted: true, purged: [], storeVerified: true, purgeVerified: true, linksVerified: true, purgeOutcome: "deleted" } })
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({ ok: true, payload: { activeKey: "agent:main:aa:chat-3", members: [] } })
      .mockResolvedValueOnce({ ok: true, payload: { moved: true, items: [trashedChat({ sessionKey: "agent:main:aa:chat-3", sessionId: "session-3" })] } })
      .mockResolvedValueOnce({ ok: true, payload: { purged: true, sessionKeys: ["agent:main:aa:chat-3"] } });

    await permanentlyDeleteChat(gatewayWith(request), trashedChat({
      sessionKey: "agent:main:aa:chat-3",
      sessionId: "session-3",
    }));

    expect(request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:aa:chat-3" }],
      ["session_group.get", { key: "agent:main:aa:chat-3" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:chat-3",
        items: [expect.objectContaining({ key: "agent:main:aa:chat-3", sessionId: "session-3" })],
      }],
      ["sessions.delete", {
        key: "agent:main:aa:chat-3",
        purgeTranscript: true,
        sessionId: "session-3",
        trashEntityType: "chat",
      }],
      ["chat.abort", { sessionKey: "agent:main:aa:chat-3" }],
      ["session_group.get", { key: "agent:main:aa:chat-3" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:chat-3",
        items: [expect.objectContaining({ key: "agent:main:aa:chat-3" })],
      }],
      ["trash.purge", {
        type: "chat",
        key: "agent:main:aa:chat-3",
        verifiedSessionKeys: ["agent:main:aa:chat-3"],
      }],
    ]);
  });

  it("force-deletes from the immutable Trash subtree without aborting a current chat", async () => {
    const chat = trashedChat({
      sessionKey: "agent:main:aa:broken-trash",
      sessionId: "session-old",
    });
    const request = vi.fn(async (method: string) => {
      if (method === "trash.subtree") {
        return { ok: true, payload: { items: [chat] } };
      }
      if (method === "session_group.get") {
        return {
          ok: true,
          payload: {
            activeKey: chat.sessionKey,
            members: [{
              key: chat.sessionKey,
              sessionId: "session-new",
              childKeys: ["agent:worker:subagent:current-child"],
            }],
          },
        };
      }
      if (method === "sessions.delete") {
        return {
          ok: true,
          payload: {
            deleted: false,
            storeVerified: true,
            purgeVerified: true,
            linksVerified: true,
            purgeOutcome: "deleted",
            preservedCurrentGeneration: true,
          },
        };
      }
      if (method === "trash.purge") {
        return { ok: true, payload: { purged: true, sessionKeys: [chat.sessionKey] } };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    await permanentlyDeleteChat(gatewayWith(request), chat, { forceTrashGeneration: true });

    expect(request.mock.calls).toEqual([
      ["trash.subtree", { type: "chat", key: chat.sessionKey }],
      ["session_group.get", { key: chat.sessionKey, includeTrashed: true }],
      ["sessions.delete", {
        key: chat.sessionKey,
        purgeTranscript: true,
        sessionId: chat.sessionId,
        trashEntityType: "chat",
        forceTrashGeneration: true,
      }],
      ["trash.subtree", { type: "chat", key: chat.sessionKey }],
      ["trash.purge", {
        type: "chat",
        key: chat.sessionKey,
        verifiedSessionKeys: [chat.sessionKey],
        forceTrashGeneration: true,
      }],
    ]);
    expect(request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
  });

  it("force-deletes live children omitted from a matching broken Trash tree", async () => {
    const root = trashedChat({
      sessionKey: "agent:main:aa:broken-root",
      sessionId: "session-root",
    });
    const child = trashedChat({
      sessionKey: "agent:claude:acp:hidden-child",
      sessionId: "session-child",
      parentKey: root.sessionKey,
      parentRelation: "spawnedBy",
      title: "Hidden child",
    });
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "trash.subtree") {
        if (params.key === child.sessionKey) {
          return { ok: true, payload: { items: [] } };
        }
        return { ok: true, payload: { items: [root] } };
      }
      if (method === "session_group.get") {
        if (params.key === root.sessionKey) {
          return {
            ok: true,
            payload: {
              activeKey: root.sessionKey,
              members: [
                {
                  key: root.sessionKey,
                  sessionId: root.sessionId,
                  childKeys: [child.sessionKey],
                },
                {
                  key: child.sessionKey,
                  sessionId: child.sessionId,
                  parentKey: root.sessionKey,
                  parentRelation: "spawnedBy",
                  childKeys: [],
                },
              ],
            },
          };
        }
        return {
          ok: true,
          payload: {
            activeKey: child.sessionKey,
            members: [{
              key: child.sessionKey,
              sessionId: child.sessionId,
              childKeys: [],
            }],
          },
        };
      }
      if (method === "chat.abort") return { ok: true, payload: { aborted: false } };
      if (method === "trash.move") return { ok: true, payload: { moved: true, items: [child] } };
      if (method === "sessions.delete") {
        return {
          ok: true,
          payload: {
            storeVerified: true,
            purgeVerified: true,
            linksVerified: true,
            purgeOutcome: "deleted",
          },
        };
      }
      if (method === "trash.purge") {
        return {
          ok: true,
          payload: {
            purged: true,
            sessionKeys: [params.key as string],
          },
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    await expect(permanentlyDeleteChat(
      gatewayWith(request),
      root,
      { forceTrashGeneration: true },
    )).resolves.toBe(2);

    expect(request.mock.calls
      .filter(([method]) => method === "sessions.delete")
      .map(([, params]) => (params as { key: string }).key)).toEqual([
      child.sessionKey,
      root.sessionKey,
    ]);
  });

  it("leaves an absent linked child for runtime force verification", async () => {
    const root = trashedChat({
      sessionKey: "agent:main:aa:broken-root",
      sessionId: "session-root",
    });
    const absentChildKey = "agent:claude:acp:absent-child";
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === "trash.subtree") {
        return params.key === absentChildKey
          ? { ok: true, payload: { items: [] } }
          : { ok: true, payload: { items: [root] } };
      }
      if (method === "session_group.get") {
        return {
          ok: true,
          payload: {
            activeKey: root.sessionKey,
            members: [
              {
                key: root.sessionKey,
                sessionId: root.sessionId,
                childKeys: [absentChildKey],
              },
              {
                key: absentChildKey,
                parentKey: root.sessionKey,
                parentRelation: "spawnedBy",
                childKeys: [],
              },
            ],
          },
        };
      }
      if (method === "sessions.delete") {
        return {
          ok: true,
          payload: {
            storeVerified: true,
            purgeVerified: true,
            linksVerified: true,
            purgeOutcome: "already_absent",
          },
        };
      }
      if (method === "trash.purge") {
        return {
          ok: true,
          payload: { purged: true, sessionKeys: [root.sessionKey] },
        };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    await expect(permanentlyDeleteChat(
      gatewayWith(request),
      root,
      { forceTrashGeneration: true },
    )).resolves.toBe(1);

    expect(request.mock.calls.filter(([method]) => method === "sessions.delete")).toEqual([
      ["sessions.delete", {
        key: root.sessionKey,
        purgeTranscript: true,
        sessionId: root.sessionId,
        trashEntityType: "chat",
        forceTrashGeneration: true,
      }],
    ]);
  });

  it("permanently deletes linked children deepest-first before clearing Trash", async () => {
    const root = trashedChat({ sessionKey: "agent:main:aa:root", sessionId: "session-root" });
    const child = trashedChat({
      sessionKey: "agent:worker:subagent:child",
      sessionId: "session-child",
      parentKey: root.sessionKey,
      parentRelation: "spawnedBy",
      title: "Child",
    });
    const request = vi.fn(async (method: string) => {
      if (method === "chat.abort") return { ok: true, payload: { aborted: false } };
      if (method === "session_group.get") {
        return {
          ok: true,
          payload: {
          activeKey: root.sessionKey,
          members: [
            { key: root.sessionKey, sessionId: root.sessionId, childKeys: [child.sessionKey] },
            {
              key: child.sessionKey,
              sessionId: child.sessionId,
              parentKey: root.sessionKey,
              parentRelation: "spawnedBy",
              childKeys: [],
            },
          ],
          },
        };
      }
      if (method === "trash.move") return { ok: true, payload: { moved: true, items: [root, child] } };
      if (method === "sessions.delete") {
        return { ok: true, payload: { storeVerified: true, purgeVerified: true, linksVerified: true, purgeOutcome: "deleted" } };
      }
      if (method === "trash.purge") {
        return { ok: true, payload: { purged: true, sessionKeys: [root.sessionKey, child.sessionKey] } };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    await permanentlyDeleteChat(gatewayWith(request), root);

    expect(request.mock.calls.filter(([method]) => method === "sessions.delete" || method === "trash.purge")).toEqual([
      ["sessions.delete", {
        key: child.sessionKey,
        purgeTranscript: true,
        sessionId: child.sessionId,
        trashEntityType: "chat",
        parentKey: root.sessionKey,
      }],
      ["sessions.delete", {
        key: root.sessionKey,
        purgeTranscript: true,
        sessionId: root.sessionId,
        trashEntityType: "chat",
      }],
      ["trash.purge", {
        type: "chat",
        key: root.sessionKey,
        verifiedSessionKeys: [child.sessionKey, root.sessionKey],
      }],
    ]);
  });

  it("keeps the trash row when runtime purging fails", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({ ok: true, payload: { activeKey: "agent:main:aa:chat-4", members: [] } })
      .mockResolvedValueOnce({ ok: true, payload: { moved: true, items: [trashedChat({ sessionKey: "agent:main:aa:chat-4", sessionId: "session-4" })] } })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "UNAVAILABLE", message: "Transcript could not be removed" },
      });

    await expect(permanentlyDeleteChat(gatewayWith(request), trashedChat({
      sessionKey: "agent:main:aa:chat-4",
      sessionId: "session-4",
    }))).rejects.toThrow("Transcript could not be removed");
    expect(request).toHaveBeenCalledTimes(4);
  });
});

describe("chat trash paging", () => {
  it("includes passthrough chats in Trash queries", async () => {
    const passthrough = {
      ...trashedChat({ sessionKey: "agent:passthrough:fold:deleted" }),
      agentId: "passthrough",
    };
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { count: 1 } })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          items: [passthrough],
          total: 1,
          projectCounts: [{ projectId: "default", count: 1 }],
        },
      });
    const gateway = gatewayWith(request);

    await expect(getChatTrashCount(gateway)).resolves.toBe(1);
    await expect(listTrashedChats(gateway)).resolves.toMatchObject({ sessions: [passthrough] });

    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      expect.not.objectContaining({ excludeAgentIds: expect.anything() }),
      expect.not.objectContaining({ excludeAgentIds: expect.anything() }),
    ]);
  });

  it("counts one project when asked and the whole instance otherwise", async () => {
    const request = vi.fn(async (_method: string, _params: unknown) => ({ ok: true, payload: { count: 5 } }));
    const gateway = gatewayWith(request);

    await expect(getChatTrashCount(gateway, { projectId: "project-a" })).resolves.toBe(5);
    await expect(getChatTrashCount(gateway, {})).resolves.toBe(5);
    await expect(getChatTrashCount(gateway)).resolves.toBe(5);

    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      expect.objectContaining({ type: "chat", projectId: "project-a" }),
      expect.not.objectContaining({ projectId: expect.anything() }),
      expect.not.objectContaining({ projectId: expect.anything() }),
    ]);
  });

  it("requests a bounded page with limit and skip", async () => {
    const chat = trashedChat({ sessionKey: "agent:main:aa:paged" });
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: {
        items: [chat],
        total: 7,
        projectCounts: [{ projectId: "project-a", count: 7 }],
      },
    });

    await expect(listTrashedChats(gatewayWith(request), {
      projectId: "project-a",
      limit: 30,
      skip: 60,
    })).resolves.toEqual({
      sessions: [chat],
      total: 7,
      projectCounts: [{ projectId: "project-a", count: 7 }],
    });
    expect(request).toHaveBeenCalledWith("trash.list", expect.objectContaining({
      type: "chat",
      projectId: "project-a",
      limit: 30,
      skip: 60,
    }));
    expect(request.mock.calls[0]?.[1]).not.toHaveProperty("offset");
  });

  it("enumerates a complete filtered group across pages", async () => {
    const chats = [
      trashedChat({ sessionKey: "agent:main:aa:page-1" }),
      trashedChat({ sessionKey: "agent:main:aa:page-2" }),
      trashedChat({ sessionKey: "agent:main:aa:page-3" }),
    ];
    const request = vi.fn(async (
      _method: string,
      params: { skip: number; projectId?: string },
    ) => ({
      ok: true,
      payload: {
        items: params.skip === 0 ? chats.slice(0, 2) : chats.slice(2),
        total: chats.length,
        projectCounts: [{ projectId: "project-a", count: chats.length }],
      },
    }));

    await expect(listAllTrashedChats(gatewayWith(request), {
      projectId: "project-a",
      pageSize: 2,
    })).resolves.toEqual({
      sessions: chats,
      total: chats.length,
      projectCounts: [{ projectId: "project-a", count: chats.length }],
    });
    expect(request.mock.calls.map(([, params]) => params.skip)).toEqual([0, 2]);
    expect(request.mock.calls.every(([, params]) => params.projectId === "project-a")).toBe(true);
  });

  it("restarts complete enumeration when a page snapshot changes", async () => {
    const chats = [
      trashedChat({ sessionKey: "agent:main:aa:retry-1" }),
      trashedChat({ sessionKey: "agent:main:aa:retry-2" }),
      trashedChat({ sessionKey: "agent:main:aa:retry-3" }),
      trashedChat({ sessionKey: "agent:main:aa:retry-4" }),
    ];
    const pages = [
      { items: chats.slice(0, 2), total: 3 },
      { items: chats.slice(2), total: 4 },
      { items: chats.slice(0, 2), total: 4 },
      { items: chats.slice(2), total: 4 },
    ];
    const request = vi.fn(async (_method: string, _params: { skip: number }) => ({
      ok: true,
      payload: {
        ...pages.shift(),
        projectCounts: [{ projectId: "project-a", count: 4 }],
      },
    }));

    await expect(listAllTrashedChats(gatewayWith(request), {
      projectId: "project-a",
      pageSize: 2,
    })).resolves.toMatchObject({ sessions: chats, total: 4 });
    expect(request.mock.calls.map(([, params]) => params.skip)).toEqual([0, 2, 0, 2]);
  });

  it("stops and retries when paging makes no key progress", async () => {
    const chats = [
      trashedChat({ sessionKey: "agent:main:aa:duplicate-1" }),
      trashedChat({ sessionKey: "agent:main:aa:duplicate-2" }),
    ];
    const request = vi.fn(async () => ({
      ok: true,
      payload: {
        items: chats,
        total: 3,
        projectCounts: [{ projectId: "project-a", count: 3 }],
      },
    }));

    await expect(listAllTrashedChats(gatewayWith(request), {
      projectId: "project-a",
      pageSize: 2,
    })).rejects.toThrow("Trash changed while the complete list was loading");
    expect(request).toHaveBeenCalledTimes(6);
  });
});

/**
 * Trash lists what has already been deleted, and a row nobody can see is a row
 * nobody can restore or purge. It borrows the sidebar's STRUCTURAL hides -- a
 * subagent, a flowdown run and a cron run are not chats anywhere -- but not the
 * passthrough hide, which is about noise in a list of live chats. A passthrough
 * row that reached Trash got there by a deliberate act, so it stays reachable.
 */
describe("chat trash visibility filters", () => {
  it("keeps the structural hides, never hides passthrough, and carries the allow-list", async () => {
    const request = vi.fn(async () => ({ ok: true, payload: { count: 0 } }));

    await getChatTrashCount(gatewayWith(request));

    // The whole call, so the absence of an agent filter is pinned too: Trash
    // has never narrowed by agent and does not start now.
    expect(request.mock.calls).toEqual([
      [
        "trash.count",
        {
          type: "chat",
          // The structural hides only. NOT "agent:passthrough:", which the
          // sidebar carries and Trash deliberately drops.
          excludeSessionKeyContains: [":subagent:", ":flowdown:", ":cron:"],
          allowSessionKeyContains: [":subagent:a2a-", ":subagent:job-", "agent:passthrough:aa:"],
        },
      ],
    ]);
  });
});
