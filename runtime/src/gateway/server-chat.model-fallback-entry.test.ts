import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelFallbackTransition } from "../agents/model-fallback.js";
import { appendFallbackTransitionSystemEntry } from "../agents/pi-embedded-runner/run/fallback-continuation.js";
import { resetFallbackEntryLedgerForTest } from "../agents/pi-embedded-runner/run/fallback-entry-ledger.js";
import { registerAgentRunContext, resetAgentRunContextForTest } from "../infra/agent-events.js";
import { resetAllLanes } from "../process/command-queue.js";
import { normalizeSystemEntryMeta } from "../sessions/system-entry.js";

/**
 * One model-fallback entry per run (#70).
 *
 * The embedded runner writes the run's entry when it opens the fallback
 * candidate; the gateway writes one at the run's "fallback" lifecycle event for
 * a run the runner wrote nothing for. The gateway used to find the runner's by
 * reading the transcript tail for its own key, so a run whose chat client id
 * differs from its agent run id, or whose entry sat more than the tail window
 * back, got a second. These cases mock the gateway's transcript writer, so no
 * transcript read can stand in for the per-run record.
 */

const gatewayWrites = vi.hoisted(() => ({
  append: vi.fn<(params: { type?: string; idempotencyKey?: string }) => { ok: boolean }>(() => ({ ok: true })),
  appendInLane: vi.fn<(params: { type?: string; idempotencyKey?: string }) => Promise<{ ok: boolean }>>(async () => ({
    ok: true,
  })),
}));

vi.mock("./system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./system-entry.js")>()),
  appendSystemEntry: gatewayWrites.append,
  appendSystemEntryInSessionLane: gatewayWrites.appendInLane,
}));

vi.mock("./session-lifecycle-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-lifecycle-state.js")>()),
  persistGatewaySessionLifecycleEvent: vi.fn(async () => undefined),
}));

vi.mock("./active-runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./active-runs.js")>()),
  noteGatewayInterruptedRun: vi.fn(),
  markRunEnded: vi.fn(),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({})),
}));

import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

const SESSION_KEY = "agent:main:fallback-entry";

const transition: ModelFallbackTransition = {
  fromProvider: "openai-codex",
  fromModel: "gpt-6-sol",
  toProvider: "anthropic",
  toModel: "claude-opus-5-5",
  reason: "model_unavailable_on_account",
  attempt: 1,
};

function createHandler() {
  const chatRunState = createChatRunState();
  const handler = createAgentEventHandler({
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map<string, number>(),
    chatRunState,
    resolveSessionKeyForRun: () => SESSION_KEY,
    clearAgentRunContext: vi.fn(),
    toolEventRecipients: createToolEventRecipientRegistry(),
    sessionEventSubscribers: createSessionEventSubscriberRegistry(),
  });
  return { handler, chatRunState };
}

let seq = 0;

function emitLifecycle(handler: ReturnType<typeof createHandler>["handler"], runId: string, phase: string) {
  seq += 1;
  handler({
    runId,
    seq,
    stream: "lifecycle",
    ts: Date.now(),
    sessionKey: SESSION_KEY,
    data:
      phase === "fallback"
        ? {
            phase,
            selectedProvider: transition.fromProvider,
            selectedModel: transition.fromModel,
            activeProvider: transition.toProvider,
            activeModel: transition.toModel,
            reasonSummary: "not on this plan",
          }
        : { phase },
  });
}

/** The gateway's own model-fallback writes, on either of its write paths. */
function gatewayFallbackWrites(): number {
  return [...gatewayWrites.append.mock.calls, ...gatewayWrites.appendInLane.mock.calls].filter(
    ([params]) => params?.type === "model-fallback",
  ).length;
}

/** The embedded runner opening its fallback candidate for `runId`, against a real in-memory transcript. */
function runnerWritesFallbackEntry(runId: string): SessionManager {
  const sessionManager = SessionManager.inMemory("fallback-entry-ledger");
  let messages: AgentMessage[] = [];
  const session = {
    agent: {
      state: {
        get messages() {
          return messages;
        },
        set messages(next: AgentMessage[]) {
          messages = [...next];
        },
      },
    },
  } as unknown as AgentSession;
  appendFallbackTransitionSystemEntry({ session, sessionManager, transition, runId, now: 1 });
  return sessionManager;
}

function runnerFallbackEntries(sessionManager: SessionManager): number {
  return sessionManager
    .getEntries()
    .filter(
      (entry) =>
        entry.type === "message" &&
        normalizeSystemEntryMeta((entry.message as { playerOneSystem?: unknown }).playerOneSystem)?.type ===
          "model-fallback",
    ).length;
}

beforeEach(() => {
  resetAllLanes();
  resetAgentRunContextForTest();
  resetFallbackEntryLedgerForTest();
  gatewayWrites.append.mockClear();
  gatewayWrites.appendInLane.mockClear();
});

afterEach(async () => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  resetAgentRunContextForTest();
  resetFallbackEntryLedgerForTest();
});

describe("one model-fallback entry per run (#70)", () => {
  it("writes nothing at run end when the runner already wrote the run's entry", () => {
    const { handler } = createHandler();
    registerAgentRunContext("run-runner-wrote", { sessionKey: SESSION_KEY });
    const transcript = runnerWritesFallbackEntry("run-runner-wrote");

    // The real order: the attempt's "end" clears the run's context before the
    // command boundary emits "fallback", so the record must outlive it.
    emitLifecycle(handler, "run-runner-wrote", "end");
    emitLifecycle(handler, "run-runner-wrote", "fallback");

    expect(runnerFallbackEntries(transcript)).toBe(1);
    expect(gatewayFallbackWrites()).toBe(0);
  });

  it("keys the run by its agent run id, not the chat client's (a voice turn)", () => {
    const { handler, chatRunState } = createHandler();
    chatRunState.registry.add("run-voice", { sessionKey: SESSION_KEY, clientRunId: "voice-client-run" });
    const transcript = runnerWritesFallbackEntry("run-voice");

    emitLifecycle(handler, "run-voice", "fallback");

    expect(runnerFallbackEntries(transcript)).toBe(1);
    expect(gatewayFallbackWrites()).toBe(0);
  });

  it("writes the entry once for a run the runner wrote none for, however often the event comes", () => {
    const { handler } = createHandler();

    emitLifecycle(handler, "run-cli-fallback", "fallback");
    emitLifecycle(handler, "run-cli-fallback", "fallback");

    expect(gatewayFallbackWrites()).toBe(1);
  });

  it("still writes for a different run after one run's entry", () => {
    const { handler } = createHandler();
    runnerWritesFallbackEntry("run-with-entry");

    emitLifecycle(handler, "run-with-entry", "fallback");
    emitLifecycle(handler, "run-without-entry", "fallback");

    expect(gatewayFallbackWrites()).toBe(1);
  });

  it("writes a visible account-failover system entry on account_failover lifecycle event (T-1210)", () => {
    const { handler } = createHandler();
    handler({
      runId: "run-pin-yield",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: SESSION_KEY,
      data: {
        phase: "account_failover",
        fromProfileId: "anthropic:via:cliproxy:a2",
        toProfileId: "anthropic:default",
        fromLabel: "D2 G1 · via CLIProxyAPI",
        toLabel: "D1 G1",
        poolId: "g1",
        text: "D2 G1 · via CLIProxyAPI hit its limit (resets 18:20 UTC); moved this turn to D1 G1 in the same pool. Your pin stays on D2 G1 · via CLIProxyAPI.",
      },
    });
    const writes = [...gatewayWrites.append.mock.calls, ...gatewayWrites.appendInLane.mock.calls].filter(
      ([params]) => params?.type === "account-failover",
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[0]).toMatchObject({
      sessionKey: SESSION_KEY,
      type: "account-failover",
      severity: "info",
      text: "D2 G1 · via CLIProxyAPI hit its limit (resets 18:20 UTC); moved this turn to D1 G1 in the same pool. Your pin stays on D2 G1 · via CLIProxyAPI.",
    });
  });

  it("keeps a sandboxed session's operator sentence apart from the text its agent reads", () => {
    const { handler } = createHandler();
    handler({
      runId: "run-pin-yield-sandboxed",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: SESSION_KEY,
      data: {
        phase: "account_failover",
        fromProfileId: "anthropic:acct-1a2b3c4d5e",
        toProfileId: "anthropic:acct-5e4d3c2b1a",
        fromLabel: "anthropic:acct-1a2b3c4d5e",
        toLabel: "anthropic:acct-5e4d3c2b1a",
        text: "Your pinned Claude account (anthropic:acct-1a2b3c4d5e) is cooling down; moved this turn to another Claude account (anthropic:acct-5e4d3c2b1a). Your pin stays on anthropic:acct-1a2b3c4d5e.",
        operatorText:
          "jane.doe@example.com is cooling down; moved this turn to Work. Your pin stays on jane.doe@example.com.",
      },
    });
    const writes = [...gatewayWrites.append.mock.calls, ...gatewayWrites.appendInLane.mock.calls].filter(
      ([params]) => params?.type === "account-failover",
    );
    expect(writes).toHaveLength(1);
    const entry = writes[0]?.[0] as {
      text: string;
      rollupKey: string;
      idempotencyKey: string;
      data: Record<string, unknown>;
    };
    expect(entry.text).not.toContain("jane");
    expect(entry.rollupKey).not.toContain("jane");
    expect(entry.idempotencyKey).not.toContain("jane");
    expect(entry.data.operatorText).toBe(
      "jane.doe@example.com is cooling down; moved this turn to Work. Your pin stays on jane.doe@example.com.",
    );
  });

  it("writes one quiet line when a turn waits out an overloaded provider", () => {
    const { handler } = createHandler();
    const text = "ChatGPT is overloaded. Arc will try again in about a minute.";
    handler({
      runId: "run-provider-wait",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: SESSION_KEY,
      data: { phase: "provider_wait", text },
    });
    const writes = [...gatewayWrites.append.mock.calls, ...gatewayWrites.appendInLane.mock.calls].filter(
      ([params]) => params?.type === "usage-notice",
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[0]).toMatchObject({ sessionKey: SESSION_KEY, severity: "info", text });
  });
});
