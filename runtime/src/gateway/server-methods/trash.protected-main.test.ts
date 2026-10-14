import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * local-ai #5. The main chat (`agent:main:main`) is protected: `sessions.delete`
 * refuses it, but `trash.move` took it. Once there it could be neither deleted
 * nor restored (its live generation had moved on, so the snapshot no longer
 * matched), and it blocked emptying Trash. Move now refuses it, and a row that
 * got in before the guard restores on the live chat's terms.
 */
const sessionStoreMocks = vi.hoisted(() => ({
  get: vi.fn<(storePath: string, sessionKey: string) => unknown>(() => undefined),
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
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("../../sessions/session-title-authority.js", () => ({
  refreshAuthoritativeSessionTitleCache: vi.fn(),
}));
vi.mock("../session-utils.js", () => ({
  loadSessionGroup: (params: { sessionKey: string }) => ({
    rootKey: params.sessionKey,
    activeKey: params.sessionKey,
    members: [
      { key: params.sessionKey, sessionId: "sid-live", agentId: "main", childKeys: [], role: "root", depth: 0 },
    ],
  }),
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
import { CHAT_TRASH_TYPE, isProtectedChatKey, trashChatCount, trashChatList } from "../../trash/chat-trash.js";
import { putTrashItem } from "../../trash/store.js";
import { trashHandlers } from "./trash.js";

const MAIN_KEY = "agent:main:main";
const OTHER_KEY = "agent:main:aa:aaaaaaaa-1111-2222-3333-444444444444";

type Response = { ok: boolean; payload: Record<string, unknown> };

async function call(method: "trash.move" | "trash.restore", params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  await trashHandlers[method]({
    params,
    respond: (ok: boolean, payload: Record<string, unknown>) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error(`${method} did not respond`);
  }
  return response;
}

function seedCatalogueRow(sessionKey: string, sessionId: string, deletedAt: string | null = null): void {
  const timestamp = "2026-10-06T18:00:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, "main", DEFAULT_PROJECT_ID, sessionKey, timestamp, timestamp, deletedAt);
}

function indexedRow(sessionKey: string): { sessionId: string; deletedAt: string | null } | undefined {
  return getChatCatalogDb()
    .prepare("SELECT sessionId, deletedAt FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as { sessionId: string; deletedAt: string | null } | undefined;
}

/** A Trash row captured from an older generation of the chat, as a pre-guard move left it. */
function seedTrashedMain(capturedSessionId: string): void {
  putTrashItem({
    entityType: CHAT_TRASH_TYPE,
    entityKey: MAIN_KEY,
    parentKey: null,
    parentRelation: null,
    projectId: DEFAULT_PROJECT_ID,
    title: "Main",
    deletedAt: "2026-10-06T18:00:00.000Z",
    snapshot: {
      version: 1,
      capturedAt: "2026-10-06T18:00:00.000Z",
      sessionKey: MAIN_KEY,
      agentId: "main",
      currentSessionId: capturedSessionId,
      parent: null,
      generationIds: [capturedSessionId],
      generations: [
        {
          sessionId: capturedSessionId,
          candidatePaths: [`/test-state/agents/main/sessions/${capturedSessionId}.jsonl`],
          headerTimestamp: "2026-10-06T18:00:00.000Z",
          headerTimestampMs: Date.parse("2026-10-06T18:00:00.000Z"),
          variants: [],
        },
      ],
      lineageStatus: "complete",
      missing: [],
      probeErrors: [],
      issues: [],
    } as never,
  });
}

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-protected-main-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.get.mockReturnValue(undefined);
  getChatCatalogDb();
  getOrchestrationDb();
});

afterEach(() => {
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("the main chat and Trash", () => {
  it("names the main session as protected, and nothing else", () => {
    expect(isProtectedChatKey(MAIN_KEY)).toBe(true);
    expect(isProtectedChatKey("Agent:Main:Main ")).toBe(true);
    expect(isProtectedChatKey(OTHER_KEY)).toBe(false);
    expect(isProtectedChatKey("")).toBe(false);
  });

  it("refuses to move the main chat to Trash, as the root or among the items", async () => {
    seedCatalogueRow(MAIN_KEY, "sid-live");
    seedCatalogueRow(OTHER_KEY, "sid-other");

    const asRoot = await call("trash.move", { type: "chat", key: MAIN_KEY, sessionId: "sid-live" });
    expect(asRoot.ok).toBe(false);
    expect(asRoot.payload.error).toBe("trash_chat_protected");
    expect(String(asRoot.payload.message)).toContain("protected");

    const amongItems = await call("trash.move", {
      type: "chat",
      key: OTHER_KEY,
      sessionId: "sid-other",
      items: [{ key: MAIN_KEY, sessionId: "sid-live" }],
    });
    expect(amongItems.ok).toBe(false);
    expect(amongItems.payload.error).toBe("trash_chat_protected");

    expect(trashChatCount()).toBe(0);
    expect(indexedRow(MAIN_KEY)?.deletedAt).toBeNull();
  });

  it("restores a main chat that got into Trash before the guard, on the live generation, and drops the row", async () => {
    // The chat moved on to a newer generation while the stale row sat in Trash:
    // the ordinary restore refused with trash_restore_generation_conflict.
    seedCatalogueRow(MAIN_KEY, "sid-live", "2026-10-06T18:00:00.000Z");
    seedTrashedMain("sid-captured-earlier");
    expect(trashChatList().map((row) => row.sessionKey)).toEqual([MAIN_KEY]);

    const restored = await call("trash.restore", { type: "chat", key: MAIN_KEY });

    expect(restored.ok).toBe(true);
    expect(restored.payload.restored).toBe(true);
    expect(trashChatCount()).toBe(0);
    expect(indexedRow(MAIN_KEY)).toEqual({ sessionId: "sid-live", deletedAt: null });
  });
});
