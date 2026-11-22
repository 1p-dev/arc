import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * [BEHAVIOUR, issue #166] A Gemini CLI start refused before its first turn left its chat's catalogue row: the spawn had
 * named the chat and filed it under its starter's project, and the ephemeral delete that cleaned the start up removed
 * the store entry and nothing else. The row, with no generation, read as a child whose transcript had gone missing, and
 * Trash refused the starting chat with "Part of the linked chat tree is already missing". A chat that never ran has
 * nothing but that row, so the delete removes it, and a Trash move of the tree around one left behind removes it too.
 * A row that binds a generation, a key the runtime store still holds, and a chat Trash has a record of are not that
 * chat, and keep the handling they had.
 */
const sessionStoreMocks = vi.hoisted(() => ({
  get: vi.fn<(storePath: string, sessionKey: string) => unknown>(() => undefined),
}));
vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));
vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveStorePath: (_store: string | undefined, options: { agentId: string }) =>
    `/test-state/agents/${options.agentId}/sessions/sessions.json`,
  SessionStore: {
    get: (storePath: string, sessionKey: string) => sessionStoreMocks.get(storePath, sessionKey),
  },
}));

import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  setTrashProofCaptureForTests,
  trashChatMoveTreeResult,
  type AuthoritativeChatTrashGroup,
} from "./chat-trash.js";
import { deleteNeverRunChatRows, removeNeverRunChat } from "./never-run-chat.js";
import { putTrashItem } from "./store.js";

const ROOT_KEY = "agent:main:dashboard:aaaaaaaa-1111-2222-3333-444444444444";
const NEVER_KEY = "agent:t-gemini:acp:bbbbbbbb-1111-2222-3333-444444444444";
const NEIGHBOUR_KEY = "agent:t-gemini:acp:bbbbbbbb-1111-2222-3333-4444444444445";
// The project rows reference a real project.
const PROJECT = DEFAULT_PROJECT_ID;

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-never-run-chat-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.get.mockReturnValue(undefined);
  getChatCatalogDb();
  getOrchestrationDb();
  setTrashProofCaptureForTests((params) => presentProof(params) as never);
});

afterEach(() => {
  setTrashProofCaptureForTests(null);
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** What a chat that ran leaves in its row, any one of which says it ran. */
type RanColumns = Partial<{
  messageCount: number;
  firstText: string;
  lastText: string;
  firstTextAt: string;
  lastTextAt: string;
  lastExternalUserAt: string;
}>;

/** A catalogue row and its project row, as a spawn writes them; `sessionId` "" is a chat that never ran. */
function seedRow(
  sessionKey: string,
  sessionId: string,
  title: string,
  options: { agentId?: string; ran?: RanColumns } = {},
): void {
  const timestamp = "2026-11-22T17:00:00.000Z";
  const agentId = options.agentId ?? sessionKey.split(":")[1] ?? "main";
  const db = getChatCatalogDb();
  db.prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(sessionKey, sessionId, agentId, PROJECT, title, timestamp, timestamp);
  for (const [column, value] of Object.entries(options.ran ?? {})) {
    db.prepare(`UPDATE session_index SET ${column} = ? WHERE sessionKey = ?`).run(value, sessionKey);
  }
  db.prepare("INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)").run(
    sessionKey,
    PROJECT,
    timestamp,
  );
}

function rows(): Array<{ key: string; sessionId: string }> {
  return (
    getChatCatalogDb().prepare("SELECT sessionKey AS key, sessionId FROM session_index").all() as Array<{
      key: string;
      sessionId: string;
    }>
  ).toSorted((a, b) => a.key.localeCompare(b.key));
}

function projectKeys(): string[] {
  return (getChatCatalogDb().prepare("SELECT session_key AS key FROM session_projects").all() as Array<{ key: string }>)
    .map((row) => row.key)
    .toSorted();
}

/** A chat whose transcript is on disk: the shape that takes the real move. */
function presentProof(params: {
  sessionKey: string;
  agentId: string;
  currentSessionId: string;
  parentKey?: string | null;
  parentRelation?: "spawnedBy" | "parentSessionKey" | null;
}) {
  return {
    version: 1 as const,
    capturedAt: "2026-11-22T17:00:00.000Z",
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    currentSessionId: params.currentSessionId,
    parent:
      params.parentKey && params.parentRelation ? { key: params.parentKey, relation: params.parentRelation } : null,
    generationIds: [params.currentSessionId],
    generations: [
      {
        sessionId: params.currentSessionId,
        candidatePaths: [`/test-state/agents/${params.agentId}/sessions/${params.currentSessionId}.jsonl`],
        headerTimestamp: "2026-11-22T17:00:00.000Z",
        headerTimestampMs: Date.parse("2026-11-22T17:00:00.000Z"),
        variants: [],
      },
    ],
    lineageStatus: "complete" as const,
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

describe("a chat that never ran, removed by the ephemeral delete", () => {
  it("loses its row and project row, and only its own: a neighbour's blank row and a bound row stay", () => {
    seedRow(NEVER_KEY, "", "Lane T live check");
    seedRow(NEIGHBOUR_KEY, "", "Another refused start");
    seedRow(ROOT_KEY, "sid-root", "Starter");

    expect(removeNeverRunChat(` ${NEVER_KEY} `)).toBe(true);

    expect(rows()).toEqual(
      [
        { key: ROOT_KEY, sessionId: "sid-root" },
        { key: NEIGHBOUR_KEY, sessionId: "" },
      ].toSorted((a, b) => a.key.localeCompare(b.key)),
    );
    expect(projectKeys()).toEqual([NEIGHBOUR_KEY, ROOT_KEY].toSorted());
    // Nothing there is not an error.
    expect(removeNeverRunChat(NEVER_KEY)).toBe(false);
    expect(removeNeverRunChat("")).toBe(false);
  });

  it("keeps a row that binds a generation", () => {
    seedRow(NEVER_KEY, "sid-ran", "Ran once");
    expect(removeNeverRunChat(NEVER_KEY)).toBe(false);
    expect(rows()).toEqual([{ key: NEVER_KEY, sessionId: "sid-ran" }]);
  });

  it("keeps the row while the runtime store holds the key, even with no generation, or cannot be read", () => {
    seedRow(NEVER_KEY, "", "Starting");
    sessionStoreMocks.get.mockImplementation((_path, key) => (key === NEVER_KEY ? {} : undefined));
    expect(removeNeverRunChat(NEVER_KEY)).toBe(false);
    sessionStoreMocks.get.mockImplementation(() => {
      throw new Error("store unreadable");
    });
    expect(removeNeverRunChat(NEVER_KEY)).toBe(false);
    expect(rows()).toEqual([{ key: NEVER_KEY, sessionId: "" }]);
    expect(projectKeys()).toEqual([NEVER_KEY]);
  });

  // Review of ha-t2: a chat that ran but whose row was left blank (a crash before its generation was bound), then
  // its store entry pruned, is missing everything a never-run chat is missing. Deleting its row would skip the Trash
  // and orphan its transcript; what its row recorded happening keeps it.
  it.each<[string, RanColumns]>([
    ["messages", { messageCount: 3 }],
    ["a first text", { firstText: "Can you look at the build?" }],
    ["a last text", { lastText: "Done." }],
    ["a first text time", { firstTextAt: "2026-11-22T16:00:00.000Z" }],
    ["a last text time", { lastTextAt: "2026-11-22T16:05:00.000Z" }],
    ["a person's activity", { lastExternalUserAt: "2026-11-22T16:00:00.000Z" }],
  ])("keeps a blank row whose chat ran, as its row's %s says, after its store entry is gone", (_what, ran) => {
    seedRow(NEVER_KEY, "", "Crashed before its generation was bound", { ran });
    const db = getChatCatalogDb();
    expect(removeNeverRunChat(NEVER_KEY)).toBe(false);
    db.exec("BEGIN IMMEDIATE");
    expect(() => deleteNeverRunChatRows(db, [NEVER_KEY])).toThrow(`trash_chat_never_run_changed:${NEVER_KEY}`);
    db.exec("ROLLBACK");
    expect(rows()).toEqual([{ key: NEVER_KEY, sessionId: "" }]);
    expect(projectKeys()).toEqual([NEVER_KEY]);
  });

  it("asks the store of the agent the key names, not the agent the row defaulted to", () => {
    // The row says `main` (the column's default); the key names t-gemini, whose store still holds it.
    seedRow(NEVER_KEY, "", "Starting", { agentId: "main" });
    sessionStoreMocks.get.mockImplementation((storePath, key) =>
      key === NEVER_KEY && storePath.includes("/agents/t-gemini/") ? { sessionId: "sid-live" } : undefined,
    );
    expect(removeNeverRunChat(NEVER_KEY)).toBe(false);
    expect(rows()).toEqual([{ key: NEVER_KEY, sessionId: "" }]);
  });

  it("keeps the row of a chat Trash has a record of", () => {
    seedRow(NEVER_KEY, "", "In Trash");
    putTrashItem({
      entityType: "chat",
      entityKey: NEVER_KEY,
      parentKey: null,
      parentRelation: null,
      projectId: PROJECT,
      title: "In Trash",
      deletedAt: "2026-11-22T17:01:00.000Z",
      snapshot: presentProof({ sessionKey: NEVER_KEY, agentId: "t-gemini", currentSessionId: "sid-trashed" }),
    });
    expect(removeNeverRunChat(NEVER_KEY)).toBe(false);
    expect(rows()).toEqual([{ key: NEVER_KEY, sessionId: "" }]);
  });

  it("refuses inside a transaction when the chat started since it was checked, so the caller rolls back", () => {
    seedRow(NEVER_KEY, "", "Starting");
    const db = getChatCatalogDb();
    sessionStoreMocks.get.mockImplementation((_path, key) =>
      key === NEVER_KEY ? { sessionId: "sid-new" } : undefined,
    );
    db.exec("BEGIN IMMEDIATE");
    expect(() => deleteNeverRunChatRows(db, [NEVER_KEY])).toThrow(`trash_chat_never_run_changed:${NEVER_KEY}`);
    db.exec("ROLLBACK");
    expect(rows()).toEqual([{ key: NEVER_KEY, sessionId: "" }]);
  });
});

describe("a Trash move of a chat tree with a child that never ran (#166)", () => {
  function group(childSessionId?: string): AuthoritativeChatTrashGroup {
    return {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        { key: ROOT_KEY, sessionId: "sid-root", agentId: "main", childKeys: [NEVER_KEY], role: "root" },
        {
          key: NEVER_KEY,
          ...(childSessionId ? { sessionId: childSessionId } : {}),
          agentId: "t-gemini",
          parentKey: ROOT_KEY,
          parentRelation: "spawnedBy",
          childKeys: [],
          role: "child",
        },
      ],
    };
  }

  beforeEach(() => {
    seedRow(ROOT_KEY, "sid-root", "Lane T live check");
    seedRow(NEVER_KEY, "", "Lane T live check");
  });

  it("moves the starting chat, and the child's row and project row go with the move", () => {
    const result = trashChatMoveTreeResult(
      ROOT_KEY,
      [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: NEVER_KEY }],
      () => group(),
    );
    expect(result.alreadyAbsentKeys).toEqual([]);
    expect(result.items.map((item) => item.sessionKey)).toEqual([ROOT_KEY]);
    expect(rows()).toEqual([{ key: ROOT_KEY, sessionId: "sid-root" }]);
    expect(projectKeys()).toEqual([ROOT_KEY]);
  });

  it("asks for the child by name when items leave it out, since its row is still there to remove", () => {
    expect(() => trashChatMoveTreeResult(ROOT_KEY, [{ key: ROOT_KEY, sessionId: "sid-root" }], () => group())).toThrow(
      `trash_chat_tree_incomplete:before_prepare:missing=${NEVER_KEY}:extra=none`,
    );
    expect(rows()).toHaveLength(2);
  });

  it("never removes a never-run chat outside the tree: naming one refuses the move, and its row stays", () => {
    seedRow(NEIGHBOUR_KEY, "", "Another tree's refused start");
    expect(() =>
      trashChatMoveTreeResult(
        ROOT_KEY,
        [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: NEVER_KEY }, { key: NEIGHBOUR_KEY, parentKey: ROOT_KEY }],
        () => group(),
      ),
    ).toThrow(/^trash_chat_tree_incomplete:before_prepare:missing=none:extra=/u);
    expect(rows()).toHaveLength(3);
    expect(projectKeys()).toContain(NEIGHBOUR_KEY);
  });

  it("checks the tree before removing a never-run row even when the chat that moves is already in the Trash", () => {
    trashChatMoveTreeResult(ROOT_KEY, [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: NEVER_KEY }], () => group());
    seedRow(NEIGHBOUR_KEY, "", "Another tree's refused start");
    // The tree is the root alone now; the neighbour was never in it.
    const rootAlone = (): AuthoritativeChatTrashGroup => ({
      ...group(),
      members: [{ ...group().members[0], childKeys: [] }],
    });
    expect(() =>
      trashChatMoveTreeResult(
        ROOT_KEY,
        [
          { key: ROOT_KEY, sessionId: "sid-root" },
          { key: NEIGHBOUR_KEY, parentKey: ROOT_KEY },
        ],
        rootAlone,
      ),
    ).toThrow(/^trash_chat_tree_incomplete:before_prepare:missing=none:extra=/u);
    expect(rows().map((row) => row.key)).toContain(NEIGHBOUR_KEY);
    expect(projectKeys()).toContain(NEIGHBOUR_KEY);
  });

  it("still refuses the tree while the runtime store holds the child, even with no generation", () => {
    sessionStoreMocks.get.mockImplementation((_path, key) => (key === NEVER_KEY ? {} : undefined));
    expect(() =>
      trashChatMoveTreeResult(ROOT_KEY, [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: NEVER_KEY }], () => group()),
    ).toThrow("trash_chat_tree_partially_missing");
    expect(rows()).toHaveLength(2);
  });

  it("still refuses the tree when the blank child ran before its store entry went", () => {
    getChatCatalogDb()
      .prepare("UPDATE session_index SET messageCount = 4, lastTextAt = ? WHERE sessionKey = ?")
      .run("2026-11-22T16:05:00.000Z", NEVER_KEY);
    expect(() =>
      trashChatMoveTreeResult(ROOT_KEY, [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: NEVER_KEY }], () => group()),
    ).toThrow("trash_chat_tree_partially_missing");
    expect(rows()).toHaveLength(2);
  });

  it("still refuses when the tree names a generation for the child", () => {
    expect(() =>
      trashChatMoveTreeResult(ROOT_KEY, [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: NEVER_KEY }], () =>
        group("sid-child"),
      ),
    ).toThrow(/^trash_chat_session_id_missing:/u);
    expect(rows()).toHaveLength(2);
  });

  it("moves nothing, and keeps the child's row, when the child starts before the move commits", () => {
    // It starts once the move's transaction is open: the commit-time check sees it.
    sessionStoreMocks.get.mockImplementation((_path, key) =>
      key === NEVER_KEY && getChatCatalogDb().isTransaction ? { sessionId: "sid-started" } : undefined,
    );
    expect(() =>
      trashChatMoveTreeResult(ROOT_KEY, [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: NEVER_KEY }], () => group()),
    ).toThrow(`trash_chat_tree_session_id_missing:before_commit:${NEVER_KEY}`);
    expect(rows()).toHaveLength(2);
    expect(projectKeys()).toEqual([NEVER_KEY, ROOT_KEY].toSorted());
    expect(getChatCatalogDb().prepare("SELECT COUNT(*) AS n FROM trash_index").get()).toEqual({ n: 0 });
  });
});
