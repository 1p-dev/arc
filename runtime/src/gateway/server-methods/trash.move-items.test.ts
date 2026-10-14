import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * [0.3.244 shakedown, abnormality 9; 0.3.239 abnormality 1] `trash.move`
 * refused a chat with job or ACP descendants with `trash_chat_tree_incomplete`
 * naming the children, and naming them in `items[]` came back with the same
 * children missing. The driver had named each child by `sessionKey`, the
 * spelling the root accepts as an alias, and the item reader knew only `key`,
 * so every child item was dropped in silence. The reader now takes both
 * spellings through the one alias rule, and the refusal states the edits that
 * satisfy it.
 */
const sessionStoreMocks = vi.hoisted(() => ({
  get: vi.fn<(storePath: string, sessionKey: string) => unknown>(() => undefined),
}));
const eventMocks = vi.hoisted(() => ({
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("../../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));
vi.mock("../../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveStorePath: (_store: string | undefined, options: { agentId: string }) =>
    `/test-state/agents/${options.agentId}/sessions/sessions.json`,
  SessionStore: {
    get: (storePath: string, sessionKey: string) => sessionStoreMocks.get(storePath, sessionKey),
  },
}));
vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexUpdated: eventMocks.emitSessionIndexUpdated,
}));
vi.mock("../../sessions/session-title-authority.js", () => ({
  refreshAuthoritativeSessionTitleCache: vi.fn(),
}));
// The authoritative tree, the same loader the handler asks for every move.
vi.mock("../session-utils.js", () => ({
  loadSessionGroup: () => tree(),
}));

import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { setTrashProofCaptureForTests, trashChatCount } from "../../trash/chat-trash.js";
import { trashHandlers } from "./trash.js";

const ROOT_KEY = "agent:main:aa:aaaaaaaa-1111-2222-3333-444444444444";
const CHILD_KEY = "agent:claude:acp:bbbbbbbb-1111-2222-3333-444444444444";
const STRANGER_KEY = "agent:main:aa:cccccccc-1111-2222-3333-444444444444";

function tree() {
  return {
    rootKey: ROOT_KEY,
    activeKey: ROOT_KEY,
    members: [
      {
        key: ROOT_KEY,
        sessionId: "sid-root",
        agentId: "main",
        childKeys: [CHILD_KEY],
        role: "root" as const,
        depth: 0,
      },
      {
        key: CHILD_KEY,
        sessionId: "sid-child",
        agentId: "claude",
        parentKey: ROOT_KEY,
        parentRelation: "spawnedBy" as const,
        childKeys: [],
        role: "child" as const,
        depth: 1,
      },
    ],
  };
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
    capturedAt: "2026-09-16T18:00:00.000Z",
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
        headerTimestamp: "2026-09-16T18:00:00.000Z",
        headerTimestampMs: Date.parse("2026-09-16T18:00:00.000Z"),
        variants: [],
      },
    ],
    lineageStatus: "complete" as const,
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

function seedCatalogueRow(sessionKey: string, sessionId: string, agentId: string): void {
  const timestamp = "2026-09-16T18:00:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, agentId, DEFAULT_PROJECT_ID, sessionKey, timestamp, timestamp);
}

type Response = { ok: boolean; payload: Record<string, unknown> };

async function move(params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  await trashHandlers["trash.move"]({
    params,
    respond: (ok: boolean, payload: Record<string, unknown>) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error("trash.move did not respond");
  }
  return response;
}

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-move-items-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.get.mockReturnValue(undefined);
  eventMocks.emitSessionIndexUpdated.mockReset();
  getChatCatalogDb();
  getOrchestrationDb();
  setTrashProofCaptureForTests((params) => presentProof(params) as never);
  seedCatalogueRow(ROOT_KEY, "sid-root", "main");
  seedCatalogueRow(CHILD_KEY, "sid-child", "claude");
});

afterEach(() => {
  setTrashProofCaptureForTests(null);
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("trash.move items[] named the way the root is named", () => {
  it("accepts a child named by sessionKey, the alias the root already takes", async () => {
    const response = await move({
      type: "chat",
      key: ROOT_KEY,
      sessionId: "sid-root",
      items: [{ sessionKey: CHILD_KEY, sessionId: "sid-child" }],
    });
    expect(response.ok).toBe(true);
    expect(response.payload.moved).toBe(true);
    expect((response.payload.sessionKeys as string[]).toSorted()).toEqual([CHILD_KEY, ROOT_KEY].toSorted());
    expect(trashChatCount()).toBe(2);
    expect(eventMocks.emitSessionIndexUpdated).toHaveBeenCalledWith(
      "*",
      expect.objectContaining({ action: "trash_bulk", sessionKeys: expect.arrayContaining([ROOT_KEY, CHILD_KEY]) }),
    );
  });

  it("takes the items-only form the refusal text offers, type on the items and no top-level key", async () => {
    // [0.3.245 shakedown, abnormality 3] `items:[{type:"chat", key, sessionId}]`
    // came back `unsupported_trash_type: Pass type:"chat"` with the type right
    // there, and with `sessionKey` in the items, `missing key`.
    const response = await move({
      items: [
        { type: "chat", sessionKey: ROOT_KEY, sessionId: "sid-root" },
        { type: "chat", sessionKey: CHILD_KEY, sessionId: "sid-child" },
      ],
    });
    expect(response.ok).toBe(true);
    expect(response.payload.moved).toBe(true);
    expect((response.payload.sessionKeys as string[]).toSorted()).toEqual([CHILD_KEY, ROOT_KEY].toSorted());
    expect(trashChatCount()).toBe(2);
  });

  it("refuses the items-only form by name when the items do not cover the root", async () => {
    const response = await move({
      items: [{ type: "chat", key: CHILD_KEY, sessionId: "sid-child" }],
    });
    expect(response.ok).toBe(false);
    expect(response.payload.error).toBe("trash_chat_tree_incomplete");
    expect(String(response.payload.message)).toContain(`Add to items[]: ${ROOT_KEY}.`);
    expect(trashChatCount()).toBe(0);
  });

  it("still takes the documented key spelling", async () => {
    const response = await move({
      type: "chat",
      key: ROOT_KEY,
      sessionId: "sid-root",
      items: [{ key: CHILD_KEY, sessionId: "sid-child" }],
    });
    expect(response.ok).toBe(true);
    expect(trashChatCount()).toBe(2);
  });

  it("refuses the root alone and says exactly which chat to add", async () => {
    const response = await move({ type: "chat", key: ROOT_KEY, sessionId: "sid-root" });
    expect(response.ok).toBe(false);
    expect(response.payload.error).toBe("trash_chat_tree_incomplete");
    const message = String(response.payload.message);
    expect(message).toContain("Nothing was moved: items[] must name every chat in the linked tree and nothing else");
    expect(message).toContain(`Add to items[]: ${CHILD_KEY}.`);
    // The raw lists stay on the message for the callers that already parse them.
    expect(message).toContain(`before_prepare:missing=${CHILD_KEY}:extra=none`);
    expect(trashChatCount()).toBe(0);
  });

  it("names a chat that is not in the tree as the one to remove", async () => {
    const response = await move({
      type: "chat",
      key: ROOT_KEY,
      sessionId: "sid-root",
      items: [
        { sessionKey: CHILD_KEY, sessionId: "sid-child" },
        { sessionKey: STRANGER_KEY, sessionId: "sid-stranger" },
      ],
    });
    expect(response.ok).toBe(false);
    expect(response.payload.error).toBe("trash_chat_tree_incomplete");
    expect(String(response.payload.message)).toContain(`Remove from items[] (not in this tree): ${STRANGER_KEY}.`);
    expect(String(response.payload.message)).not.toContain("Add to items[]");
    expect(trashChatCount()).toBe(0);
  });
});
