import type { AgentSession } from "@mariozechner/pi-coding-agent";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { buildSystemEntryMessage } from "../../../sessions/system-entry.js";
import { runInputSystemEntryTurn } from "./input-system-entry.js";

function createSession(messages: unknown[] = []) {
  const appendMessage = vi.fn((message: unknown) => messages.push(message));
  const prompt = vi.fn(async () => undefined);
  const continueTurn = vi.fn(async () => undefined);
  const waitForRetry = vi.fn(async () => undefined);
  const session = {
    agent: {
      state: { messages },
      appendMessage,
      prompt,
      continue: continueTurn,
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
        content:
          "[system] Voice call started. Load the voice skill and consider voice mode active.",
        timestamp: 123,
        idempotencyKey: "voice:start:1",
        provenance: { kind: "internal_system" },
        openclawSystem: { type: "mode-change" },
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
