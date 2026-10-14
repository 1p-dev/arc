import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChat,
  recordExternalUserActivity,
  setChatCatalogDbPathForTests,
  updateChat,
} from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { putTrashItem } from "../trash/store.js";
import { captureChatTrashProof } from "./chat-trash-proof.js";
import { resolveSessionGenerationIdentity } from "./session-generation-identity.js";
import { ensureSessionInputTarget } from "./session-input-target.js";

const SESSION_KEY = "agent:main:aa:workspace-drive-setup";

describe("session input target creation", () => {
  let root: string;
  let stateDir: string;
  let storePath: string;
  let previousStateDir: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-target-"));
    stateDir = path.join(root, "state");
    storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    clearConfigCache();
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
  });

  afterEach(() => {
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    clearConfigCache();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function transcriptPath(sessionId: string): string {
    return resolveSessionGenerationIdentity({
      sessionKey: SESSION_KEY,
      sessionId,
      agentId: "main",
      storePath,
    }).transcriptPath;
  }

  function transcriptFiles(): string[] {
    const directory = path.dirname(storePath);
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith(".jsonl")) : [];
  }

  it("binds one matching Store, transcript, and catalogue generation across retries", async () => {
    await recordExternalUserActivity({ sessionKey: SESSION_KEY, agentId: "main" });
    expect(getChat(SESSION_KEY)?.sessionId).toBe("");

    const [first, retry] = await Promise.all([
      ensureSessionInputTarget({ sessionKey: SESSION_KEY }),
      ensureSessionInputTarget({ sessionKey: SESSION_KEY }),
    ]);
    const entry = SessionStore.get(storePath, SESSION_KEY);
    const header = JSON.parse(fs.readFileSync(transcriptPath(first.sessionId), "utf8").split("\n")[0] ?? "{}") as {
      id?: string;
      playerOneSessionVersion?: number;
    };

    expect(retry).toEqual(first);
    expect(first.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(entry?.sessionId).toBe(first.sessionId);
    expect(entry?.playerOneSessionVersion).toBe(1);
    expect(header).toMatchObject({ id: first.sessionId, playerOneSessionVersion: 1 });
    expect(getChat(SESSION_KEY)?.sessionId).toBe(first.sessionId);
  });

  it("requires a live catalogue row and rolls back a generation created by this call", async () => {
    await expect(ensureSessionInputTarget({ sessionKey: SESSION_KEY })).rejects.toThrow("catalogue row disappeared");

    expect(SessionStore.get(storePath, SESSION_KEY)).toBeUndefined();
    expect(transcriptFiles()).toEqual([]);
  });

  it("does not materialize a catalogue row for an unregistered agent", async () => {
    const ghostKey = "agent:ghost:aa:stale-catalogue-row";
    await recordExternalUserActivity({ sessionKey: ghostKey, agentId: "ghost" });

    await expect(ensureSessionInputTarget({ sessionKey: ghostKey })).rejects.toThrow(
      'session input target unknown agent id "ghost"',
    );

    const ghostStorePath = path.join(stateDir, "agents", "ghost", "sessions", "sessions.json");
    expect(SessionStore.get(ghostStorePath, ghostKey)).toBeUndefined();
  });

  it("refuses an engram session before touching any store state", async () => {
    // Gateway-restart recovery (active-runs.ts) relies on this exact refusal
    // to settle markers for coordinator-owned sessions instead of retrying
    // them on every boot. Changing the error string breaks that backstop.
    const engramKey = "agent:engram:sleep:general-mem:53ba1532";

    await expect(ensureSessionInputTarget({ sessionKey: engramKey })).rejects.toThrow(
      "engram_coordinator_admission_required",
    );

    const engramStorePath = path.join(stateDir, "agents", "engram", "sessions", "sessions.json");
    expect(SessionStore.get(engramStorePath, engramKey)).toBeUndefined();
    expect(transcriptFiles()).toEqual([]);
  });

  it("does not resurrect a tombstoned catalogue row", async () => {
    await recordExternalUserActivity({ sessionKey: SESSION_KEY, agentId: "main" });
    updateChat(SESSION_KEY, {
      sessionId: "deleted-session-generation",
      deletedAt: "2026-08-11T08:00:00.000Z",
    });

    await expect(ensureSessionInputTarget({ sessionKey: SESSION_KEY })).rejects.toThrow(
      "catalogue generation conflicts",
    );

    expect(SessionStore.get(storePath, SESSION_KEY)).toBeUndefined();
    expect(transcriptFiles()).toEqual([]);
    expect(getChat(SESSION_KEY)?.deletedAt).toBe("2026-08-11T08:00:00.000Z");
  });

  it("preserves a pre-existing Store generation when Trash blocks rebinding", async () => {
    const sessionId = "existing-session-generation";
    await recordExternalUserActivity({ sessionKey: SESSION_KEY, agentId: "main" });
    await SessionStore.upsert(storePath, SESSION_KEY, {
      sessionId,
      playerOneSessionVersion: 1,
      updatedAt: Date.now(),
    });
    const snapshot = captureChatTrashProof({
      sessionKey: SESSION_KEY,
      agentId: "main",
      currentSessionId: sessionId,
      storePath,
    });
    putTrashItem({
      entityType: "chat",
      entityKey: SESSION_KEY,
      parentKey: null,
      parentRelation: null,
      projectId: "default",
      title: null,
      deletedAt: "2026-08-11T08:00:00.000Z",
      snapshot,
    });

    await expect(ensureSessionInputTarget({ sessionKey: SESSION_KEY })).rejects.toThrow(
      "catalogue generation conflicts",
    );

    expect(SessionStore.get(storePath, SESSION_KEY)?.sessionId).toBe(sessionId);
    expect(fs.existsSync(transcriptPath(sessionId))).toBe(false);
  });
});
