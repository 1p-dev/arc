import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionTranscriptHeader, CURRENT_PLAYER_ONE_SESSION_VERSION } from "../config/sessions.js";

const sessionState = vi.hoisted(() => ({
  entries: new Map<
    string,
    {
      sessionId?: string;
      playerOneSessionVersion?: number;
      transcriptPath: string;
      storePath: string;
      useSessionFile?: boolean;
    }
  >(),
  afterSessionGet: undefined as ((params: { sessionKey: string; call: number }) => void) | undefined,
  sessionGetCalls: 0,
}));

vi.mock("./session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (sessionKey: string) => {
      const fixture = sessionState.entries.get(sessionKey);
      return {
        cfg: {
          agents: {
            list: [{ id: "main", default: true }, ...(sessionKey.includes(":engram:") ? [{ id: "engram" }] : [])],
          },
        },
        storePath: fixture?.storePath,
        entry: fixture?.sessionId
          ? {
              sessionId: fixture.sessionId,
              playerOneSessionVersion: fixture.playerOneSessionVersion,
              ...(fixture.useSessionFile ? { sessionFile: fixture.transcriptPath } : {}),
            }
          : undefined,
        canonicalKey: sessionKey,
      };
    },
  };
});

vi.mock("../config/sessions.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...original,
    SessionStore: {
      ...original.SessionStore,
      get: (storePath: string, sessionKey: string) => {
        const fixture = sessionState.entries.get(sessionKey);
        if (!fixture || fixture.storePath !== storePath) {
          return undefined;
        }
        const snapshot = fixture.sessionId
          ? {
              sessionId: fixture.sessionId,
              playerOneSessionVersion: fixture.playerOneSessionVersion,
              ...(fixture.useSessionFile ? { sessionFile: fixture.transcriptPath } : {}),
              updatedAt: 1,
            }
          : undefined;
        sessionState.sessionGetCalls += 1;
        sessionState.afterSessionGet?.({
          sessionKey,
          call: sessionState.sessionGetCalls,
        });
        return snapshot;
      },
      deleteIfSessionId: async (storePath: string, sessionKey: string, sessionId: string) => {
        const fixture = sessionState.entries.get(sessionKey);
        if (!fixture || fixture.storePath !== storePath || !fixture.sessionId) {
          return "missing";
        }
        if (fixture.sessionId !== sessionId) {
          return "conflict";
        }
        fixture.sessionId = undefined;
        fixture.playerOneSessionVersion = undefined;
        fixture.useSessionFile = false;
        return "deleted";
      },
    },
    mutateSessionStoreEntry: async (params: {
      storePath: string;
      sessionKey: string;
      mutate: (
        existing:
          | {
              sessionId: string;
              playerOneSessionVersion?: number;
              sessionFile?: string;
              updatedAt: number;
            }
          | undefined,
      ) =>
        | {
            sessionId: string;
            playerOneSessionVersion?: number;
            sessionFile?: string;
            updatedAt: number;
          }
        | undefined;
    }) => {
      const fixture = sessionState.entries.get(params.sessionKey);
      if (!fixture || fixture.storePath !== params.storePath) {
        return null;
      }
      const existing = fixture.sessionId
        ? {
            sessionId: fixture.sessionId,
            playerOneSessionVersion: fixture.playerOneSessionVersion,
            ...(fixture.useSessionFile ? { sessionFile: fixture.transcriptPath } : {}),
            updatedAt: 1,
          }
        : undefined;
      const next = params.mutate(existing);
      if (next) {
        fixture.sessionId = next.sessionId;
        fixture.playerOneSessionVersion = next.playerOneSessionVersion;
        fixture.useSessionFile = Boolean(next.sessionFile);
      }
      return next ?? existing ?? null;
    },
  };
});

let persistChatRequestFailure: (typeof import("./chat-request-failure.js"))["persistChatRequestFailure"];
let persistChatRequestFailureInSessionLane: (typeof import("./chat-request-failure.js"))["persistChatRequestFailureInSessionLane"];
let closeChatCatalogDbForTests: (typeof import("../chat-catalog/store.js"))["closeChatCatalogDbForTests"];
let deleteChats: (typeof import("../chat-catalog/store.js"))["deleteChats"];
let getChat: (typeof import("../chat-catalog/store.js"))["getChat"];
let recordExternalUserActivity: (typeof import("../chat-catalog/store.js"))["recordExternalUserActivity"];
let setChatCatalogDbPathForTests: (typeof import("../chat-catalog/store.js"))["setChatCatalogDbPathForTests"];

type TranscriptEntry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  message?: {
    role?: string;
    content?: unknown;
    clientMessageId?: string;
    idempotencyKey?: string;
    playerOneSystem?: { type?: string; data?: Record<string, unknown> };
  };
};

describe("persistChatRequestFailure", () => {
  const tempDirs: string[] = [];

  beforeEach(async () => {
    vi.resetModules();
    ({ closeChatCatalogDbForTests, deleteChats, getChat, recordExternalUserActivity, setChatCatalogDbPathForTests } =
      await import("../chat-catalog/store.js"));
    const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-server-failure-db-"));
    tempDirs.push(catalogDir);
    setChatCatalogDbPathForTests(path.join(catalogDir, "1p.db"));
    ({ persistChatRequestFailure, persistChatRequestFailureInSessionLane } = await import("./chat-request-failure.js"));
  });

  afterEach(() => {
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    sessionState.entries.clear();
    sessionState.afterSessionGet = undefined;
    sessionState.sessionGetCalls = 0;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTranscript(sessionKey: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-server-failure-"));
    tempDirs.push(dir);
    const sessionId = `session-${sessionKey.replace(/[^a-z0-9]+/gi, "-")}`;
    const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
    const header = createSessionTranscriptHeader({ sessionId });
    fs.writeFileSync(
      transcriptPath,
      `${JSON.stringify(header)}\n${JSON.stringify({
        type: "message",
        id: "seed-message",
        parentId: null,
        timestamp: new Date(1).toISOString(),
        message: { role: "user", content: "seed", timestamp: 1 },
      })}\n`,
      "utf8",
    );
    sessionState.entries.set(sessionKey, {
      sessionId,
      transcriptPath,
      storePath: path.join(dir, "sessions.json"),
      useSessionFile: true,
    });
    return transcriptPath;
  }

  function createUnmaterializedSession(sessionKey: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-server-failure-new-"));
    tempDirs.push(dir);
    const transcriptPath = path.join(dir, "new-session.jsonl");
    sessionState.entries.set(sessionKey, {
      transcriptPath,
      storePath: path.join(dir, "sessions.json"),
    });
    return transcriptPath;
  }

  function readEntries(transcriptPath: string): TranscriptEntry[] {
    return fs
      .readFileSync(transcriptPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TranscriptEntry);
  }

  it("writes the failed user turn before one typed server error", () => {
    const sessionKey = "agent:main:aa:rejected";
    const transcriptPath = createTranscript(sessionKey);
    const params = {
      sessionKey,
      message: "Try the blocked action",
      idempotencyKey: "rejected-turn-1",
      clientMessageId: "rejected-turn-1",
      rawError: "send blocked by session policy",
    };

    const first = persistChatRequestFailure(params);
    const replay = persistChatRequestFailure(params);
    const entries = readEntries(transcriptPath);
    const userRows = entries.filter((entry) => entry.message?.idempotencyKey === params.idempotencyKey);
    const systemRows = entries.filter(
      (entry) => entry.message?.idempotencyKey === `${params.idempotencyKey}:system-error`,
    );

    expect(first).toMatchObject({ ok: true, recorded: true });
    expect(replay).toMatchObject({ ok: true, recorded: true });
    expect(userRows).toHaveLength(1);
    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]?.parentId).toBe(userRows[0]?.id);
    expect(systemRows[0]?.message?.playerOneSystem).toMatchObject({
      type: "api-error",
      data: { rawError: "send blocked by session policy", runId: params.idempotencyKey },
    });
  });

  // Roll 55 on mai: the boot's resume of a harness failed, and the chat drew
  // the restart notice's text as the operator's own message, then a model
  // error with Switch model buttons. A system turn's text is the runtime's,
  // and a failed resume is the restart's own entry.
  it("records a restart's failed resume as the restart's entry, and never its text as the operator's", () => {
    const sessionKey = "agent:main:aa:restart-resume";
    const transcriptPath = createTranscript(sessionKey);
    const rawError = "ACP runtime backend is not configured. Install and enable the acpx runtime plugin.";
    const result = persistChatRequestFailure({
      sessionKey,
      message: "The gateway restarted while this conversation was mid-response. Resume the interrupted task.",
      idempotencyKey: "resume-run-1",
      clientMessageId: "root-1:gateway-restart:instance-1",
      rawError,
      systemEntry: {
        type: "gateway-restart",
        text: "The gateway restarted while this conversation was mid-response. Resume the interrupted task.",
        data: { runId: "root-1", restartId: "instance-1", restartCount: 1, rootRunId: "root-1" },
      },
    });

    const entries = readEntries(transcriptPath).filter((entry) => entry.type === "message");
    expect(result).toMatchObject({ ok: true, recorded: true });
    expect(entries.filter((entry) => entry.message?.role === "user" && !entry.message.playerOneSystem)).toHaveLength(1);
    const systemRows = entries.filter((entry) => entry.message?.playerOneSystem);
    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]?.message?.playerOneSystem).toMatchObject({
      type: "gateway-restart",
      data: { runId: "root-1", restartCount: 1, resumeFailed: true, resumeRunId: "resume-run-1", rawError },
    });
  });

  it("writes no user row for any other system turn that failed, only the error card", () => {
    const sessionKey = "agent:main:aa:lock-grant";
    const transcriptPath = createTranscript(sessionKey);
    persistChatRequestFailure({
      sessionKey,
      message: "Lock granted: lc-test.",
      idempotencyKey: "lock-run-1",
      clientMessageId: "lock-grant-1",
      rawError: "send blocked by session policy",
      systemEntry: { type: "lock", text: "Lock granted: lc-test.", data: { resource: "lc-test" } },
    });

    const entries = readEntries(transcriptPath).filter((entry) => entry.type === "message");
    expect(entries.filter((entry) => entry.message?.role === "user" && !entry.message.playerOneSystem)).toHaveLength(1);
    expect(entries.find((entry) => entry.message?.playerOneSystem)?.message?.playerOneSystem).toMatchObject({
      type: "api-error",
      data: { runId: "lock-run-1" },
    });
  });

  it("still writes an operator's message that travelled with a system entry, and a stopped resume as an ordinary failure", () => {
    const sessionKey = "agent:main:aa:audio";
    const transcriptPath = createTranscript(sessionKey);
    persistChatRequestFailure({
      sessionKey,
      message: "Summarise the recording, please",
      idempotencyKey: "audio-run-1",
      clientMessageId: "audio-1",
      rawError: "send blocked by session policy",
      systemEntry: { type: "audio-transcript-ready", text: "The operator attached an audio recording.", data: {} },
    });
    const restartKey = "agent:main:aa:superseded";
    const restartTranscript = createTranscript(restartKey);
    persistChatRequestFailure({
      sessionKey: restartKey,
      message: "The gateway restarted while this conversation was mid-response.",
      idempotencyKey: "resume-run-2",
      rawError: "aborted",
      stopped: true,
      systemEntry: {
        type: "gateway-restart",
        text: "The gateway restarted while this conversation was mid-response.",
        data: { runId: "root-2" },
      },
    });

    expect(
      readEntries(transcriptPath).some(
        (entry) => entry.message?.idempotencyKey === "audio-run-1" && !entry.message.playerOneSystem,
      ),
    ).toBe(true);
    const restartRows = readEntries(restartTranscript).filter((entry) => entry.message?.playerOneSystem);
    expect(restartRows.map((entry) => entry.message?.playerOneSystem?.type)).not.toContain("gateway-restart");
  });

  // A turn refused before any lifecycle event (nothing routable, so nothing was
  // tried) is the one the walk never wrote an entry for. The failure itself
  // carries the card, so the chat reads "No model is selected" and not a bare
  // API error, and the entry is written once however often the refusal is
  // recorded: a retry of the same run adds nothing.
  it("writes a run refused before it began as its own card, once, however often it is recorded", async () => {
    const sessionKey = "agent:main:aa:no-model";
    const transcriptPath = createTranscript(sessionKey);
    // After the module reset, from the same graph the writer was loaded in: the
    // writer tells the failure by its class.
    const { noRoutableModelFailure } = await import("../agents/model-fallback-failure.js");
    const failure = noRoutableModelFailure();
    const params = {
      sessionKey,
      message: "Anyone there?",
      idempotencyKey: "no-model-turn-1",
      clientMessageId: "no-model-turn-1",
      rawError: failure.message,
      failure,
    };

    persistChatRequestFailure(params);
    persistChatRequestFailure(params);
    persistChatRequestFailure({ ...params, rawError: "a retry words it differently" });
    const entries = readEntries(transcriptPath);
    const systemRows = entries.filter(
      (entry) => entry.message?.idempotencyKey === `${params.idempotencyKey}:system-error`,
    );

    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]?.message?.content).toContain("No model is selected");
    expect(systemRows[0]?.message?.playerOneSystem).toMatchObject({
      type: "auth",
      data: {
        runId: params.idempotencyKey,
        modelFailure: { reason: "no_usable_account", title: "No model is selected" },
      },
    });
  });

  it("does not materialize a failed turn for an unregistered agent", async () => {
    const sessionKey = "agent:ghost:aa:rejected";
    const transcriptPath = createUnmaterializedSession(sessionKey);

    const result = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "Do not persist this",
      idempotencyKey: "ghost-rejected-turn",
      rawError: 'invalid agent params: unknown agent id "ghost"',
    });

    expect(result).toEqual({ ok: false, error: 'chat failure unknown agent id "ghost"' });
    expect(sessionState.entries.get(sessionKey)?.sessionId).toBeUndefined();
    expect(fs.existsSync(transcriptPath)).toBe(false);
  });

  it("does not write generic failure rows into Engram sessions", async () => {
    const sessionKey = "agent:engram:sleep:test-memory";
    const transcriptPath = createTranscript(sessionKey);
    const before = fs.readFileSync(transcriptPath, "utf8");

    const result = persistChatRequestFailure({
      sessionKey,
      message: "Do not persist this",
      idempotencyKey: "engram-rejected-turn",
      rawError: "engram_coordinator_admission_required",
    });

    expect(result).toEqual({ ok: false, error: "engram_coordinator_admission_required" });
    expect(fs.readFileSync(transcriptPath, "utf8")).toBe(before);
  });

  it("adds only the error when the normal runner already persisted the user turn", () => {
    const sessionKey = "agent:main:aa:accepted";
    const transcriptPath = createTranscript(sessionKey);
    const idempotencyKey = "accepted-turn-1";
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "message",
        id: "accepted-user",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: {
          role: "user",
          content: "Accepted before failure",
          timestamp: Date.now(),
          clientMessageId: idempotencyKey,
        },
      })}\n`,
    );

    const result = persistChatRequestFailure({
      sessionKey,
      message: "Accepted before failure",
      idempotencyKey,
      clientMessageId: idempotencyKey,
      rawError: "runner failed before lifecycle start",
    });
    const entries = readEntries(transcriptPath);

    expect(result).toMatchObject({ ok: true, recorded: true });
    expect(entries.filter((entry) => entry.message?.clientMessageId === idempotencyKey)).toHaveLength(1);
    expect(entries.filter((entry) => entry.message?.idempotencyKey === `${idempotencyKey}:system-error`)).toHaveLength(
      1,
    );
  });

  // A turn the drain refused at admission stays with the session-input queue
  // when the queue holds it (drain-hold.ts). The failure decides, never the
  // drain flag: a turn that failed for another reason while the gateway drained
  // may have run, and leaving it out would have the next process run it again.
  async function recordFailureDuringDrain(params: {
    idempotencyKey: string;
    queued: boolean;
    failure: "lane-refusal" | "walk-ended-on-refusal" | "other";
    /** The record waits behind a turn on the lane until an in-process restart has cleared the drain. */
    recordedAfterRestart?: boolean;
  }) {
    const { FailoverError } = await import("../agents/failover-error.js");
    const { resolveSessionLane } = await import("../agents/pi-embedded-runner/lanes.js");
    const { createSessionInputQueueStore } = await import("../agents/session-input/store.js");
    const { getPlayerOneDb } = await import("../player-one-db/database.js");
    const { enqueueCommandInLane, GatewayDrainingError, markGatewayDraining, resetAllLanes } =
      await import("../process/command-queue.js");
    const sessionKey = "agent:main:aa:drain-refused";
    const transcriptPath = createTranscript(sessionKey);
    if (params.queued) {
      createSessionInputQueueStore(getPlayerOneDb()).enqueue({
        sessionKey,
        idempotencyKey: params.idempotencyKey,
        input: { kind: "user", text: "Verdict written" },
      });
    }
    const failure =
      params.failure === "lane-refusal"
        ? new GatewayDrainingError()
        : params.failure === "walk-ended-on-refusal"
          ? new FailoverError("All models failed (1)", { reason: "gateway_restarting" })
          : new Error("ACP turn failed before completion.");
    let finishTurn: () => void = () => {};
    const turnOnTheLane = params.recordedAfterRestart
      ? enqueueCommandInLane(
          resolveSessionLane(sessionKey),
          () =>
            new Promise<void>((resolve) => {
              finishTurn = resolve;
            }),
        )
      : undefined;
    markGatewayDraining("restart");
    try {
      const recorded = persistChatRequestFailureInSessionLane({
        sessionKey,
        message: "Verdict written",
        idempotencyKey: `${params.idempotencyKey}:run`,
        clientMessageId: params.idempotencyKey,
        rawError: failure.message,
        failure,
      });
      if (turnOnTheLane) {
        // The restart goes ahead in-process: the drain is over, and the lane
        // runs what was queued behind the turn it gave up on.
        resetAllLanes();
      }
      const result = await recorded;
      finishTurn();
      await turnOnTheLane;
      const entries = readEntries(transcriptPath);
      return {
        result,
        userRows: entries.filter((entry) => entry.message?.clientMessageId === params.idempotencyKey).length,
        errorRows: entries.filter(
          (entry) => entry.message?.idempotencyKey === `${params.idempotencyKey}:run:system-error`,
        ).length,
      };
    } finally {
      resetAllLanes();
    }
  }

  it.each([
    { turn: "the lane refused, which the queue holds", failure: "lane-refusal", queued: true, userRows: 0 },
    {
      turn: "whose model walk ended on the refusal, which the queue holds",
      failure: "walk-ended-on-refusal",
      queued: true,
      userRows: 0,
    },
    { turn: "the lane refused, which nothing holds", failure: "lane-refusal", queued: false, userRows: 1 },
    {
      turn: "that failed for another reason while the gateway drained, which the queue holds",
      failure: "other",
      queued: true,
      userRows: 1,
    },
  ] as const)("a turn $turn keeps $userRows user rows", async ({ failure, queued, userRows }) => {
    const recorded = await recordFailureDuringDrain({
      idempotencyKey: `teammate-${failure}-${queued}`,
      queued,
      failure,
    });

    expect(recorded.result).toMatchObject({ ok: true, recorded: true });
    expect(recorded.userRows).toBe(userRows);
    expect(recorded.errorRows).toBe(1);
  });

  it("a refusal recorded after an in-process restart cleared the drain still leaves the held input out", async () => {
    const recorded = await recordFailureDuringDrain({
      idempotencyKey: "teammate-recorded-after-restart",
      queued: true,
      failure: "lane-refusal",
      recordedAfterRestart: true,
    });

    expect(recorded.result).toMatchObject({ ok: true, recorded: true });
    expect(recorded.userRows).toBe(0);
    expect(recorded.errorRows).toBe(1);
  });

  it("recognises an accepted mid-turn chat.send row", () => {
    const sessionKey = "agent:main:aa:steer";
    const transcriptPath = createTranscript(sessionKey);
    const idempotencyKey = "steer-turn-1";
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "custom_message",
        id: "steer-entry",
        customType: "player-one.mid_turn_message",
        details: { clientMessageId: idempotencyKey, displayText: "Steered message" },
      })}\n`,
    );

    const result = persistChatRequestFailure({
      sessionKey,
      message: "Steered message",
      idempotencyKey,
      clientMessageId: idempotencyKey,
      rawError: "chat.send dispatch failed",
    });
    const entries = readEntries(transcriptPath);

    expect(result).toMatchObject({ ok: true, recorded: true });
    expect(entries.filter((entry) => entry.message?.idempotencyKey === idempotencyKey)).toHaveLength(0);
    expect(entries.filter((entry) => entry.message?.idempotencyKey === `${idempotencyKey}:system-error`)).toHaveLength(
      1,
    );
  });

  it("repairs a zero-byte transcript before recording the first failed turn", () => {
    const sessionKey = "agent:main:aa:empty-transcript";
    const transcriptPath = createTranscript(sessionKey);
    fs.truncateSync(transcriptPath, 0);

    const result = persistChatRequestFailure({
      sessionKey,
      message: "Recover this turn",
      idempotencyKey: "empty-transcript-turn",
      clientMessageId: "empty-transcript-turn",
      rawError: "dispatch failed before lifecycle start",
    });
    const entries = readEntries(transcriptPath);

    expect(result).toMatchObject({ ok: true, recorded: true });
    expect(entries[0]?.type).toBe("session");
    expect(entries.filter((entry) => entry.message?.idempotencyKey === "empty-transcript-turn")).toHaveLength(1);
    expect(
      entries.filter((entry) => entry.message?.idempotencyKey === "empty-transcript-turn:system-error"),
    ).toHaveLength(1);
  });

  it("materialises a current-version first-turn session before recording the failure", async () => {
    const sessionKey = "agent:main:aa:first-turn";
    createUnmaterializedSession(sessionKey);
    await recordExternalUserActivity({ sessionKey, agentId: "main" });
    expect(getChat(sessionKey)?.sessionId).toBe("");

    const result = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "First turn",
      idempotencyKey: "first-turn-1",
      clientMessageId: "first-turn-1",
      rawError: "dispatch failed before lifecycle start",
    });
    const fixture = sessionState.entries.get(sessionKey);
    const sessionId = fixture?.sessionId;
    const transcriptPath = fixture && sessionId ? path.join(path.dirname(fixture.storePath), `${sessionId}.jsonl`) : "";
    if (!result.ok) {
      throw new Error(result.error);
    }
    expect(result).toMatchObject({ ok: true, recorded: true });
    const header = readEntries(transcriptPath)[0] as {
      id?: string;
      playerOneSessionVersion?: number;
    };

    expect(sessionId).toBeTruthy();
    expect(sessionState.entries.get(sessionKey)?.playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION);
    expect(header.id).toBe(sessionId);
    expect(header.playerOneSessionVersion).toBe(CURRENT_PLAYER_ONE_SESSION_VERSION);
    expect(getChat(sessionKey)?.sessionId).toBe(sessionId);
  });

  it("removes a stale header when the runtime generation changes before binding", async () => {
    const sessionKey = "agent:main:aa:reset-race";
    const transcriptPath = createUnmaterializedSession(sessionKey);
    const fixture = sessionState.entries.get(sessionKey);
    if (!fixture) {
      throw new Error("missing reset-race fixture");
    }
    fixture.sessionId = "failed-generation";
    fixture.playerOneSessionVersion = CURRENT_PLAYER_ONE_SESSION_VERSION;
    fixture.useSessionFile = true;
    await recordExternalUserActivity({ sessionKey, agentId: "main" });
    sessionState.afterSessionGet = ({ call }) => {
      if (call === 1) {
        fixture.sessionId = "reset-generation";
      }
    };

    const result = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "Stale first turn",
      idempotencyKey: "reset-race-1",
      clientMessageId: "reset-race-1",
      rawError: "dispatch failed while reset won",
    });

    expect(result).toMatchObject({ ok: false });
    expect(result.error).toContain("generation changed");
    expect(fs.existsSync(transcriptPath)).toBe(false);
    expect(getChat(sessionKey)?.sessionId).toBe("");
  });

  it("does not resurrect a generation after its provisional catalogue row is deleted", async () => {
    const sessionKey = "agent:main:aa:permanent-delete-race";
    createUnmaterializedSession(sessionKey);
    const fixture = sessionState.entries.get(sessionKey);
    if (!fixture) {
      throw new Error("missing permanent-delete-race fixture");
    }
    await recordExternalUserActivity({ sessionKey, agentId: "main" });
    let materializedTranscriptPath = "";
    sessionState.afterSessionGet = ({ call }) => {
      if (call === 1 && fixture.sessionId) {
        materializedTranscriptPath = path.join(path.dirname(fixture.storePath), `${fixture.sessionId}.jsonl`);
        deleteChats([sessionKey]);
      }
    };

    const result = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "Deleted first turn",
      idempotencyKey: "permanent-delete-race-1",
      clientMessageId: "permanent-delete-race-1",
      rawError: "dispatch failed after permanent deletion",
    });

    expect(result).toMatchObject({ ok: false });
    expect(result.error).toContain("catalogue row disappeared");
    expect(getChat(sessionKey)).toBeNull();
    expect(fixture.sessionId).toBeUndefined();
    expect(materializedTranscriptPath).not.toBe("");
    expect(fs.existsSync(materializedTranscriptPath)).toBe(false);
  });
});
