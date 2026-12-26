import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexGetSessionId, sessionIndexOnMessage } from "../../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../../chat-catalog/store.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, updateLastRoute } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { trashHandlers } from "../../gateway/server-methods/trash.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { getTrashItem } from "../../trash/store.js";
import { initSessionState } from "./session.js";

/**
 * A channel chat whose row its channel made before the first message opened it, as WhatsApp does with a group's last
 * route, can go to Trash before the model has answered.
 *
 * Real here: the session store, the chat catalogue, Trash and its handler, each in a temp state folder. The turn stops
 * where the model would be asked.
 */

const SESSION_KEY = "agent:main:whatsapp:group:12036300000000777@g.us";
const GROUP = "12036300000000777@g.us";

let root = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-opened-early-trash-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = root;
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
  clearConfigCache();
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
  fs.rmSync(root, { recursive: true, force: true });
});

async function moveToTrash() {
  let response: { ok: boolean; payload?: unknown } | undefined;
  await trashHandlers["trash.move"]({
    params: { type: "chat", key: SESSION_KEY },
    respond: (ok: boolean, payload?: unknown) => {
      response = { ok, payload };
    },
  } as never);
  return response;
}

describe("a channel chat whose row was there before its first message", () => {
  it("names its session id in the catalogue as it opens, so Trash takes it before the first answer", async () => {
    const cfg: PlayerOneConfig = {};
    await updateLastRoute({
      storePath: resolveStorePath(undefined, { agentId: "main" }),
      sessionKey: SESSION_KEY,
      deliveryContext: { channel: "whatsapp", to: GROUP, accountId: "default" },
    });

    const opened = await initSessionState({
      ctx: {
        Body: "@arc hello",
        SessionKey: SESSION_KEY,
        ChatType: "group",
        Provider: "whatsapp",
        Surface: "whatsapp",
        From: GROUP,
        To: GROUP,
      },
      cfg,
      commandAuthorized: true,
    });
    // No `session_start` for it, which is what used to leave the id out.
    expect(opened.isNewSession).toBe(false);
    // The turn's start: the message in the catalogue, the transcript on disk.
    sessionIndexOnMessage({ sessionKey: SESSION_KEY, text: "@arc hello", role: "user", agentId: "main" });
    await ensureAppendableSession(SESSION_KEY);

    expect(sessionIndexGetSessionId(SESSION_KEY)).toBe(opened.sessionId);
    expect(await moveToTrash()).toMatchObject({ ok: true, payload: { moved: true } });
    expect(getTrashItem("chat", SESSION_KEY)).toMatchObject({ entityKey: SESSION_KEY });
  });
});
