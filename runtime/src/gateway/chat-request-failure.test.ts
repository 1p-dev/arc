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
      acp?: { agent: string };
      startedBy?: string;
      messageOrigin?: string;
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
              ...(fixture.acp ? { acp: fixture.acp } : {}),
              ...(fixture.startedBy ? { startedBy: fixture.startedBy } : {}),
              ...(fixture.messageOrigin ? { messageOrigin: fixture.messageOrigin } : {}),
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

  it("marks the row of a refused chat start, and no other failure's", () => {
    const sessionKey = "agent:main:aa:start-refused";
    const transcriptPath = createTranscript(sessionKey);
    const rawError = "Approval is missing. Nothing was started.";
    persistChatRequestFailure({ sessionKey, message: "hi", idempotencyKey: "refused", rawError, startRefused: true });
    persistChatRequestFailure({ sessionKey, message: "hi again", idempotencyKey: "failed", rawError });

    const dataOf = (runId: string) =>
      readEntries(transcriptPath).find((entry) => entry.message?.idempotencyKey === `${runId}:system-error`)?.message
        ?.playerOneSystem?.data;
    expect(dataOf("refused")).toEqual({ rawError, runId: "refused", startRefused: true });
    expect(dataOf("failed")).toEqual({ rawError, runId: "failed" });
  });

  it("writes the owner's card alone in a coding app's chat, and none where the chat has no coding app", async () => {
    const sessionKey = "agent:claude:acp:44444444-4444-4444-8444-444444444444";
    const transcriptPath = createTranscript(sessionKey);
    const params = {
      sessionKey,
      message: "",
      idempotencyKey: "contact-run-1",
      rawError: "This chat takes messages from its owner only.",
      cardOnly: true,
    };
    const before = readEntries(transcriptPath).length;

    expect(await persistChatRequestFailureInSessionLane(params)).toMatchObject({ ok: false });
    expect(readEntries(transcriptPath)).toHaveLength(before);

    sessionState.entries.get(sessionKey)!.acp = { agent: "claude" };
    expect(await persistChatRequestFailureInSessionLane(params)).toMatchObject({ ok: true, recorded: true });
    const added = readEntries(transcriptPath).slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]?.message?.playerOneSystem).toMatchObject({
      type: "api-error",
      data: { rawError: params.rawError, runId: params.idempotencyKey, cardOnly: true },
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

    expect(result).toEqual({ ok: false, error: 'chat failure unknown agent id "ghost"', permanent: true });
    expect(sessionState.entries.get(sessionKey)?.sessionId).toBeUndefined();
    expect(fs.existsSync(transcriptPath)).toBe(false);
  });

  it("writes a contact's failure as a card for the owner alone, in a chat with no transcript yet", async () => {
    const sessionKey = "agent:main:telegram:direct:7";
    const transcriptPath = createTranscript(sessionKey);
    fs.rmSync(transcriptPath);

    const result = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "",
      idempotencyKey: "contact-run-1",
      rawError: "every model failed",
      cardOnly: true,
    });

    expect(result).toMatchObject({ ok: true, recorded: true });
    const rows = readEntries(transcriptPath).filter((entry) => entry.type === "message");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.message?.playerOneSystem?.data).toMatchObject({ cardOnly: true, runId: "contact-run-1" });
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

    expect(result).toEqual({ ok: false, error: "engram_coordinator_admission_required", permanent: true });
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

  /** Rows a long turn wrote after its prompt: more than the tail that is read first. */
  function appendLongTurn(transcriptPath: string, first: Record<string, unknown>) {
    const rows = [
      { type: "message", id: "long-turn-user", parentId: "seed-message", message: first },
      ...Array.from({ length: 12 }, (_, index) => ({
        type: "message",
        id: `long-turn-${index}`,
        parentId: index === 0 ? "long-turn-user" : `long-turn-${index - 1}`,
        message: { role: "assistant", content: "r".repeat(128 * 1024), timestamp: 2 },
      })),
    ];
    fs.appendFileSync(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
  }

  it("does not write the user turn again when a long turn wrote past the tail after it and then failed", async () => {
    const sessionKey = "agent:main:aa:long-turn";
    const transcriptPath = createTranscript(sessionKey);
    const idempotencyKey = "long-turn-1";
    appendLongTurn(transcriptPath, { role: "user", content: "Go on", clientMessageId: idempotencyKey, timestamp: 2 });

    const result = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "Go on",
      idempotencyKey,
      clientMessageId: idempotencyKey,
      rawError: "the run failed late",
    });

    const entries = readEntries(transcriptPath);
    expect(result).toMatchObject({ ok: true, recorded: true });
    expect(entries.filter((entry) => entry.message?.clientMessageId === idempotencyKey)).toHaveLength(1);
    expect(entries.at(-1)?.message?.idempotencyKey).toBe(`${idempotencyKey}:system-error`);
  });

  it("writes both rows on a long transcript without opening it whole", async () => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent/core/session-manager");
    const sessionKey = "agent:main:aa:long-transcript";
    const transcriptPath = createTranscript(sessionKey);
    appendLongTurn(transcriptPath, { role: "user", content: "An earlier turn", timestamp: 2 });
    const open = vi.spyOn(SessionManager, "open");
    try {
      const result = await persistChatRequestFailureInSessionLane({
        sessionKey,
        message: "A new turn",
        idempotencyKey: "long-transcript-1",
        clientMessageId: "long-transcript-1",
        rawError: "refused before it began",
      });

      expect(result).toMatchObject({ ok: true, recorded: true });
      expect(open).not.toHaveBeenCalled();
      expect(
        readEntries(transcriptPath)
          .slice(-2)
          .map((entry) => entry.message?.idempotencyKey),
      ).toEqual(["long-transcript-1", "long-transcript-1:system-error"]);
    } finally {
      open.mockRestore();
    }
  });

  // A turn the drain refused at admission stays with the session-input queue
  // when the queue holds it (drain-hold.ts). The failure decides, never the
  // drain flag: a turn that failed for another reason while the gateway drained
  // may have run, and leaving it out would have the next process run it again.
  async function recordFailureDuringDrain(params: {
    idempotencyKey: string;
    queued: boolean;
    failure: "lane-refusal" | "walk-refused-unstarted" | "walk-refused-after-a-model" | "other";
    /** The record waits behind a turn on the lane until an in-process restart has cleared the drain. */
    recordedAfterRestart?: boolean;
  }) {
    const { createModelFallbackFailureError } = await import("../agents/model-fallback-failure.js");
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
        : params.failure === "other"
          ? new Error("ACP turn failed before completion.")
          : createModelFallbackFailureError({
              message: "All models failed (2)",
              attempts: [
                { provider: "anthropic", model: "claude-opus-5", error: "resting", reason: "rate_limit" },
                {
                  provider: "openai",
                  model: "gpt-test",
                  error: "Gateway is draining for restart",
                  reason: "gateway_restarting",
                  nothingRan: params.failure === "walk-refused-unstarted",
                },
              ],
            });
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
      turn: "whose walk skipped a model and was refused the next, which the queue holds",
      failure: "walk-refused-unstarted",
      queued: true,
      userRows: 0,
    },
    {
      turn: "whose walk was refused after a model had started, which the queue holds",
      failure: "walk-refused-after-a-model",
      queued: true,
      userRows: 1,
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

  it("omits parenthetical rawError from restart-resume text on non-owner, machine, and software-started sessions while keeping data.rawError", () => {
    const rawError = "OpenAI API key rejected for openai-codex:work-owner@example.com";
    const cases: Array<{ label: string; sessionKey: string; startedBy?: string; messageOrigin?: string }> = [
      { label: "software session", sessionKey: "agent:main:software:caller-1" },
      { label: "hook session", sessionKey: "agent:main:hook:webhook-1" },
      { label: "openai session", sessionKey: "agent:main:openai:req-1" },
      { label: "openresponses session", sessionKey: "agent:main:openresponses:req-1" },
      { label: "software-started session", sessionKey: "agent:main:aa:soft-started", startedBy: "software:app-1" },
      { label: "non-owner-origin session", sessionKey: "agent:main:aa:api-origin", messageOrigin: "api" },
    ];

    for (const [index, testCase] of cases.entries()) {
      const transcriptPath = createTranscript(testCase.sessionKey);
      const fixture = sessionState.entries.get(testCase.sessionKey);
      if (fixture) {
        fixture.startedBy = testCase.startedBy;
        fixture.messageOrigin = testCase.messageOrigin;
      }
      const result = persistChatRequestFailure({
        sessionKey: testCase.sessionKey,
        message: "The gateway restarted while this conversation was mid-response. Resume the interrupted task.",
        idempotencyKey: `resume-non-owner-${index}`,
        rawError,
        systemEntry: {
          type: "gateway-restart",
          text: "The gateway restarted while this conversation was mid-response. Resume the interrupted task.",
          data: { runId: `root-${index}`, restartCount: 1 },
        },
      });
      expect(result, testCase.label).toMatchObject({ ok: true, recorded: true });
      const rows = readEntries(transcriptPath).filter(
        (entry) => entry.message?.playerOneSystem?.type === "gateway-restart",
      );
      expect(rows, testCase.label).toHaveLength(1);
      const msg = rows[0]?.message;
      const content = msg?.content;
      expect(typeof content === "string" ? content : JSON.stringify(content ?? ""), testCase.label).not.toContain(
        "work-owner@example.com",
      );
      expect(msg?.playerOneSystem, testCase.label).toMatchObject({
        type: "gateway-restart",
        data: { resumeFailed: true, rawError },
      });
    }

    // Owner's own chat keeps parenthetical rawError in text as well as data.rawError.
    const ownerTranscript = createTranscript("agent:main:aa:owner-restart-text");
    const ownerResult = persistChatRequestFailure({
      sessionKey: "agent:main:aa:owner-restart-text",
      message: "The gateway restarted while this conversation was mid-response. Resume the interrupted task.",
      idempotencyKey: "resume-owner-text",
      rawError,
      systemEntry: {
        type: "gateway-restart",
        text: "The gateway restarted while this conversation was mid-response. Resume the interrupted task.",
        data: { runId: "root-owner", restartCount: 1 },
      },
    });
    expect(ownerResult).toMatchObject({ ok: true, recorded: true });
    const ownerRows = readEntries(ownerTranscript).filter(
      (entry) => entry.message?.playerOneSystem?.type === "gateway-restart",
    );
    const ownerContent = ownerRows[0]?.message?.content;
    expect(typeof ownerContent === "string" ? ownerContent : JSON.stringify(ownerContent ?? "")).toContain(rawError);
  });
});
