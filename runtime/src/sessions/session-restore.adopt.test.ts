import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const gatewayCalls = vi.hoisted(() => ({ request: vi.fn() }));
const domainEvents = vi.hoisted(() => ({ emitSessionIndexUpdated: vi.fn() }));

vi.mock("../gateway/loopback/client.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withLoopbackGateway: async () => {
    gatewayCalls.request("unexpected_loopback_call");
    throw new Error("oc_sessions_adopt must not call the loopback gateway");
  },
}));

vi.mock("../agents/tools/sessions/trash-turn-gate.js", () => ({
  trashTurnRefusal: () => null,
}));

vi.mock("../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...domainEvents,
}));

import {
  createSessionsAdoptTool,
  createSessionsRestoreFromArchiveTool,
} from "../agents/tools/sessions/session-recovery.js";
import {
  sessionIndexGet,
  sessionIndexGetProjectId,
  sessionIndexSetProjectIdsAsync,
} from "../chat-catalog/session-index.js";
import { getChat, importChats } from "../chat-catalog/store.js";
import { resolveSessionTranscriptPath, SessionStore } from "../config/sessions.js";
import {
  clearSessionTranscriptKeyCache,
  getSessionTranscriptKeyCacheStatus,
  resolveSessionKeyForTranscriptFile,
} from "../gateway/session-transcript-key.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createProject } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { onSessionLifecycleEvent, type SessionLifecycleEvent } from "./session-lifecycle-events.js";
import { adoptChatSession, sessionStorePathForAgent } from "./session-restore.js";

let stateDir: string;
let previousStateDir: string | undefined;
let testNo = 0;

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-restore-adopt-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
});

afterAll(() => {
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionTranscriptKeyCache();
  testNo += 1;
  setOrchestrationDbPathForTests(path.join(stateDir, `orchestration-${testNo}.db`));
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
});

const INSIDE = { agentId: "main", sessionKey: "agent:main:main" };

function writeTranscript(
  sessionId: string,
  opts?: {
    agentId?: string;
    playerOneSessionVersion?: number;
    parentSession?: string;
    messages?: Array<{ role: "user" | "assistant"; content: string }>;
  },
): string {
  const agentId = opts?.agentId ?? "main";
  const filePath = resolveSessionTranscriptPath(sessionId, agentId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const header: Record<string, unknown> = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-11-27T12:00:00.000Z",
    cwd: "/work",
    ...(opts?.playerOneSessionVersion !== undefined ? { playerOneSessionVersion: opts.playerOneSessionVersion } : {}),
    ...(opts?.parentSession ? { parentSession: opts.parentSession } : {}),
  };
  const messages = opts?.messages ?? [
    { role: "user", content: "Recover this conversation please" },
    { role: "assistant", content: "Everything is back in place." },
  ];
  const lines = [JSON.stringify(header), ...messages.map((message) => JSON.stringify({ type: "message", message }))];
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

describe("oc_sessions_adopt on the sanctioned session-restore seam", () => {
  const tool = createSessionsAdoptTool(INSIDE);

  it("adopts an orphaned transcript in place across all authorities without touching the loopback gateway", async () => {
    const key = `agent:main:aa:orphan-${testNo}`;
    const sid = `sid-orphan-${testNo}`;
    const filePath = writeTranscript(sid, { playerOneSessionVersion: 2 });
    const rawBefore = fs.readFileSync(filePath, "utf8");

    const lifecycleEvents: SessionLifecycleEvent[] = [];
    const unsubscribe = onSessionLifecycleEvent((event) => lifecycleEvents.push(event));

    try {
      const result = await tool.execute("call-1", { key, sessionId: sid });
      expect(result).toEqual({
        status: "ok",
        key,
        sessionId: sid,
        created: true,
        previousSessionId: undefined,
        indexed: true,
        messageCount: 2,
        title: "Recover this conversation please",
        kind: "direct",
      });
    } finally {
      unsubscribe();
    }

    // Never uses loopback gateway, never rewrites or duplicates the in-place transcript.
    expect(gatewayCalls.request).not.toHaveBeenCalled();
    expect(fs.readFileSync(filePath, "utf8")).toBe(rawBefore);

    const storePath = sessionStorePathForAgent("main");
    const entry = SessionStore.get(storePath, key);
    expect(entry).toMatchObject({
      sessionId: sid,
      playerOneSessionVersion: 2,
    });
    expect(entry?.sessionFile).toBeUndefined();

    expect(sessionIndexGetProjectId(key)).toBe(DEFAULT_PROJECT_ID);
    expect(sessionIndexGet(key)).toMatchObject({
      sessionKey: key,
      sessionId: sid,
      agentId: "main",
      title: "Recover this conversation please",
      titleSource: "derived",
      kind: "direct",
      firstText: "Recover this conversation please",
      lastText: "Everything is back in place.",
      messageCount: 2,
    });
    expect(getChat(key)?.usageSchemaVersion).toBe(2);

    expect(domainEvents.emitSessionIndexUpdated).toHaveBeenCalledWith(key, {
      action: "adopt",
      agentId: "main",
      sessionId: sid,
      messageCount: 2,
    });
    expect(lifecycleEvents).toContainEqual(
      expect.objectContaining({
        sessionKey: key,
        reason: "adopt",
      }),
    );
  });

  it("refuses a generation conflict without mutating the store, catalogue, binding cache, or lifecycle bus", async () => {
    const key = `agent:main:aa:conflict-${testNo}`;
    const liveSid = `sid-live-${testNo}`;
    const staleSid = `sid-stale-${testNo}`;
    const liveFile = writeTranscript(liveSid);
    writeTranscript(staleSid);

    const storePath = sessionStorePathForAgent("main");
    await SessionStore.upsert(storePath, key, {
      sessionId: liveSid,
      updatedAt: Date.now(),
      label: "Live chat",
    });

    // Warm the binding cache so we can prove a refused conflict leaves it intact.
    expect(resolveSessionKeyForTranscriptFile(liveFile)).toBe(key);
    expect(getSessionTranscriptKeyCacheStatus().size).toBeGreaterThan(0);

    const lifecycleEvents: SessionLifecycleEvent[] = [];
    const unsubscribe = onSessionLifecycleEvent((event) => lifecycleEvents.push(event));

    try {
      const result = await tool.execute("call-conflict", { key, sessionId: staleSid });
      expect(result).toMatchObject({
        status: "error",
        error: "gateway_error",
        message: expect.stringContaining("entry_exists_with_different_sessionId"),
      });
    } finally {
      unsubscribe();
    }

    expect(SessionStore.get(storePath, key)?.sessionId).toBe(liveSid);
    expect(sessionIndexGet(key)).toBeNull();
    expect(getSessionTranscriptKeyCacheStatus().size).toBeGreaterThan(0);
    expect(domainEvents.emitSessionIndexUpdated).not.toHaveBeenCalled();
    expect(lifecycleEvents).toEqual([]);
  });

  it("maintains parent backlinks on adopt and moves them when reparenting", async () => {
    const parentA = `agent:main:aa:parent-a-${testNo}`;
    const parentB = `agent:main:aa:parent-b-${testNo}`;
    const childKey = `agent:main:aa:child-${testNo}`;
    const childSid = `sid-child-${testNo}`;
    const storePath = sessionStorePathForAgent("main");

    await SessionStore.upsert(storePath, parentA, { sessionId: `sid-pa-${testNo}`, updatedAt: Date.now() });
    await SessionStore.upsert(storePath, parentB, { sessionId: `sid-pb-${testNo}`, updatedAt: Date.now() });
    writeTranscript(childSid, { parentSession: parentA });

    // Initial orphan adopt inherits parentSession from the transcript header and links parentA -> child.
    const first = await tool.execute("call-child-1", { key: childKey, sessionId: childSid });
    expect(first).toMatchObject({ status: "ok", key: childKey, sessionId: childSid, created: true });
    expect(SessionStore.get(storePath, childKey)).toMatchObject({
      parentSessionKey: parentA,
      reportsTo: parentA,
    });
    expect(SessionStore.get(storePath, parentA)?.childSessionKeys).toContain(childKey);

    // Re-adopt same generation under parentB: removes old backlink on parentA and adds it to parentB.
    const second = await tool.execute("call-child-2", {
      key: childKey,
      sessionId: childSid,
      parentSessionKey: parentB,
    });
    expect(second).toMatchObject({ status: "ok", key: childKey, sessionId: childSid, created: false });
    expect(SessionStore.get(storePath, childKey)).toMatchObject({
      parentSessionKey: parentB,
      reportsTo: parentB,
    });
    expect(SessionStore.get(storePath, parentA)?.childSessionKeys ?? []).not.toContain(childKey);
    expect(SessionStore.get(storePath, parentB)?.childSessionKeys).toContain(childKey);
  });

  it("clears the in-process binding cache, drops stale sessionFile, and preserves project membership and user title on re-adopt", async () => {
    const key = `agent:main:aa:readopt-${testNo}`;
    const sid = `sid-readopt-${testNo}`;
    const filePath = writeTranscript(sid);
    const storePath = sessionStorePathForAgent("main");
    const customProject = createProject({ name: `Custom ${testNo}` });
    const customProjectId = customProject.id;

    await SessionStore.upsert(storePath, key, {
      sessionId: sid,
      sessionFile: filePath,
      label: "Operator Named Chat",
      updatedAt: Date.now(),
    });
    await sessionIndexSetProjectIdsAsync([key], customProjectId);

    // Populate the binding cache before adopting.
    expect(resolveSessionKeyForTranscriptFile(filePath)).toBe(key);
    expect(getSessionTranscriptKeyCacheStatus().size).toBe(1);

    const lifecycleEvents: SessionLifecycleEvent[] = [];
    const unsubscribe = onSessionLifecycleEvent((event) => lifecycleEvents.push(event));

    try {
      const result = await tool.execute("call-readopt", { key, sessionId: sid });
      expect(result).toMatchObject({
        status: "ok",
        key,
        sessionId: sid,
        created: false,
        previousSessionId: sid,
        title: "Operator Named Chat",
      });
    } finally {
      unsubscribe();
    }

    expect(getSessionTranscriptKeyCacheStatus().size).toBe(0);
    expect(SessionStore.get(storePath, key)?.sessionFile).toBeUndefined();
    expect(sessionIndexGetProjectId(key)).toBe(customProjectId);
    expect(sessionIndexGet(key)).toMatchObject({
      title: "Operator Named Chat",
      titleSource: "user",
    });
    expect(lifecycleEvents).toContainEqual(
      expect.objectContaining({
        sessionKey: key,
        reason: "repoint",
        label: "Operator Named Chat",
      }),
    );
  });

  it("takes the picture and the last reply of the chat that had the key before off its row", async () => {
    const key = `agent:main:aa:reused-${testNo}`;
    const sid = `sid-reused-${testNo}`;
    const at = "2026-11-27T12:00:00.000Z";
    writeTranscript(sid);
    importChats([{ sessionKey: key, sessionId: "sid-before", agentId: "main", createdAt: at, updatedAt: at }]);
    getPlayerOneDb()
      .prepare(
        `UPDATE session_index SET avatarKind = 'icon', avatarValue = 'lucide:flask', lastReply = 'Old words', lastReplyAt = ?
          WHERE sessionKey = ?`,
      )
      .run(at, key);

    expect(await tool.execute("call-reused", { key, sessionId: sid })).toMatchObject({ status: "ok" });
    expect(
      getPlayerOneDb()
        .prepare("SELECT sessionId, avatarKind, avatarValue, lastReply FROM session_index WHERE sessionKey = ?")
        .get(key),
    ).toEqual({ sessionId: sid, avatarKind: null, avatarValue: null, lastReply: null });
  });

  it("refuses missing transcripts unless skipExistenceCheck is true, unregistered agents, and path-traversal sessionIds", async () => {
    const missingKey = `agent:main:aa:missing-${testNo}`;
    const missingSid = `sid-missing-${testNo}`;

    expect(await tool.execute("call-missing", { key: missingKey, sessionId: missingSid })).toMatchObject({
      status: "error",
      error: "gateway_error",
      message: expect.stringContaining(`target JSONL not found for sessionId=${missingSid}`),
    });

    expect(
      await tool.execute("call-skip", { key: missingKey, sessionId: missingSid, skipExistenceCheck: true }),
    ).toMatchObject({
      status: "ok",
      key: missingKey,
      sessionId: missingSid,
      created: true,
      messageCount: 0,
    });

    expect(
      await tool.execute("call-ghost", { key: `agent:ghost:aa:nope-${testNo}`, sessionId: missingSid }),
    ).toMatchObject({
      status: "error",
      error: "gateway_error",
      message: expect.stringContaining('unknown agent id "ghost"'),
    });

    expect(await tool.execute("call-traversal", { key: missingKey, sessionId: "../escape" })).toMatchObject({
      status: "error",
      error: "gateway_error",
      message: expect.stringContaining("invalid_session_id"),
    });
  });

  it("adoptChatSession undo rolls back a newly created row without deleting the pre-existing transcript", async () => {
    const key = `agent:main:aa:undo-${testNo}`;
    const sid = `sid-undo-${testNo}`;
    const filePath = writeTranscript(sid);
    const storePath = sessionStorePathForAgent("main");

    const adopted = await adoptChatSession({
      agentId: "main",
      sessionKey: key,
      sessionId: sid,
      transcriptPath: filePath,
      storePath,
      projectId: DEFAULT_PROJECT_ID,
      messageCount: 2,
    });

    expect(adopted.created).toBe(true);
    expect(SessionStore.get(storePath, key)?.sessionId).toBe(sid);
    expect(sessionIndexGet(key)?.sessionId).toBe(sid);

    await adopted.undo();

    expect(fs.existsSync(filePath)).toBe(true);
    expect(SessionStore.get(storePath, key)).toBeUndefined();
    expect(sessionIndexGet(key)).toBeNull();
  });

  it("refuses an unverified parent backlink with UNAVAILABLE whether the parent came from the header or explicitly", async () => {
    const storePath = sessionStorePathForAgent("main");
    const missingParent = `agent:main:aa:missing-parent-${testNo}`;

    // 1. Implicit parent from transcript header (not passed in tool params).
    const implicitKey = `agent:main:aa:implicit-orphan-${testNo}`;
    const implicitSid = `sid-implicit-orphan-${testNo}`;
    writeTranscript(implicitSid, { parentSession: missingParent });

    expect(
      await tool.execute("call-implicit-missing-parent", { key: implicitKey, sessionId: implicitSid }),
    ).toMatchObject({
      status: "error",
      error: "gateway_error",
      message: expect.stringContaining("UNAVAILABLE: The parent chat link could not be restored or verified."),
    });
    expect(SessionStore.get(storePath, implicitKey)).toBeUndefined();
    expect(sessionIndexGet(implicitKey)).toBeNull();

    // 2. Explicit parentSessionKey pointing at a missing parent.
    const explicitKey = `agent:main:aa:explicit-orphan-${testNo}`;
    const explicitSid = `sid-explicit-orphan-${testNo}`;
    writeTranscript(explicitSid);

    expect(
      await tool.execute("call-explicit-missing-parent", {
        key: explicitKey,
        sessionId: explicitSid,
        parentSessionKey: missingParent,
      }),
    ).toMatchObject({
      status: "error",
      error: "gateway_error",
      message: expect.stringContaining("UNAVAILABLE: The parent chat link could not be restored or verified."),
    });
    expect(SessionStore.get(storePath, explicitKey)).toBeUndefined();
    expect(sessionIndexGet(explicitKey)).toBeNull();
  });

  it("refuses restoring an archive outside the canonical sessions directory and rolls back the rename", async () => {
    const restoreTool = createSessionsRestoreFromArchiveTool();
    const key = `agent:main:aa:outside-archive-${testNo}`;
    const sid = `sid-outside-archive-${testNo}`;
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-sessions-dir-"));
    const archivePath = path.join(outsideDir, `${sid}.jsonl.reset.2026-11-27T12-00-00.000Z`);
    const derivedPath = path.join(outsideDir, `${sid}.jsonl`);
    fs.writeFileSync(
      archivePath,
      [
        JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-11-27T12:00:00.000Z", cwd: "/work" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "Outside archive" } }),
      ].join("\n") + "\n",
      "utf8",
    );

    try {
      const result = await restoreTool.execute("call-outside-archive", {
        key,
        archive: archivePath,
        sessionId: sid,
      });
      expect(result).toMatchObject({
        status: "error",
        error: "adopt_failed",
        message: expect.stringContaining(`target JSONL not found for sessionId=${sid}`),
      });
      expect(fs.existsSync(archivePath)).toBe(true);
      expect(fs.existsSync(derivedPath)).toBe(false);
      expect(SessionStore.get(sessionStorePathForAgent("main"), key)).toBeUndefined();
      expect(sessionIndexGet(key)).toBeNull();
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
