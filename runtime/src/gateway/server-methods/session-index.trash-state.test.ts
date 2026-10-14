import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The index row does not say whether a chat has been trashed.
 *
 * The int-7 probe of mai moved five chats with `trash.move`, got
 * `{"ok":true,"moved":true,"alreadyAbsent":false}` for every one, and read them
 * back in `trash.list {type:"chat"}` with their deletion timestamps -- and
 * `session_index.get` still answered `deletedAt: null, isArchived: false` for
 * each (`.local/next-stage/mai-probe-int7.md`, abnormality 3). A cleanup
 * verifier reading this method would have reported that nothing was trashed.
 *
 * `deletedAt` is the older soft-delete column, and the move deliberately leaves
 * it alone (`ensureIndexedChat` even clears it), so the fix is not to overload
 * it: the answer carries the typed Trash record's own verdict beside the row.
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
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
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
import { setTrashProofCaptureForTests, trashChatMoveTreeResult } from "../../trash/chat-trash.js";
import { sessionIndexHandlers } from "./session-index.js";

const CHAT_KEY = "agent:main:probe-int7-owner-1788864887";
const GENERATION = "11111111-2222-3333-4444-555555555555";

let directory = "";

type Response = { ok: boolean; payload: any };

async function call(method: string, params: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  const handler = (sessionIndexHandlers as Record<string, (request: unknown) => Promise<void>>)[method];
  await handler({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  } as never);
  if (!response) {
    throw new Error(`${method} answered nothing`);
  }
  return response;
}

function seedCatalogueRow(sessionKey: string, sessionId: string, title: string): void {
  const timestamp = "2026-09-08T10:56:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, "main", DEFAULT_PROJECT_ID, title, timestamp, timestamp);
}

/** A chat whose transcript is on disk: the shape that takes the real move. */
function presentProof(params: { sessionKey: string; agentId: string; currentSessionId: string }) {
  return {
    version: 1 as const,
    capturedAt: "2026-09-08T11:22:59.000Z",
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    currentSessionId: params.currentSessionId,
    parent: null,
    generationIds: [params.currentSessionId],
    generations: [
      {
        sessionId: params.currentSessionId,
        candidatePaths: [`/test-state/agents/${params.agentId}/sessions/${params.currentSessionId}.jsonl`],
        headerTimestamp: "2026-09-08T10:56:00.000Z",
        headerTimestampMs: Date.parse("2026-09-08T10:56:00.000Z"),
        variants: [],
      },
    ],
    lineageStatus: "complete" as const,
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-session-index-trash-"));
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

describe("session_index.get and the typed Trash", () => {
  it("says a live chat is not trashed", async () => {
    seedCatalogueRow(CHAT_KEY, GENERATION, "Probe chat");

    const response = await call("session_index.get", { sessionKey: CHAT_KEY });

    expect(response.ok).toBe(true);
    expect(response.payload.session).toMatchObject({ sessionKey: CHAT_KEY, trashed: false, trashedAt: null });
  });

  it("reports the chat trash.move has moved, with when it was moved", async () => {
    seedCatalogueRow(CHAT_KEY, GENERATION, "Probe chat");

    const moved = trashChatMoveTreeResult(CHAT_KEY, [{ key: CHAT_KEY, sessionId: GENERATION }], (key) => ({
      rootKey: key,
      activeKey: key,
      members: [{ key, sessionId: GENERATION, agentId: "main", childKeys: [] }],
    }));
    expect(moved.items.map((item) => item.key)).toEqual([CHAT_KEY]);

    const response = await call("session_index.get", { sessionKey: CHAT_KEY });

    expect(response.payload.session.trashed).toBe(true);
    expect(typeof response.payload.session.trashedAt).toBe("string");
    expect(response.payload.session.trashedAt).toBe(moved.items[0]?.deletedAt);
  });

  it("leaves the index's own fields exactly as they were", async () => {
    seedCatalogueRow(CHAT_KEY, GENERATION, "Probe chat");
    const before = (await call("session_index.get", { sessionKey: CHAT_KEY })).payload.session;

    trashChatMoveTreeResult(CHAT_KEY, [{ key: CHAT_KEY, sessionId: GENERATION }], (key) => ({
      rootKey: key,
      activeKey: key,
      members: [{ key, sessionId: GENERATION, agentId: "main", childKeys: [] }],
    }));

    const after = (await call("session_index.get", { sessionKey: CHAT_KEY })).payload.session;
    const { trashed: _t1, trashedAt: _a1, ...beforeFields } = before;
    const { trashed: _t2, trashedAt: _a2, ...afterFields } = after;

    expect(afterFields).toEqual(beforeFields);
    // `deletedAt` keeps its own meaning: the move never sets it, and a reader
    // that already understands the soft-delete column is unaffected.
    expect(after.deletedAt).toBeNull();
  });

  it("still answers null for a key the catalogue has never heard of", async () => {
    const response = await call("session_index.get", { sessionKey: "agent:main:no-such-chat" });

    expect(response.ok).toBe(true);
    expect(response.payload.session).toBeNull();
  });
});
