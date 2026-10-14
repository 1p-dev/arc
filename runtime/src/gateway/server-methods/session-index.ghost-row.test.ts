import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The row `session_index.assignInitial` leaves behind when the key never
 * becomes a session.
 *
 * The 0.3.206 integration-2 probe on mai stamped a project onto
 * `agent:agent-test-1:probe-int2-cron-...` before the chat existed, and the chat
 * never ran. The assignment writes a catalogue row -- `sessionId` is the column
 * default `''` -- and from there nothing could remove it (finding 4):
 * `trash.move` answered `{ok:true, moved:false, alreadyAbsent:true}` and left it,
 * `session_index.delete` refused `verified_trash_move_required`,
 * `session_index.purge` refused, and `trash.purge` refused for want of a
 * verified move. An inert project row that no verb could delete.
 *
 * It is deletable now because the delete path proves both facts itself, from
 * the runtime's own authorities: no session behind the key, and no chat linked
 * to it. Everything else still redirects to `trash.move`, which is the only
 * thing that can move a tree.
 */

const sessionStoreMocks = vi.hoisted(() => ({
  get: vi.fn<(storePath: string, sessionKey: string) => unknown>(() => undefined),
}));

const sessionGroupMocks = vi.hoisted(() => ({
  loadSessionGroup: vi.fn<(sessionKey: string) => unknown>(),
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

vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionGroup: (sessionKey: string) => sessionGroupMocks.loadSessionGroup(sessionKey),
}));

vi.mock("../../infra/domain-events/publishers.js", () => ({
  emitSessionIndexRead: vi.fn(),
  emitSessionIndexReadScope: vi.fn(),
  emitSessionIndexUpdated: vi.fn(),
}));

import {
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
  closeChatCatalogDbForTests,
} from "../../chat-catalog/store.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { createProject, getSessionProjectId } from "../../projects/store.js";
import { trashChatMoveTreeResult } from "../../trash/chat-trash.js";
import { sessionIndexHandlers } from "./session-index.js";

const GHOST_KEY = "agent:agent-test-1:probe-int2-cron-1788817397";

let directory = "";
let projectId = "";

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

/** A group holding this key and nothing else: no parent, no children. */
function groupOfOne(sessionKey: string) {
  return {
    rootKey: sessionKey,
    activeKey: sessionKey,
    members: [{ key: sessionKey, sessionId: "", agentId: "agent-test-1", childKeys: [], role: "root", depth: 0 }],
  };
}

function indexedRow(sessionKey: string): { sessionId: string; projectId: string } | undefined {
  return getChatCatalogDb()
    .prepare("SELECT sessionId, projectId FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as { sessionId: string; projectId: string } | undefined;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-ghost-row-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
  setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.get.mockReturnValue(undefined);
  sessionGroupMocks.loadSessionGroup.mockReset();
  sessionGroupMocks.loadSessionGroup.mockImplementation((sessionKey: string) => groupOfOne(sessionKey));
  // Both stores are opened lazily; touch them so the schema exists.
  getChatCatalogDb();
  getOrchestrationDb();
  projectId = createProject({ name: "Probe" }).id;
});

afterEach(() => {
  closeChatCatalogDbForTests();
  closeOrchestrationDb();
  setChatCatalogDbPathForTests(null);
  setOrchestrationDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("the probe's sequence, end to end", () => {
  it("assigns a project to a key that never becomes a session, and then deletes the row it left", async () => {
    // 1. The stamp. This is the whole of what created the ghost.
    const assigned = await call("session_index.assignInitial", { sessionKey: GHOST_KEY, projectId });
    expect(assigned.ok).toBe(true);
    expect(indexedRow(GHOST_KEY)).toMatchObject({ sessionId: "", projectId });
    expect(getSessionProjectId(GHOST_KEY)).toBe(projectId);

    // 2. `trash.move`, exactly as the probe called it: the chat is already
    // absent, so nothing is moved and the catalogue row survives.
    const move = trashChatMoveTreeResult(GHOST_KEY, [], (key) => groupOfOne(key) as never);
    expect(move.alreadyAbsentKeys).toEqual([GHOST_KEY]);
    expect(move.items).toEqual([]);
    expect(indexedRow(GHOST_KEY)).toBeDefined();

    // 3. The delete that used to refuse. Both facts are proven server-side, so
    // it removes the row instead of naming another verb.
    const deleted = await call("session_index.delete", { sessionKey: GHOST_KEY });
    expect(deleted.ok).toBe(true);
    expect(deleted.payload).toMatchObject({ ok: true, removed: true, sessionKeys: [GHOST_KEY] });

    // 4. Gone: out of the catalogue and out of the project it was listed under.
    expect(indexedRow(GHOST_KEY)).toBeUndefined();
    expect(getSessionProjectId(GHOST_KEY)).not.toBe(projectId);
  });

  it("is idempotent: a second delete has no row to remove and says so", async () => {
    await call("session_index.assignInitial", { sessionKey: GHOST_KEY, projectId });
    await call("session_index.delete", { sessionKey: GHOST_KEY });

    const again = await call("session_index.delete", { sessionKey: GHOST_KEY });
    expect(again.ok).toBe(false);
    expect(again.payload.error).toBe("verified_trash_move_required");
    expect(String(again.payload.message)).toContain("no_row");
  });
});

describe("everything that is not a ghost row still redirects", () => {
  it("refuses a row with a chat linked to it, and names the count", async () => {
    await call("session_index.assignInitial", { sessionKey: GHOST_KEY, projectId });
    sessionGroupMocks.loadSessionGroup.mockImplementation((sessionKey: string) => ({
      rootKey: sessionKey,
      activeKey: sessionKey,
      members: [
        { key: sessionKey, sessionId: "", agentId: "agent-test-1", childKeys: ["child"], role: "root", depth: 0 },
        {
          key: `${sessionKey}:subagent:4f39e0d9`,
          sessionId: "",
          agentId: "agent-test-1",
          parentKey: sessionKey,
          childKeys: [],
          role: "child",
          depth: 1,
        },
      ],
    }));

    const response = await call("session_index.delete", { sessionKey: GHOST_KEY });

    expect(response.ok).toBe(false);
    expect(response.payload.error).toBe("verified_trash_move_required");
    expect(String(response.payload.message)).toContain("linked_chats:1");
    expect(String(response.payload.message)).toContain("trash.move");
    // The row is untouched.
    expect(indexedRow(GHOST_KEY)).toBeDefined();
  });

  it("refuses a row that has a generation bound into it", async () => {
    await call("session_index.assignInitial", { sessionKey: GHOST_KEY, projectId });
    getChatCatalogDb()
      .prepare("UPDATE session_index SET sessionId = ? WHERE sessionKey = ?")
      .run("11111111-2222-3333-4444-555555555555", GHOST_KEY);

    const response = await call("session_index.delete", { sessionKey: GHOST_KEY });

    expect(response.ok).toBe(false);
    expect(response.payload.error).toBe("verified_trash_move_required");
    expect(String(response.payload.message)).toContain("generation_bound");
    expect(indexedRow(GHOST_KEY)).toBeDefined();
  });

  it("refuses when the runtime store still knows a session at the key", async () => {
    await call("session_index.assignInitial", { sessionKey: GHOST_KEY, projectId });
    sessionGroupMocks.loadSessionGroup.mockImplementation((sessionKey: string) => ({
      rootKey: sessionKey,
      activeKey: sessionKey,
      members: [
        {
          key: sessionKey,
          sessionId: "99999999-2222-3333-4444-555555555555",
          agentId: "agent-test-1",
          childKeys: [],
          role: "root",
          depth: 0,
        },
      ],
    }));

    const response = await call("session_index.delete", { sessionKey: GHOST_KEY });

    expect(response.ok).toBe(false);
    expect(String(response.payload.message)).toContain("runtime_session_present");
    expect(indexedRow(GHOST_KEY)).toBeDefined();
  });
});
