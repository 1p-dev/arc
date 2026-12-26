/**
 * What the web page gets for a chat of the voice-call plugin, which stores it under `voice:<number>`. The page asks
 * only for keys that begin with `agent:` (`parseChatRoute` in `ui/src/lib/chat-routes.ts`). The session store, the
 * transcript and its index are real, in a temp state directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { createSessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION } from "../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { chatHistoryPageHandlers } from "./server-methods/chat-history-page.js";
import { sessionMessagesOpenHandlers } from "./server-methods/session-messages-open.js";
import type { GatewayRequestHandlers } from "./server-methods/types.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

const PHONE = "voice:15550001234";
const PHONE_IN_FULL = "agent:main:voice:15550001234";
const ORDINARY = "agent:main:aa:0b7f3c1e-0d3e-4b8e-9a53-2f4c5d6e7f80";
const WORDS = "What time do you open?";

let root = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "phone-chat-open-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = root;
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  setChatCatalogDbPathForTests(path.join(root, "catalog.db"));
  setSessionsDbPathForTests(path.join(root, "sessions.db"));
  clearConfigCache();
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(root, { recursive: true, force: true });
});

/** A chat with one message, its row stored under exactly this key. */
async function chatWithWords(storedKey: string): Promise<void> {
  const { storePath } = loadSessionEntry(storedKey);
  const sessionId = "sid-with-words";
  const sessionFile = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
  const playerOneSessionVersion = CURRENT_PLAYER_ONE_SESSION_VERSION;
  const message = { role: "user", content: [{ type: "text", text: WORDS }], timestamp: "2026-12-01T10:00:00.000Z" };
  const lines = [
    createSessionTranscriptHeader({ sessionId, playerOneSessionVersion }),
    { id: "u1", parentId: null, type: "message", message },
  ];
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
  await SessionStore.upsert(storePath, storedKey, { sessionId, sessionFile, playerOneSessionVersion, updatedAt: 1 });
}

async function ask(handlers: GatewayRequestHandlers, method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  await handlers[method]({
    req: { type: "req", id: "1", method, params },
    params,
    respond,
    client: { connId: "page" },
    isWebchatConnect: () => false,
    context: { subscribeSessionMessageEvents: () => true, unsubscribeSessionMessageEvents: () => {} },
  } as never);
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error };
}

const open = (key: string) => ask(sessionMessagesOpenHandlers, "sessions.messages.open", { key });
const readPage = (sessionKey: string) => ask(chatHistoryPageHandlers, "chat.history.page", { sessionKey });

describe("a chat opened from the web page", () => {
  it("comes with its conversation when it is stored under its full key", async () => {
    await chatWithWords(ORDINARY);
    const opened = await open(ORDINARY);
    expect(opened.ok).toBe(true);
    expect(JSON.stringify(opened.payload.history.messages)).toContain(WORDS);
  });

  // A known fault, written down as it is: the conversation below exists and the page doesn't get it. The change that
  // lets the page open phone chats turns these expectations round.
  it("comes empty, as a chat not begun, when it is a phone chat under its short key", async () => {
    await chatWithWords(PHONE);
    // `sessions.messages.open` reads the full key whichever one it is given.
    for (const key of [PHONE_IN_FULL, PHONE]) {
      const opened = await open(key);
      expect(opened.ok, key).toBe(true);
      expect(opened.payload, key).toMatchObject({ key: PHONE_IN_FULL, sessionPending: true });
      expect(opened.payload, key).not.toHaveProperty("history");
    }
    expect(await readPage(PHONE_IN_FULL)).toMatchObject({
      ok: false,
      error: { details: { reason: "session_not_found" } },
    });
    const underItsOwnKey = await readPage(PHONE);
    expect(underItsOwnKey.ok).toBe(true);
    expect(JSON.stringify(underItsOwnKey.payload.messages)).toContain(WORDS);
  });
});
