import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A chat created and never run.
 *
 * `chat.send` / `sessions.create` write a catalogue row whose `sessionId` is
 * the column default `''`, and a turn binds a generation into it later
 * (`bindChatSessionIdentity` -> "bound_blank"). Until then the row is a
 * legitimate provisional state with nothing on disk behind it. The 0.3.202
 * shakedown (N8) left three of them on the tenant because neither route could
 * remove one: `trash.move` refused `trash_chat_session_id_missing` and
 * `session_index.delete` redirects to `trash.move`.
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
  CHAT_TRASH_TYPE,
  trashChatFinalizeAlreadyAbsentTree,
  trashChatMoveTreeResult,
  type TrashChatMoveResult,
} from "./chat-trash.js";
import { getTrashItem } from "./store.js";

const UNBOUND_KEY = "agent:general:dashboard:bddf7078-c4a2-4af2-9e3a-6dce68e0fb12";
const BOUND_KEY = "agent:general:dashboard:11111111-2222-3333-4444-555555555555";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-trash-unbound-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.get.mockReturnValue(undefined);
  // Both stores are opened lazily; touch them so the schema exists.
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

/** A catalogue row exactly as the runtime writes one for a chat with no turn. */
function seedCatalogueRow(sessionKey: string, sessionId: string, title: string): void {
  const timestamp = "2026-09-07T04:14:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, projectId, title, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey, sessionId, "general", DEFAULT_PROJECT_ID, title, timestamp, timestamp);
}

function indexedRow(sessionKey: string): { sessionId: string } | undefined {
  return getChatCatalogDb().prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(sessionKey) as
    | { sessionId: string }
    | undefined;
}

function move(sessionKey: string): TrashChatMoveResult {
  return trashChatMoveTreeResult(sessionKey, [], (key) => ({
    rootKey: key,
    activeKey: key,
    members: [{ key, sessionId: "", agentId: "general", childKeys: [] }],
  }));
}

describe("trashing a chat that was created and never run", () => {
  it("reports it already absent instead of refusing trash_chat_session_id_missing", () => {
    seedCatalogueRow(UNBOUND_KEY, "", "Probe chat");

    const result = move(UNBOUND_KEY);

    expect(result.alreadyAbsentKeys).toEqual([UNBOUND_KEY]);
    expect(result.items).toEqual([]);
    expect(result.alreadyAbsentItems).toEqual([
      expect.objectContaining({ key: UNBOUND_KEY, sessionId: "", agentId: "general", title: "Probe chat" }),
    ]);
    // Nothing is stored in trash_index on this path. A stored record with an
    // empty currentSessionId would match every other unbound row through the
    // catalogue's generation join and hide chats nobody trashed.
    expect(getTrashItem(CHAT_TRASH_TYPE, UNBOUND_KEY)).toBeNull();
    // The catalogue row survives the first call; cleanupAbsent removes it.
    expect(indexedRow(UNBOUND_KEY)?.sessionId).toBe("");
  });

  it("removes the catalogue row through the already-absent cleanup, and reads gone afterwards", () => {
    seedCatalogueRow(UNBOUND_KEY, "", "Probe chat");

    const result = move(UNBOUND_KEY);
    const removed = trashChatFinalizeAlreadyAbsentTree(UNBOUND_KEY, [], result.alreadyAbsentKeys);

    expect(removed).toEqual([UNBOUND_KEY]);
    expect(indexedRow(UNBOUND_KEY)).toBeUndefined();
  });

  it("refuses when the runtime store does know a generation for the key", () => {
    seedCatalogueRow(UNBOUND_KEY, "", "Probe chat");
    // The catalogue has fallen behind a real chat: not an unbound row, and not
    // ours to remove.
    sessionStoreMocks.get.mockReturnValue({ sessionId: "live-generation" });

    expect(() => move(UNBOUND_KEY)).toThrow(/^trash_chat_session_id_missing:/);
    expect(indexedRow(UNBOUND_KEY)?.sessionId).toBe("");
  });

  it("refuses when the authoritative session group names a generation the catalogue lacks", () => {
    seedCatalogueRow(UNBOUND_KEY, "", "Probe chat");
    sessionStoreMocks.get.mockReturnValue(undefined);

    // The 0.3.198 N8 case: a stale catalogue row for a chat that really exists.
    // `oc_session_index_repair` mends that; it is not an unbound chat.
    expect(() =>
      trashChatMoveTreeResult(UNBOUND_KEY, [], (key) => ({
        rootKey: key,
        activeKey: key,
        members: [{ key, sessionId: "live-generation", agentId: "general", childKeys: [] }],
      })),
    ).toThrow(/^trash_chat_session_id_missing:/);
    expect(indexedRow(UNBOUND_KEY)?.sessionId).toBe("");
  });

  it("refuses when the group probe throws, because a failed probe is not an absence", () => {
    seedCatalogueRow(UNBOUND_KEY, "", "Probe chat");

    expect(() =>
      trashChatMoveTreeResult(UNBOUND_KEY, [], () => {
        throw new Error("authoritative_session_group_unavailable");
      }),
    ).toThrow(/^trash_chat_session_id_missing:/);
    expect(indexedRow(UNBOUND_KEY)?.sessionId).toBe("");
  });

  it("treats a null group as the unbound state, which is what a chat with no runtime session gets", () => {
    seedCatalogueRow(UNBOUND_KEY, "", "Probe chat");

    const result = trashChatMoveTreeResult(UNBOUND_KEY, [], () => null);

    expect(result.alreadyAbsentKeys).toEqual([UNBOUND_KEY]);
  });

  it("refuses nothing that has a sessionId: a bound chat still takes the ordinary move", () => {
    seedCatalogueRow(BOUND_KEY, "sid-bound", "Real chat");
    sessionStoreMocks.get.mockReturnValue(undefined);

    // No transcript exists for this generation either, so the proof is
    // current_absent and the bound chat takes the same already-absent route it
    // always did -- unchanged by the unbound branch, and never refused for a
    // missing session id.
    const result = trashChatMoveTreeResult(BOUND_KEY, [{ key: BOUND_KEY, sessionId: "sid-bound" }], (key) => ({
      rootKey: key,
      activeKey: key,
      members: [{ key, sessionId: "sid-bound", agentId: "general", childKeys: [] }],
    }));

    expect(result.alreadyAbsentKeys).toEqual([BOUND_KEY]);
    expect(result.alreadyAbsentItems[0]?.sessionId).toBe("sid-bound");
  });

  it("still answers nothing-to-do for a key the catalogue has never heard of", () => {
    const result = move("agent:general:dashboard:no-such-chat");

    expect(result).toEqual({ items: [], alreadyAbsentKeys: [], alreadyAbsentItems: [] });
  });
});
