import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexSetLineage } from "../../chat-catalog/session-index.js";
import { importChats } from "../../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { setSessionProjectId } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { CHAT_TRASH_TYPE } from "../../trash/types.js";
import { patchUiPrefs } from "../../ui-prefs/store.js";
import { setProcessPlayerOneAuthServiceForTest } from "../player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../player-one-auth-service.js";
import { sessionIndexHandlers } from "./session-index.js";
import { sidebarHandlers } from "./sidebar.js";
import type { GatewayClient } from "./types.js";

/**
 * `pinnedOnly` takes over the Pinned section from `session_index.list`, so both
 * are asked here, over the same chats, and must give the same ones in the same
 * order: a chat the operator pinned must not vanish with the change.
 */
const OTHER_PROJECT = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";
const AT = Date.UTC(2026, 10, 1, 12);

function chat(sessionKey: string, minutesAgo: number, options: { messages?: number; textAgo?: number } = {}): string {
  const at = (minutes: number) => new Date(AT - minutes * 60_000).toISOString();
  importChats([
    {
      sessionKey,
      sessionId: `${sessionKey}-id`,
      agentId: sessionKey.split(":")[1],
      isPinned: true,
      messageCount: options.messages ?? 2,
      lastTextAt: options.messages === 0 ? undefined : at(options.textAgo ?? minutesAgo),
      createdAt: at(1_000),
      updatedAt: at(minutesAgo),
    },
  ]);
  return sessionKey;
}

function setColumn(sessionKey: string, assignment: string): void {
  getPlayerOneDb().prepare(`UPDATE session_index SET ${assignment} WHERE sessionKey = ?`).run(sessionKey);
}

type Page = { sessions: Array<{ sessionKey: string; lastOperatorAt?: string | null }>; nextCursor?: unknown };

async function ask(
  handler: unknown,
  params: Record<string, unknown>,
  client?: GatewayClient,
): Promise<{ ok: boolean; payload: Page }> {
  let answer: { ok: boolean; payload: Page } | undefined;
  await (handler as (request: unknown) => Promise<void>)({
    params,
    client,
    respond: (ok: boolean, payload: Page) => {
      answer = { ok, payload };
    },
  });
  return answer!;
}

const pinnedOnly = (params: Record<string, unknown> = {}, client?: GatewayClient) =>
  ask(
    sidebarHandlers["sidebar.chats.list"],
    { projectId: DEFAULT_PROJECT_ID, folder: null, pinnedOnly: true, ...params },
    client,
  );

const today = (params: Record<string, unknown>) =>
  ask(sessionIndexHandlers["session_index.list"], {
    isPinned: true,
    isArchived: false,
    limit: 200,
    orderBy: "updatedAt",
    order: "desc",
    micro: true,
    includeTotal: false,
    ...params,
  });

const keys = ({ payload }: { payload: Page }) => payload.sessions.map((row) => row.sessionKey);

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  const now = new Date(AT).toISOString();
  getPlayerOneDb()
    .prepare("INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, 'Other', ?, ?)")
    .run(OTHER_PROJECT, now, now);
  chat("agent:main:aa:talked", 50);
  chat("agent:main:aa:renamed-lately", 10, { textAgo: 900 });
  chat("agent:main:aa:empty", 20, { messages: 0 });
  chat("agent:main:cron:job", 30);
  sessionIndexSetLineage(chat("agent:coder:subagent:helper", 40), {
    leadKey: "agent:main:aa:talked",
    rootKey: "agent:main:aa:talked",
    depth: 1,
  });
  const filed = chat("agent:main:aa:filed", 60);
  patchUiPrefs({
    [`chatFolders:${DEFAULT_PROJECT_ID}`]: { folders: [{ id: "work", name: "Work" }], assign: { [filed]: "work" } },
  });
  setSessionProjectId(chat("agent:main:aa:elsewhere", 70), OTHER_PROJECT);
  setColumn(chat("agent:main:aa:not-pinned", 5), "isPinned = 0");
  setColumn(chat("agent:main:aa:archived", 6), "isArchived = 1");
  setColumn(chat("agent:main:aa:deleted", 7), `deletedAt = '${now}'`);
  const trashed = chat("agent:main:aa:trashed", 8);
  getPlayerOneDb()
    .prepare(
      `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
       VALUES (?, ?, ?, ?, 1, ?)`,
    )
    .run(CHAT_TRASH_TYPE, trashed, DEFAULT_PROJECT_ID, now, JSON.stringify({ currentSessionId: `${trashed}-id` }));
});

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("sidebar.chats.list with pinnedOnly", () => {
  it.each([
    ["one Project", {}, { projectId: DEFAULT_PROJECT_ID }, 6],
    ["another Project", { projectId: OTHER_PROJECT }, { projectId: OTHER_PROJECT }, 1],
    ["all Projects", { allProjects: true }, {}, 7],
    ["one agent", { agentId: "coder" }, { projectId: DEFAULT_PROJECT_ID, agentId: "coder" }, 1],
    [
      "without a hidden agent",
      { excludeAgentIds: ["coder"] },
      { projectId: DEFAULT_PROJECT_ID, excludeAgentIds: ["coder"] },
      5,
    ],
  ])("gives the chats and the order session_index.list gives: %s", async (_name, params, before, count) => {
    const expected = keys(await today(before));
    expect(expected).toHaveLength(count);
    expect(keys(await pinnedOnly(params))).toEqual(expected);
  });

  it("gives them page by page, each once", async () => {
    const found: string[] = [];
    let cursor: unknown;
    do {
      const page = await pinnedOnly({ limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.ok).toBe(true);
      found.push(...keys(page));
      cursor = page.payload.nextCursor;
    } while (cursor && found.length < 20);
    expect(found).toEqual(keys(await today({ projectId: DEFAULT_PROJECT_ID })));
  });

  it("refuses a filter that would change which chats are pinned, and a folder", async () => {
    for (const params of [
      { participated: true },
      { kinds: ["chat"] },
      { unreadOnly: true },
      { unreadState: "unread" },
      { includePinned: true },
      { excludeSessionKeyContains: [":cron:"] },
      { allowSessionKeyContains: [":cron:"] },
      { includeFolderStats: true },
      { prefetchFolders: [] },
      { folder: { projectId: DEFAULT_PROJECT_ID, folderId: "work" } },
      { pinnedOnly: "yes" },
    ]) {
      expect((await pinnedOnly(params)).ok, JSON.stringify(params)).toBe(false);
    }
  });
});

describe("lastOperatorAt on the pinned rows", () => {
  const people = ["alice", "bob"].map(
    (id): PlayerOneAuthUser => ({
      id,
      username: id,
      role: "admin",
      createdAt: new Date(AT).toISOString(),
      isSeedUser: id === "alice",
    }),
  );
  const person = (id: string) => ({ connect: { device: { id: `dev-${id}` } } }) as unknown as GatewayClient;
  const software = { internal: { platformCaller: { actor: "product:probe" } } } as unknown as GatewayClient;
  const TALKED = "agent:main:aa:talked";
  const EMPTY = "agent:main:aa:empty";
  const ALICES = "2026-10-01T08:00:00.000Z";
  const BOBS = "2026-10-02T09:00:00.000Z";

  const times = async (client: GatewayClient, params: Record<string, unknown> = {}) =>
    new Map((await pinnedOnly(params, client)).payload.sessions.map((row) => [row.sessionKey, row.lastOperatorAt]));

  beforeEach(() => {
    setProcessPlayerOneAuthServiceForTest({
      getUser: (id: string) => people.find((user) => user.id === id) ?? null,
      getUserByDeviceId: (id: string) => people.find((user) => `dev-${user.id}` === id) ?? null,
      listUsers: () => people,
    } as unknown as PlayerOneAuthService);
    const wrote = getPlayerOneDb().prepare(
      `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
       VALUES (?, ?, ?, ?, 'main')`,
    );
    wrote.run("alice", TALKED, ALICES, DEFAULT_PROJECT_ID);
    wrote.run("bob", TALKED, BOBS, DEFAULT_PROJECT_ID);
    wrote.run("bob", EMPTY, BOBS, DEFAULT_PROJECT_ID);
  });

  it("is the time the person asking last wrote, and null where they never did", async () => {
    const alices = await times(person("alice"));
    expect(alices.get(TALKED)).toBe(ALICES);
    expect(alices.get(EMPTY)).toBeNull();
    const bobs = await times(person("bob"));
    expect(bobs.get(TALKED)).toBe(BOBS);
    expect(bobs.get(EMPTY)).toBe(BOBS);
  });

  it("changes neither the chats nor their order, whoever asks", async () => {
    const expected = keys(await today({ projectId: DEFAULT_PROJECT_ID }));
    for (const client of [person("alice"), person("bob"), software]) {
      expect([...(await times(client)).keys()]).toEqual(expected);
    }
  });

  it("goes by the caller and by no parameter, and tells a software caller nothing", async () => {
    const asked = await times(person("alice"), { operatorId: "bob", lastWrittenByOperatorId: "bob" });
    expect(asked.get(TALKED)).toBe(ALICES);
    expect(new Set((await times(software)).values())).toEqual(new Set([null]));
  });
});
