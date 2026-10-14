import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A brand-new webchat chat can be moved to Trash from the start of its first
 * turn (#839).
 *
 * The browser sends a chat's messages through the `agent` door. The channel
 * door (`initSessionState`) fires `session_start` for a new session, and that
 * hook writes the chat's session id into its catalogue row; the `agent` door
 * fires no `session_start`, so the row the browser's project assignment made
 * kept the empty id until the turn's first `llm_output` self-healed it. For
 * that whole window `trash.move` found the catalogue naming no generation while
 * the session store named one, and refused the chat as
 * `trash_chat_session_id_missing`. On mai a probe deleting its chat about three
 * seconds after the send was refused; seconds later the same call succeeded.
 *
 * Real here: the `agent` handler up to the point it hands the turn over, the
 * session store, the chat catalogue, the project assignment and Trash (each in
 * a temp state directory), and the `trash.move` handler. Doubled: only the turn
 * itself, which is not under test and would need a model.
 */

const mocks = vi.hoisted(() => ({
  agentCommand: vi.fn(async () => ({ payloads: [], meta: {} })),
}));

vi.mock("../../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/agent.js")>()),
  agentCommand: mocks.agentCommand,
  agentCommandFromIngress: mocks.agentCommand,
}));

import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
} from "../../chat-catalog/store.js";
import { clearConfigCache } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { getTrashItem } from "../../trash/store.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { agentHandlers } from "./agent.js";
import { sessionIndexHandlers } from "./session-index.js";
import { trashHandlers } from "./trash.js";

let tempRoot = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-new-chat-trash-"));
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

type Handler = (options: Record<string, unknown>) => Promise<void> | void;

async function invoke(handlers: Record<string, unknown>, method: string, params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await (handlers[method] as Handler)({
    params,
    respond(ok: boolean, payload?: unknown, error?: unknown) {
      response = { ok, payload, error };
    },
  });
  return response;
}

/** The browser's first send of a new chat, as `useChatSync` makes it. */
async function sendFirstMessage(sessionKey: string) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: {
      message: "jump probe, please reply ok",
      sessionKey,
      agentId: "main",
      idempotencyKey: "first-send-839",
    },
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
    req: { id: "req-first-send-839" } as never,
  });
  return respond;
}

describe("a new webchat chat and Trash (#839)", () => {
  it("names its session id in the catalogue from the first send, so trash.move takes it straight away", async () => {
    const sessionKey = "agent:main:aa:new-chat-trash-839";
    // The browser files a new chat under the open project before its first send.
    expect(
      await invoke(sessionIndexHandlers, "session_index.assignInitial", { sessionKey, projectId: DEFAULT_PROJECT_ID }),
    ).toMatchObject({ ok: true });
    expect(catalogueSessionId(sessionKey)).toBe("");

    const respond = await sendFirstMessage(sessionKey);
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ status: "accepted" }),
      undefined,
      expect.anything(),
    );
    const stored = loadSessionEntry(sessionKey).entry?.sessionId;
    expect(stored).toBeTruthy();
    // Before the fix the row still held "" here, and until the turn's first
    // llm_output.
    expect(catalogueSessionId(sessionKey)).toBe(stored);

    // The run's start puts the generation's transcript on disk
    // (prepareSessionManagerForRun); the turn itself is doubled, so do the same.
    await ensureAppendableSession(sessionKey);

    // What the sidebar's Delete sends.
    const moved = await invoke(trashHandlers, "trash.move", { type: "chat", key: sessionKey });
    // Before the fix: `trash_chat_session_id_missing:<key>`.
    expect(JSON.stringify(moved)).not.toContain("trash_chat_session_id_missing");
    expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
    expect(getTrashItem("chat", sessionKey)).toMatchObject({ entityKey: sessionKey });
  });

  it("names it for a chat the browser did not file under a project first", async () => {
    const sessionKey = "agent:main:aa:new-chat-trash-839-unfiled";
    await sendFirstMessage(sessionKey);
    const stored = loadSessionEntry(sessionKey).entry?.sessionId;
    expect(stored).toBeTruthy();
    expect(catalogueSessionId(sessionKey)).toBe(stored);
  });
});
