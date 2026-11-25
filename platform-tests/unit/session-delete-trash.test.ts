import { beforeEach, describe, expect, it, vi } from "vitest";

const gateway = vi.hoisted(() => ({ request: vi.fn() }));
const catalogue = vi.hoisted(() => ({ getTrashItem: vi.fn() }));

vi.mock("../../runtime/src/gateway/loopback/client.js", async (importOriginal) => ({
  // importOriginal plus one override: the recovery tools reach the runtime
  // through the loopback client, and there is no runtime in a unit test.
  ...(await importOriginal<Record<string, unknown>>()),
  withLoopbackGateway: async (run: (client: { request: typeof gateway.request }) => unknown) =>
    run({ request: gateway.request }),
}));

vi.mock("../../runtime/src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  SessionStore: {
    get: vi.fn(),
    list: vi.fn(() => []),
    mutate: vi.fn(),
  },
}));

vi.mock("../../runtime/src/agents/tools/sessions/trash-turn-gate.js", () => ({
  // The turn gate has its own suite (trash-turn-gate.test.ts); here every call is the operator's own.
  trashTurnRefusal: () => null,
}));

vi.mock("../../runtime/src/trash/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTrashItem: catalogue.getTrashItem,
}));

import {
  createSessionsDeleteTool,
  createSessionsRestoreFromArchiveTool,
  createSessionsRestoreFromTrashTool,
} from "../../runtime/src/agents/tools/sessions/session-recovery.js";


/** The operator's own chat on main, which the gate (mocked above) lets through. */
const INSIDE = { agentId: "main", sessionKey: "agent:main:main" };

describe("oc_sessions_delete Trash modes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    catalogue.getTrashItem.mockReturnValue(null);
  });

  it("defaults to the reversible Trash mode", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:trash-me",
          members: [{ key: "agent:main:aa:trash-me", sessionId: "session-trash", childKeys: [] }],
        };
      }
      if (method === "trash.move") return { moved: true, items: [] };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool(INSIDE).execute("trash", {
      key: "agent:main:aa:trash-me",
    });

    expect(result).toMatchObject({
      status: "ok",
      mode: "trash",
      trashed: true,
      permanentlyDeleted: false,
    });
    expect(gateway.request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:aa:trash-me" }],
      ["session_group.get", { key: "agent:main:aa:trash-me" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:trash-me",
        items: [expect.objectContaining({ key: "agent:main:aa:trash-me", sessionId: "session-trash" })],
      }],
    ]);
  });

  it("cleans an authoritatively absent chat only after the runtime deletion is verified", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:stale-absent",
          members: [{
            key: "agent:main:aa:stale-absent",
            sessionId: "session-stale-absent",
            childKeys: [],
          }],
        };
      }
      if (method === "trash.move") {
        return {
          moved: false,
          alreadyAbsent: true,
          alreadyAbsentKeys: ["agent:main:aa:stale-absent"],
          alreadyAbsentItems: [{
            key: "agent:main:aa:stale-absent",
            parentKey: null,
            parentRelation: null,
            sessionId: "session-stale-absent",
            agentId: "main",
            generationIds: ["session-stale-absent"],
          }],
        };
      }
      if (method === "sessions.delete") {
        return {
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
          purgeOutcome: "already_absent",
        };
      }
      if (method === "trash.cleanupAbsent") {
        return {
          cleaned: true,
          sessionKeys: ["agent:main:aa:stale-absent"],
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool(INSIDE).execute("trash", {
      key: "agent:main:aa:stale-absent",
    });

    expect(result).toMatchObject({
      status: "ok",
      mode: "trash",
      trashed: false,
      alreadyAbsent: true,
      storeDeleted: true,
      indexDeleted: true,
    });
    expect(gateway.request).toHaveBeenCalledWith("sessions.delete", {
      key: "agent:main:aa:stale-absent",
      purgeTranscript: true,
      sessionId: "session-stale-absent",
      internalDeleteKind: "stale_absent",
    });
    expect(gateway.request).toHaveBeenCalledWith("trash.cleanupAbsent", {
      type: "chat",
      key: "agent:main:aa:stale-absent",
      items: [expect.objectContaining({
        key: "agent:main:aa:stale-absent",
        sessionId: "session-stale-absent",
      })],
      verifiedSessionKeys: ["agent:main:aa:stale-absent"],
    });
  });

  it("removes an orphaned empty chat row with no session id, without a transcript delete", async () => {
    const key = "agent:main:aa:new-chat";
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") return { activeKey: key, members: [] };
      if (method === "session_index.get") return { session: { sessionId: "", agentId: "main", title: "New chat" } };
      if (method === "trash.move") {
        return {
          moved: false,
          alreadyAbsent: true,
          alreadyAbsentKeys: [key],
          alreadyAbsentItems: [{ key, parentKey: null, parentRelation: null, sessionId: "", agentId: "main", generationIds: [] }],
        };
      }
      if (method === "trash.cleanupAbsent") return { cleaned: true, sessionKeys: [key] };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool(INSIDE).execute("trash", { key });

    expect(result).toMatchObject({ status: "ok", mode: "trash", trashed: false, alreadyAbsent: true });
    expect(gateway.request).not.toHaveBeenCalledWith("sessions.delete", expect.anything());
    expect(gateway.request).toHaveBeenCalledWith("trash.cleanupAbsent", {
      type: "chat",
      key,
      items: [expect.objectContaining({ key, sessionId: "" })],
      verifiedSessionKeys: [key],
    });
  });

  it("requires an explicit permanent mode before purging files and indexes", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:purge-me",
          members: [{ key: "agent:main:aa:purge-me", sessionId: "session-purge", childKeys: [] }],
        };
      }
      if (method === "trash.move") {
        return {
          moved: true,
          items: [{
            key: "agent:main:aa:purge-me",
            parentKey: null,
            parentRelation: null,
            sessionId: "session-purge",
            generationIds: ["session-purge", "session-before-reset"],
          }],
        };
      }
      if (method === "sessions.delete") {
        return {
          key: "agent:main:aa:purge-me",
          deleted: true,
          purged: ["transcript"],
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
          purgeOutcome: "deleted",
        };
      }
      if (method === "trash.purge") {
        return { purged: true, sessionKeys: ["agent:main:aa:purge-me"] };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool(INSIDE).execute("purge", {
      key: "agent:main:aa:purge-me",
      mode: "permanent",
    });

    expect(result).toMatchObject({
      status: "ok",
      mode: "permanent",
      trashed: false,
      permanentlyDeleted: true,
    });
    expect(gateway.request.mock.calls).toEqual([
      ["chat.abort", { sessionKey: "agent:main:aa:purge-me" }],
      ["session_group.get", { key: "agent:main:aa:purge-me" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:purge-me",
        items: [expect.objectContaining({ key: "agent:main:aa:purge-me", sessionId: "session-purge" })],
      }],
      ["sessions.delete", {
        key: "agent:main:aa:purge-me",
        purgeTranscript: true,
        sessionId: "session-purge",
        trashEntityType: "chat",
      }],
      ["chat.abort", { sessionKey: "agent:main:aa:purge-me" }],
      ["session_group.get", { key: "agent:main:aa:purge-me" }],
      ["trash.move", {
        type: "chat",
        key: "agent:main:aa:purge-me",
        items: [expect.objectContaining({ key: "agent:main:aa:purge-me", sessionId: "session-purge" })],
      }],
      ["trash.purge", {
        type: "chat",
        key: "agent:main:aa:purge-me",
        verifiedSessionKeys: ["agent:main:aa:purge-me"],
      }],
    ]);
  });

  it("force-deletes a broken Trash generation without resolving or aborting the live tree", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "trash.subtree") {
        return {
          items: [{
            key: "agent:main:aa:broken-trash",
            parentKey: null,
            parentRelation: null,
            sessionId: "session-old",
            generationIds: ["session-old"],
          }],
        };
      }
      if (method === "sessions.delete") {
        return {
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
          purgeOutcome: "deleted",
          preservedCurrentGeneration: true,
        };
      }
      if (method === "trash.purge") {
        return { purged: true, sessionKeys: ["agent:main:aa:broken-trash"] };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool(INSIDE).execute("force-purge", {
      key: "agent:main:aa:broken-trash",
      mode: "force_permanent",
    });

    expect(result).toMatchObject({
      status: "ok",
      mode: "force_permanent",
      permanentlyDeleted: true,
      forced: true,
    });
    expect(gateway.request.mock.calls).toEqual([
      ["trash.subtree", { type: "chat", key: "agent:main:aa:broken-trash" }],
      ["sessions.delete", {
        key: "agent:main:aa:broken-trash",
        purgeTranscript: true,
        sessionId: "session-old",
        trashEntityType: "chat",
        forceTrashGeneration: true,
      }],
      ["trash.subtree", { type: "chat", key: "agent:main:aa:broken-trash" }],
      ["trash.purge", {
        type: "chat",
        key: "agent:main:aa:broken-trash",
        verifiedSessionKeys: ["agent:main:aa:broken-trash"],
        forceTrashGeneration: true,
      }],
    ]);
    expect(gateway.request).not.toHaveBeenCalledWith("chat.abort", expect.anything());
  });

  it("rejects unknown modes before making a gateway call", async () => {
    const result = await createSessionsDeleteTool(INSIDE).execute("invalid", {
      key: "agent:main:aa:keep-me",
      mode: "archive",
    });

    expect(result).toMatchObject({ status: "error", error: "invalid_argument" });
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("accepts authoritative absence as a verified permanent-delete outcome", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:already-gone",
          members: [{ key: "agent:main:aa:already-gone", sessionId: "session-gone", childKeys: [] }],
        };
      }
      if (method === "trash.move") {
        return {
          moved: true,
          items: [{
            key: "agent:main:aa:already-gone",
            parentKey: null,
            parentRelation: null,
            sessionId: "session-gone",
            generationIds: ["session-gone"],
          }],
        };
      }
      if (method === "sessions.delete") {
        return {
          storeVerified: true,
          purgeVerified: true,
          linksVerified: true,
          purgeOutcome: "already_absent",
        };
      }
      if (method === "trash.purge") {
        return { purged: true, sessionKeys: ["agent:main:aa:already-gone"] };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool(INSIDE).execute("purge", {
      key: "agent:main:aa:already-gone",
      mode: "permanent",
    });

    expect(result).toMatchObject({ status: "ok", permanentlyDeleted: true });
  });

  it("rejects an uncertain permanent-delete outcome", async () => {
    gateway.request.mockImplementation(async (method: string) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:uncertain",
          members: [{ key: "agent:main:aa:uncertain", sessionId: "session-uncertain", childKeys: [] }],
        };
      }
      if (method === "trash.move") {
        return {
          moved: true,
          items: [{
            key: "agent:main:aa:uncertain",
            parentKey: null,
            parentRelation: null,
            sessionId: "session-uncertain",
            generationIds: ["session-uncertain"],
          }],
        };
      }
      if (method === "sessions.delete") {
        return {
          storeVerified: false,
          purgeVerified: false,
          linksVerified: false,
          purgeOutcome: "unverified",
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsDeleteTool(INSIDE).execute("purge", {
      key: "agent:main:aa:uncertain",
      mode: "permanent",
    });

    expect(result).toMatchObject({
      status: "error",
      error: "gateway_error",
      message: expect.stringContaining("permanent_delete_unverified"),
    });
    expect(gateway.request).not.toHaveBeenCalledWith("trash.purge", expect.anything());
  });

  it("restores the complete proven parent-child Trash tree before clearing its markers", async () => {
    catalogue.getTrashItem.mockReturnValue({ entityType: "chat" });
    gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "chat.abort") return { aborted: false };
      if (method === "session_group.get") {
        return {
          activeKey: "agent:main:aa:parent",
          members: [
            {
              key: "agent:main:aa:parent",
              sessionId: "session-parent",
              childKeys: ["agent:worker:subagent:child"],
            },
            {
              key: "agent:worker:subagent:child",
              sessionId: "session-child",
              parentKey: "agent:main:aa:parent",
              parentRelation: "spawnedBy",
              childKeys: [],
            },
          ],
        };
      }
      if (method === "trash.move") {
        return {
          moved: true,
          items: [
            {
              key: "agent:main:aa:parent",
              parentKey: null,
              parentRelation: null,
              sessionId: "session-parent",
              generationIds: ["session-parent", "session-parent-old"],
            },
            {
              key: "agent:worker:subagent:child",
              parentKey: "agent:main:aa:parent",
              parentRelation: "spawnedBy",
              sessionId: "session-child",
              generationIds: ["session-child"],
            },
          ],
        };
      }
      if (method === "sessions.repoint") {
        return {
          sessionId: params.sessionId,
          linksVerified: params.key === "agent:worker:subagent:child",
        };
      }
      if (method === "trash.restore") {
        return {
          restored: true,
          sessionKeys: ["agent:main:aa:parent", "agent:worker:subagent:child"],
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    const result = await createSessionsRestoreFromTrashTool(INSIDE).execute("restore", {
      key: "agent:main:aa:parent",
    });

    expect(result).toMatchObject({ status: "ok", restored: true, restoredCount: 2 });
    const repoints = gateway.request.mock.calls.filter(([method]) => method === "sessions.repoint");
    expect(repoints).toEqual([
      ["sessions.repoint", expect.objectContaining({
        key: "agent:main:aa:parent",
        sessionId: "session-parent",
        restoreDeletedArchive: true,
      })],
      ["sessions.repoint", expect.objectContaining({
        key: "agent:worker:subagent:child",
        sessionId: "session-child",
        spawnedBy: "agent:main:aa:parent",
        restoreDeletedArchive: true,
      })],
    ]);
    expect(gateway.request.mock.calls.at(-1)).toEqual([
      "trash.restore",
      { type: "chat", key: "agent:main:aa:parent" },
    ]);
  });

  it("routes a trashed archive through the immutable subtree restore", async () => {
    catalogue.getTrashItem.mockReturnValue({ entityType: "chat" });

    const result = await createSessionsRestoreFromArchiveTool().execute("restore-archive", {
      key: "agent:main:aa:trashed-archive",
      archive: "unused.deleted.archive",
      sessionId: "session-trashed",
    });

    expect(result).toMatchObject({
      status: "error",
      error: "trash_restore_required",
      message: expect.stringContaining("oc_sessions_restore_from_trash"),
    });
    expect(gateway.request).not.toHaveBeenCalled();
  });
});
