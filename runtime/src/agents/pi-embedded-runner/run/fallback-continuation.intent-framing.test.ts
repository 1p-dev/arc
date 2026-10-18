import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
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
      hasQueuedMessages: () => false,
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
  detail: "You've ignored openai-codex/gpt-5.6-terra",
  attempt: 1,
};

// The operator switched a provider off; the pinned model is routed around
// (ruling 24) and the card must say THAT, not "you've ignored" (ruling 25's
// one-owner sentence).
const providerOffTransition: ModelFallbackTransition = {
  fromProvider: "anthropic",
  fromModel: "claude-opus-5",
  toProvider: "moonshot",
  toModel: "kimi-k3",
  reason: "Its provider is switched off",
  cause: "operator_intent",
  detail: "You've switched off the provider of anthropic/claude-opus-5",
  trace: [
    { ref: "anthropic/claude-opus-5", outcome: "skipped", reason: "provider_switched_off" },
    { ref: "moonshot/kimi-k3", outcome: "served" },
  ],
  why: "You pinned anthropic/claude-opus-5. Skipped anthropic/claude-opus-5 — provider switched off by you. Serving from moonshot/kimi-k3. The chat stays pinned to anthropic/claude-opus-5; it serves again as soon as that changes. What you can do: re-enable the provider under Settings → Providers, or pick another model.",
  remedy: "What you can do: re-enable the provider under Settings → Providers, or pick another model.",
  attempt: 1,
};

// A row shaped like the ones written before `detail` existed: intent cause,
// a non-ignore label, no sentence. Must fall back to the truthful label.
const legacyIntentTransition: ModelFallbackTransition = {
  fromProvider: "openai-codex",
  fromModel: "gpt-5.6-terra",
  toProvider: "anthropic",
  toModel: "claude-opus-5",
  reason: "Switched off by you",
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

    expect(entry.content).toBe("[system] Serving from xai/grok-4.6. You've ignored openai-codex/gpt-5.6-terra.");
    expect(entry.content).not.toContain("Attempting model fallback");
    expect(entry).toMatchObject({
      playerOneSystem: {
        type: "model-fallback",
        severity: "info",
        data: {
          fromProvider: "openai-codex",
          fromModel: "gpt-5.6-terra",
          toProvider: "xai",
          toModel: "grok-4.6",
          cause: "operator_intent",
          detail: "You've ignored openai-codex/gpt-5.6-terra",
        },
      },
    });
  });

  it("says a switched-off provider is a switched-off provider, never an ignore (ruling 25)", () => {
    const harness = createHarness([userMessage, failedAssistant]);

    const entry = appendFallbackTransitionSystemEntry({
      session: harness.session,
      sessionManager: harness.sessionManager,
      transition: providerOffTransition,
      runId: "run-provider-off",
      resumeFailedTurn: false,
      now: 3,
    });

    expect(entry.content).toBe(
      "[system] Serving from moonshot/kimi-k3. You've switched off the provider of anthropic/claude-opus-5.",
    );
    expect(entry.content).not.toContain("ignored");
    expect(entry.content).not.toContain("Attempting model fallback");
    expect(entry).toMatchObject({
      playerOneSystem: {
        type: "model-fallback",
        severity: "info",
        data: {
          cause: "operator_intent",
          detail: "You've switched off the provider of anthropic/claude-opus-5",
          // The explainer rides the row, verbatim, for every renderer.
          trace: providerOffTransition.trace,
          why: providerOffTransition.why,
          remedy: providerOffTransition.remedy,
        },
      },
    });
  });

  it("falls back to the truthful label for an intent row without a detail sentence", () => {
    const harness = createHarness([userMessage, failedAssistant]);

    const entry = appendFallbackTransitionSystemEntry({
      session: harness.session,
      sessionManager: harness.sessionManager,
      transition: legacyIntentTransition,
      runId: "run-legacy-intent",
      resumeFailedTurn: false,
      now: 3,
    });

    // The label cannot narrate a provider switch as an ignore; that hard-coded
    // sentence is the defect this guards against.
    expect(entry.content).toBe(
      "[system] Serving from anthropic/claude-opus-5. Switched off by you: openai-codex/gpt-5.6-terra.",
    );
    expect(entry.content).not.toContain("ignored");
    const data = (entry as { playerOneSystem?: { data?: Record<string, unknown> } }).playerOneSystem?.data;
    expect(data && "detail" in data ? data.detail : undefined).toBeUndefined();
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

    // Operator, 2026-08-21: a fault row simply says where the turn landed; the
    // reason stays in data (behind the disclosure) and the WHY/TO in why/errors.
    expect(entry.content).toBe("[system] Fallen back to openai-codex/gpt-5.6-terra.");
    expect(entry.content).not.toContain("Serving from");
    expect(entry).toMatchObject({
      playerOneSystem: { type: "model-fallback", severity: "warn" },
    });
    const data = (entry as { playerOneSystem?: { data?: Record<string, unknown> } }).playerOneSystem?.data;
    expect(data && "cause" in data ? data.cause : undefined).toBeUndefined();
  });
});
