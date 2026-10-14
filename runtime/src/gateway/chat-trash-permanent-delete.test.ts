import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatSessionArchiveTimestamp } from "../config/sessions/artifacts.js";
import type { TrashItem } from "../trash/types.js";
import {
  preparePermanentChatDelete,
  purgePermanentChatDeleteTranscripts,
  verifyChatTrashChildProofsAbsent,
} from "./chat-trash-permanent-delete.js";
import { captureChatTrashProof } from "./chat-trash-proof.js";

const SESSION_KEY = "agent:main:aa:trash-delete";
const CURRENT_ID = "11111111-1111-4111-8111-111111111111";
const PREVIOUS_ID = "22222222-2222-4222-8222-222222222222";
const NEWER_ID = "33333333-3333-4333-8333-333333333333";
const CURRENT_CREATED_AT = "2026-07-18T12:00:00.000Z";
const PREVIOUS_CREATED_AT = "2026-07-17T11:00:00.000Z";

let root = "";
let stateDir = "";
let homeDir = "";
let sessionsDir = "";
let storePath = "";
let originalEnvironment: Record<string, string | undefined>;

function writeTranscript(filePath: string, sessionId: string, timestamp: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      type: "session",
      version: 1,
      id: sessionId,
      timestamp,
      cwd: "/workspace",
    })}\n`,
    "utf8",
  );
}

function seedLineage(): string[] {
  const current = path.join(sessionsDir, `${CURRENT_ID}.jsonl`);
  const previous = path.join(
    sessionsDir,
    `${PREVIOUS_ID}.jsonl.reset.${formatSessionArchiveTimestamp(Date.parse(CURRENT_CREATED_AT))}`,
  );
  writeTranscript(current, CURRENT_ID, CURRENT_CREATED_AT);
  writeTranscript(previous, PREVIOUS_ID, PREVIOUS_CREATED_AT);
  return [current, previous];
}

function trashItem(): TrashItem {
  const snapshot = captureChatTrashProof({
    sessionKey: SESSION_KEY,
    agentId: "main",
    currentSessionId: CURRENT_ID,
    storePath,
  });
  return {
    entityType: "chat",
    entityKey: SESSION_KEY,
    parentKey: null,
    parentRelation: null,
    projectId: "project-one",
    title: "Delete safely",
    deletedAt: "2026-07-18T13:00:00.000Z",
    snapshot,
  };
}

function prepare(item: TrashItem) {
  return preparePermanentChatDelete({
    requestedSessionKey: SESSION_KEY,
    requestedSessionId: CURRENT_ID,
    targetAgentId: "main",
    runtime: {
      sessionKey: SESSION_KEY,
      sessionId: CURRENT_ID,
      agentId: "main",
      parent: null,
    },
    catalogue: {
      sessionKey: SESSION_KEY,
      sessionId: CURRENT_ID,
      agentId: "main",
    },
    trash: item,
    requireTrashItem: true,
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-trash-permanent-delete-"));
  stateDir = path.join(root, "state");
  homeDir = path.join(root, "home");
  sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  storePath = path.join(sessionsDir, "sessions.db");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  originalEnvironment = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_HOME = homeDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
});

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe("permanent chat deletion", () => {
  it("refuses an old Trash marker when the live or catalogue generation is newer", () => {
    seedLineage();
    const item = trashItem();

    const runtimeDrift = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: {
        sessionKey: SESSION_KEY,
        sessionId: NEWER_ID,
        agentId: "main",
        parent: null,
      },
      catalogue: null,
      trash: item,
      requireTrashItem: true,
    });
    expect(runtimeDrift).toMatchObject({
      ok: false,
      code: "trash_identity_mismatch",
      expected: CURRENT_ID,
      actual: NEWER_ID,
    });

    const catalogueDrift = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: null,
      catalogue: {
        sessionKey: SESSION_KEY,
        sessionId: NEWER_ID,
        agentId: "main",
      },
      trash: item,
      requireTrashItem: true,
    });
    expect(catalogueDrift).toMatchObject({
      ok: false,
      code: "catalogue_session_id_mismatch",
      expected: CURRENT_ID,
      actual: NEWER_ID,
    });
  });

  it("deletes a chat whose first turn never bound a catalogue generation", () => {
    // #550: every chat is inserted blank and bound by its first turn. A turn
    // that fails leaves the blank, and blank is not a rival chat -- there is
    // nothing at this key to protect, so the ordinary path must delete it
    // rather than refuse a comparison it cannot make.
    seedLineage();
    const item = trashItem();

    const result = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: null,
      catalogue: { sessionKey: SESSION_KEY, sessionId: "", agentId: "main" },
      trash: item,
      requireTrashItem: true,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected the unbound catalogue row to be deletable");
    }
    expect(result.plan.currentSessionId).toBe(CURRENT_ID);
    expect(result.plan.preserveCurrentGeneration).toBe(false);
  });

  it("says what a real generation change means and what to do about it", () => {
    seedLineage();
    const item = trashItem();

    const result = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: null,
      catalogue: { sessionKey: SESSION_KEY, sessionId: NEWER_ID, agentId: "main" },
      trash: item,
      requireTrashItem: true,
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error("expected the newer generation to be protected");
    }
    expect(result.message).toContain("A newer chat now holds this key");
    expect(result.message).toContain("Force delete broken chats");
    // The blank that used to render as a dangling "to ;" never reaches a reader.
    expect(result.message).not.toMatch(/ to ;/);
  });

  it("plans an explicit force delete against only the captured Trash generation", () => {
    seedLineage();
    const item = trashItem();

    const result = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: {
        sessionKey: SESSION_KEY,
        sessionId: NEWER_ID,
        agentId: "main",
        parent: { key: "agent:main:aa:new-parent", relation: "parentSessionKey" },
      },
      catalogue: {
        sessionKey: SESSION_KEY,
        sessionId: NEWER_ID,
        agentId: "main",
      },
      trash: item,
      requireTrashItem: true,
      forceTrashGeneration: true,
    });

    expect(result).toMatchObject({
      ok: true,
      plan: {
        currentSessionId: CURRENT_ID,
        generationIds: [CURRENT_ID, PREVIOUS_ID],
        runtimeState: "different_generation",
        preserveCurrentGeneration: true,
      },
    });

    const brokenParent = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: {
        sessionKey: SESSION_KEY,
        sessionId: CURRENT_ID,
        agentId: "main",
        parent: { key: "agent:main:aa:missing-parent", relation: "parentSessionKey" },
      },
      catalogue: null,
      trash: item,
      requireTrashItem: true,
      forceTrashGeneration: true,
    });
    expect(brokenParent).toMatchObject({
      ok: true,
      plan: {
        runtimeState: "present",
        preserveCurrentGeneration: false,
      },
    });
  });

  it("requires a Trash snapshot when the typed permanent-delete contract requests one", () => {
    const result = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: null,
      catalogue: null,
      trash: null,
      requireTrashItem: true,
    });

    expect(result).toMatchObject({ ok: false, code: "trash_item_missing" });

    const legacyMismatch = preparePermanentChatDelete({
      requestedSessionKey: SESSION_KEY,
      requestedSessionId: CURRENT_ID,
      targetAgentId: "main",
      runtime: {
        sessionKey: SESSION_KEY,
        sessionId: NEWER_ID,
        agentId: "main",
        parent: null,
      },
      catalogue: null,
      trash: null,
      requireTrashItem: false,
    });
    expect(legacyMismatch).toMatchObject({
      ok: false,
      code: "runtime_session_id_mismatch",
      expected: CURRENT_ID,
      actual: NEWER_ID,
    });
  });

  it("purges every captured reset generation and drops each paging index", () => {
    const transcriptPaths = seedLineage();
    const item = trashItem();
    const prepared = prepare(item);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      throw new Error(prepared.message);
    }
    expect(verifyChatTrashChildProofsAbsent([item])).toEqual({
      ok: false,
      unverifiedKeys: [SESSION_KEY],
    });
    const dropped: string[] = [];

    const result = purgePermanentChatDeleteTranscripts({
      plan: prepared.plan,
      storePath,
      dependencies: {
        dropHistoryIndex: (sessionId) => dropped.push(sessionId),
      },
    });

    expect(result).toMatchObject({
      ok: true,
      purgedGenerationIds: [CURRENT_ID, PREVIOUS_ID],
      historyIndexesDropped: [CURRENT_ID, PREVIOUS_ID],
    });
    expect(new Set(result.purged)).toEqual(new Set(transcriptPaths));
    expect(dropped).toEqual([CURRENT_ID, PREVIOUS_ID]);
    for (const transcriptPath of transcriptPaths) {
      expect(fs.existsSync(transcriptPath)).toBe(false);
    }
    expect(verifyChatTrashChildProofsAbsent([item])).toEqual({
      ok: true,
      unverifiedKeys: [],
    });

    const retried = purgePermanentChatDeleteTranscripts({
      plan: prepared.plan,
      storePath,
      dependencies: { dropHistoryIndex: () => undefined },
    });
    expect(retried).toMatchObject({ ok: true, purged: [] });
  });

  it("keeps filesystem and paging-index uncertainty explicitly unverified", () => {
    seedLineage();
    const item = trashItem();
    const prepared = prepare(item);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) {
      throw new Error(prepared.message);
    }

    const probeFailure = purgePermanentChatDeleteTranscripts({
      plan: prepared.plan,
      storePath,
      dependencies: {
        purgeGeneration: () => {
          const error = new Error("access denied") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        },
      },
    });
    expect(probeFailure).toMatchObject({ ok: false, code: "transcript_purge_failed" });

    const indexFailure = purgePermanentChatDeleteTranscripts({
      plan: prepared.plan,
      storePath,
      dependencies: {
        dropHistoryIndex: (sessionId) => {
          if (sessionId === PREVIOUS_ID) {
            throw new Error("database busy");
          }
        },
      },
    });
    expect(indexFailure).toMatchObject({ ok: false, code: "history_index_purge_failed" });
  });
});
