import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionIndexOnStart } from "../../chat-catalog/session-index.js";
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
import { trashHandlers } from "../../gateway/server-methods/trash.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";
import { getTrashItem } from "../../trash/store.js";
import { recordCronRunGeneration } from "./run-generation.js";

/**
 * A Trash move during an isolated cron run's first turn acts on the running
 * session, not the previous run's (#863).
 *
 * An isolated job gets a fresh session each run, and the catalogue row kept
 * naming the previous run's session until the new run's model replied. A move
 * in that window found the catalogue and the store naming different sessions.
 *
 * Real here: the session store, the chat catalogue and Trash (each in a temp
 * state directory), the recorder the run calls once its session is persisted,
 * and the `trash.move` handler. The run is its effect on the store: the
 * previous run's session replaced by a fresh one, as `resolveCronSession` with
 * `forceNew` and the pre-run persist leave it.
 */

const AGENT_ID = "main";
const JOB_KEY = "agent:main:cron:job-863";
const PREVIOUS = "0a0b0c0d-0000-4000-8000-000000000863";
const RUNNING = "1a1b1c1d-0000-4000-8000-000000000863";

let tempRoot = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-cron-generation-"));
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

/** The job's session as a run leaves it: the store names `sessionId`, and
 *  its transcript exists (the run's start writes the header). */
async function persistRunSession(sessionId: string): Promise<void> {
  const storePath = resolveStorePath(undefined, { agentId: AGENT_ID });
  await SessionStore.upsert(storePath, JOB_KEY, {
    sessionId,
    updatedAt: Date.now(),
    playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
  } as SessionEntry);
  await ensureAppendableSession(JOB_KEY);
}

async function moveToTrash() {
  let response: { ok: boolean; payload?: unknown } | undefined;
  await trashHandlers["trash.move"]({
    params: { type: "chat", key: JOB_KEY },
    respond(ok: boolean, payload?: unknown) {
      response = { ok, payload };
    },
  } as never);
  return response;
}

describe("an isolated cron run's session in the catalogue (#863)", () => {
  it("names the running session from the run's start, so a Trash move takes the running session", async () => {
    // The previous run: its session is what the catalogue names.
    await persistRunSession(PREVIOUS);
    sessionIndexOnStart({ sessionKey: JOB_KEY, sessionId: PREVIOUS, agentId: AGENT_ID });
    expect(catalogueSessionId(JOB_KEY)).toBe(PREVIOUS);

    // This run starts with a fresh session and records it before its first turn.
    await persistRunSession(RUNNING);
    const errors: unknown[] = [];
    recordCronRunGeneration({
      sessionKeys: [JOB_KEY, JOB_KEY],
      agentId: AGENT_ID,
      sessionId: RUNNING,
      playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
      onError: (error) => errors.push(error),
    });
    expect(errors).toEqual([]);
    // Before the fix the row still named PREVIOUS here, until the model replied.
    expect(catalogueSessionId(JOB_KEY)).toBe(RUNNING);

    const moved = await moveToTrash();
    // Before the fix: trash_generation_conflict, the catalogue and the store
    // naming different sessions.
    expect(JSON.stringify(moved)).not.toContain("trash_generation_conflict");
    expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
    expect(getTrashItem("chat", JOB_KEY)?.snapshot.currentSessionId).toBe(RUNNING);
  });

  it("never names a session the store no longer holds for the key", async () => {
    await persistRunSession(RUNNING);
    sessionIndexOnStart({ sessionKey: JOB_KEY, sessionId: RUNNING, agentId: AGENT_ID });
    // A stale recorder call for the previous run's session changes nothing.
    recordCronRunGeneration({
      sessionKeys: [JOB_KEY],
      agentId: AGENT_ID,
      sessionId: PREVIOUS,
      onError: () => {},
    });
    expect(catalogueSessionId(JOB_KEY)).toBe(RUNNING);
  });
});
