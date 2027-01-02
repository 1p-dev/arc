import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionMessages } from "../../gateway/session-utils.fs.js";
import { onAgentEvent, resetAgentEventsForTest, resetAgentRunContextForTest } from "../../infra/agent-events.js";
import { onSessionTranscriptUpdate, type SessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import {
  makeIsolatedAgentTurnJob,
  makeIsolatedAgentTurnParams,
  setupRunCronIsolatedAgentTurnSuite,
} from "./run.suite-helpers.js";
import {
  isCliProviderMock,
  loadRunCronIsolatedAgentTurn,
  makeCronSession,
  makeCronSessionEntry,
  mockRunCronFallbackPassthrough,
  resolveAllowedModelRefMock,
  resolveConfiguredModelRefMock,
  resolveCronSessionMock,
  runCliAgentMock,
} from "./run.test-harness.js";

const runCronIsolatedAgentTurn = await loadRunCronIsolatedAgentTurn();
const { resolveSessionTranscriptPath } = await import("../../config/sessions.js");

const SUPERSEDED_ABORT_NOTICE_TEXT =
  "[Response interrupted: Replaced by a newer message. " +
  "The turn above was stopped and will not be restarted automatically.]";

let tempDir = "";

describe("command-line backend replies in scheduled tasks", () => {
  setupRunCronIsolatedAgentTurnSuite();

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-reply-cron-"));
    resetAgentEventsForTest();
    resetAgentRunContextForTest();
    vi.mocked(resolveSessionTranscriptPath).mockImplementation((sessionId: string) =>
      path.join(tempDir, `${sessionId}.jsonl`),
    );
    isCliProviderMock.mockReturnValue(true);
    resolveConfiguredModelRefMock.mockReturnValue({ provider: "claude-cli", model: "opus" });
    resolveAllowedModelRefMock.mockReturnValue({ ref: { provider: "claude-cli", model: "opus" } });
    mockRunCronFallbackPassthrough();
  });

  afterEach(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("saves and broadcasts an isolated scheduled task turn once", async () => {
    const sessionId = "cron-cli-iso-1";
    const expectedKey = "agent:main:cron:daily-check";
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({
        isNewSession: true,
        sessionEntry: makeCronSessionEntry({ sessionId }),
      }),
    );
    runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "All checks passed." }],
      meta: {
        durationMs: 12,
        agentMeta: {
          sessionId: "cli-sess-cron-1",
          provider: "claude-cli",
          model: "opus",
          usage: { input: 6, output: 5, total: 11 },
        },
      },
    });

    const durableUpdates: SessionTranscriptUpdate[] = [];
    const streams: string[] = [];
    const stopTranscript = onSessionTranscriptUpdate((update) => {
      if (update.sessionKey === expectedKey && update.message) {
        durableUpdates.push(update);
      }
    });
    const stopAgent = onAgentEvent((evt) => {
      if (evt.runId !== sessionId) {
        return;
      }
      if (evt.stream === "lifecycle" && typeof evt.data?.phase === "string") {
        streams.push(`lifecycle:${evt.data.phase}`);
      } else if (evt.stream === "assistant") {
        streams.push("stream:assistant");
      }
    });

    try {
      const result = await runCronIsolatedAgentTurn(
        makeIsolatedAgentTurnParams({
          job: makeIsolatedAgentTurnJob({ id: "daily-check", name: "Daily Check", sessionTarget: "isolated" }),
          message: "Run the daily check",
          sessionKey: "cron:daily-check",
        }),
      );
      expect(result.status).toBe("ok");
    } finally {
      stopTranscript();
      stopAgent();
    }

    const transcriptFile = path.join(tempDir, `${sessionId}.jsonl`);
    const messages = readSessionMessages(sessionId, undefined, transcriptFile);
    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        role: "user",
        provenance: { kind: "internal_system", sourceChannel: "cron", sourceTool: "cron.isolated_agent" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "All checks passed." }],
        provider: "claude-cli",
        model: "opus",
        usage: { input: 6, output: 5, totalTokens: 11 },
      },
    ]);
    expect(String((messages[0] as { content?: unknown }).content)).toContain("Run the daily check");
    expect(durableUpdates.map((u) => (u.message as { role?: unknown }).role)).toEqual(["user", "assistant"]);
    expect(streams).toEqual(["lifecycle:start", "stream:assistant", "lifecycle:end"]);
  });

  it("appends a scheduled task turn once inside a bound chat transcript", async () => {
    const sessionId = "chat-bound-session-1";
    const chatKey = "agent:main:main";
    const chatFile = path.join(tempDir, "bound-chat.jsonl");
    const seeded = SessionManager.open(chatFile);
    seeded.appendMessage({ role: "user", content: "Earlier question", timestamp: Date.now() - 2_000 });
    seeded.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Earlier answer" }],
      api: "openai-responses",
      provider: "claude-cli",
      model: "opus",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now() - 1_000,
    });

    resolveCronSessionMock.mockReturnValue(
      makeCronSession({
        isNewSession: false,
        sessionEntry: makeCronSessionEntry({ sessionId, sessionFile: chatFile }),
      }),
    );
    runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "Scheduled update in chat." }],
      meta: {
        durationMs: 8,
        agentMeta: {
          sessionId: "cli-sess-chat-1",
          provider: "claude-cli",
          model: "opus",
          usage: { input: 5, output: 4, total: 9 },
        },
      },
    });

    const durableUpdates: SessionTranscriptUpdate[] = [];
    const stopTranscript = onSessionTranscriptUpdate((update) => {
      if (update.sessionKey === chatKey && update.message) {
        durableUpdates.push(update);
      }
    });

    try {
      const result = await runCronIsolatedAgentTurn(
        makeIsolatedAgentTurnParams({
          job: makeIsolatedAgentTurnJob({
            id: "chat-reminder",
            name: "Chat Reminder",
            sessionTarget: `session:${chatKey}`,
          }),
          message: "Post the morning summary",
          sessionKey: chatKey,
        }),
      );
      expect(result.status).toBe("ok");
    } finally {
      stopTranscript();
    }

    const messages = readSessionMessages(sessionId, undefined, chatFile);
    expect(messages).toHaveLength(4);
    expect(messages.slice(0, 2)).toMatchObject([
      { role: "user", content: "Earlier question" },
      { role: "assistant", content: [{ type: "text", text: "Earlier answer" }] },
    ]);
    expect(messages.slice(2)).toMatchObject([
      {
        role: "user",
        provenance: { kind: "internal_system", sourceChannel: "cron", sourceTool: "cron.isolated_agent" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Scheduled update in chat." }],
        provider: "claude-cli",
        model: "opus",
        usage: { input: 5, output: 4, totalTokens: 9 },
      },
    ]);
    expect(durableUpdates.map((u) => (u.message as { role?: unknown }).role)).toEqual(["user", "assistant"]);
  });

  it("writes the interrupted marker under the transcript lock when a bound-chat scheduled CLI turn stops", async () => {
    const sessionId = "chat-bound-stopped-1";
    const chatKey = "agent:main:main";
    const chatFile = path.join(tempDir, "bound-chat-stopped.jsonl");
    resolveCronSessionMock.mockReturnValue(
      makeCronSession({
        isNewSession: false,
        sessionEntry: makeCronSessionEntry({ sessionId, sessionFile: chatFile }),
      }),
    );
    runCliAgentMock.mockResolvedValueOnce({
      payloads: undefined,
      meta: {
        durationMs: 9,
        aborted: true,
        abortReason: "superseded",
        stopReason: "aborted",
        agentMeta: {
          sessionId: "cli-sess-chat-stopped",
          cliSessionStarted: true,
          provider: "claude-cli",
          model: "opus",
        },
      },
    });

    await runCronIsolatedAgentTurn(
      makeIsolatedAgentTurnParams({
        job: makeIsolatedAgentTurnJob({
          id: "chat-reminder-stop",
          name: "Chat Reminder Stop",
          sessionTarget: `session:${chatKey}`,
        }),
        message: "Run long scheduled audit",
        sessionKey: chatKey,
      }),
    );

    const messages = readSessionMessages(sessionId, undefined, chatFile);
    expect(messages).toHaveLength(2);
    expect(messages).toMatchObject([
      {
        role: "user",
        provenance: { kind: "internal_system", sourceChannel: "cron", sourceTool: "cron.isolated_agent" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: SUPERSEDED_ABORT_NOTICE_TEXT }],
      },
    ]);
  });
});
