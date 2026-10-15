import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { sessionsHandlers } from "../../gateway/server-methods/sessions.js";
import { trashHandlers } from "../../gateway/server-methods/trash.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { ensureAppendableSession } from "../../sessions/chat-append-session.js";

/**
 * #870: an isolated cron job's own chat (`agent:<a>:cron:<job>`) and its latest
 * run's chat (`...:run:<session>`) name the same session. Deleting the job chat
 * forever purges that session's transcript, which is right: the two keys are
 * one conversation, and keeping the transcript for the hidden run key would
 * leave content the operator deleted forever reachable. The run chat is then a
 * row whose transcript is gone, and removal tolerates that through the
 * already-absent route: `trash.move` answers `alreadyAbsent`, `sessions.delete`
 * with `internalDeleteKind: "stale_absent"` removes the store row, and
 * `trash.cleanupAbsent` removes the catalogue row. The shakedown skipped the
 * middle step and read the bare refusals as "no public path"; the answers now
 * name it.
 *
 * Real here: the session store, the chat catalogue and Trash (each in a temp
 * state directory) and the trash.* and sessions.delete handlers.
 */

const AGENT_ID = "main";
const JOB_KEY = "agent:main:cron:job-870";
const SESSION = "2a2b2c2d-0000-4000-8000-000000000870";
const RUN_KEY = `${JOB_KEY}:run:${SESSION}`;

let tempRoot = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-cron-job-run-trash-"));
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

type Response = { ok: boolean; payload?: unknown; error?: unknown };

async function call(
  handlers: Record<string, unknown>,
  method: string,
  params: Record<string, unknown>,
): Promise<Response> {
  let response: Response | undefined;
  await (handlers[method] as (options: Record<string, unknown>) => Promise<void>)({
    params,
    respond(ok: boolean, payload?: unknown, error?: unknown) {
      response = { ok, payload, error };
    },
    client: null,
    isWebchatConnect: () => false,
    context: {
      broadcastToConnIds: vi.fn(),
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      logGateway: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    },
    req: { id: `req-${method}` },
  });
  return response ?? { ok: false };
}

function catalogueRow(sessionKey: string) {
  return getChatCatalogDb().prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(sessionKey);
}

/** What a run leaves: the job key and the run key carrying one entry. */
async function seedRun(): Promise<void> {
  const storePath = resolveStorePath(undefined, { agentId: AGENT_ID });
  const entry = {
    sessionId: SESSION,
    updatedAt: Date.now(),
    playerOneSessionVersion: CURRENT_PLAYER_ONE_SESSION_VERSION,
  } as SessionEntry;
  await SessionStore.upsert(storePath, JOB_KEY, entry);
  const { filePath } = await ensureAppendableSession(JOB_KEY);
  await SessionStore.upsert(storePath, RUN_KEY, { ...entry, sessionFile: filePath });
  for (const sessionKey of [JOB_KEY, RUN_KEY]) {
    sessionIndexOnStart({ sessionKey, sessionId: SESSION, agentId: AGENT_ID });
  }
}

/** The sidebar's Delete, then Delete forever, for one chat. */
async function removeChat(sessionKey: string) {
  const moved = await call(trashHandlers, "trash.move", {
    type: "chat",
    key: sessionKey,
    items: [{ key: sessionKey, sessionId: SESSION }],
  });
  const deleted = await call(sessionsHandlers, "sessions.delete", {
    key: sessionKey,
    purgeTranscript: true,
    sessionId: SESSION,
    trashEntityType: "chat",
  });
  const purged = await call(trashHandlers, "trash.purge", {
    type: "chat",
    key: sessionKey,
    verifiedSessionKeys: [sessionKey],
  });
  return { moved, deleted, purged };
}

function storeSessionId(sessionKey: string): string | null {
  return SessionStore.get(resolveStorePath(undefined, { agentId: AGENT_ID }), sessionKey)?.sessionId ?? null;
}

describe("an isolated cron job's chat and its latest run's chat (#870)", () => {
  it("removes the run chat after the job chat is deleted forever: moved, deleted, cleaned", async () => {
    await seedRun();
    // The job chat: Delete, then Delete forever. Its session is the run's too.
    const job = await removeChat(JOB_KEY);
    expect(job.moved).toMatchObject({ ok: true, payload: { moved: true } });
    expect(job.deleted).toMatchObject({ ok: true, payload: { purgeOutcome: "deleted" } });
    expect(job.purged).toMatchObject({ ok: true, payload: { purged: true } });

    // The run chat's transcript went with it, so its move finalises instead,
    // and says how.
    const moved = await call(trashHandlers, "trash.move", {
      type: "chat",
      key: RUN_KEY,
      items: [{ key: RUN_KEY, sessionId: SESSION }],
    });
    expect(moved).toMatchObject({ ok: true, payload: { moved: false, alreadyAbsent: true } });
    const items = (moved.payload as { alreadyAbsentItems: Array<Record<string, unknown>> }).alreadyAbsentItems;
    expect((moved.payload as { message: string }).message).toContain('internalDeleteKind: "stale_absent"');

    // The shakedown's order: cleanup before the store row goes is refused, and
    // the refusal names the missing step rather than a bare code.
    const early = await call(trashHandlers, "trash.cleanupAbsent", {
      type: "chat",
      key: RUN_KEY,
      items,
      verifiedSessionKeys: [RUN_KEY],
    });
    expect(early).toMatchObject({ ok: false, payload: { error: "trash_chat_absent_runtime_remaining" } });
    expect((early.payload as { message: string }).message).toContain('internalDeleteKind: "stale_absent"');
    // The typed delete is for chats in Trash, and says which route this one takes.
    const typed = await call(sessionsHandlers, "sessions.delete", {
      key: RUN_KEY,
      purgeTranscript: true,
      sessionId: SESSION,
      trashEntityType: "chat",
    });
    expect(JSON.stringify(typed)).toContain('internalDeleteKind: \\"stale_absent\\" instead');

    // The route: the store row, then the catalogue row.
    const deleted = await call(sessionsHandlers, "sessions.delete", {
      key: RUN_KEY,
      purgeTranscript: true,
      sessionId: SESSION,
      internalDeleteKind: "stale_absent",
    });
    expect(deleted).toMatchObject({ ok: true, payload: { purgeOutcome: "already_absent" } });
    expect(storeSessionId(RUN_KEY)).toBeNull();
    const cleaned = await call(trashHandlers, "trash.cleanupAbsent", {
      type: "chat",
      key: RUN_KEY,
      items,
      verifiedSessionKeys: [RUN_KEY],
    });
    expect(cleaned).toMatchObject({ ok: true, payload: { cleaned: true, sessionKeys: [RUN_KEY] } });
    expect(catalogueRow(RUN_KEY)).toBeUndefined();
  });
});
