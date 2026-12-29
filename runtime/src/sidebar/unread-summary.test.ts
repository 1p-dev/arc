import type { SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import { patchUiPrefs } from "../ui-prefs/store.js";
import { OWNER_FALLBACK_OPERATOR_ID, PRIMARY_OWNER_META_KEY } from "./operator-participation.js";
import { listSidebarChats } from "./store.js";
import { sidebarUnreadHandlers } from "./unread-summary-rpc.js";
import { readSidebarUnreadSummary } from "./unread-summary.js";

const OTHER_PROJECT = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";
const AT = "2026-11-01T12:00:00.000Z";

type ChatOptions = {
  agent?: string;
  unread?: number;
  project?: string;
  writers?: string[];
  pinned?: boolean;
  messages?: number;
};

function chat(name: string, options: ChatOptions = {}): string {
  const agentId = options.agent ?? "main";
  const sessionKey = `agent:${agentId}:aa:${name}`;
  importChats([
    {
      sessionKey,
      sessionId: `${name}-id`,
      agentId,
      title: name,
      isPinned: options.pinned,
      unreadAgentCount: options.unread ?? 1,
      messageCount: options.messages ?? 2,
      lastTextAt: AT,
      createdAt: AT,
      updatedAt: AT,
    },
  ]);
  const project = options.project ?? DEFAULT_PROJECT_ID;
  if (project !== DEFAULT_PROJECT_ID) {
    setSessionProjectId(sessionKey, project);
  }
  for (const writer of options.writers ?? ["alice"]) {
    getPlayerOneDb()
      .prepare(
        "INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id) VALUES (?, ?, ?, ?, ?)",
      )
      .run(writer, sessionKey, AT, project, agentId);
  }
  return sessionKey;
}

function setColumn(sessionKey: string, assignment: string): void {
  getPlayerOneDb().prepare(`UPDATE session_index SET ${assignment} WHERE sessionKey = ?`).run(sessionKey);
}

function moveToTrash(sessionKey: string, sessionId: string): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
       VALUES (?, ?, ?, ?, 1, ?)`,
    )
    .run(CHAT_TRASH_TYPE, sessionKey, DEFAULT_PROJECT_ID, AT, JSON.stringify({ currentSessionId: sessionId }));
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  setProcessPlayerOneAuthServiceForTest(undefined);
  getPlayerOneDb()
    .prepare("INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, 'Other', ?, ?)")
    .run(OTHER_PROJECT, AT, AT);
});

afterEach(() => {
  setProcessPlayerOneAuthServiceForTest(undefined);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("readSidebarUnreadSummary", () => {
  it("counts chats, not messages, per project, and only those with something unread", () => {
    chat("busy", { unread: 40 });
    chat("one");
    chat("read", { unread: 0 });
    chat("elsewhere", { project: OTHER_PROJECT, unread: 3 });

    expect(readSidebarUnreadSummary({ operatorId: "alice" })).toEqual({
      all: 3,
      byProject: { [DEFAULT_PROJECT_ID]: 2, [OTHER_PROJECT]: 1 },
    });
    expect(readSidebarUnreadSummary({ operatorId: "alice", projectId: OTHER_PROJECT })).toEqual({
      all: 1,
      byProject: { [OTHER_PROJECT]: 1 },
    });
  });

  it("counts only chats this person has written in", () => {
    chat("alices");
    chat("bobs", { writers: ["bob"], project: OTHER_PROJECT });
    chat("both", { writers: ["alice", "bob"] });
    chat("nobodys", { writers: [] });

    expect(readSidebarUnreadSummary({ operatorId: "alice" })).toEqual({
      all: 2,
      byProject: { [DEFAULT_PROJECT_ID]: 2 },
    });
    expect(readSidebarUnreadSummary({ operatorId: "bob" })).toEqual({
      all: 2,
      byProject: { [DEFAULT_PROJECT_ID]: 1, [OTHER_PROJECT]: 1 },
    });
    expect(readSidebarUnreadSummary({ operatorId: "carol" })).toEqual({ all: 0, byProject: {} });
  });

  it("counts exactly the unread chats My chats shows: recent, pinned and filed, never hidden ones", () => {
    const shown = [chat("recent"), chat("pinned", { pinned: true }), chat("filed")];
    setColumn(chat("archived"), "isArchived = 1");
    setColumn(chat("deleted"), `deletedAt = '${AT}'`);
    chat("empty", { messages: 0 });
    moveToTrash(chat("trashed"), "trashed-id");
    // The trash entry of an earlier chat under the same key hides nothing now.
    const reused = chat("reused");
    moveToTrash(reused, "an-earlier-id");
    patchUiPrefs({
      [`chatFolders:${DEFAULT_PROJECT_ID}`]: { folders: [{ id: "f0", name: "F0" }], assign: { [shown[2]]: "f0" } },
    });

    const view = { projectId: DEFAULT_PROJECT_ID, participatedByOperatorId: "alice", unreadOnly: true };
    const listed = [
      ...listSidebarChats({ ...view, folder: null, includePinned: true }).sessions,
      ...listSidebarChats({ ...view, folder: { projectId: DEFAULT_PROJECT_ID, folderId: "f0" } }).sessions,
    ].map((row) => row.sessionKey);

    expect(listed.toSorted()).toEqual([...shown, reused].toSorted());
    expect(readSidebarUnreadSummary({ operatorId: "alice" }).all).toBe(listed.length);
  });

  it.each([
    { agentId: undefined, projectId: undefined, count: 8 },
    { agentId: undefined, projectId: DEFAULT_PROJECT_ID, count: 6 },
    { agentId: "writer", projectId: undefined, count: 4 },
    { agentId: "writer", projectId: DEFAULT_PROJECT_ID, count: 3 },
    { agentId: "nobody", projectId: undefined, count: 0 },
  ])("equals the list's unread rows for agent $agentId in project $projectId", ({ agentId, projectId, count }) => {
    const filed: Record<string, string> = {};
    for (const agent of ["main", "writer"]) {
      chat(`${agent}-recent`, { agent });
      chat(`${agent}-elsewhere`, { agent, project: OTHER_PROJECT });
      filed[chat(`${agent}-filed`, { agent })] = "f0";
      chat(`${agent}-read`, { agent, unread: 0 });
      chat(`${agent}-bobs`, { agent, writers: ["bob"] });
      setColumn(chat(`${agent}-archived`, { agent }), "isArchived = 1");
    }
    chat("writer-pinned", { agent: "writer", pinned: true });
    // Another agent's helper under a chat of this one is not this agent's chat.
    setColumn(chat("main-helper"), "rootKey = 'agent:writer:aa:writer-recent'");
    patchUiPrefs({ [`chatFolders:${DEFAULT_PROJECT_ID}`]: { folders: [{ id: "f0", name: "F0" }], assign: filed } });

    const view = {
      projectId: DEFAULT_PROJECT_ID,
      allProjects: projectId === undefined,
      participatedByOperatorId: "alice",
      unreadOnly: true,
      agentId,
    };
    const listed = [
      ...listSidebarChats({ ...view, folder: null, includePinned: true }).sessions,
      ...listSidebarChats({ ...view, folder: { projectId: DEFAULT_PROJECT_ID, folderId: "f0" } }).sessions,
    ];
    const summary = readSidebarUnreadSummary({ operatorId: "alice", projectId, agentId });
    expect(listed).toHaveLength(count);
    expect(summary.all).toBe(count);
    const perProject = Object.entries(summary.byProject);
    expect(perProject).toEqual(
      perProject.map(([id]) => [id, listed.filter((listedChat) => listedChat.projectId === id).length]),
    );
  });

  it("follows a chat that moves to another project", () => {
    const moved = chat("moved");
    setSessionProjectId(moved, OTHER_PROJECT);
    expect(readSidebarUnreadSummary({ operatorId: "alice" }).byProject).toEqual({ [OTHER_PROJECT]: 1 });
  });

  it.each([false, true])("reads unread chats only, whatever statistics SQLite holds (analyze=%s)", (analyze) => {
    for (let index = 0; index < 200; index += 1) {
      chat(`c-${index}`, { unread: index % 20 === 0 ? 1 : 0 });
    }
    const real = getPlayerOneDb();
    if (analyze) {
      real.exec("ANALYZE");
    }
    const plans: string[][] = [];
    const recording = new Proxy(real, {
      get(target, property) {
        if (property !== "prepare") {
          return Reflect.get(target, property, target) as unknown;
        }
        return (sql: string) => ({
          all: (...values: SQLInputValue[]) => {
            const plan = target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as Array<{ detail: string }>;
            plans.push(plan.map((row) => row.detail));
            return target.prepare(sql).all(...values);
          },
        });
      },
    });

    expect(readSidebarUnreadSummary({ operatorId: "alice" }, recording).all).toBe(10);
    expect(readSidebarUnreadSummary({ operatorId: "alice", projectId: DEFAULT_PROJECT_ID }, recording).all).toBe(10);
    expect(readSidebarUnreadSummary({ operatorId: "alice", agentId: "main" }, recording).all).toBe(10);
    expect(readSidebarUnreadSummary({ operatorId: "alice", agentId: "writer" }, recording).all).toBe(0);
    expect(plans).toHaveLength(4);
    for (const plan of plans) {
      const tables = plan.filter((detail) => /^(SCAN|SEARCH) (chat|participation)\b/.test(detail));
      expect(tables, plan.join(" | ")).toEqual([
        expect.stringMatching(/^(SCAN|SEARCH) chat USING INDEX idx_session_index_unread_recency/),
        expect.stringMatching(/^SEARCH participation .*\(operator_id=\? AND session_key=\?\)/),
      ]);
    }
  });
});

describe("sidebar.chats.unread_summary", () => {
  const user = (id: string, isSeedUser: boolean): PlayerOneAuthUser => ({
    id,
    username: id,
    role: isSeedUser ? "admin" : "user",
    createdAt: AT,
    isSeedUser,
  });
  const people: Record<string, PlayerOneAuthUser> = { "dev-alice": user("alice", true), "dev-bob": user("bob", false) };

  function signIn(): void {
    const users = Object.values(people);
    setProcessPlayerOneAuthServiceForTest({
      getUser: (id: string) => users.find((entry) => entry.id === id) ?? null,
      getUserByDeviceId: (deviceId: string) => people[deviceId] ?? null,
      listUsers: () => users,
    } as unknown as PlayerOneAuthService);
  }

  const device = (id: string) => ({ connect: { device: { id } } }) as unknown as GatewayClient;
  const software = { internal: { platformCaller: { actor: "product:probe" } } } as unknown as GatewayClient;

  async function call(client: GatewayClient | null, params: Record<string, unknown> = {}) {
    const answers: Array<{ ok: boolean; payload?: unknown }> = [];
    await sidebarUnreadHandlers["sidebar.chats.unread_summary"]({
      params,
      client,
      respond: (ok: boolean, payload?: unknown) => {
        answers.push({ ok, payload });
      },
    } as never);
    return answers[0];
  }

  it("answers each signed-in person with their own chats", async () => {
    signIn();
    chat("alices");
    chat("bobs", { writers: ["bob"], project: OTHER_PROJECT });

    expect(await call(device("dev-alice"))).toEqual({
      ok: true,
      payload: { all: 1, byProject: { [DEFAULT_PROJECT_ID]: 1 } },
    });
    expect(await call(device("dev-bob"))).toEqual({
      ok: true,
      payload: { all: 1, byProject: { [OTHER_PROJECT]: 1 } },
    });
  });

  it("answers a software caller with nothing, even while unclaimed rows exist", async () => {
    signIn();
    chat("unclaimed", { writers: [OWNER_FALLBACK_OPERATOR_ID] });
    expect(await call(software)).toEqual({ ok: true, payload: { all: 0, byProject: {} } });
  });

  it("counts chats from before the owner first signed in for the owner only, as the list does", async () => {
    signIn();
    chat("before-sign-in", { writers: [OWNER_FALLBACK_OPERATOR_ID] });
    expect(await call(device("dev-bob"))).toMatchObject({ ok: true, payload: { all: 0 } });
    expect(await call(device("dev-alice"))).toMatchObject({ ok: true, payload: { all: 1 } });
    expect(
      getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(PRIMARY_OWNER_META_KEY),
    ).toEqual({ value: "alice" });
  });

  it("holds to the project it is given, and refuses one it cannot read instead of counting everything", async () => {
    signIn();
    chat("here");
    chat("there", { project: OTHER_PROJECT });
    expect(await call(device("dev-alice"), { projectId: OTHER_PROJECT })).toEqual({
      ok: true,
      payload: { all: 1, byProject: { [OTHER_PROJECT]: 1 } },
    });
    for (const projectId of ["", "  ", null, 7, [OTHER_PROJECT]]) {
      expect(await call(device("dev-alice"), { projectId }), JSON.stringify(projectId)).toMatchObject({ ok: false });
    }
  });

  it("narrows to one agent, never to more than the person's own, and refuses an agent it cannot read", async () => {
    signIn();
    chat("mains");
    chat("writers", { agent: "writer", project: OTHER_PROJECT });
    chat("bobs", { agent: "writer", writers: ["bob"] });
    expect(await call(device("dev-alice"), { agentId: " writer " })).toEqual({
      ok: true,
      payload: { all: 1, byProject: { [OTHER_PROJECT]: 1 } },
    });
    expect(await call(device("dev-alice"), { agentId: "writer", projectId: DEFAULT_PROJECT_ID })).toEqual({
      ok: true,
      payload: { all: 0, byProject: {} },
    });
    expect(await call(software, { agentId: "writer" })).toEqual({ ok: true, payload: { all: 0, byProject: {} } });
    for (const agentId of ["", "  ", null, 7, ["writer"]]) {
      expect(await call(device("dev-alice"), { agentId }), JSON.stringify(agentId)).toMatchObject({ ok: false });
    }
  });
});
