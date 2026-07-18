import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import {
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

  it("purges the gateway session before removing the trash row", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, payload: { aborted: false } })
      .mockResolvedValueOnce({ ok: true, payload: { activeKey: "agent:main:aa:chat-3", members: [] } })
      .mockResolvedValueOnce({ ok: true, payload: { moved: true, items: [trashedChat({ sessionKey: "agent:main:aa:chat-3", sessionId: "session-3" })] } })
      .mockResolvedValueOnce({ ok: true, payload: { deleted: true, purged: [], storeVerified: true, purgeVerified: true, linksVerified: true } })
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
        return { ok: true, payload: { storeVerified: true, purgeVerified: true, linksVerified: true } };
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
        parentKey: root.sessionKey,
      }],
      ["sessions.delete", {
        key: root.sessionKey,
        purgeTranscript: true,
        sessionId: root.sessionId,
      }],
      ["trash.purge", {
        type: "chat",
        key: root.sessionKey,
        verifiedSessionKeys: [child.sessionKey, root.sessionKey],
      }],
    ]);
  });

  it("keeps the trash row when gateway purging fails", async () => {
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
