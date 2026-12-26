import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { enqueueCommandInLane, getQueuedCommandCount, setCommandLaneConcurrency } from "../process/command-queue.js";

const sessionState = vi.hoisted(() => ({
  entries: new Map<string, { sessionId: string; transcriptPath: string }>(),
}));

// system-entry takes loadSessionEntry from the lookup leaf, not the hub; a mock on
// the hub would be silently inert here. The hub re-exports from the leaf, so this
// double is also what any hub importer in the graph sees.
vi.mock("./session-utils.lookup.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./session-utils.lookup.js")>();
  return {
    ...original,
    loadSessionEntry: (sessionKey: string) => {
      const fixture = sessionState.entries.get(sessionKey);
      return {
        cfg: {},
        storePath: fixture ? path.join(path.dirname(fixture.transcriptPath), "sessions.json") : undefined,
        entry: fixture
          ? {
              sessionId: fixture.sessionId,
              sessionFile: fixture.transcriptPath,
            }
          : undefined,
        canonicalKey: sessionKey,
      };
    },
  };
});

let appendSystemEntryInSessionLane: (typeof import("./system-entry.js"))["appendSystemEntryInSessionLane"];
let appendModelFitRefusalSystemEntry: (typeof import("./system-entry.js"))["appendModelFitRefusalSystemEntry"];
let appendSystemEntryMakingTranscript: (typeof import("./system-entry.js"))["appendSystemEntryMakingTranscript"];
let appendInlineUserTurnRejectionSystemEntry: (typeof import("./inline-user-turn-limit.js"))["appendInlineUserTurnRejectionSystemEntry"];

type TranscriptMessageEntry = {
  type?: string;
  id?: string;
  parentId?: string | null;
  message?: {
    role?: string;
    content?: unknown;
    idempotencyKey?: string;
    playerOneSystem?: {
      type?: string;
      severity?: string;
      rollupKey?: string;
      data?: Record<string, unknown>;
    };
  };
};

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function assistantMessage(text: string, timestamp: number) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
    api: "openai-responses" as const,
    provider: "player-one",
    model: "test",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: "stop" as const,
    timestamp,
  };
}

describe("appendSystemEntryInSessionLane", () => {
  const tempDirs: string[] = [];

  beforeEach(async () => {
    vi.resetModules();
    ({ appendModelFitRefusalSystemEntry, appendSystemEntryInSessionLane, appendSystemEntryMakingTranscript } =
      await import("./system-entry.js"));
    ({ appendInlineUserTurnRejectionSystemEntry } = await import("./inline-user-turn-limit.js"));
  });

  function createTranscript(sessionKey: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-system-entry-lane-"));
    tempDirs.push(dir);
    const sessionManager = SessionManager.create(dir, dir);
    sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
    sessionManager.appendMessage(assistantMessage("seeded", 0));
    const sessionFile = sessionManager.getSessionFile();
    if (!sessionFile) {
      throw new Error("persisted SessionManager did not create a session file");
    }
    const transcriptPath = path.resolve(sessionFile);
    const header = JSON.parse(fs.readFileSync(transcriptPath, "utf-8").split(/\r?\n/, 1)[0]) as {
      id?: string;
    };
    const sessionId = header.id;
    if (!sessionId) {
      throw new Error("persisted transcript did not contain a session id");
    }
    sessionState.entries.set(sessionKey, { sessionId, transcriptPath });
    return { transcriptPath };
  }

  function readMessageEntries(transcriptPath: string): TranscriptMessageEntry[] {
    return fs
      .readFileSync(transcriptPath, "utf-8")
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as TranscriptMessageEntry)
      .filter((entry) => entry.type === "message");
  }

  afterEach(() => {
    sessionState.entries.clear();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits behind active work in the same session lane and appends to its leaf", async () => {
    const sessionKey = `agent:main:lane-order-${Date.now()}`;
    const { transcriptPath } = createTranscript(sessionKey);
    const lane = resolveSessionLane(sessionKey);
    setCommandLaneConcurrency(lane, 1);
    const gate = createDeferred();

    const firstTask = enqueueCommandInLane(lane, async () => {
      await gate.promise;
      const sessionManager = SessionManager.open(transcriptPath);
      return sessionManager.appendMessage({
        role: "user",
        content: "first lane task",
        timestamp: 1,
      });
    });
    const appendTask = appendSystemEntryInSessionLane({
      sessionKey,
      type: "mode-change",
      text: "Voice call ended.",
      idempotencyKey: "voice-end:instance-1",
      now: 2,
    });

    try {
      expect(getQueuedCommandCount(lane)).toBe(1);
      expect(readMessageEntries(transcriptPath)).toHaveLength(2);

      gate.resolve();
      const [firstMessageId, result] = await Promise.all([firstTask, appendTask]);

      expect(result).toMatchObject({ ok: true, messageId: expect.any(String) });
      const messages = readMessageEntries(transcriptPath);
      expect(messages).toHaveLength(4);
      expect(messages[2]).toMatchObject({
        id: firstMessageId,
        message: { role: "user", content: "first lane task" },
      });
      expect(messages[3]).toMatchObject({
        parentId: firstMessageId,
        message: {
          role: "user",
          content: "[system] Voice call ended.",
          idempotencyKey: "voice-end:instance-1",
          playerOneSystem: { type: "mode-change" },
        },
      });
    } finally {
      gate.resolve();
      await Promise.allSettled([firstTask, appendTask]);
    }
  });

  it("does not wait for active work in a different session lane", async () => {
    const blockedSessionKey = `agent:main:lane-blocked-${Date.now()}`;
    const independentSessionKey = `agent:main:lane-independent-${Date.now()}`;
    const blockedFixture = createTranscript(blockedSessionKey);
    const independentFixture = createTranscript(independentSessionKey);
    const blockedLane = resolveSessionLane(blockedSessionKey);
    setCommandLaneConcurrency(blockedLane, 1);
    const gate = createDeferred();

    const blockedTask = enqueueCommandInLane(blockedLane, async () => {
      await gate.promise;
    });

    try {
      const result = await appendSystemEntryInSessionLane({
        sessionKey: independentSessionKey,
        type: "system-notice",
        text: "Independent session notice.",
        now: 3,
      });

      expect(result).toMatchObject({ ok: true, messageId: expect.any(String) });
      expect(readMessageEntries(blockedFixture.transcriptPath)).toHaveLength(2);
      expect(readMessageEntries(independentFixture.transcriptPath)).toHaveLength(3);
    } finally {
      gate.resolve();
      await blockedTask;
    }
  });

  it("persists a model-fit refusal as a typed warning in transcript order", async () => {
    const sessionKey = `agent:main:model-refused-${Date.now()}`;
    const { transcriptPath } = createTranscript(sessionKey);

    const result = await appendModelFitRefusalSystemEntry({
      sessionKey,
      refusal: {
        kind: "MODEL_TOO_SMALL",
        candidate: "openai/gpt-small",
        candidateContextWindow: 128_000,
        required: 180_000,
      },
      idempotencyKey: "run-1:model-refused:openai/gpt-small",
    });

    expect(result).toMatchObject({ ok: true, messageId: expect.any(String) });
    expect(readMessageEntries(transcriptPath).at(-1)).toMatchObject({
      message: {
        role: "user",
        content:
          "[system] Can't switch to `openai/gpt-small`: this thread is ~180k tokens; that model's window is 128k. Pick a model with a larger context window or compact the conversation first.",
        idempotencyKey: "run-1:model-refused:openai/gpt-small",
        playerOneSystem: {
          type: "model-refused",
          severity: "warn",
          rollupKey: "model-refused:openai/gpt-small",
          data: {
            candidate: "openai/gpt-small",
            candidateContextWindow: 128_000,
            required: 180_000,
          },
        },
      },
    });
  });

  it("writes a refusal's agent wording as its text and the operator's beside it", async () => {
    const sessionKey = `agent:main:model-refused-named-${Date.now()}`;
    const { transcriptPath } = createTranscript(sessionKey);

    const result = await appendModelFitRefusalSystemEntry({
      sessionKey,
      refusal: {
        kind: "ACCOUNT_NOT_USED_IN_ARC",
        candidate: "openai/gpt-6",
        reason: "not_used_in_arc",
        message: "This account is not used in Arc.",
        operatorMessage: "Claude (Pat Work) is not used in Arc.",
      },
    });

    expect(result).toMatchObject({ ok: true });
    const entry = readMessageEntries(transcriptPath).at(-1) as { message: { content: unknown } };
    expect(JSON.stringify(entry.message.content)).toContain("This account is not used in Arc.");
    expect(JSON.stringify(entry.message.content)).not.toContain("Pat");
    expect(entry).toMatchObject({
      message: {
        playerOneSystem: {
          data: {
            operatorText: "Claude (Pat Work) is not used in Arc.",
            why: expect.stringContaining("Claude (Pat Work)"),
          },
        },
      },
    });
  });

  // A session a start has just created has a row and no transcript: its
  // first turn makes one. An entry it must read with its first message (what
  // it took over from its position's last holder) makes the transcript, header
  // first, and the turn then appends below it.
  it("makes the transcript of a session that has not taken a turn, header first, and appends to it once", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-system-entry-new-"));
    tempDirs.push(dir);
    const sessionKey = `agent:main:subagent:fresh-${Date.now()}`;
    const transcriptPath = path.join(dir, "s-fresh.jsonl");
    sessionState.entries.set(sessionKey, { sessionId: "s-fresh", transcriptPath });

    const entry = {
      sessionKey,
      type: "position-taken-over" as const,
      text: "You have taken over.",
      idempotencyKey: "k-1",
    };
    expect(await appendSystemEntryMakingTranscript(entry)).toMatchObject({ ok: true });
    expect(await appendSystemEntryMakingTranscript(entry)).toMatchObject({ ok: true });

    const lines = fs.readFileSync(transcriptPath, "utf-8").split(/\r?\n/).filter(Boolean);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ type: "session", id: "s-fresh" });
    expect(readMessageEntries(transcriptPath)).toHaveLength(1);
    expect(readMessageEntries(transcriptPath)[0]).toMatchObject({
      message: {
        role: "user",
        content: "[system] You have taken over.",
        playerOneSystem: { type: "position-taken-over" },
      },
    });
  });

  it("writes nothing for a session with no row", async () => {
    const result = await appendSystemEntryMakingTranscript({
      sessionKey: `agent:main:subagent:none-${Date.now()}`,
      type: "position-taken-over",
      text: "You have taken over.",
    });

    expect(result).toEqual({ ok: false, error: "session id not resolved" });
  });

  it("runs what follows a write in the lane, before the next task queued behind it, and only after a write", async () => {
    const sessionKey = `agent:main:after-write-${Date.now()}`;
    createTranscript(sessionKey);
    const order: string[] = [];
    const entry = { sessionKey, type: "share-announcement" as const, text: "A file arrived.", idempotencyKey: "n1" };
    const afterTranscriptWrite = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("after write");
    };
    const written = appendSystemEntryInSessionLane(entry, { afterTranscriptWrite });
    const next = enqueueCommandInLane(resolveSessionLane(sessionKey), async () => {
      order.push("next turn");
    });
    expect(await written).toMatchObject({ ok: true });
    await next;
    expect(order).toEqual(["after write", "next turn"]);

    const missing = { ...entry, sessionKey: `${sessionKey}:none` };
    expect(await appendSystemEntryInSessionLane(missing, { afterTranscriptWrite })).toMatchObject({ ok: false });
    expect(order).toHaveLength(2);
  });

  it("does not recreate an old generation when model-fit persistence loses a reset race", async () => {
    const sessionKey = `agent:passthrough:openai:model-refused-reset-${Date.now()}`;
    const { transcriptPath: oldTranscriptPath } = createTranscript(sessionKey);
    const replacement = createTranscript(`${sessionKey}:replacement`);
    const archivedTranscriptPath = `${oldTranscriptPath}.archived`;

    const result = await appendModelFitRefusalSystemEntry({
      sessionKey,
      refusal: {
        kind: "MODEL_TOO_SMALL",
        candidate: "openai/gpt-small",
        candidateContextWindow: 128_000,
        required: 180_000,
      },
      beforeTranscriptWrite: async () => {
        fs.renameSync(oldTranscriptPath, archivedTranscriptPath);
        const replacementState = sessionState.entries.get(`${sessionKey}:replacement`);
        if (!replacementState) {
          throw new Error("replacement fixture missing");
        }
        sessionState.entries.set(sessionKey, replacementState);
        throw new Error("session generation changed");
      },
    });

    expect(result).toEqual({ ok: false, error: "session generation changed" });
    expect(fs.existsSync(oldTranscriptPath)).toBe(false);
    expect(readMessageEntries(archivedTranscriptPath)).toHaveLength(2);
    expect(readMessageEntries(replacement.transcriptPath)).toHaveLength(2);
  });

  it("persists an inline-turn refusal without the rejected text", async () => {
    const sessionKey = `agent:main:inline-turn-rejected-${Date.now()}`;
    const { transcriptPath } = createTranscript(sessionKey);
    const rejectedText = "private rejected body";

    const result = await appendInlineUserTurnRejectionSystemEntry({
      sessionKey,
      rejection: { attemptedBytes: 30_721, limitBytes: 30_720 },
      idempotencyKey: "turn-1:inline-user-turn-rejected",
    });

    expect(result).toMatchObject({ ok: true, messageId: expect.any(String) });
    const serialized = fs.readFileSync(transcriptPath, "utf8");
    expect(serialized).not.toContain(rejectedText);
    expect(readMessageEntries(transcriptPath).at(-1)).toMatchObject({
      message: {
        role: "user",
        content:
          "[system] Attempted inline text: 30721 UTF-8 bytes. Limit: 30720 bytes. Cut the long text, then paste it into the composer again so Arc adds it as a pasted-text attachment.",
        idempotencyKey: "turn-1:inline-user-turn-rejected",
        playerOneSystem: {
          type: "inline-user-turn-rejected",
          severity: "warn",
          data: { attemptedBytes: 30_721, limitBytes: 30_720 },
        },
      },
    });
  });
});
