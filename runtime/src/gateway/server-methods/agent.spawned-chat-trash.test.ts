import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A chat that spawned an ACP coding session can be moved to Trash with its
 * child (#861).
 *
 * `spawnAcpDirect` creates the child with `sessions.patch` and then gives it
 * its first turn through the `agent` door. Only a brand-new session had its
 * id written into the catalogue row there (#839); a patched one did not, and
 * an ACP child's turns run in the harness rather than the embedded runner, so
 * the `llm_output` self-heal never reached it either. On mai the child's row
 * kept `sessionId = ''` after its turn: `trash.move` refused the child
 * (`trash_chat_session_id_missing`), and the parent's move asked for the whole
 * linked tree with session ids, which the catalogue could not give.
 *
 * Real here: the `agent` handler up to the point it hands the turn over, the
 * session store, the chat catalogue and Trash (each in a temp state
 * directory), and the `trash.move` handler. Doubled: only the turns
 * themselves. The child is the row `spawnAcpDirect` leaves before its first
 * turn: its `sessions.patch` entry (`spawnedBy`, `rootSessionKey`) plus the
 * `acp` metadata and transcript header the runtime initialisation writes.
 */

const mocks = vi.hoisted(() => ({
  agentCommand: vi.fn(async () => ({ payloads: [], meta: {} })),
}));

vi.mock("../../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/agent.js")>()),
  agentCommand: mocks.agentCommand,
  agentCommandFromIngress: mocks.agentCommand,
}));

import { sessionIndexOnMessage } from "../../chat-catalog/session-index.js";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION } from "../../config/sessions/types.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { getTrashItem } from "../../trash/store.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { agentHandlers } from "./agent.js";
import { trashHandlers } from "./trash.js";

const PARENT = "agent:main:aa:spawner-861";
const CHILD = "agent:codex:acp:11ee87f3-0000-4000-8000-000000000861";

let tempRoot = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-spawned-chat-trash-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  clearConfigCache();
  mocks.agentCommand.mockClear();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function catalogueSessionId(sessionKey: string): string | undefined {
  const row = getChatCatalogDb().prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(sessionKey) as
    | { sessionId: string }
    | undefined;
  return row?.sessionId;
}

async function sendTurn(sessionKey: string, idempotencyKey: string) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { message: "do the work", sessionKey, idempotencyKey },
    respond,
    context: {
      dedupe: new Map(),
      deps: {} as never,
      logGateway: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      chatAbortControllers: new Map(),
      addChatRun: vi.fn(),
      registerToolEventRecipient: vi.fn(),
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      broadcastToConnIds: vi.fn(),
    } as never,
    client: null,
    isWebchatConnect: () => false,
    req: { id: `req-${idempotencyKey}` } as never,
  });
  expect(respond).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ status: "accepted" }),
    undefined,
    expect.anything(),
  );
}

async function invokeTrash(method: string, params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: unknown } | undefined;
  await trashHandlers[method]({
    params,
    respond(ok: boolean, payload?: unknown) {
      response = { ok, payload };
    },
  } as never);
  return response;
}

/** The child as `spawnAcpDirect` leaves it before its first turn. */
async function seedAcpChild(): Promise<string> {
  const storePath = resolveStorePath(undefined, { agentId: "codex" });
  const sessionId = "0f1e2d3c-0000-4000-8000-000000000861";
  await SessionStore.upsert(storePath, CHILD, {
    sessionId,
    // What `sessions.patch` stamps on the entry it creates.
    playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
    updatedAt: Date.now(),
    spawnedBy: PARENT,
    rootSessionKey: PARENT,
    acp: {
      backend: "acpx",
      agent: "codex",
      runtimeSessionName: "codex-861",
      mode: "persistent",
      state: "idle",
      lastActivityAt: Date.now(),
    },
  } as SessionEntry);
  // The runtime initialisation seeds the child's transcript header.
  await ensureAppendableSession(CHILD);
  return sessionId;
}

describe("a chat that spawned an ACP session, and Trash (#861)", () => {
  it("names the child's session id in the catalogue from its first turn, and the parent-and-child tree moves to Trash", async () => {
    await sendTurn(PARENT, "parent-first-send-861");
    await ensureAppendableSession(PARENT);
    const parentSessionId = loadSessionEntry(PARENT).entry?.sessionId;
    expect(catalogueSessionId(PARENT)).toBe(parentSessionId);

    const childSessionId = await seedAcpChild();
    // The spawn's first turn for the child. Before the fix the row kept "".
    await sendTurn(CHILD, "child-first-turn-861");
    // The child's messages land as the harness replies.
    sessionIndexOnMessage({ sessionKey: CHILD, text: "do the work", role: "user", agentId: "codex" });
    sessionIndexOnMessage({ sessionKey: CHILD, text: "done", role: "assistant", agentId: "codex" });
    expect(catalogueSessionId(CHILD)).toBe(childSessionId);

    // The sidebar's Delete on the parent: the tree, each chat with the
    // session id the catalogue names.
    const moved = await invokeTrash("trash.move", {
      type: "chat",
      key: PARENT,
      items: [{ key: CHILD, sessionId: catalogueSessionId(CHILD), parentKey: PARENT, parentRelation: "spawnedBy" }],
    });
    expect(JSON.stringify(moved)).not.toContain("trash_chat_session_id_missing");
    expect(JSON.stringify(moved)).not.toContain("trash_chat_tree_incomplete");
    expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
    expect(getTrashItem("chat", PARENT)).toMatchObject({ entityKey: PARENT });
    expect(getTrashItem("chat", CHILD)).toMatchObject({ entityKey: CHILD, parentKey: PARENT });
  });

  it("leaves a row that already names a generation alone", async () => {
    const childSessionId = await seedAcpChild();
    await sendTurn(CHILD, "child-first-turn-861b");
    expect(catalogueSessionId(CHILD)).toBe(childSessionId);
    // A later turn on the same chat reads the row and writes nothing.
    const before = getChatCatalogDb().prepare("SELECT updatedAt FROM session_index WHERE sessionKey = ?").get(CHILD);
    await sendTurn(CHILD, "child-second-turn-861b");
    const after = getChatCatalogDb().prepare("SELECT updatedAt FROM session_index WHERE sessionKey = ?").get(CHILD);
    expect(after).toEqual(before);
  });
});
