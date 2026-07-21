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

    const result = await runInputSystemEntryTurn({
      session,
      sessionManager,
      input: {
        type: "mode-change",
        text: "Voice call started. Load the voice skill and consider voice mode active.",
        idempotencyKey: "voice:start:1",
      },
      now: 123,
    });

    expect(result.status).toBe("continued");
    expect(appendMessage).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
    expect(continueTurn).toHaveBeenCalledOnce();
    expect(waitForRetry).toHaveBeenCalledOnce();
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

    const result = await runInputSystemEntryTurn({
      session,
      sessionManager,
      input: {
        type: "mode-change",
        text: "Voice call started.",
        idempotencyKey: "voice:start:1",
      },
    });

    expect(result.status).toBe("duplicate");
    expect(sessionManager.getEntries()).toHaveLength(1);
    expect(appendMessage).not.toHaveBeenCalled();
    expect(continueTurn).not.toHaveBeenCalled();
    expect(waitForRetry).not.toHaveBeenCalled();
  });
});
