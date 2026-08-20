import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { describe, expect, it, vi } from "vitest";
import type { ModelFallbackTransition } from "../../model-fallback.js";
import { appendFallbackTransitionSystemEntry } from "./fallback-continuation.js";

/**
 * Two framings for the fallback card, keyed on WHY the primary was replaced
 * (#496 / operator ruling 22: operator intent reads calm; broken reads
 * broken).
 *
 * When the cause is the operator's own decision -- they ignored the model --
 * the card is a calm substitution notice. "Attempting model fallback" framing
 * on a deliberate ignore turned a WORKING substitution into a perceived
 * outage, live on mai 2026-08-20. When the cause is a fault, the recovery
 * framing stays exactly as it was.
 *
 * The negative assertions are the load-bearing ones: the intent card must NOT
 * carry the recovery framing, and the fault card must NOT go calm.
 */

function createHarness(messages: AgentMessage[]) {
  let currentMessages = messages;
  const transcriptEntries: Array<{ type: "message"; message: AgentMessage }> = [];
  const appendToTranscript = vi.fn((message: AgentMessage) => {
    transcriptEntries.push({ type: "message", message });
    return "system-entry-id";
  });
  const agentState = {
    get messages() {
      return currentMessages;
    },
    set messages(nextMessages: AgentMessage[]) {
      currentMessages = nextMessages;
    },
  };
  const session = {
    agent: {
      get state() {
        return agentState;
      },
      steer: vi.fn(),
      continue: vi.fn(async () => undefined),
    },
    waitForRetry: vi.fn(async () => undefined),
  } as unknown as AgentSession;
  const sessionManager = {
    appendMessage: appendToTranscript,
    getEntries: () => transcriptEntries,
  } as unknown as SessionManager;
  return { session, sessionManager };
}

const userMessage = {
  role: "user",
  content: [{ type: "text", text: "original task" }],
  timestamp: 1,
} as AgentMessage;

const failedAssistant = {
  role: "assistant",
  content: [],
  stopReason: "error",
  errorMessage: "model unavailable",
  timestamp: 2,
} as unknown as AgentMessage;

const intentTransition: ModelFallbackTransition = {
  fromProvider: "openai-codex",
  fromModel: "gpt-5.6-terra",
  toProvider: "xai",
  toModel: "grok-4.6",
  reason: "Ignored by you",
  cause: "operator_intent",
  attempt: 1,
};

const faultTransition: ModelFallbackTransition = {
  fromProvider: "xai",
  fromModel: "grok-4.5",
  toProvider: "openai-codex",
  toModel: "gpt-5.6-terra",
  reason: "Model not found",
  attempt: 1,
};

describe("fallback card framing by cause", () => {
  it("frames operator intent as a calm substitution, with no recovery language", () => {
    const harness = createHarness([userMessage, failedAssistant]);

    const entry = appendFallbackTransitionSystemEntry({
      session: harness.session,
      sessionManager: harness.sessionManager,
      transition: intentTransition,
      runId: "run-intent",
      resumeFailedTurn: false,
      now: 3,
    });

    expect(entry.content).toBe(
      "[system] Serving from xai/grok-4.6 — you've ignored openai-codex/gpt-5.6-terra.",
    );
    expect(entry.content).not.toContain("Attempting model fallback");
    expect(entry).toMatchObject({
      openclawSystem: {
        type: "model-fallback",
        severity: "info",
        data: {
          fromProvider: "openai-codex",
          fromModel: "gpt-5.6-terra",
          toProvider: "xai",
          toModel: "grok-4.6",
          cause: "operator_intent",
        },
      },
    });
  });

  it("keeps the recovery framing for a fault, byte for byte", () => {
    const harness = createHarness([userMessage, failedAssistant]);

    const entry = appendFallbackTransitionSystemEntry({
      session: harness.session,
      sessionManager: harness.sessionManager,
      transition: faultTransition,
      runId: "run-fault",
      resumeFailedTurn: false,
      now: 3,
    });

    expect(entry.content).toBe(
      "[system] Attempting model fallback from xai/grok-4.5 to openai-codex/gpt-5.6-terra (Model not found).",
    );
    expect(entry.content).not.toContain("Serving from");
    expect(entry).toMatchObject({
      openclawSystem: { type: "model-fallback", severity: "warn" },
    });
    const data = (entry as { openclawSystem?: { data?: Record<string, unknown> } }).openclawSystem
      ?.data;
    expect(data && "cause" in data ? data.cause : undefined).toBeUndefined();
  });
});
