import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionTranscriptHeader, CURRENT_EASY_SESSION_VERSION } from "../config/sessions.js";

const sessionState = vi.hoisted(() => ({
  entries: new Map<
    string,
    {
      sessionId?: string;
      easySessionVersion?: number;
      transcriptPath: string;
      storePath: string;
      useSessionFile?: boolean;
    }
  >(),
  afterSessionGet: undefined as
    | ((params: { sessionKey: string; call: number }) => void)
    | undefined,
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
            list: [
              { id: "main", default: true },
              ...(sessionKey.includes(":engram:") ? [{ id: "engram" }] : []),
            ],
          },
        },
        storePath: fixture?.storePath,
        entry: fixture?.sessionId
          ? {
              sessionId: fixture.sessionId,
              easySessionVersion: fixture.easySessionVersion,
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
              easySessionVersion: fixture.easySessionVersion,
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
        fixture.easySessionVersion = undefined;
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
              easySessionVersion?: number;
              sessionFile?: string;
              updatedAt: number;
            }
          | undefined,
      ) =>
        | {
            sessionId: string;
            easySessionVersion?: number;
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
            easySessionVersion: fixture.easySessionVersion,
            ...(fixture.useSessionFile ? { sessionFile: fixture.transcriptPath } : {}),
            updatedAt: 1,
          }
        : undefined;
      const next = params.mutate(existing);
      if (next) {
        fixture.sessionId = next.sessionId;
        fixture.easySessionVersion = next.easySessionVersion;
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
    openclawSystem?: { type?: string; data?: Record<string, unknown> };
  };
};

describe("persistChatRequestFailure", () => {
  const tempDirs: string[] = [];

  beforeEach(async () => {
    vi.resetModules();
    ({
      closeChatCatalogDbForTests,
      deleteChats,
      getChat,
      recordExternalUserActivity,
      setChatCatalogDbPathForTests,
    } = await import("../chat-catalog/store.js"));
    const catalogDir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-chat-server-failure-db-"));
    tempDirs.push(catalogDir);
    setChatCatalogDbPathForTests(path.join(catalogDir, "easy.db"));
    ({ persistChatRequestFailure, persistChatRequestFailureInSessionLane } =
      await import("./chat-request-failure.js"));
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-chat-server-failure-"));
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "easy-chat-server-failure-new-"));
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
    const userRows = entries.filter(
      (entry) => entry.message?.idempotencyKey === params.idempotencyKey,
    );
    const systemRows = entries.filter(
      (entry) => entry.message?.idempotencyKey === `${params.idempotencyKey}:system-error`,
    );

    expect(first).toMatchObject({ ok: true, recorded: true });
    expect(replay).toMatchObject({ ok: true, recorded: true });
    expect(userRows).toHaveLength(1);
    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]?.parentId).toBe(userRows[0]?.id);
    expect(systemRows[0]?.message?.openclawSystem).toMatchObject({
      type: "api-error",
      data: { rawError: "send blocked by session policy", runId: params.idempotencyKey },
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
    expect(
      entries.filter((entry) => entry.message?.clientMessageId === idempotencyKey),
    ).toHaveLength(1);
    expect(
      entries.filter((entry) => entry.message?.idempotencyKey === `${idempotencyKey}:system-error`),
    ).toHaveLength(1);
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
        customType: "openclaw.mid_turn_message",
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
    expect(
      entries.filter((entry) => entry.message?.idempotencyKey === idempotencyKey),
    ).toHaveLength(0);
    expect(
      entries.filter((entry) => entry.message?.idempotencyKey === `${idempotencyKey}:system-error`),
    ).toHaveLength(1);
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
    expect(
      entries.filter((entry) => entry.message?.idempotencyKey === "empty-transcript-turn"),
    ).toHaveLength(1);
    expect(
      entries.filter(
        (entry) => entry.message?.idempotencyKey === "empty-transcript-turn:system-error",
      ),
    ).toHaveLength(1);
  });

  it("materialises a current-version first-turn session before recording the failure", async () => {
    const sessionKey = "agent:main:aa:first-turn";
    createUnmaterializedSession(sessionKey);
    recordExternalUserActivity({ sessionKey, agentId: "main" });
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
    const transcriptPath =
      fixture && sessionId ? path.join(path.dirname(fixture.storePath), `${sessionId}.jsonl`) : "";
    if (!result.ok) {
      throw new Error(result.error);
    }
    expect(result).toMatchObject({ ok: true, recorded: true });
    const header = readEntries(transcriptPath)[0] as {
      id?: string;
      easySessionVersion?: number;
    };

    expect(sessionId).toBeTruthy();
    expect(sessionState.entries.get(sessionKey)?.easySessionVersion).toBe(
      CURRENT_EASY_SESSION_VERSION,
    );
    expect(header.id).toBe(sessionId);
    expect(header.easySessionVersion).toBe(CURRENT_EASY_SESSION_VERSION);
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
    fixture.easySessionVersion = CURRENT_EASY_SESSION_VERSION;
    fixture.useSessionFile = true;
    recordExternalUserActivity({ sessionKey, agentId: "main" });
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
    recordExternalUserActivity({ sessionKey, agentId: "main" });
    let materializedTranscriptPath = "";
    sessionState.afterSessionGet = ({ call }) => {
      if (call === 1 && fixture.sessionId) {
        materializedTranscriptPath = path.join(
          path.dirname(fixture.storePath),
          `${fixture.sessionId}.jsonl`,
        );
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
