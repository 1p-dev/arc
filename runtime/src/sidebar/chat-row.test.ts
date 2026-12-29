import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { ensureSessionLastReplyColumns } from "../player-one-db/session-last-reply-schema.js";
import { ensureSessionPictureColumns } from "../player-one-db/session-picture-schema.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import { sidebarChatRowHandlers } from "./chat-row-rpc.js";
import { readSidebarChat } from "./chat-row.js";
import { listSidebarChats } from "./store.js";

const harness = vi.hoisted(() => ({ loaded: [] as string[][] }));

vi.mock("../gateway/chat-harness.js", () => ({
  loadHarnessChatEntries: (keys: string[]) => {
    harness.loaded.push(keys);
    return {};
  },
  withChatHarness: (row: object) => ({ ...row, harness: "codex" }),
}));

const AT = "2026-11-01T12:00:00.000Z";

function chat(name: string, options: { writers?: string[]; pinned?: boolean; messages?: number } = {}): string {
  const sessionKey = `agent:main:aa:${name}`;
  importChats([
    {
      sessionKey,
      sessionId: `${name}-id`,
      agentId: "main",
      title: name,
      isPinned: options.pinned,
      unreadAgentCount: 2,
      messageCount: options.messages ?? 2,
      lastTextAt: AT,
      createdAt: AT,
      updatedAt: AT,
    },
  ]);
  for (const writer of options.writers ?? ["alice"]) {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, 'main')`,
      )
      .run(writer, sessionKey, AT, DEFAULT_PROJECT_ID);
  }
  return sessionKey;
}

function setColumn(sessionKey: string, assignment: string): string {
  getPlayerOneDb().prepare(`UPDATE session_index SET ${assignment} WHERE sessionKey = ?`).run(sessionKey);
  return sessionKey;
}

function moveToTrash(sessionKey: string, sessionId: string): string {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
       VALUES (?, ?, ?, ?, 1, ?)`,
    )
    .run(CHAT_TRASH_TYPE, sessionKey, DEFAULT_PROJECT_ID, AT, JSON.stringify({ currentSessionId: sessionId }));
  return sessionKey;
}

beforeEach(() => {
  harness.loaded = [];
  setPlayerOneDbPathForTests(":memory:");
  setProcessPlayerOneAuthServiceForTest(undefined);
  ensureSessionLastReplyColumns(getPlayerOneDb());
  ensureSessionPictureColumns(getPlayerOneDb());
});

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("readSidebarChat", () => {
  it("gives the row the list gives, with the last reply and the picture", () => {
    const sessionKey = setColumn(
      chat("one", { pinned: true }),
      `lastReply = 'Done.', lastReplyAt = '${AT}', avatarKind = 'icon', avatarValue = 'lucide:zap'`,
    );
    for (const participatedByOperatorId of [undefined, "alice"]) {
      const [listed] = listSidebarChats({
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        includePinned: true,
        participatedByOperatorId,
      }).sessions;
      expect(readSidebarChat({ sessionKey, participatedByOperatorId })).toEqual({
        ...listed,
        lastReply: "Done.",
        lastReplyAt: AT,
        avatarKind: "icon",
        avatarValue: "lucide:zap",
      });
    }
  });

  it("says so when a chat has no reply and no picture, so a held row drops what it showed", () => {
    expect(readSidebarChat({ sessionKey: chat("quiet") })).toMatchObject({
      lastReply: null,
      lastReplyAt: null,
      avatarKind: "initials",
      avatarValue: null,
    });
  });

  it("gives nothing for a chat the list leaves out", () => {
    const hidden = [
      setColumn(chat("archived"), "isArchived = 1"),
      setColumn(chat("deleted"), `deletedAt = '${AT}'`),
      chat("empty", { messages: 0 }),
      moveToTrash(chat("trashed"), "trashed-id"),
      "agent:main:aa:never-was",
    ];
    for (const sessionKey of hidden) {
      expect(readSidebarChat({ sessionKey }), sessionKey).toBeNull();
      expect(readSidebarChat({ sessionKey, participatedByOperatorId: "alice" }), sessionKey).toBeNull();
    }
  });

  it("keeps a person's My chats to the chats they wrote in", () => {
    const bobs = chat("bobs", { writers: ["bob"] });
    expect(readSidebarChat({ sessionKey: bobs, participatedByOperatorId: "alice" })).toBeNull();
    expect(readSidebarChat({ sessionKey: bobs, participatedByOperatorId: "bob" })).toMatchObject({
      sessionKey: bobs,
      lastOperatorAt: AT,
    });
  });
});

describe("sidebar.chats.get", () => {
  const alice: PlayerOneAuthUser = { id: "alice", username: "alice", role: "admin", createdAt: AT, isSeedUser: true };
  const person = { connect: { device: { id: "dev-alice" } } } as unknown as GatewayClient;
  const software = { internal: { platformCaller: { actor: "product:probe" } } } as unknown as GatewayClient;
  const apiKey = { internal: { apiKeyCaller: { keyId: "ak_test" } } } as unknown as GatewayClient;

  beforeEach(() => {
    setProcessPlayerOneAuthServiceForTest({
      getUser: (id: string) => (id === "alice" ? alice : null),
      getUserByDeviceId: (id: string) => (id === "dev-alice" ? alice : null),
      listUsers: () => [alice],
    } as unknown as PlayerOneAuthService);
  });

  async function call(client: GatewayClient, params: Record<string, unknown>) {
    const answers: Array<{ ok: boolean; payload?: unknown }> = [];
    await sidebarChatRowHandlers["sidebar.chats.get"]({
      params,
      client,
      respond: (ok: boolean, payload?: unknown) => {
        answers.push({ ok, payload });
      },
    } as never);
    return answers[0];
  }

  it("answers a person with the row and its harness, and withholds the harness where the list does", async () => {
    const sessionKey = chat("mine");
    expect(await call(person, { sessionKey, participated: true })).toMatchObject({
      ok: true,
      payload: { session: { sessionKey, harness: "codex", lastOperatorAt: AT } },
    });
    const withheld = await call(apiKey, { sessionKey });
    expect(withheld).toMatchObject({ ok: true, payload: { session: { sessionKey } } });
    expect(withheld).not.toHaveProperty("payload.session.harness");
    expect(harness.loaded).toEqual([[sessionKey]]);
  });

  it("answers null for a chat outside My chats, and for a software caller's My chats", async () => {
    const bobs = chat("bobs", { writers: ["bob"] });
    expect(await call(person, { sessionKey: bobs, participated: true })).toEqual({
      ok: true,
      payload: { session: null },
    });
    expect(await call(software, { sessionKey: chat("mine"), participated: true })).toEqual({
      ok: true,
      payload: { session: null },
    });
    expect(harness.loaded).toEqual([]);
  });

  it("refuses a key or a flag it cannot read", async () => {
    const sessionKey = chat("mine");
    for (const params of [{}, { sessionKey: "" }, { sessionKey: "agent:main:" }, { sessionKey: 7 }]) {
      expect(await call(person, params), JSON.stringify(params)).toMatchObject({ ok: false });
    }
    expect(await call(person, { sessionKey, participated: "true" })).toMatchObject({ ok: false });
  });
});
