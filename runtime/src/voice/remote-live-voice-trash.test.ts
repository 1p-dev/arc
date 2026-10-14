import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A Fast voice chat can be moved to Trash (#835).
 *
 * A Fast voice call runs no agent turn (#822), so the prime makes a fresh chat
 * itself, and every line of the call is then written into it. On mai the first
 * such chat's catalogue row had an empty session id, while the session store
 * named one: `trash.move` refused it (`trash_chat_session_id_missing`) and it
 * could only be deleted by passing the session id by hand. The turn the prime
 * used to run had written the id into the row at `session_start`.
 *
 * Real here: the session store, the chat catalogue and Trash (each in a temp
 * state directory), the prime, the Fast voice line writer and the `trash.move`
 * handler. Doubled: only the skill pin, which loads a skill file.
 */

vi.mock("./remote-live-voice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./remote-live-voice.js")>()),
  pinRemoteLiveVoiceSkill: vi.fn(),
}));

import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { trashHandlers } from "../gateway/server-methods/trash.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { getTrashItem } from "../trash/store.js";
import { appendRealtimeVoiceTranscript } from "./realtime-transcript.js";
import { endVoiceSession, primeVoiceCall, startVoiceSession } from "./sessions.js";

const AGENT_ID = "main";

let tempRoot = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-fast-voice-trash-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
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
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function catalogueSessionId(sessionKey: string): string | undefined {
  const row = getChatCatalogDb().prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(sessionKey) as
    | { sessionId: string }
    | undefined;
  return row?.sessionId;
}

async function invoke(method: string, params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await trashHandlers[method]({
    params,
    respond(ok: boolean, payload?: unknown, error?: unknown) {
      response = { ok, payload, error };
    },
  } as never);
  return response;
}

describe("a Fast voice chat and Trash (#835)", () => {
  it("is made with its session id in the catalogue, and moves to Trash through trash.move", async () => {
    const sessionKey = `agent:${AGENT_ID}:voice:fast-voice-trash-1`;
    const session = startVoiceSession({
      agentId: AGENT_ID,
      callId: "fast-voice-trash-1",
      sessionKey,
      sttProvider: "fixture-voice",
      ttsProvider: "fixture-voice",
      realtimeMode: true,
      realtimeProvider: "fixture-voice",
      realtimeModel: "fixture-voice-model",
    });
    try {
      await primeVoiceCall(session);
      const line = appendRealtimeVoiceTranscript({
        sessionKey,
        callId: session.callId,
        instanceId: session.instanceId,
        role: "user",
        text: "Can you hear me?",
        seq: 0,
      });
      expect(line).toMatchObject({ status: "appended" });
    } finally {
      endVoiceSession({ sessionKey });
    }

    const stored = loadSessionEntry(sessionKey).entry?.sessionId;
    expect(stored).toBeTruthy();
    // The row names the chat's generation, as a run-made chat's does; read
    // before the move, which removes the row.
    const indexed = catalogueSessionId(sessionKey);

    // What the sidebar's Delete sends.
    const moved = await invoke("trash.move", { type: "chat", key: sessionKey });
    // Before #835's fix the refusal was `trash_chat_session_id_missing:<key>`.
    expect(JSON.stringify(moved?.payload)).not.toContain('"error"');
    expect(moved).toMatchObject({ ok: true });
    expect(getTrashItem("chat", sessionKey)).toMatchObject({ entityKey: sessionKey });
    expect(indexed).toBe(stored);
  });
});
