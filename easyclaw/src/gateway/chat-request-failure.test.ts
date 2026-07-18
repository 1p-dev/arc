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
    }
  >(),
}));

vi.mock("./session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (sessionKey: string) => {
      const fixture = sessionState.entries.get(sessionKey);
      return {
        cfg: {},
        storePath: fixture?.storePath,
        entry: fixture?.sessionId
          ? {
              sessionId: fixture.sessionId,
              easySessionVersion: fixture.easySessionVersion,
              sessionFile: fixture.transcriptPath,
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
    mutateSessionStoreEntry: async (params: {
      storePath: string;
      sessionKey: string;
      mutate: (
        existing:
          | {
              sessionId: string;
              easySessionVersion?: number;
              updatedAt: number;
            }
          | undefined,
      ) => { sessionId: string; easySessionVersion?: number; updatedAt: number } | undefined;
    }) => {
      const fixture = sessionState.entries.get(params.sessionKey);
      if (!fixture || fixture.storePath !== params.storePath) {
        return null;
      }
      const existing = fixture.sessionId
        ? {
            sessionId: fixture.sessionId,
            easySessionVersion: fixture.easySessionVersion,
            updatedAt: 1,
          }
        : undefined;
      const next = params.mutate(existing);
      if (next) {
        fixture.sessionId = next.sessionId;
        fixture.easySessionVersion = next.easySessionVersion;
      }
      return next ?? existing ?? null;
    },
  };
});

let persistChatRequestFailure: (typeof import("./chat-request-failure.js"))["persistChatRequestFailure"];
let persistChatRequestFailureInSessionLane: (typeof import("./chat-request-failure.js"))["persistChatRequestFailureInSessionLane"];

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
    ({ persistChatRequestFailure, persistChatRequestFailureInSessionLane } =
      await import("./chat-request-failure.js"));
  });

  afterEach(() => {
    sessionState.entries.clear();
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
    const transcriptPath = createUnmaterializedSession(sessionKey);

    const result = await persistChatRequestFailureInSessionLane({
      sessionKey,
      message: "First turn",
      idempotencyKey: "first-turn-1",
      clientMessageId: "first-turn-1",
      rawError: "dispatch failed before lifecycle start",
    });
    const header = readEntries(transcriptPath)[0] as { easySessionVersion?: number };

    expect(result).toMatchObject({ ok: true, recorded: true });
    expect(sessionState.entries.get(sessionKey)?.easySessionVersion).toBe(
      CURRENT_EASY_SESSION_VERSION,
    );
    expect(header.easySessionVersion).toBe(CURRENT_EASY_SESSION_VERSION);
  });
});
