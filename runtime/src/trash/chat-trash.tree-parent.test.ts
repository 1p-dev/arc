import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * [BEHAVIOUR, 0.3.221 delta read] A chat that had spawned a helper could not
 * be trashed from the API: the parent alone answered
 * `trash_chat_tree_incomplete`, and the parent plus its children without a
 * parent assertion answered `trash_chat_tree_parent_conflict`. Three chat
 * trees were left on the tenant. The completeness check already proves the
 * caller named exactly the authoritative subtree; a parent assertion is
 * checked only when the caller makes one.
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

const ROOT_KEY = "agent:general:dashboard:aaaaaaaa-1111-2222-3333-444444444444";
const CHILD_KEY = "agent:general:subagent:bbbbbbbb-1111-2222-3333-444444444444";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-tree-"));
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

function seedCatalogueRow(sessionKey: string, sessionId: string, title: string): void {
  const timestamp = "2026-09-11T00:10:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, "general", DEFAULT_PROJECT_ID, title, timestamp, timestamp);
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
    capturedAt: "2026-09-11T00:10:00.000Z",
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
        headerTimestamp: "2026-09-11T00:00:00.000Z",
        headerTimestampMs: Date.parse("2026-09-11T00:00:00.000Z"),
        variants: [],
      },
    ],
    lineageStatus: "complete" as const,
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

function tree(): AuthoritativeChatTrashGroup {
  return {
    rootKey: ROOT_KEY,
    activeKey: ROOT_KEY,
    members: [
      { key: ROOT_KEY, sessionId: "sid-root", agentId: "general", childKeys: [CHILD_KEY], role: "root" },
      {
        key: CHILD_KEY,
        sessionId: "sid-child",
        agentId: "general",
        parentKey: ROOT_KEY,
        parentRelation: "spawnedBy",
        childKeys: [],
        role: "child",
      },
    ],
  };
}

describe("trashing a chat tree whose items carry no parent assertion", () => {
  beforeEach(() => {
    seedCatalogueRow(ROOT_KEY, "sid-root", "Chat that spawned a helper");
    seedCatalogueRow(CHILD_KEY, "sid-child", "The helper");
  });

  it("moves the children named by key and session id alone, keeping the tree link", () => {
    const result = trashChatMoveTreeResult(
      ROOT_KEY,
      [
        { key: ROOT_KEY, sessionId: "sid-root" },
        { key: CHILD_KEY, sessionId: "sid-child" },
      ],
      () => tree(),
    );
    expect(result.alreadyAbsentKeys).toEqual([]);
    expect(result.items.map((item) => item.sessionKey).toSorted()).toEqual([CHILD_KEY, ROOT_KEY].toSorted());
    const child = result.items.find((item) => item.sessionKey === CHILD_KEY);
    expect(child).toMatchObject({ parentKey: ROOT_KEY, parentRelation: "spawnedBy" });
  });

  it("accepts the parent the tree holds", () => {
    expect(() =>
      trashChatMoveTreeResult(
        ROOT_KEY,
        [
          { key: ROOT_KEY, sessionId: "sid-root" },
          { key: CHILD_KEY, sessionId: "sid-child", parentKey: ROOT_KEY, parentRelation: "spawnedBy" },
        ],
        () => tree(),
      ),
    ).not.toThrow();
  });

  it("still refuses a parent the tree does not hold, naming the expected one", () => {
    expect(() =>
      trashChatMoveTreeResult(
        ROOT_KEY,
        [
          { key: ROOT_KEY, sessionId: "sid-root" },
          {
            key: CHILD_KEY,
            sessionId: "sid-child",
            parentKey: "agent:general:dashboard:99999999-1111-2222-3333-444444444444",
            parentRelation: "spawnedBy",
          },
        ],
        () => tree(),
      ),
    ).toThrow(new RegExp(`trash_chat_tree_parent_conflict:${CHILD_KEY}:expected=spawnedBy:${ROOT_KEY}`));
  });

  it("still refuses the parent alone, naming the child it needs", () => {
    expect(() => trashChatMoveTreeResult(ROOT_KEY, [{ key: ROOT_KEY, sessionId: "sid-root" }], () => tree())).toThrow(
      new RegExp(`trash_chat_tree_incomplete:before_prepare:missing=${CHILD_KEY}`),
    );
  });
});

/**
 * [BEHAVIOUR, roll 40 on mai] A starter chat's `childSessionKeys` still named a
 * Claude child that failed to start and never got a catalogue row or a runtime
 * session. The tree walk lists it, so the chat list sent it and the move
 * answered `trash_chat_tree_partially_missing` ("run chat recovery"): five real
 * chats stayed archived. A child nothing else knows is already absent; the
 * chats that exist move.
 */
describe("trashing a chat tree with a child that has no catalogue row", () => {
  const GHOST_KEY = "agent:general:subagent:cccccccc-1111-2222-3333-444444444444";
  const OTHER_KEY = "agent:general:subagent:dddddddd-1111-2222-3333-444444444444";

  function ghostTree(ghostSessionId?: string): AuthoritativeChatTrashGroup {
    const base = tree();
    base.members[0].childKeys = [CHILD_KEY, GHOST_KEY];
    base.members.push({
      key: GHOST_KEY,
      ...(ghostSessionId ? { sessionId: ghostSessionId } : {}),
      agentId: "general",
      parentKey: ROOT_KEY,
      childKeys: [],
      role: "child",
    });
    return base;
  }

  function catalogueKeys(): string[] {
    return (getChatCatalogDb().prepare("SELECT sessionKey FROM session_index").all() as Array<{ sessionKey: string }>)
      .map((row) => row.sessionKey)
      .toSorted();
  }

  beforeEach(() => {
    seedCatalogueRow(ROOT_KEY, "sid-root", "Starter");
    seedCatalogueRow(CHILD_KEY, "sid-child", "Child");
  });

  it("moves the chats that exist when the caller names the child with no row", () => {
    const result = trashChatMoveTreeResult(
      ROOT_KEY,
      [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: CHILD_KEY, sessionId: "sid-child" }, { key: GHOST_KEY }],
      () => ghostTree(),
    );
    expect(result.alreadyAbsentKeys).toEqual([]);
    expect(result.items.map((item) => item.sessionKey).toSorted()).toEqual([CHILD_KEY, ROOT_KEY].toSorted());
    // The absent child leaves no row behind: nothing was created for it.
    expect(catalogueKeys()).toEqual([CHILD_KEY, ROOT_KEY].toSorted());
  });

  it("moves the chats that exist when the caller leaves the child with no row out", () => {
    const result = trashChatMoveTreeResult(
      ROOT_KEY,
      [
        { key: ROOT_KEY, sessionId: "sid-root" },
        { key: CHILD_KEY, sessionId: "sid-child" },
      ],
      () => ghostTree(),
    );
    expect(result.items.map((item) => item.sessionKey).toSorted()).toEqual([CHILD_KEY, ROOT_KEY].toSorted());
  });

  it("still refuses when the group names a session id for a child with no row", () => {
    expect(() =>
      trashChatMoveTreeResult(
        ROOT_KEY,
        [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: CHILD_KEY, sessionId: "sid-child" }, { key: GHOST_KEY }],
        () => ghostTree("sid-ghost"),
      ),
    ).toThrow(/^trash_chat_session_id_missing:/);
  });

  it("still refuses when the runtime store holds the child with no row", () => {
    sessionStoreMocks.get.mockImplementation((_path, key) =>
      key === GHOST_KEY ? { sessionId: "sid-ghost" } : undefined,
    );
    expect(() =>
      trashChatMoveTreeResult(
        ROOT_KEY,
        [{ key: ROOT_KEY, sessionId: "sid-root" }, { key: CHILD_KEY, sessionId: "sid-child" }, { key: GHOST_KEY }],
        () => ghostTree(),
      ),
    ).toThrow(/^trash_chat_session_id_missing:/);
  });

  it("keeps the partial-tree refusal for a child that has a row but whose transcript is gone", () => {
    seedCatalogueRow(OTHER_KEY, "sid-other", "Transcript gone");
    setTrashProofCaptureForTests((params) =>
      params.sessionKey === OTHER_KEY
        ? ({ ...presentProof(params), lineageStatus: "current_absent", generationIds: [], generations: [] } as never)
        : (presentProof(params) as never),
    );
    const group = ghostTree();
    group.members[0].childKeys.push(OTHER_KEY);
    group.members.push({
      key: OTHER_KEY,
      sessionId: "sid-other",
      agentId: "general",
      parentKey: ROOT_KEY,
      parentRelation: "spawnedBy",
      childKeys: [],
      role: "child",
    });
    expect(() =>
      trashChatMoveTreeResult(
        ROOT_KEY,
        [
          { key: ROOT_KEY, sessionId: "sid-root" },
          { key: CHILD_KEY, sessionId: "sid-child" },
          { key: OTHER_KEY, sessionId: "sid-other" },
          { key: GHOST_KEY },
        ],
        () => group,
      ),
    ).toThrow("trash_chat_tree_partially_missing");
  });
});
