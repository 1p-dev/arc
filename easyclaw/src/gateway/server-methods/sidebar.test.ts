import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { importChats } from "../../chat-catalog/store.js";
import { closeEasyDb, setEasyDbPathForTests } from "../../easy-db/database.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { sidebarHandlers } from "./sidebar.js";

let result:
  | { ok: boolean; payload?: unknown; error?: { message?: string } }
  | undefined;

beforeEach(() => {
  setEasyDbPathForTests(":memory:");
  result = undefined;
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
});

async function call(params: Record<string, unknown>) {
  await sidebarHandlers["sidebar.chats.list"]!({
    params,
    respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
      result = { ok, payload, error };
    },
  } as never);
  return result!;
}

describe("sidebar gateway handlers", () => {
  it("registers and returns a bounded native chat page", async () => {
    importChats([
      {
        sessionKey: "agent:main:aa:chat",
        sessionId: "chat-id",
        agentId: "main",
        title: "Chat",
        messageCount: 2,
        lastTextAt: "2026-07-29T12:00:00.000Z",
        createdAt: "2026-07-29T12:00:00.000Z",
        updatedAt: "2026-07-29T12:00:00.000Z",
      },
    ]);

    expect(listGatewayMethods()).toContain("sidebar.chats.list");
    expect(
      await call({
        projectId: DEFAULT_PROJECT_ID,
        folderId: null,
        limit: 40,
        includeFolderStats: true,
      }),
    ).toMatchObject({
      ok: true,
      payload: {
        sessions: [{ sessionKey: "agent:main:aa:chat" }],
        nextCursor: null,
        folderStats: {},
      },
    });
  });

  it("rejects an ambiguous folder scope", async () => {
    expect(await call({ projectId: DEFAULT_PROJECT_ID })).toMatchObject({
      ok: false,
      error: {
        message: "sidebar.chats.list requires projectId, folderId, and valid paging filters",
      },
    });
  });
});
