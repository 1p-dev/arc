import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it, vi } from "vitest";
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import {
  prepareInputSystemEntryRetryForModel,
  runInputSystemEntryBatchTurn,
  runInputSystemEntryTurn,
  SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE,
} from "./input-system-entry.js";

function createSession(messages: unknown[] = []) {
  // pi 0.8x appends via `state.messages = [...state.messages, m]`; the setter
  // detects the append (identity-preserving prefix, length + 1) and routes it
  // through the spy so the assertions keep their intent.
  const appendMessage = vi.fn((message: unknown) => messages.push(message));
  const prompt = vi.fn(async () => undefined);
  const continueTurn = vi.fn(async () => undefined);
  const waitForRetry = vi.fn(async () => undefined);
  const state = {
    get messages() {
      return messages;
    },
    set messages(nextMessages: unknown[]) {
      const isAppend =
        nextMessages.length === messages.length + 1 &&
        messages.every((message, index) => nextMessages[index] === message);
      if (isAppend) {
        appendMessage(nextMessages[nextMessages.length - 1]);
      } else {
        messages.splice(0, messages.length, ...nextMessages);
      }
    },
  };
  const session = {
    agent: {
      state,
      prompt,
      continue: continueTurn,
      hasQueuedMessages: () => false,
    },
    waitForRetry,
  } as unknown as AgentSession;
  return { session, appendMessage, prompt, continueTurn, waitForRetry };
}

describe("runInputSystemEntryTurn", () => {
  it("appends through the live manager, mirrors state, and continues without a prompt", async () => {
    const sessionManager = SessionManager.inMemory();
    const { session, appendMessage, prompt, continueTurn, waitForRetry } = createSession();
    const onCanonicalEntry = vi.fn(() => {
      expect(sessionManager.getEntries()).toHaveLength(1);
      expect(continueTurn).not.toHaveBeenCalled();
    });

    const result = await runInputSystemEntryTurn({
      session,
      sessionManager,
      input: {
        type: "mode-change",
        text: "Voice call started. Load the voice skill and consider voice mode active.",
        idempotencyKey: "voice:start:1",
      },
      now: 123,
      onCanonicalEntry,
    });

    expect(result.status).toBe("continued");
    expect(appendMessage).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
    expect(continueTurn).toHaveBeenCalledOnce();
    expect(waitForRetry).toHaveBeenCalledOnce();
    expect(onCanonicalEntry).toHaveBeenCalledOnce();
    expect(sessionManager.getEntries().at(-1)).toMatchObject({
      type: "message",
      message: {
        role: "user",
        content: "[system] Voice call started. Load the voice skill and consider voice mode active.",
        timestamp: 123,
        idempotencyKey: "voice:start:1",
        provenance: { kind: "internal_system" },
        playerOneSystem: { type: "mode-change" },
      },
    });
  });

  it("skips a duplicate entry without invoking the provider continuation", async () => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage(
      buildSystemEntryMessage({
        type: "mode-change",
        text: "Voice call started.",
        idempotencyKey: "voice:start:1",
        now: 123,
      }),
    );
    const { session, appendMessage, continueTurn, waitForRetry } = createSession();
    const onCanonicalEntry = vi.fn();

    const result = await runInputSystemEntryTurn({
      session,
      sessionManager,
      input: {
        type: "mode-change",
        text: "Voice call started.",
        idempotencyKey: "voice:start:1",
      },
      onCanonicalEntry,
    });

    expect(result.status).toBe("duplicate");
    expect(sessionManager.getEntries()).toHaveLength(1);
    expect(appendMessage).not.toHaveBeenCalled();
    expect(continueTurn).not.toHaveBeenCalled();
    expect(waitForRetry).not.toHaveBeenCalled();
    expect(onCanonicalEntry).toHaveBeenCalledOnce();
  });

  it("appends a prepared batch in order and continues exactly once", async () => {
    const sessionManager = SessionManager.inMemory();
    const { session, continueTurn, waitForRetry } = createSession();

    const result = await runInputSystemEntryBatchTurn({
      session,
      sessionManager,
      inputs: [
        {
          type: "prepared-agent-attachment",
          text: "FLOW.md source",
          idempotencyKey: "prepared:1:attachment:0",
        },
        {
          type: "prepared-agent-attachment",
          text: "REVIEW.md source",
          idempotencyKey: "prepared:1:attachment:1",
        },
        {
          type: "prepared-agent-task",
          text: "Review the attached files.",
          idempotencyKey: "prepared:1:task",
        },
      ],
      now: 100,
    });

    expect(result.status).toBe("continued");
    expect(
      sessionManager
        .getEntries()
        .map((entry) =>
          entry.type === "message"
            ? (entry.message as unknown as { playerOneSystem?: { type?: string } }).playerOneSystem?.type
            : entry.type,
        ),
    ).toEqual(["prepared-agent-attachment", "prepared-agent-attachment", "prepared-agent-task"]);
    expect(continueTurn).toHaveBeenCalledOnce();
    expect(waitForRetry).toHaveBeenCalledOnce();
  });

  it("adds a model-only notice when the turn has no tools", async () => {
    const sessionManager = SessionManager.inMemory();
    const { session, appendMessage } = createSession();

    await runInputSystemEntryTurn({
      session,
      sessionManager,
      input: {
        type: "mode-change",
        text: "Voice call started.",
        idempotencyKey: "voice:start:no-tools",
      },
      disableTools: true,
    });

    expect(sessionManager.getEntries().at(-1)).toMatchObject({
      type: "message",
      message: {
        content: "[system] Voice call started.",
      },
    });
    expect(appendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE),
      }),
    );
  });

  it("reapplies the model-only notice on a provider retry without mutating history", () => {
    const entry = buildSystemEntryMessage({
      type: "mode-change",
      text: "Voice call started.",
      idempotencyKey: "voice:start:retry",
    });
    const modelHistoryEntry = {
      ...entry,
      content: [{ type: "text", text: "[System message]\n\nVoice call started." }],
    } as unknown as AgentMessage;
    const messages = [modelHistoryEntry];

    const retryMessages = prepareInputSystemEntryRetryForModel({
      messages,
      input: {
        type: "mode-change",
        text: "Voice call started.",
        idempotencyKey: "voice:start:retry",
      },
      disableTools: true,
    });

    expect(retryMessages).not.toBe(messages);
    expect(entry.content).toBe("[system] Voice call started.");
    const retryText = (retryMessages[0] as unknown as { content: Array<{ text: string }> }).content[0]?.text;
    const originalText = (modelHistoryEntry as unknown as { content: Array<{ text: string }> }).content[0]?.text;
    expect(retryText).toContain(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE);
    expect(originalText).not.toContain(SYSTEM_ENTRY_TOOLS_UNAVAILABLE_MODEL_NOTICE);
  });

  it("stops before the provider call and repairs when the canonical-entry observer fails", async () => {
    const sessionManager = SessionManager.inMemory();
    const { session, appendMessage, continueTurn, waitForRetry } = createSession();

    await expect(
      runInputSystemEntryTurn({
        session,
        sessionManager,
        input: {
          type: "engram-session-context",
          text: "Engram context",
          data: { memorySlug: "legal-memory" },
          idempotencyKey: "engram:context:1",
        },
        onCanonicalEntry: () => {
          throw new Error("catalogue unavailable");
        },
      }),
    ).rejects.toThrow("catalogue unavailable");

    expect(sessionManager.getEntries()).toHaveLength(1);
    expect(appendMessage).not.toHaveBeenCalled();
    expect(continueTurn).not.toHaveBeenCalled();
    expect(waitForRetry).not.toHaveBeenCalled();

    const repair = vi.fn();
    const retried = await runInputSystemEntryTurn({
      session,
      sessionManager,
      input: {
        type: "engram-session-context",
        text: "Engram context",
        data: { memorySlug: "legal-memory" },
        idempotencyKey: "engram:context:1",
      },
      onCanonicalEntry: repair,
    });
    expect(retried.status).toBe("duplicate");
    expect(repair).toHaveBeenCalledOnce();
    expect(continueTurn).not.toHaveBeenCalled();
  });
});
