import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexSetLineage } from "../../chat-catalog/session-index.js";
import { importChats } from "../../chat-catalog/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { patchUiPrefs } from "../../ui-prefs/store.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { sidebarHandlers } from "./sidebar.js";

let result: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  result = undefined;
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

async function call(params: Record<string, unknown>) {
  await sidebarHandlers["sidebar.chats.list"]({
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
        folder: null,
        limit: 40,
        includeFolderStats: true,
        prefetchFolders: [{ projectId: DEFAULT_PROJECT_ID, folderId: "work" }],
      }),
    ).toMatchObject({
      ok: true,
      payload: {
        sessions: [{ sessionKey: "agent:main:aa:chat", projectId: DEFAULT_PROJECT_ID }],
        nextCursor: null,
        folderStats: [],
        folderPages: [
          {
            projectId: DEFAULT_PROJECT_ID,
            folderId: "work",
            sessions: [],
            nextCursor: null,
          },
        ],
      },
    });
    expect(
      await call({
        projectId: DEFAULT_PROJECT_ID,
        folder: { projectId: DEFAULT_PROJECT_ID, folderId: "work" },
      }),
    ).toMatchObject({
      ok: true,
      payload: { sessions: [], nextCursor: null },
    });
    expect(
      await call({
        projectId: DEFAULT_PROJECT_ID,
        folder: { projectId: "other-project", folderId: "work" },
        allProjects: true,
        allProjectFolders: true,
      }),
    ).toMatchObject({
      ok: true,
      payload: { sessions: [], nextCursor: null },
    });
  });

  it("rejects an omitted or raw folder scope", async () => {
    expect(await call({ projectId: DEFAULT_PROJECT_ID })).toMatchObject({
      ok: false,
      error: {
        message: "sidebar.chats.list requires projectId, folder, and valid paging filters",
      },
    });
    expect(
      await call({
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        folderId: null,
      }),
    ).toMatchObject({ ok: false });
    expect(
      await call({
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        prefetchFolderIds: ["work"],
      }),
    ).toMatchObject({ ok: false });
  });

  it("rejects malformed structured folder references", async () => {
    for (const params of [
      { projectId: DEFAULT_PROJECT_ID, folder: "work" },
      { projectId: DEFAULT_PROJECT_ID, folder: { projectId: "", folderId: "work" } },
      { projectId: DEFAULT_PROJECT_ID, folder: { projectId: DEFAULT_PROJECT_ID, folderId: "" } },
      { projectId: DEFAULT_PROJECT_ID, folder: null, prefetchFolders: ["work"] },
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        prefetchFolders: [{ projectId: DEFAULT_PROJECT_ID, folderId: "" }],
      },
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: { projectId: "other-project", folderId: "work" },
        allProjects: true,
      },
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        prefetchFolders: [{ projectId: "other-project", folderId: "work" }],
      },
    ]) {
      expect(await call(params)).toMatchObject({ ok: false });
    }
  });

  it("rejects malformed optional filter axes instead of broadening them", async () => {
    for (const params of [
      { agentId: 7 },
      { agentId: " " },
      { unreadOnly: "true" },
      { allProjects: 1 },
      { allProjectFolders: "true" },
      { includeFolderStats: null },
      { includePinned: "true" },
      { includePinned: 1 },
      { includePinned: null },
      { excludeAgentIds: [""] },
      { excludeSessionKeyContains: [7] },
      { allowSessionKeyContains: null },
    ]) {
      expect(
        await call({
          projectId: DEFAULT_PROJECT_ID,
          folder: null,
          ...params,
        }),
      ).toMatchObject({
        ok: false,
        error: {
          message: "sidebar.chats.list requires projectId, folder, and valid paging filters",
        },
      });
    }
  });

  it("includes pinned chats only when includePinned is explicitly true", async () => {
    importChats([
      {
        sessionKey: "agent:main:aa:pinned",
        sessionId: "pinned-id",
        agentId: "main",
        title: "Pinned",
        isPinned: true,
        messageCount: 2,
        lastTextAt: "2026-07-29T13:00:00.000Z",
        createdAt: "2026-07-29T13:00:00.000Z",
        updatedAt: "2026-07-29T13:00:00.000Z",
      },
      {
        sessionKey: "agent:main:aa:regular",
        sessionId: "regular-id",
        agentId: "main",
        title: "Regular",
        isPinned: false,
        messageCount: 2,
        lastTextAt: "2026-07-29T12:00:00.000Z",
        createdAt: "2026-07-29T12:00:00.000Z",
        updatedAt: "2026-07-29T12:00:00.000Z",
      },
    ]);

    expect(
      await call({
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
      }),
    ).toMatchObject({
      ok: true,
      payload: {
        sessions: [{ sessionKey: "agent:main:aa:regular", isPinned: false }],
      },
    });

    expect(
      await call({
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        includePinned: true,
      }),
    ).toMatchObject({
      ok: true,
      payload: {
        sessions: [
          { sessionKey: "agent:main:aa:pinned", isPinned: true },
          { sessionKey: "agent:main:aa:regular", isPinned: false },
        ],
      },
    });
  });
});

describe("the number of agents on the list's rows", () => {
  it("is sent on the page and on a folder's page, and is null for a chat with one agent", async () => {
    const at = new Date().toISOString();
    const add = (sessionKey: string) =>
      importChats([
        {
          sessionKey,
          sessionId: `${sessionKey}-id`,
          agentId: sessionKey.split(":")[1],
          messageCount: 2,
          lastTextAt: at,
          createdAt: at,
          updatedAt: at,
        },
      ]);
    const [alone, lead, filed] = ["alone", "lead", "filed"].map((name) => `agent:main:aa:${name}`);
    [alone, lead, filed].forEach(add);
    for (const leadKey of [lead, filed]) {
      const helper = `agent:coder:subagent:${leadKey.split(":").at(-1)}`;
      add(helper);
      sessionIndexSetLineage(helper, { leadKey, rootKey: leadKey, depth: 1 });
    }
    patchUiPrefs({
      [`chatFolders:${DEFAULT_PROJECT_ID}`]: { folders: [{ id: "work", name: "Work" }], assign: { [filed]: "work" } },
    });
    const { payload } = await call({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      kinds: ["chat"],
      prefetchFolders: [{ projectId: DEFAULT_PROJECT_ID, folderId: "work" }],
    });
    const page = payload as { sessions: object[]; folderPages: Array<{ sessions: object[] }> };
    expect(page.sessions).toHaveLength(2);
    expect(page.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sessionKey: alone, agentCount: null }),
        expect.objectContaining({ sessionKey: lead, agentCount: 2 }),
      ]),
    );
    expect(page.folderPages[0].sessions).toEqual([expect.objectContaining({ sessionKey: filed, agentCount: 2 })]);
  });
});
