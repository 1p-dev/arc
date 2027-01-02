import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __testing as cliActiveRunsTesting,
  peekStoppedCliTurn,
  recordStoppedCliTurn,
} from "../../agents/cli-active-runs.js";
import {
  clearSessionStoreCacheForTest,
  deleteSessionStoreEntries,
  loadSessionStore,
  mutateSessionStoreEntry,
  type SessionEntry,
} from "../../config/sessions.js";
import { readSessionMessages } from "../../gateway/session-utils.fs.js";
import { onAgentEvent, resetAgentEventsForTest, resetAgentRunContextForTest } from "../../infra/agent-events.js";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import type { TemplateContext } from "../templating.js";
import { runReplyAgent } from "./agent-runner.js";
import type { FollowupRun, QueueSettings } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

const { runCliAgentMock } = vi.hoisted(() => ({ runCliAgentMock: vi.fn() }));

vi.mock("../../agents/cli-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/cli-runner.js")>();
  return {
    ...actual,
    runCliAgent: (params: unknown) => runCliAgentMock(params),
  };
});

vi.mock("../../agents/model-fallback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-fallback.js")>();
  return {
    ...actual,
    runWithModelFallback: async (params: {
      provider: string;
      model: string;
      run: (provider: string, model: string) => Promise<unknown>;
    }) => ({
      result: await params.run(params.provider, params.model),
      provider: params.provider,
      model: params.model,
    }),
  };
});

vi.mock("../../agents/pi-embedded.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/pi-embedded.js")>();
  return {
    ...actual,
    queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
    runEmbeddedPiAgent: vi.fn(),
  };
});

vi.mock("./queue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./queue.js")>();
  return {
    ...actual,
    enqueueFollowupRun: vi.fn(),
    scheduleFollowupDrain: vi.fn(),
  };
});

vi.mock("../../cron/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cron/store.js")>();
  return {
    ...actual,
    loadCronStore: vi.fn().mockResolvedValue({ version: 1, jobs: [] }),
  };
});

let tempDir = "";

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-reply-runner-"));
  runCliAgentMock.mockReset();
  cliActiveRunsTesting.reset();
  clearSessionStoreCacheForTest();
  resetAgentEventsForTest();
  resetAgentRunContextForTest();
});

afterEach(async () => {
  cliActiveRunsTesting.reset();
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
    tempDir = "";
  }
});

function buildCliFollowupRun(params: {
  sessionId: string;
  sessionKey: string;
  sessionFile: string;
  messageProvider: string;
  prompt: string;
  runId?: string;
  clientMessageId?: string;
  senderIsOwner?: boolean;
  ownerAuthoritySource?: "connection" | "allowlist";
  inputProvenance?: { kind: "external_user"; sourceChannel: string; origin: "operator" };
  storePath?: string;
  sessionStore?: Record<string, SessionEntry>;
  sessionEntry?: SessionEntry;
  isSentry?: boolean;
}) {
  const followupRun = {
    prompt: params.prompt,
    summaryLine: params.prompt,
    enqueuedAt: Date.now(),
    run: {
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      messageProvider: params.messageProvider,
      sessionFile: params.sessionFile,
      workspaceDir: tempDir,
      config: {},
      skillsSnapshot: {},
      provider: "claude-cli",
      model: "opus",
      thinkLevel: "low",
      verboseLevel: "off",
      elevatedLevel: "off",
      bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
      timeoutMs: 1_000,
      blockReplyBreak: "message_end",
      clientMessageId: params.clientMessageId,
      senderIsOwner: params.senderIsOwner ?? true,
      ownerAuthoritySource: params.ownerAuthoritySource,
      inputProvenance: params.inputProvenance,
    },
  } as unknown as FollowupRun;

  return runReplyAgent({
    commandBody: params.prompt,
    followupRun,
    queueKey: params.sessionKey,
    sessionKey: params.sessionKey,
    ...(params.storePath ? { storePath: params.storePath } : {}),
    ...(params.sessionStore ? { sessionStore: params.sessionStore } : {}),
    ...(params.sessionEntry ? { sessionEntry: params.sessionEntry } : {}),
    resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
    shouldSteer: false,
    shouldFollowup: false,
    isActive: false,
    isStreaming: false,
    opts:
      params.runId || params.isSentry
        ? { ...(params.runId ? { runId: params.runId } : {}), ...(params.isSentry ? { isSentry: true } : {}) }
        : undefined,
    typing: createMockTypingController(),
    sessionCtx: {
      Provider: params.messageProvider,
      Surface: params.messageProvider,
      OriginatingTo: "telegram:555",
      AccountId: "primary",
      MessageSid: "msg-1",
    } as unknown as TemplateContext,
    defaultModel: "claude-cli/opus",
    resolvedVerboseLevel: "off",
    isNewSession: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    shouldInjectGroupIntro: false,
    typingMode: "instant",
  });
}

describe("command-line backend replies through runReplyAgent", () => {
  it("saves and broadcasts a channel turn once while returning the outbound reply", async () => {
    const sessionKey = "agent:main:telegram:direct:555";
    const sessionId = "session-cli-telegram";
    const sessionFile = path.join(tempDir, `${sessionId}.jsonl`);
    const runId = "run-cli-channel-1";

    runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Sunny in Valletta." }],
      meta: {
        durationMs: 15,
        agentMeta: {
          sessionId: "cli-sess-tg-1",
          provider: "claude-cli",
          model: "opus",
          usage: { input: 9, output: 4, total: 13 },
        },
      },
    });

    const timeline: string[] = [];
    const durableUpdates: SessionTranscriptUpdate[] = [];
    const stopTranscript = onSessionTranscriptUpdate((update) => {
      if (update.sessionKey === sessionKey && update.message) {
        durableUpdates.push(update);
        const role = (update.message as { role?: unknown }).role;
        if (typeof role === "string") {
          timeline.push(`transcript:${role}`);
        }
      }
    });
    const stopAgent = onAgentEvent((evt) => {
      if (evt.runId !== runId) {
        return;
      }
      if (evt.stream === "lifecycle" && typeof evt.data?.phase === "string") {
        timeline.push(`lifecycle:${evt.data.phase}`);
      } else if (evt.stream === "assistant") {
        timeline.push("stream:assistant");
      }
    });

    let reply: unknown;
    try {
      reply = await buildCliFollowupRun({
        sessionId,
        sessionKey,
        sessionFile,
        messageProvider: "telegram",
        prompt: "What is the weather?",
        runId,
        ownerAuthoritySource: "allowlist",
        inputProvenance: { kind: "external_user", sourceChannel: "telegram", origin: "operator" },
      });
    } finally {
      stopTranscript();
      stopAgent();
    }

    expect(reply).toMatchObject({ text: "Sunny in Valletta." });
    expect(durableUpdates.map((u) => (u.message as { role?: unknown }).role)).toEqual(["user", "assistant"]);
    expect(timeline).toEqual([
      "lifecycle:start",
      "stream:assistant",
      "transcript:user",
      "transcript:assistant",
      "lifecycle:end",
    ]);

    const messages = readSessionMessages(sessionId, undefined, sessionFile);
    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        role: "user",
        content: "What is the weather?",
        idempotencyKey: runId,
        provenance: { kind: "external_user", sourceChannel: "telegram", origin: "operator" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Sunny in Valletta." }],
        provider: "claude-cli",
        model: "opus",
        usage: { input: 9, output: 4, totalTokens: 13 },
      },
    ]);
  });

  it("saves and broadcasts a webchat chat.send turn once with clientMessageId", async () => {
    const sessionKey = "agent:main:main";
    const sessionId = "session-cli-chatsend";
    const sessionFile = path.join(tempDir, `${sessionId}.jsonl`);
    const runId = "run-cli-chatsend-1";

    runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Saved on chat.send." }],
      meta: {
        durationMs: 11,
        agentMeta: {
          sessionId: "cli-sess-wc-1",
          provider: "claude-cli",
          model: "opus",
          usage: { input: 7, output: 3, total: 10 },
        },
      },
    });

    const durableUpdates: SessionTranscriptUpdate[] = [];
    const stopTranscript = onSessionTranscriptUpdate((update) => {
      if (update.sessionKey === sessionKey && update.message) {
        durableUpdates.push(update);
      }
    });

    try {
      await buildCliFollowupRun({
        sessionId,
        sessionKey,
        sessionFile,
        messageProvider: "webchat",
        prompt: "Reply from chat.send",
        runId,
        clientMessageId: "cmid-chatsend-1",
        ownerAuthoritySource: "connection",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
      });
    } finally {
      stopTranscript();
    }

    expect(durableUpdates.map((u) => (u.message as { role?: unknown }).role)).toEqual(["user", "assistant"]);
    const messages = readSessionMessages(sessionId, undefined, sessionFile);
    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        role: "user",
        content: "Reply from chat.send",
        idempotencyKey: runId,
        __playerOne: { clientMessageId: "cmid-chatsend-1" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Saved on chat.send." }],
        provider: "claude-cli",
        model: "opus",
        usage: { input: 7, output: 3, totalTokens: 10 },
      },
    ]);
  });

  it("does not write an early CLI session id on a reset session row", async () => {
    const sessionKey = "agent:main:telegram:direct:777";
    const oldSessionId = "session-runner-before-reset";
    const newSessionId = "session-runner-after-reset";
    const sessionFile = path.join(tempDir, `${oldSessionId}.jsonl`);
    const storePath = path.join(tempDir, "sessions.json");
    const initialEntry: SessionEntry = {
      sessionId: oldSessionId,
      updatedAt: 1_000,
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: initialEntry }, null, 2));
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: { ...initialEntry } };

    let earlySaveReturned: unknown;
    runCliAgentMock.mockImplementationOnce(
      async (callParams: {
        onCliSessionId?: (info: {
          sessionId: string;
          startedHere: boolean;
        }) => void | boolean | Promise<void | boolean>;
      }) => {
        await mutateSessionStoreEntry({
          storePath,
          sessionKey,
          mutate: () => ({
            sessionId: newSessionId,
            updatedAt: 2_000,
            cliSessionIds: { "claude-cli": "keep-new-sid" },
          }),
        });
        earlySaveReturned = await callParams.onCliSessionId?.({
          sessionId: "stale-early-sid",
          startedHere: true,
        });
        const afterSave = loadSessionStore(storePath, "test")[sessionKey];
        expect(afterSave?.sessionId).toBe(newSessionId);
        expect(afterSave?.cliSessionIds?.["claude-cli"]).toBe("keep-new-sid");
        expect(afterSave?.cliSessionMarks).toBeUndefined();
        expect(afterSave?.updatedAt).toBe(2_000);

        return {
          payloads: undefined,
          meta: {
            durationMs: 5,
            aborted: true,
            abortReason: "superseded",
            stopReason: "aborted",
            agentMeta: { sessionId: "", provider: "claude-cli", model: "opus" },
          },
        };
      },
    );

    await buildCliFollowupRun({
      sessionId: oldSessionId,
      sessionKey,
      sessionFile,
      messageProvider: "telegram",
      prompt: "Turn before reset",
      runId: "run-runner-reset-guard",
      storePath,
      sessionStore,
      sessionEntry: sessionStore[sessionKey],
      ownerAuthoritySource: "allowlist",
      inputProvenance: { kind: "external_user", sourceChannel: "telegram", origin: "operator" },
    });

    expect(earlySaveReturned).toBe(false);
  });

  it("does not recreate a deleted session row during early CLI session id save", async () => {
    const sessionKey = "agent:main:telegram:direct:888";
    const sessionId = "session-runner-before-delete";
    const sessionFile = path.join(tempDir, `${sessionId}.jsonl`);
    const storePath = path.join(tempDir, "sessions.json");
    const initialEntry: SessionEntry = {
      sessionId,
      updatedAt: 1_000,
    };
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: initialEntry }, null, 2));
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: { ...initialEntry } };

    let earlySaveReturned: unknown;
    runCliAgentMock.mockImplementationOnce(
      async (callParams: {
        onCliSessionId?: (info: {
          sessionId: string;
          startedHere: boolean;
        }) => void | boolean | Promise<void | boolean>;
      }) => {
        await deleteSessionStoreEntries({
          storePath,
          sessionKeys: [sessionKey],
        });
        earlySaveReturned = await callParams.onCliSessionId?.({
          sessionId: "stale-deleted-sid",
          startedHere: true,
        });
        expect(loadSessionStore(storePath, "test")[sessionKey]).toBeUndefined();

        return {
          payloads: undefined,
          meta: {
            durationMs: 5,
            aborted: true,
            abortReason: "superseded",
            stopReason: "aborted",
            agentMeta: { sessionId: "", provider: "claude-cli", model: "opus" },
          },
        };
      },
    );

    await buildCliFollowupRun({
      sessionId,
      sessionKey,
      sessionFile,
      messageProvider: "telegram",
      prompt: "Turn before delete",
      runId: "run-runner-delete-guard",
      storePath,
      sessionStore,
      sessionEntry: sessionStore[sessionKey],
      ownerAuthoritySource: "allowlist",
      inputProvenance: { kind: "external_user", sourceChannel: "telegram", origin: "operator" },
    });

    expect(earlySaveReturned).toBe(false);
    expect(loadSessionStore(storePath, "test")[sessionKey]).toBeUndefined();
  });

  it("does not read or consume the stopped-turn note on a heartbeat turn", async () => {
    const sessionKey = "agent:main:main";
    const sessionId = "session-heartbeat-note";
    const sessionFile = path.join(tempDir, `${sessionId}.jsonl`);
    recordStoppedCliTurn(sessionKey, {
      sessionId,
      promptSummary: "Finish the quarterly summary",
      provider: "claude-cli",
      stoppedAt: Date.now(),
    });

    let seenPrompt = "";
    runCliAgentMock.mockImplementationOnce(async (callParams: { prompt: string; onRunStarted?: () => void }) => {
      seenPrompt = callParams.prompt;
      callParams.onRunStarted?.();
      return {
        payloads: [{ text: "HEARTBEAT_OK" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "cli-hb-sid", provider: "claude-cli", model: "opus" },
        },
      };
    });

    await buildCliFollowupRun({
      sessionId,
      sessionKey,
      sessionFile,
      messageProvider: "webchat",
      prompt: "Heartbeat poll",
      runId: "run-cli-heartbeat",
      isSentry: true,
      ownerAuthoritySource: "connection",
      inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });

    expect(seenPrompt).not.toContain("[Previous turn stopped by the operator's new message]");
    expect(peekStoppedCliTurn(sessionKey)?.promptSummary).toBe("Finish the quarterly summary");
  });

  it("drops a stopped-turn note from a previous sessionId after reset instead of injecting it", async () => {
    const sessionKey = "agent:main:main";
    const newSessionId = "session-after-reset-reply";
    const sessionFile = path.join(tempDir, `${newSessionId}.jsonl`);
    recordStoppedCliTurn(sessionKey, {
      sessionId: "session-before-reset-reply",
      promptSummary: "Old chat task before reset",
      provider: "claude-cli",
      stoppedAt: Date.now(),
    });

    let seenPrompt = "";
    runCliAgentMock.mockImplementationOnce(async (callParams: { prompt: string; onRunStarted?: () => void }) => {
      seenPrompt = callParams.prompt;
      callParams.onRunStarted?.();
      return {
        payloads: [{ text: "Fresh chat answer" }],
        meta: {
          durationMs: 5,
          agentMeta: { sessionId: "cli-new-sid", provider: "claude-cli", model: "opus" },
        },
      };
    });

    await buildCliFollowupRun({
      sessionId: newSessionId,
      sessionKey,
      sessionFile,
      messageProvider: "webchat",
      prompt: "New topic",
      runId: "run-cli-after-reset",
      ownerAuthoritySource: "connection",
      inputProvenance: { kind: "external_user", sourceChannel: "webchat", origin: "operator" },
    });

    expect(seenPrompt).not.toContain("[Previous turn stopped by the operator's new message]");
    expect(seenPrompt).not.toContain("Old chat task before reset");
    expect(peekStoppedCliTurn(sessionKey)).toBeUndefined();
  });
});
