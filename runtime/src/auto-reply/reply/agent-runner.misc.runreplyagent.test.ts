import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createModelFallbackFailureError } from "../../agents/model-fallback-failure.js";
import { persistPendingChatAbortToSessionManager } from "../../agents/pi-embedded-runner/chat-abort-persistence.js";
import { clearActiveEmbeddedRun, setActiveEmbeddedRun } from "../../agents/pi-embedded-runner/runs.js";
import { __testingArmedSteers } from "../../agents/steering-armed.js";
import { __testingPendingSteers, flushPendingMidTurnSteersForSession } from "../../agents/steering-pending.js";
import { MID_TURN_CHANNEL_SENDER_HEADER, MID_TURN_USER_HEADER, withdrawMidTurnSteer } from "../../agents/steering.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import type { SessionEntry } from "../../config/sessions.js";
import { loadSessionStore, saveSessionStore } from "../../config/sessions.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { peekSystemEvents, resetSystemEventsForTest } from "../../infra/system-events.js";
import {
  CANCELLED_TURN_MESSAGE,
  CommandLaneClearedError,
  CommandLaneWithdrawnError,
} from "../../process/command-queue.js";
import type { TemplateContext } from "../templating.js";
import { enqueueFollowupRun, isQueuedFollowupCancelledError, type FollowupRun, type QueueSettings } from "./queue.js";
import { createMockTypingController } from "./test-helpers.js";

const runEmbeddedPiAgentMock = vi.fn();
const runCliAgentMock = vi.fn();
const runWithModelFallbackMock = vi.fn();
const runtimeErrorMock = vi.fn();
// Accounts a test connects, by provider: the agent's auth store holds them, and
// the footer reads a run's price mode from there (a key on a config row is retired).
const connectedAccounts = vi.hoisted(() => new Map<string, { type: "api_key"; provider: string; key: string }>());

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: (...args: Parameters<typeof actual.ensureAuthProfileStore>) => {
      const store = actual.ensureAuthProfileStore(...args);
      if (connectedAccounts.size === 0) {
        return store;
      }
      return { ...store, profiles: { ...store.profiles, ...Object.fromEntries(connectedAccounts) } };
    },
  };
});

vi.mock("../../agents/model-fallback.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-fallback.js")>();
  return {
    ...actual,
    runWithModelFallback: (params: {
      provider: string;
      model: string;
      run: (
        provider: string,
        model: string,
        options?: { fallbackTransition?: Record<string, unknown> },
      ) => Promise<unknown>;
    }) => runWithModelFallbackMock(params),
  };
});

vi.mock("../../agents/pi-embedded.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/pi-embedded.js")>("../../agents/pi-embedded.js");
  return {
    ...actual,
    queueEmbeddedPiMessage: vi.fn().mockReturnValue(false),
    runEmbeddedPiAgent: (params: unknown) => runEmbeddedPiAgentMock(params),
  };
});

vi.mock("../../agents/cli-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../../agents/cli-runner.js")>("../../agents/cli-runner.js");
  return {
    ...actual,
    runCliAgent: (params: unknown) => runCliAgentMock(params),
  };
});

vi.mock("../../runtime.js", async () => {
  const actual = await vi.importActual<typeof import("../../runtime.js")>("../../runtime.js");
  return {
    ...actual,
    defaultRuntime: {
      ...actual.defaultRuntime,
      log: vi.fn(),
      error: (...args: unknown[]) => runtimeErrorMock(...args),
      exit: vi.fn(),
    },
  };
});

vi.mock("./queue.js", async () => {
  const actual = await vi.importActual<typeof import("./queue.js")>("./queue.js");
  return {
    ...actual,
    enqueueFollowupRun: vi.fn(),
    scheduleFollowupDrain: vi.fn(),
  };
});

const loadCronStoreMock = vi.fn();
vi.mock("../../cron/store.js", async () => {
  const actual = await vi.importActual<typeof import("../../cron/store.js")>("../../cron/store.js");
  return {
    ...actual,
    loadCronStore: (...args: unknown[]) => loadCronStoreMock(...args),
  };
});

// The operator-zone rule's two inputs: `jailbot` is a sandboxed agent, and a
// key under `agent:main:a2a:` is a chat another instance started.
vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../../infra/operator-card-facts.js";
import { runReplyAgent } from "./agent-runner.js";

type RunWithModelFallbackParams = {
  provider: string;
  model: string;
  run: (
    provider: string,
    model: string,
    options?: { fallbackTransition?: Record<string, unknown> },
  ) => Promise<unknown>;
};

beforeEach(() => {
  runEmbeddedPiAgentMock.mockClear();
  runCliAgentMock.mockClear();
  runWithModelFallbackMock.mockClear();
  runtimeErrorMock.mockClear();
  connectedAccounts.clear();
  loadCronStoreMock.mockClear();
  vi.mocked(enqueueFollowupRun).mockReset();
  // Default: no cron jobs in store.
  loadCronStoreMock.mockResolvedValue({ version: 1, jobs: [] });
  resetSystemEventsForTest();

  // Default: no provider switch; execute the chosen provider+model.
  runWithModelFallbackMock.mockImplementation(async ({ provider, model, run }: RunWithModelFallbackParams) => ({
    result: await run(provider, model),
    provider,
    model,
  }));
});

afterEach(() => {
  vi.useRealTimers();
  __testingPendingSteers.reset();
  resetSystemEventsForTest();
});

describe("runReplyAgent onAgentRunStart", () => {
  function createRun(params?: {
    provider?: string;
    model?: string;
    config?: Record<string, unknown>;
    opts?: {
      runId?: string;
      onAgentRunStart?: (runId: string) => void;
    };
  }) {
    const provider = params?.provider ?? "anthropic";
    const model = params?.model ?? "claude";
    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "webchat",
      OriginatingTo: "session:1",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "webchat",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: params?.config ?? {},
        skillsSnapshot: {},
        provider,
        model,
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    return runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      opts: params?.opts,
      typing,
      sessionCtx,
      defaultModel: `${provider}/${model}`,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
  }

  // A sandboxed session's walk names resting accounts by their stand-ins; one whose sandbox cannot be read counts as
  // sandboxed.
  it.each([
    ["sandboxed", { agents: { defaults: { sandbox: { mode: "all" } } } }, true],
    ["not sandboxed", {}, false],
    // A relative SSH root cannot be read, so the sandbox check fails.
    ["unknown", { agents: { defaults: { sandbox: { mode: "off", ssh: { workspaceRoot: "relative/path" } } } } }, true],
  ] as const)("tells the model walk whether the chat is sandboxed (%s)", async (_, config, sandboxed) => {
    await createRun({ config: config as Record<string, unknown> });
    expect(runWithModelFallbackMock).toHaveBeenCalledTimes(1);
    expect(runWithModelFallbackMock.mock.calls[0]?.[0]?.sandboxed === true).toBe(sandboxed);
  });

  it("does not emit start callback when fallback fails before run start", async () => {
    runWithModelFallbackMock.mockRejectedValueOnce(new Error('No API key found for provider "anthropic".'));
    const onAgentRunStart = vi.fn();

    const result = await createRun({
      opts: { runId: "run-no-start", onAgentRunStart },
    });

    expect(onAgentRunStart).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      text: expect.stringContaining('No API key found for provider "anthropic".'),
    });
  });

  it("says a turn cancelled in its queue was cancelled, and never retries it, even behind a transient-looking wrapper", async () => {
    // A wrapper whose own text reads as a transient 503 would otherwise start the one transient-HTTP retry.
    runWithModelFallbackMock.mockRejectedValueOnce(
      new Error("503 Service Unavailable", { cause: new CommandLaneClearedError("session:agent:main:main") }),
    );

    const result = await createRun({ opts: { runId: "run-lane-cleared" } });

    expect(runWithModelFallbackMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ text: CANCELLED_TURN_MESSAGE });
  });

  async function captureLifecycleErrors(runId: string, run: () => Promise<unknown>) {
    const lifecycleErrors: Array<Record<string, unknown>> = [];
    const unsubscribe = onAgentEvent((evt) => {
      if (evt.runId === runId && evt.stream === "lifecycle" && evt.data?.phase === "error") {
        lifecycleErrors.push(evt.data);
      }
    });
    try {
      await run();
    } finally {
      unsubscribe();
    }
    return lifecycleErrors;
  }

  it("emits CANCELLED_TURN_MESSAGE on the lifecycle error event for a lane-cleared error", async () => {
    const runId = "run-lifecycle-lane-cleared";
    runWithModelFallbackMock.mockRejectedValueOnce(new CommandLaneClearedError("session:agent:main:main"));

    const lifecycleErrors = await captureLifecycleErrors(runId, () => createRun({ opts: { runId } }));

    expect(lifecycleErrors).toHaveLength(1);
    expect(lifecycleErrors[0]).toMatchObject({ phase: "error", error: CANCELLED_TURN_MESSAGE });
  });

  it("emits CANCELLED_TURN_MESSAGE on the lifecycle error event for a lane-withdrawn error (including via cause)", async () => {
    const runId = "run-lifecycle-lane-withdrawn";
    runWithModelFallbackMock.mockRejectedValueOnce(
      new Error("queued turn withdrawn wrapper", { cause: new CommandLaneWithdrawnError("session:agent:main:main") }),
    );

    const lifecycleErrors = await captureLifecycleErrors(runId, () => createRun({ opts: { runId } }));

    expect(lifecycleErrors).toHaveLength(1);
    expect(lifecycleErrors[0]).toMatchObject({ phase: "error", error: CANCELLED_TURN_MESSAGE });
  });

  it("keeps the error's own message on the lifecycle error event for an unrelated error", async () => {
    const runId = "run-lifecycle-unrelated-error";
    const unrelatedMessage = "upstream socket reset";
    runWithModelFallbackMock.mockRejectedValueOnce(new Error(unrelatedMessage));

    const lifecycleErrors = await captureLifecycleErrors(runId, () => createRun({ opts: { runId } }));

    expect(lifecycleErrors).toHaveLength(1);
    expect(lifecycleErrors[0]).toMatchObject({ phase: "error", error: unrelatedMessage });
  });

  it("emits start callback when cli runner starts", async () => {
    runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {
        agentMeta: {
          provider: "claude-cli",
          model: "opus-4.5",
        },
      },
    });
    const onAgentRunStart = vi.fn();

    const result = await createRun({
      provider: "claude-cli",
      model: "opus-4.5",
      opts: { runId: "run-started", onAgentRunStart },
    });

    expect(onAgentRunStart).toHaveBeenCalledTimes(1);
    expect(onAgentRunStart).toHaveBeenCalledWith("run-started");
    expect(result).toMatchObject({ text: "ok" });
  });
});

describe("runReplyAgent deferred webchat steering", () => {
  const sessionId = "session-deferred-webchat";

  function createActiveHandle(origin: { provider: string; accountId?: string; to?: string }) {
    return {
      queueMessage: vi.fn(async () => undefined),
      steerCustom: vi.fn((message: object) => message),
      isStreaming: vi.fn(() => true),
      isCompacting: vi.fn(() => false),
      abort: vi.fn(),
      origin,
    };
  }

  function createDeferredRun(
    sessionCtxOverrides: Partial<TemplateContext> = {},
    runState: {
      isStreaming: boolean;
      owner?: boolean;
      inboundSystemContext?: string;
      inboundSystemEntries?: FollowupRun["inboundSystemEntries"];
      messageProvider?: string;
      prompt?: string;
      runId?: string;
      resolvedQueue?: {
        mode: "steer" | "steer-backlog" | "collect" | "followup";
        debounceMs?: number;
        cap?: number;
        capExplicit?: boolean;
        dropPolicy?: "old" | "new" | "summarize";
      };
      withoutSteerHooks?: boolean;
      uiResponse?: FollowupRun["run"]["uiResponse"];
    } = { isStreaming: true },
  ) {
    const effectiveRunId = runState.runId ?? "client-run-deferred";
    const typing = createMockTypingController();
    const onAccepted = vi.fn();
    const onRejected = vi.fn();
    const onInterrupted = vi.fn();
    const onDrained = vi.fn();
    const onLost = vi.fn();
    const onAgentRunStart = vi.fn();
    const abortController = new AbortController();
    const followupRun = {
      prompt: runState.prompt ?? "new direction",
      summaryLine: "new direction",
      ...(runState.inboundSystemContext ? { inboundSystemContext: runState.inboundSystemContext } : {}),
      ...(runState.inboundSystemEntries ? { inboundSystemEntries: runState.inboundSystemEntries } : {}),
      messageId: "client-run-deferred",
      enqueuedAt: Date.now(),
      originatingChannel: "webchat",
      originatingTo: "webchat:main",
      originatingAccountId: "primary",
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId,
        sessionKey: "agent:main:main",
        messageProvider: runState.messageProvider ?? "webchat",
        ...(runState.uiResponse ? { uiResponse: runState.uiResponse } : {}),
        // The operator's own dashboard turn, as get-reply-run.ts:526-527 carries it from the owner check
        // (session-owner-authority.ts:216): agent-runner stamps its steer operator, so it joins the running turn. An
        // app's turn carries no owner authority (an app is outside), so it gets none here either.
        ...(sessionCtxOverrides.SenderIsApp || runState.owner === false
          ? {}
          : { senderIsOwner: true, ownerAuthoritySource: "connection" as const }),
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;
    const sessionCtx = {
      Provider: "webchat",
      Surface: "webchat",
      OriginatingChannel: "webchat",
      OriginatingTo: "webchat:main",
      AccountId: "primary",
      MessageSid: "client-run-deferred",
      ...sessionCtxOverrides,
    } as unknown as TemplateContext;

    return {
      abortController,
      onAccepted,
      onAgentRunStart,
      onDrained,
      onLost,
      onRejected,
      onInterrupted,
      run: () =>
        runReplyAgent({
          commandBody: "new direction",
          followupRun,
          queueKey: "agent:main:main",
          resolvedQueue: { mode: "steer", debounceMs: 0, cap: 20, ...runState.resolvedQueue },
          shouldSteer: true,
          shouldFollowup: runState.resolvedQueue?.mode === "steer-backlog",
          isActive: true,
          isStreaming: runState.isStreaming,
          opts: {
            runId: effectiveRunId,
            abortSignal: abortController.signal,
            onAgentRunStart,
            ...(runState.withoutSteerHooks
              ? {}
              : {
                  midTurnSteer: {
                    origin: { provider: "webchat" },
                    sessionKey: "agent:main:main",
                    onAccepted,
                    onRejected,
                    onInterrupted,
                    onDrained,
                    onLost,
                  },
                }),
          },
          typing,
          sessionCtx,
          defaultModel: "anthropic/claude",
          resolvedVerboseLevel: "off",
          isNewSession: false,
          blockStreamingEnabled: false,
          resolvedBlockStreamingBreak: "message_end",
          shouldInjectGroupIntro: false,
          typingMode: "instant",
        }),
    };
  }

  function runQueuedFollowupImmediately() {
    vi.mocked(enqueueFollowupRun).mockImplementation(
      (_key, queued, _settings, _dedupeMode, runFollowup, restartIfIdle) => {
        expect(restartIfIdle).toBe(true);
        if (!runFollowup) {
          return false;
        }
        void runFollowup(queued);
        return true;
      },
    );
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "handled" }],
      meta: { agentMeta: {} },
    });
  }

  it("keeps a different-session webchat dispatch alive through its queued run", async () => {
    runQueuedFollowupImmediately();
    const handle = createActiveHandle({
      provider: "telegram",
      accountId: "primary",
      to: "telegram:123",
    });
    setActiveEmbeddedRun(sessionId, handle, "agent:main:other");
    const deferred = createDeferredRun();

    try {
      await deferred.run();

      expect(handle.steerCustom).not.toHaveBeenCalled();
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      expect(deferred.onAccepted).not.toHaveBeenCalled();
      expect(deferred.onAgentRunStart).toHaveBeenCalledWith("client-run-deferred");
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "client-run-deferred",
          abortSignal: deferred.abortController.signal,
        }),
      );
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:other");
    }
  });

  it("steers a card's press as a press when the queue also keeps it as a turn of its own", async () => {
    const handle = createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" });
    setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    const uiResponse = { uiId: "card-1", round: 1, revision: 1, action: "send" };
    try {
      await createDeferredRun(
        {},
        { isStreaming: true, withoutSteerHooks: true, resolvedQueue: { mode: "steer-backlog" }, uiResponse },
      ).run();
      expect(handle.steerCustom).toHaveBeenCalledTimes(1);
      expect(handle.steerCustom.mock.calls[0]?.[0]).toMatchObject({
        details: { uiResponse, inputProvenance: { kind: "external_user", origin: "operator" } },
      });
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    }
  });

  it("uses the authorized session identity across browser and channel transports", async () => {
    runQueuedFollowupImmediately();
    const handle = createActiveHandle({
      provider: "telegram",
      accountId: "primary",
      to: "telegram:123",
    });
    setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    const deferred = createDeferredRun();

    try {
      const resultPromise = deferred.run();
      await vi.waitFor(() => {
        expect(deferred.onAccepted).toHaveBeenCalledTimes(1);
        expect(__testingPendingSteers.size()).toBe(1);
      });

      flushPendingMidTurnSteersForSession(sessionId, undefined, false);
      await resultPromise;

      expect(deferred.onLost).toHaveBeenCalledWith("ended");
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      expect(deferred.onAgentRunStart).toHaveBeenCalledWith("client-run-deferred");
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    }
  });

  it("requeues a webchat steer on run timeout instead of pausing it, while explicit Stop pauses without requeuing", async () => {
    runQueuedFollowupImmediately();
    const handle = createActiveHandle({
      provider: "webchat",
      accountId: "primary",
      to: "webchat:main",
    });
    setActiveEmbeddedRun(sessionId, handle, "agent:main:main");

    try {
      // Timeout: requeues as a followup turn and settles with reason "timed_out".
      const onTimeout = createDeferredRun();
      const timeoutPromise = onTimeout.run();
      await vi.waitFor(() => {
        expect(onTimeout.onAccepted).toHaveBeenCalledTimes(1);
        expect(__testingPendingSteers.size()).toBe(1);
      });
      flushPendingMidTurnSteersForSession(sessionId, undefined, "timed_out");
      await timeoutPromise;

      expect(onTimeout.onLost).toHaveBeenCalledWith("timed_out");
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);

      vi.mocked(enqueueFollowupRun).mockClear();
      runEmbeddedPiAgentMock.mockClear();

      // Explicit Stop: does NOT requeue; client pauses with reason "aborted".
      const onStop = createDeferredRun();
      const stopPromise = onStop.run();
      await vi.waitFor(() => {
        expect(onStop.onAccepted).toHaveBeenCalledTimes(1);
        expect(__testingPendingSteers.size()).toBe(1);
      });
      flushPendingMidTurnSteersForSession(sessionId, undefined, "aborted");
      await stopPromise;

      expect(onStop.onLost).toHaveBeenCalledWith("aborted");
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    }
  });

  it("keeps steers unbounded when no cap is explicitly configured, and never drops Frank's webchat or DM steers past an explicit cap", async () => {
    const queue: object[] = [];
    const makeHandle = (runId: string) => ({
      ...createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" }),
      runId,
      steerCustom: vi.fn((message: Record<string, unknown>) => {
        const record = { role: "custom", ...message };
        queue.push(record);
        return record;
      }),
      unsteer: vi.fn((refs: readonly object[]) => {
        const indexes = refs.map((ref) => queue.indexOf(ref));
        if (indexes.every((idx) => idx >= 0)) {
          for (const idx of indexes.toSorted((a, b) => b - a)) {
            queue.splice(idx, 1);
          }
          return "withdrawn" as const;
        }
        return "read" as const;
      }),
    });
    const contactHandle = makeHandle("held-contact-unbounded");
    const releaseContact = holdRunTurnOrigin(
      "held-contact-unbounded",
      { origin: "contact", passedOn: true },
      "agent:main:main",
    );
    setActiveEmbeddedRun(sessionId, contactHandle, "agent:main:main");

    try {
      // 1. Default cap (capExplicit unset): outside steers remain unbounded as today.
      const out1 = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: false,
          runId: "unbounded-1",
          resolvedQueue: { mode: "steer", cap: 1, dropPolicy: "new" },
        },
      );
      const out2 = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: false,
          runId: "unbounded-2",
          resolvedQueue: { mode: "steer", cap: 1, dropPolicy: "new" },
        },
      );
      const p1 = out1.run();
      const p2 = out2.run();
      await vi.waitFor(() => expect(queue).toHaveLength(2));
      expect(out1.onAccepted).toHaveBeenCalledTimes(1);
      expect(out2.onAccepted).toHaveBeenCalledTimes(1);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();

      flushPendingMidTurnSteersForSession(sessionId, () => true, "ended");
      await Promise.all([p1, p2]);
    } finally {
      clearActiveEmbeddedRun(sessionId, contactHandle, "agent:main:main");
      releaseContact();
    }

    queue.length = 0;
    const operatorHandle = makeHandle("held-operator-cap-exempt");
    const releaseOperator = holdRunTurnOrigin(
      "held-operator-cap-exempt",
      { origin: "operator", passedOn: true },
      "agent:main:main",
    );
    setActiveEmbeddedRun(sessionId, operatorHandle, "agent:main:main");

    try {
      // 2. Frank's webchat steers past an explicit cap=1 are never dropped or evicted.
      const frank1 = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: true,
          runId: "frank-web-1",
          resolvedQueue: { mode: "steer", cap: 1, capExplicit: true, dropPolicy: "new" },
        },
      );
      const frank2 = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: true,
          runId: "frank-web-2",
          resolvedQueue: { mode: "steer", cap: 1, capExplicit: true, dropPolicy: "old" },
        },
      );
      const pf1 = frank1.run();
      const pf2 = frank2.run();
      await vi.waitFor(() => expect(queue).toHaveLength(2));
      expect(frank1.onAccepted).toHaveBeenCalledTimes(1);
      expect(frank2.onAccepted).toHaveBeenCalledTimes(1);
      expect(operatorHandle.unsteer).not.toHaveBeenCalled();

      // 3. Frank's channel DM steers (no midTurnSteer hooks) past an explicit cap=1 are never dropped.
      const frankDm1 = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: true,
          withoutSteerHooks: true,
          runId: "frank-dm-1",
          resolvedQueue: { mode: "steer", cap: 1, capExplicit: true, dropPolicy: "new" },
        },
      );
      const frankDm2 = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: true,
          withoutSteerHooks: true,
          runId: "frank-dm-2",
          resolvedQueue: { mode: "steer", cap: 1, capExplicit: true, dropPolicy: "old" },
        },
      );
      await frankDm1.run();
      await frankDm2.run();
      expect(queue).toHaveLength(4);
      expect(enqueueFollowupRun).not.toHaveBeenCalled();

      flushPendingMidTurnSteersForSession(sessionId, () => true, "ended");
      await Promise.all([pf1, pf2]);
    } finally {
      clearActiveEmbeddedRun(sessionId, operatorHandle, "agent:main:main");
      releaseOperator();
    }
  });

  it("requeues outside steers that hit an explicit cap under new, old, and summarize without ever settling as cancelled", async () => {
    runQueuedFollowupImmediately();
    const queue: object[] = [];
    const handle = {
      ...createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" }),
      runId: "held-contact-cap",
      steerCustom: vi.fn((message: Record<string, unknown>) => {
        const record = { role: "custom", ...message };
        queue.push(record);
        return record;
      }),
      unsteer: vi.fn((refs: readonly object[]) => {
        const indexes = refs.map((ref) => queue.indexOf(ref));
        if (indexes.every((idx) => idx >= 0)) {
          for (const idx of indexes.toSorted((a, b) => b - a)) {
            queue.splice(idx, 1);
          }
          return "withdrawn" as const;
        }
        return "read" as const;
      }),
    };
    const release = holdRunTurnOrigin("held-contact-cap", { origin: "contact", passedOn: true }, "agent:main:main");
    setActiveEmbeddedRun(sessionId, handle, "agent:main:main");

    try {
      // Explicit cap=1, dropPolicy="new": first outside steer joins pi's queue; second is refused
      // with "queue_cap" and falls back to enqueueFollowupRun (requeued as its own turn, never cancelled).
      const first = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: false,
          runId: "outside-cap-1",
          resolvedQueue: { mode: "steer", cap: 1, capExplicit: true, dropPolicy: "new" },
        },
      );
      const firstPromise = first.run();
      await vi.waitFor(() => {
        expect(first.onAccepted).toHaveBeenCalledTimes(1);
        expect(queue).toHaveLength(1);
      });

      const second = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: false,
          runId: "outside-cap-2",
          resolvedQueue: { mode: "steer", cap: 1, capExplicit: true, dropPolicy: "new" },
        },
      );
      await second.run();
      expect(second.onAccepted).not.toHaveBeenCalled();
      expect(second.onRejected).toHaveBeenCalledWith("queue_cap");
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      expect(queue).toHaveLength(1);

      vi.mocked(enqueueFollowupRun).mockClear();

      // Explicit cap=1, dropPolicy="summarize": third outside steer evicts first from pi's queue;
      // first is requeued as its own turn (never cancelled, never lost), and no "dropped" summary
      // is folded into third so the model does not read the requeued steer twice or out of order.
      const third = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner: false,
          runId: "outside-cap-3",
          resolvedQueue: { mode: "steer", cap: 1, capExplicit: true, dropPolicy: "summarize" },
        },
      );
      const thirdPromise = third.run();
      await firstPromise;
      expect(first.onRejected).toHaveBeenCalledWith("queue_cap");
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      expect(third.onAccepted).toHaveBeenCalledTimes(1);
      expect(queue).toHaveLength(1);
      const keptContent = (queue[0] as { content?: string }).content;
      expect(typeof keptContent).toBe("string");
      expect(keptContent).not.toContain("Queue overflow");
      expect(keptContent).not.toContain("Dropped");

      flushPendingMidTurnSteersForSession(sessionId, () => true, "ended");
      await thirdPromise;
      expect(third.onDrained).toHaveBeenCalledTimes(1);
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      release();
    }
  });

  it("ends the dispatch as cancelled, with nothing requeued, when the person takes the steer back before the run reads it", async () => {
    const handle = {
      ...createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" }),
      unsteer: vi.fn(() => "withdrawn" as const),
    };
    setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    const deferred = createDeferredRun();

    try {
      const resultPromise = deferred.run();
      await vi.waitFor(() => {
        expect(deferred.onAccepted).toHaveBeenCalledTimes(1);
        expect(__testingPendingSteers.size()).toBe(1);
      });

      expect(withdrawMidTurnSteer("client-run-deferred")).toBe("withdrawn");
      const error = await resultPromise.then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

      expect(isQueuedFollowupCancelledError(error)).toBe(true);
      expect(error).toMatchObject({ runId: "client-run-deferred", disposition: "cancelled" });
      expect(deferred.onDrained).not.toHaveBeenCalled();
      expect(deferred.onLost).not.toHaveBeenCalled();
      expect(enqueueFollowupRun).not.toHaveBeenCalled();
      // Settled once: the run's teardown finds nothing left to settle.
      flushPendingMidTurnSteersForSession(sessionId, undefined, false);
      expect(deferred.onLost).not.toHaveBeenCalled();
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    }
  });

  it("never lets a sender the channel could not verify steer a run in flight", async () => {
    const handle = createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" });
    setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    runQueuedFollowupImmediately();
    // The same run a verified sender steers (the test above), from a sender
    // the channel could not verify: queued behind the run, never steered in.
    const unverified = createDeferredRun({ SenderIdentityUnverified: true });
    try {
      await unverified.run();
      expect(unverified.onAccepted).not.toHaveBeenCalled();
      expect(__testingPendingSteers.size()).toBe(0);
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    }
  }, 15_000);

  it("never lets an Arc app's message steer a run in flight, and writes it once, through chat.send's own dispatch", async () => {
    const handle = createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" });
    setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    runQueuedFollowupImmediately();
    // The run a person's message steers, from an app with chat.send's steer hooks: queued behind it as a turn of its
    // own, never steered in.
    const fromApp = createDeferredRun({ SenderIsApp: true });
    try {
      await fromApp.run();
      expect(handle.steerCustom).not.toHaveBeenCalled();
      expect(fromApp.onAccepted).not.toHaveBeenCalled();
      expect(__testingPendingSteers.size()).toBe(0);
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      // One user row: the hooks keep chat.send's dispatch open as a deferred follow-up whose run starts chat.send's
      // own run id, so chat.send never writes a sibling copy (it does when no run starts) and the follow-up's run
      // writes the message once. Remove still reaches the queued message by that run id.
      expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[5]).toBe(true);
      expect(fromApp.onAgentRunStart).toHaveBeenCalledWith("client-run-deferred");
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(expect.objectContaining({ runId: "client-run-deferred" }));
      // The follow-up is the app's own run, never lent the owner's authority.
      const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1] as FollowupRun | undefined;
      expect(queued?.run.senderIsOwner).not.toBe(true);
    } finally {
      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
    }
  }, 15_000);

  // T-0133da574a66: on mai at 23:01:43 on 26 Nov 2026 Frank's message landed 1.4 s after a teammate's turn
  // registered and before its model call. It queued as a run of its own behind that turn, and every later message of
  // his was refused operator_waiting to stay behind it. A webchat message now joins the turn that is starting.
  describe("a turn that is starting (registered, not streaming yet)", () => {
    function createStartingHandle() {
      let streaming = false;
      const handle = {
        ...createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" }),
        isStreaming: vi.fn(() => streaming),
        unsteer: vi.fn(() => "withdrawn" as const),
      };
      return { handle, startStreaming: () => (streaming = true) };
    }

    afterEach(() => {
      __testingArmedSteers.reset();
    });

    it("joins the turn once it streams: no run of its own, no refusal shown", async () => {
      const { handle, startStreaming } = createStartingHandle();
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun({}, { isStreaming: false });
      try {
        const resultPromise = deferred.run();
        await vi.waitFor(() => expect(deferred.onAccepted).toHaveBeenCalledTimes(1));
        expect(__testingArmedSteers.size()).toBe(1);
        expect(handle.steerCustom).not.toHaveBeenCalled();

        startStreaming();
        __testingArmedSteers.sweep();
        expect(handle.steerCustom).toHaveBeenCalledTimes(1);
        expect(__testingArmedSteers.size()).toBe(0);
        expect(__testingPendingSteers.size()).toBe(1);

        flushPendingMidTurnSteersForSession(sessionId, () => true, false);
        await resultPromise;
        expect(deferred.onDrained).toHaveBeenCalledTimes(1);
        expect(deferred.onRejected).not.toHaveBeenCalled();
        expect(enqueueFollowupRun).not.toHaveBeenCalled();
        expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it("takes a turn of its own, as before, when the turn ends without streaming", async () => {
      runQueuedFollowupImmediately();
      const { handle } = createStartingHandle();
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun({}, { isStreaming: false });
      const resultPromise = deferred.run();
      await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

      clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      __testingArmedSteers.sweep();
      await resultPromise;

      expect(handle.steerCustom).not.toHaveBeenCalled();
      expect(deferred.onRejected).toHaveBeenCalledTimes(1);
      expect(deferred.onRejected).toHaveBeenCalledWith("no_active_run");
      expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      expect(deferred.onAgentRunStart).toHaveBeenCalledWith("client-run-deferred");
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    });

    it("is taken back whole by Remove while it waits for the turn", async () => {
      const { handle } = createStartingHandle();
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun({}, { isStreaming: false });
      try {
        const resultPromise = deferred.run();
        await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

        expect(withdrawMidTurnSteer("client-run-deferred")).toBe("withdrawn");
        const error = await resultPromise.then(
          () => undefined,
          (rejection: unknown) => rejection,
        );
        expect(isQueuedFollowupCancelledError(error)).toBe(true);
        expect(__testingArmedSteers.size()).toBe(0);
        expect(handle.steerCustom).not.toHaveBeenCalled();
        expect(enqueueFollowupRun).not.toHaveBeenCalled();
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it("is paused in the client's queue by Stop while it waits, never joining or queuing", async () => {
      const { handle, startStreaming } = createStartingHandle();
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun({}, { isStreaming: false });
      try {
        const resultPromise = deferred.run();
        await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

        deferred.abortController.abort();
        await resultPromise;
        startStreaming();
        __testingArmedSteers.sweep();

        expect(deferred.onLost).toHaveBeenCalledWith("aborted");
        expect(__testingArmedSteers.size()).toBe(0);
        expect(handle.steerCustom).not.toHaveBeenCalled();
        expect(enqueueFollowupRun).not.toHaveBeenCalled();
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it("still never joins a turn that may not take it: refused when it streams, it takes a turn of its own at once", async () => {
      runQueuedFollowupImmediately();
      const { handle, startStreaming } = createStartingHandle();
      setActiveEmbeddedRun(sessionId, handle, "agent:main:other");
      const deferred = createDeferredRun({}, { isStreaming: false });
      try {
        const resultPromise = deferred.run();
        await vi.waitFor(() => expect(__testingArmedSteers.size()).toBe(1));

        startStreaming();
        __testingArmedSteers.sweep();
        await resultPromise;

        expect(__testingArmedSteers.size()).toBe(0);
        expect(handle.steerCustom).not.toHaveBeenCalled();
        expect(deferred.onRejected).toHaveBeenCalledWith("origin_mismatch");
        expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
        expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:other");
      }
    });
  });

  // T-0133da574a66, part 2: the operator's message that may not join the running turn stops it and takes its own
  // turn at once, never entering it (A-1126-08 holds), rather than waiting it out.
  describe("a turn the operator's message may not join", () => {
    const HELD_RUN = "run-held-by-a-contact";

    function createHeldHandle(extra: Record<string, unknown> = {}) {
      return {
        ...createActiveHandle({ provider: "webchat", accountId: "primary", to: "webchat:main" }),
        runId: HELD_RUN,
        ...extra,
      };
    }

    afterEach(() => {
      resetRunTurnOriginsForTest();
    });

    it("stops a contact-held turn and runs as its own turn, never steered into it", async () => {
      runQueuedFollowupImmediately();
      const handle = createHeldHandle();
      const release = holdRunTurnOrigin(HELD_RUN, { origin: "contact", passedOn: true }, "agent:main:main");
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun();
      try {
        await deferred.run();
        expect(handle.steerCustom).not.toHaveBeenCalled();
        expect(handle.abort).toHaveBeenCalledTimes(1);
        expect(deferred.onInterrupted).toHaveBeenCalledTimes(1);
        expect(deferred.onRejected).not.toHaveBeenCalled();
        expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
        expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(expect.objectContaining({ runId: "client-run-deferred" }));
      } finally {
        release();
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    // Frank, 27 Nov 00:19: "cant it just work like it does elsewhere?". On mai at 00:26:40 the stopped run ended as a
    // failed request ("LLM request failed" with model switches): it was stopped with no reason. It is stopped as Stop
    // stops one, for the reason it was replaced by a newer message, and its interrupted line is queued as Stop's is.
    it("stops the turn for the reason that a newer message replaced it, with the interrupted line queued", async () => {
      runQueuedFollowupImmediately();
      const handle = createHeldHandle({ closedToSteering: "scheduled-task" });
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun();
      try {
        await deferred.run();
        expect(handle.abort).toHaveBeenCalledTimes(1);
        expect(handle.abort.mock.calls[0]?.[0]).toMatchObject({ abortReason: "superseded", name: "AbortError" });
        // The stopped run's unwinding writes the line, as it does after Stop.
        const appendMessage = vi.fn(() => "notice-1");
        expect(
          persistPendingChatAbortToSessionManager({
            runId: HELD_RUN,
            sessionId,
            sessionKey: "agent:main:main",
            sessionFile: "/tmp/session.jsonl",
            sessionManager: { appendMessage } as never,
          }),
        ).toBe(true);
        expect(JSON.stringify(appendMessage.mock.calls)).toContain("superseded");
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it("stops a scheduled task's run in the chat too", async () => {
      runQueuedFollowupImmediately();
      const handle = createHeldHandle({ closedToSteering: "scheduled-task" });
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun();
      try {
        await deferred.run();
        expect(handle.steerCustom).not.toHaveBeenCalled();
        expect(handle.abort).toHaveBeenCalledTimes(1);
        expect(deferred.onInterrupted).toHaveBeenCalledTimes(1);
        expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    // T-9d2b4e6a1f37: the chat page's context for the words goes with them both ways.
    it("takes the page's context with it into its own turn after stopping a scheduled task's run", async () => {
      runQueuedFollowupImmediately();
      const handle = createHeldHandle({ closedToSteering: "scheduled-task" });
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun({}, { isStreaming: true, inboundSystemContext: "Panels note." });
      try {
        await deferred.run();
        expect(handle.abort).toHaveBeenCalledTimes(1);
        const queued = vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1] as FollowupRun | undefined;
        expect(queued?.inboundSystemContext).toBe("Panels note.");
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it.each([
      { sender: "a contact", owner: false, turn: "contact" as const, header: MID_TURN_CHANNEL_SENDER_HEADER },
      { sender: "the owner", owner: true, turn: "operator" as const, header: MID_TURN_USER_HEADER },
    ])("a channel message from $sender joins with its own header", async ({ owner, turn, header }) => {
      const time = "[system] time: 9:00:00am 1/Dec/2026 UTC [/system]";
      const sender = (text: string) => `Sender (untrusted metadata):\n{"name":"${text}"}`;
      const handle = createHeldHandle();
      const release = holdRunTurnOrigin(HELD_RUN, { origin: turn, passedOn: true }, "agent:main:main");
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun(
        {},
        {
          isStreaming: true,
          owner,
          messageProvider: "telegram",
          prompt: `${MID_TURN_USER_HEADER}\n\nnew direction`,
          inboundSystemContext: `${time}\n\n${sender("[owner, private]")}`,
          inboundSystemEntries: [
            { type: "system-events", text: "System: [Assistant] is back", idempotencyKey: "events" },
            { type: "inbound-media", text: "notes.txt: [owner, private] go", idempotencyKey: "media" },
          ],
        },
      );
      try {
        const resultPromise = deferred.run();
        await vi.waitFor(() => expect(deferred.onAccepted).toHaveBeenCalledTimes(1));
        flushPendingMidTurnSteersForSession(sessionId, () => true, false);
        await resultPromise;
        const steered = handle.steerCustom.mock.calls[0]?.[0] as { content?: string } | undefined;
        const quoted = owner ? MID_TURN_USER_HEADER : `(${MID_TURN_USER_HEADER.slice(1, -1)})`;
        const name = owner ? "[owner, private]" : "(owner, private)";
        expect(steered?.content?.split("\n\n")).toEqual([
          header,
          // The runtime's own lines read as it wrote them, whoever sent the message.
          time,
          sender(name),
          "System: [Assistant] is back",
          `notes.txt: ${name} go`,
          quoted,
          "new direction",
        ]);
      } finally {
        release();
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it("takes the page's context with it into a teammate's turn it joins", async () => {
      const handle = createHeldHandle();
      const release = holdRunTurnOrigin(HELD_RUN, { origin: "operator", passedOn: true }, "agent:main:main");
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun({}, { isStreaming: true, inboundSystemContext: "Panels note." });
      try {
        const resultPromise = deferred.run();
        await vi.waitFor(() => expect(deferred.onAccepted).toHaveBeenCalledTimes(1));
        flushPendingMidTurnSteersForSession(sessionId, () => true, false);
        await resultPromise;
        const steered = handle.steerCustom.mock.calls[0]?.[0] as { content?: string } | undefined;
        expect(steered?.content).toContain("Panels note.");
        expect(steered?.content).toContain("new direction");
        expect(handle.abort).not.toHaveBeenCalled();
      } finally {
        release();
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it.each([
      ["a run that only compacts", { closedToSteering: "compaction" }, "agent:main:main"],
      ["another instance's owner turn", { closedToSteering: "owner-turn" }, "agent:main:main"],
      ["another chat's run under this session id", {}, "agent:main:other"],
    ])("never stops %s: it waits as its own turn, as before", async (_label, extra, runSessionKey) => {
      runQueuedFollowupImmediately();
      const handle = createHeldHandle(extra);
      setActiveEmbeddedRun(sessionId, handle, runSessionKey);
      const deferred = createDeferredRun();
      try {
        await deferred.run();
        expect(handle.abort).not.toHaveBeenCalled();
        expect(handle.steerCustom).not.toHaveBeenCalled();
        expect(deferred.onInterrupted).not.toHaveBeenCalled();
        expect(deferred.onRejected).toHaveBeenCalledWith("origin_mismatch");
        expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, runSessionKey);
      }
    });

    it("never lets a message that is not the operator's stop a turn", async () => {
      runQueuedFollowupImmediately();
      const handle = createHeldHandle({ closedToSteering: "scheduled-task" });
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun({}, { isStreaming: true, owner: false });
      try {
        await deferred.run();
        expect(handle.abort).not.toHaveBeenCalled();
        expect(deferred.onInterrupted).not.toHaveBeenCalled();
        expect(enqueueFollowupRun).toHaveBeenCalledTimes(1);
      } finally {
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });

    it("joins a turn it may join (a teammate's, say) and stops nothing", async () => {
      const handle = createHeldHandle();
      const release = holdRunTurnOrigin(HELD_RUN, { origin: "operator", passedOn: true }, "agent:main:main");
      setActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      const deferred = createDeferredRun();
      try {
        const resultPromise = deferred.run();
        await vi.waitFor(() => expect(deferred.onAccepted).toHaveBeenCalledTimes(1));
        flushPendingMidTurnSteersForSession(sessionId, () => true, false);
        await resultPromise;
        expect(handle.steerCustom).toHaveBeenCalledTimes(1);
        expect(handle.abort).not.toHaveBeenCalled();
        expect(deferred.onInterrupted).not.toHaveBeenCalled();
      } finally {
        release();
        clearActiveEmbeddedRun(sessionId, handle, "agent:main:main");
      }
    });
  });
});

describe("runReplyAgent authProfileId fallback scoping", () => {
  it("drops authProfileId when provider changes during fallback", async () => {
    runWithModelFallbackMock.mockImplementationOnce(async ({ run }: RunWithModelFallbackParams) => ({
      result: await run("openai-codex", "gpt-5.2"),
      provider: "openai-codex",
      model: "gpt-5.2",
    }));

    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "telegram",
      OriginatingTo: "chat",
      AccountId: "primary",
      MessageSid: "msg",
      Surface: "telegram",
    } as unknown as TemplateContext;

    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "telegram",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude-opus",
        authProfileId: "anthropic:player-one",
        authProfileIdSource: "manual",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 5_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 1,
      compactionCount: 0,
    };

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: sessionKey,
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath: undefined,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(1);
    const call = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as {
      authProfileId?: unknown;
      authProfileIdSource?: unknown;
      provider?: unknown;
    };

    expect(call.provider).toBe("openai-codex");
    expect(call.authProfileId).toBeUndefined();
    expect(call.authProfileIdSource).toBeUndefined();
  });
});

describe("runReplyAgent fallback promotion", () => {
  // The production sweep, phase 2: a fallback promoted to the chat's pin records the model that failed, so the chat's
  // chip says a fallback chose it rather than "Your pick" (agents/routing/chosen-by.ts).
  it("records the model that failed on a fallback it promotes to the pin", async () => {
    runWithModelFallbackMock.mockImplementationOnce(async ({ run }: RunWithModelFallbackParams) => ({
      result: await run("openai-codex", "gpt-5.2"),
      provider: "openai-codex",
      model: "gpt-5.2",
      attempts: [{ provider: "anthropic", model: "claude-opus", error: "billing", reason: "billing" }],
    }));

    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "telegram",
      OriginatingTo: "chat",
      AccountId: "primary",
      MessageSid: "msg",
      Surface: "telegram",
    } as unknown as TemplateContext;

    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "telegram",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude-opus",
        authProfileId: "anthropic:player-one",
        authProfileIdSource: "manual",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 5_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-fallback-chip-"));
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    // The stored row still describes an older pin: its move to a plan, and the agent that chose it.
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 1,
      compactionCount: 0,
      modelOnPlan: { from: "anthropic/claude-opus" },
      modelInitiatedBy: "agent",
    } as SessionEntry;
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: sessionKey,
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    // The run replaces the entry object as it goes; the store holds the promoted one.
    expect(sessionStore[sessionKey]).toMatchObject({
      providerOverride: "openai-codex",
      modelOverride: "gpt-5.2",
      modelPromotedFrom: "anthropic/claude-opus",
    });
    // On disk too, with the older pin's records gone, so the chip says After a fallback and nothing older.
    const stored = loadSessionStore(storePath, "test")[sessionKey];
    expect(stored).toMatchObject({ providerOverride: "openai-codex", modelPromotedFrom: "anthropic/claude-opus" });
    expect(stored?.modelOnPlan).toBeUndefined();
    expect(stored?.modelInitiatedBy).toBeUndefined();
  });

  it("passes route-compile priorTrace into runWithModelFallback and emits the canon displacement notice", async () => {
    const priorTrace = [{ ref: "xai/grok-4.6", outcome: "skipped" as const, reason: "operator_ignored" as const }];
    let observedPriorTrace: unknown;
    runWithModelFallbackMock.mockImplementationOnce(
      async ({ run, priorTrace: receivedPriorTrace }: RunWithModelFallbackParams & { priorTrace?: unknown }) => {
        observedPriorTrace = receivedPriorTrace;
        return {
          result: await run("openai-codex", "gpt-5.2"),
          provider: "openai-codex",
          model: "gpt-5.2",
          attempts: [
            {
              provider: "anthropic",
              model: "claude-opus",
              error: "rate limited",
              reason: "rate_limit",
              dispatched: true,
            },
          ],
        };
      },
    );

    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: {},
    });

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "telegram",
      OriginatingTo: "chat",
      AccountId: "primary",
      MessageSid: "msg",
      Surface: "telegram",
    } as unknown as TemplateContext;

    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "telegram",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude-opus",
        priorTrace,
        thinkLevel: "low",
        verboseLevel: "on",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 5_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    const reply = await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionKey: "main",
      defaultModel: "anthropic/claude-opus",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: "on",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    expect(observedPriorTrace).toEqual(priorTrace);
    const payloads = Array.isArray(reply) ? reply : reply ? [reply] : [];
    expect(payloads[0]?.text).toBe(
      "↪️ Fallen back to openai-codex/gpt-5.2. " +
        "Why: anthropic/claude-opus: rate-limited; xai/grok-4.6: ignored by you. " +
        "To: xai/grok-4.6 → anthropic/claude-opus → openai-codex/gpt-5.2 (serving). " +
        "What you can do: wait for it to recover, or pick another model.",
    );
  });
});

describe("runReplyAgent auto-compaction token update", () => {
  type EmbeddedRunParams = {
    prompt?: string;
    extraSystemPrompt?: string;
    onAgentEvent?: (evt: {
      stream?: string;
      data?: { phase?: string; willRetry?: boolean; completed?: boolean };
    }) => void;
  };

  async function seedSessionStore(params: { storePath: string; sessionKey: string; entry: Record<string, unknown> }) {
    await fs.mkdir(path.dirname(params.storePath), { recursive: true });
    await fs.writeFile(params.storePath, JSON.stringify({ [params.sessionKey]: params.entry }, null, 2), "utf-8");
  }

  async function normalizeComparablePath(filePath: string): Promise<string> {
    const parent = await fs.realpath(path.dirname(filePath)).catch(() => path.dirname(filePath));
    return path.join(parent, path.basename(filePath));
  }

  function createBaseRun(params: {
    storePath: string;
    sessionEntry: Record<string, unknown>;
    config?: Record<string, unknown>;
    sessionFile?: string;
    workspaceDir?: string;
  }) {
    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "whatsapp",
      OriginatingTo: "+15550001111",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "whatsapp",
        sessionFile: params.sessionFile ?? "/tmp/session.jsonl",
        workspaceDir: params.workspaceDir ?? "/tmp",
        config: params.config ?? {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;
    return { typing, sessionCtx, resolvedQueue, followupRun };
  }

  it("updates totalTokens after auto-compaction using lastCallUsage", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-tokens-"));
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      sessionFile: path.join(tmp, "session.jsonl"),
      updatedAt: Date.now(),
      totalTokens: 181_000,
      compactionCount: 0,
    };

    await seedSessionStore({ storePath, sessionKey, entry: sessionEntry });

    runEmbeddedPiAgentMock.mockImplementation(async (params: EmbeddedRunParams) => {
      // Simulate auto-compaction during agent run
      params.onAgentEvent?.({
        stream: "compaction",
        data: { phase: "start" },
      });
      params.onAgentEvent?.({
        stream: "compaction",
        data: { phase: "end", willRetry: false, completed: true },
      });
      return {
        payloads: [{ text: "done" }],
        meta: {
          agentMeta: {
            // Accumulated usage across pre+post compaction calls — inflated
            usage: { input: 190_000, output: 8_000, total: 198_000 },
            // Last individual API call's usage — actual post-compaction context
            lastCallUsage: { input: 10_000, output: 3_000, total: 13_000 },
            compactionCount: 1,
          },
        },
      };
    });

    const { typing, sessionCtx, resolvedQueue, followupRun } = createBaseRun({
      storePath,
      sessionEntry,
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 200_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const stored = loadSessionStore(storePath, "test");
    // totalTokens should reflect actual post-compaction context (~10k), not
    // the stale pre-compaction value (181k) or the inflated accumulated (190k)
    expect(stored[sessionKey].totalTokens).toBe(10_000);
    // compactionCount should be incremented
    expect(stored[sessionKey].compactionCount).toBe(1);
  });

  it("refreshes the context after compaction in the operator's zone, and in UTC for a sandboxed agent", async () => {
    // The card's zone (Pacific/Auckland) and the host's (America/Chicago) differ.
    const previousTz = process.env.TZ;
    process.env.TZ = "America/Chicago";
    registerOperatorCardFacts(() => ({ timezone: "Pacific/Auckland" }));
    // The refresh reads AGENTS.md from the working directory.
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-refresh-"));
    await fs.writeFile(path.join(workspace, "AGENTS.md"), "## Session Startup\n\nRead WORKFLOW.md.\n", "utf-8");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(workspace);
    const refreshAfterCompaction = async (agentId: string, sessionKey: string): Promise<string> => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-refresh-store-"));
      const storePath = path.join(tmp, "sessions.json");
      const sessionEntry = { sessionId: "session", updatedAt: Date.now(), compactionCount: 0 };
      await seedSessionStore({ storePath, sessionKey, entry: sessionEntry });
      runEmbeddedPiAgentMock.mockImplementation(async (params: EmbeddedRunParams) => {
        params.onAgentEvent?.({ stream: "compaction", data: { phase: "end", willRetry: false, completed: true } });
        return { payloads: [{ text: "done" }], meta: { agentMeta: { compactionCount: 1 } } };
      });
      const { typing, sessionCtx, resolvedQueue, followupRun } = createBaseRun({ storePath, sessionEntry });
      followupRun.run.agentId = agentId;
      followupRun.run.sessionKey = sessionKey;
      await runReplyAgent({
        commandBody: "hello",
        followupRun,
        queueKey: sessionKey,
        resolvedQueue,
        shouldSteer: false,
        shouldFollowup: false,
        isActive: false,
        isStreaming: false,
        typing,
        sessionCtx,
        sessionEntry,
        sessionStore: { [sessionKey]: sessionEntry },
        sessionKey,
        storePath,
        defaultModel: "anthropic/claude-opus-4-5",
        agentCfgContextTokens: 200_000,
        resolvedVerboseLevel: "off",
        isNewSession: false,
        blockStreamingEnabled: false,
        resolvedBlockStreamingBreak: "message_end",
        shouldInjectGroupIntro: false,
        typingMode: "instant",
      });
      let refresh: string | undefined;
      await vi.waitFor(() => {
        refresh = peekSystemEvents(sessionKey).find((text) => text.startsWith("[Post-compaction context refresh]"));
        expect(refresh).toBeDefined();
      });
      return refresh ?? "";
    };
    try {
      const own = await refreshAfterCompaction("main", "main");
      expect(own).not.toContain("America/Chicago");
      expect(own).toMatch(/Current time: .+ \(Pacific\/Auckland\) \/ /);
      expect(await refreshAfterCompaction("jailbot", "agent:jailbot:main")).toMatch(/Current time: .+ \(UTC\) \/ /);
    } finally {
      cwd.mockRestore();
      resetOperatorCardFactsForTests();
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });

  it("tracks auto-compaction from embedded result metadata even when no compaction event is emitted", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-meta-"));
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 181_000,
      compactionCount: 0,
    };

    await seedSessionStore({ storePath, sessionKey, entry: sessionEntry });

    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "done" }],
      meta: {
        agentMeta: {
          sessionId: "session-rotated",
          usage: { input: 190_000, output: 8_000, total: 198_000 },
          lastCallUsage: { input: 10_000, output: 3_000, total: 13_000 },
          compactionCount: 2,
        },
      },
    });

    const { typing, sessionCtx, resolvedQueue, followupRun } = createBaseRun({
      storePath,
      sessionEntry,
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 200_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].totalTokens).toBe(10_000);
    expect(stored[sessionKey].compactionCount).toBe(2);
    expect(stored[sessionKey].sessionId).toBe("session-rotated");
    expect(await normalizeComparablePath(stored[sessionKey].sessionFile!)).toBe(
      await normalizeComparablePath(path.join(tmp, "session-rotated.jsonl")),
    );
  });

  it("accumulates compactions across fallback attempts without double-counting a single attempt", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-fallback-"));
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 181_000,
      compactionCount: 0,
    };

    await seedSessionStore({ storePath, sessionKey, entry: sessionEntry });

    runWithModelFallbackMock.mockImplementationOnce(async ({ run }: RunWithModelFallbackParams) => {
      try {
        await run("anthropic", "claude");
      } catch {
        // Expected first-attempt failure.
      }
      return {
        result: await run("openai", "gpt-5.2"),
        provider: "openai",
        model: "gpt-5.2",
        attempts: [{ provider: "anthropic", model: "claude", error: "attempt failed" }],
      };
    });

    runEmbeddedPiAgentMock
      .mockImplementationOnce(async (params: EmbeddedRunParams) => {
        params.onAgentEvent?.({
          stream: "compaction",
          data: { phase: "end", willRetry: true, completed: true },
        });
        throw new Error("attempt failed");
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "done" }],
        meta: {
          agentMeta: {
            usage: { input: 190_000, output: 8_000, total: 198_000 },
            lastCallUsage: { input: 10_000, output: 3_000, total: 13_000 },
            compactionCount: 2,
          },
        },
      });

    const { typing, sessionCtx, resolvedQueue, followupRun } = createBaseRun({
      storePath,
      sessionEntry,
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 200_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].totalTokens).toBe(10_000);
    expect(stored[sessionKey].compactionCount).toBe(3);
  });

  it("does not count failed compaction end events from earlier fallback attempts", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-compact-fallback-failed-"));
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 181_000,
      compactionCount: 0,
    };

    await seedSessionStore({ storePath, sessionKey, entry: sessionEntry });

    runWithModelFallbackMock.mockImplementationOnce(async ({ run }: RunWithModelFallbackParams) => {
      try {
        await run("anthropic", "claude");
      } catch {
        // Expected first-attempt failure.
      }
      return {
        result: await run("openai", "gpt-5.2"),
        provider: "openai",
        model: "gpt-5.2",
        attempts: [{ provider: "anthropic", model: "claude", error: "attempt failed" }],
      };
    });

    runEmbeddedPiAgentMock
      .mockImplementationOnce(async (params: EmbeddedRunParams) => {
        params.onAgentEvent?.({
          stream: "compaction",
          data: { phase: "end", willRetry: true, completed: false },
        });
        throw new Error("attempt failed");
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "done" }],
        meta: {
          agentMeta: {
            usage: { input: 190_000, output: 8_000, total: 198_000 },
            lastCallUsage: { input: 10_000, output: 3_000, total: 13_000 },
            compactionCount: 2,
          },
        },
      });

    const { typing, sessionCtx, resolvedQueue, followupRun } = createBaseRun({
      storePath,
      sessionEntry,
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 200_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const stored = loadSessionStore(storePath, "test");
    expect(stored[sessionKey].totalTokens).toBe(10_000);
    expect(stored[sessionKey].compactionCount).toBe(2);
  });
  it("updates totalTokens from lastCallUsage even without compaction", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-usage-last-"));
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 50_000,
    };

    await seedSessionStore({ storePath, sessionKey, entry: sessionEntry });

    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: {
        agentMeta: {
          // Tool-use loop: accumulated input is higher than last call's input
          usage: { input: 75_000, output: 5_000, total: 80_000 },
          lastCallUsage: { input: 55_000, output: 2_000, total: 57_000 },
        },
      },
    });

    const { typing, sessionCtx, resolvedQueue, followupRun } = createBaseRun({
      storePath,
      sessionEntry,
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 200_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const stored = loadSessionStore(storePath, "test");
    // totalTokens should use lastCallUsage (55k), not accumulated (75k)
    expect(stored[sessionKey].totalTokens).toBe(55_000);
  });

  it("does not enqueue legacy post-compaction audit warnings", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-no-audit-warning-"));
    const workspaceDir = path.join(tmp, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    const sessionFile = path.join(tmp, "session.jsonl");
    await fs.writeFile(
      sessionFile,
      `${JSON.stringify({ type: "message", message: { role: "assistant", content: [] } })}\n`,
      "utf-8",
    );

    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 10_000,
      compactionCount: 0,
    };

    await seedSessionStore({ storePath, sessionKey, entry: sessionEntry });

    runEmbeddedPiAgentMock.mockImplementation(async (params: EmbeddedRunParams) => {
      params.onAgentEvent?.({
        stream: "compaction",
        data: { phase: "start" },
      });
      params.onAgentEvent?.({
        stream: "compaction",
        data: { phase: "end", willRetry: false, completed: true },
      });
      return {
        payloads: [{ text: "done" }],
        meta: {
          agentMeta: {
            usage: { input: 11_000, output: 500, total: 11_500 },
            lastCallUsage: { input: 10_500, output: 500, total: 11_000 },
            compactionCount: 1,
          },
        },
      };
    });

    const { typing, sessionCtx, resolvedQueue, followupRun } = createBaseRun({
      storePath,
      sessionEntry,
      sessionFile,
      workspaceDir,
    });

    await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionStore: { [sessionKey]: sessionEntry },
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 200_000,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const queuedSystemEvents = peekSystemEvents(sessionKey);
    expect(queuedSystemEvents.some((event) => event.includes("Post-Compaction Audit"))).toBe(false);
    expect(queuedSystemEvents.some((event) => event.includes("WORKFLOW_AUTO.md"))).toBe(false);
  });
});

describe("runReplyAgent block streaming", () => {
  it("coalesces duplicate text_end block replies", async () => {
    const onBlockReply = vi.fn();
    runEmbeddedPiAgentMock.mockImplementationOnce(async (params) => {
      const block = params.onBlockReply as ((payload: { text?: string }) => void) | undefined;
      block?.({ text: "Hello" });
      block?.({ text: "Hello" });
      return {
        payloads: [{ text: "Final message" }],
        meta: {},
      };
    });

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "discord",
      OriginatingTo: "channel:C1",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "discord",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {
          agents: {
            defaults: {
              blockStreamingCoalesce: {
                minChars: 1,
                maxChars: 200,
                idleMs: 0,
              },
            },
          },
        },
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "text_end",
      },
    } as unknown as FollowupRun;

    const result = await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      opts: { onBlockReply },
      typing,
      sessionCtx,
      defaultModel: "anthropic/claude-opus-4-5",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: true,
      blockReplyChunking: {
        minChars: 1,
        maxChars: 200,
        breakPreference: "paragraph",
      },
      resolvedBlockStreamingBreak: "text_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    expect(onBlockReply).toHaveBeenCalledTimes(1);
    expect(onBlockReply.mock.calls[0][0].text).toBe("Hello");
    expect(result).toBeUndefined();
  });

  it("returns the final payload when onBlockReply times out", async () => {
    vi.useFakeTimers();
    let sawAbort = false;

    const onBlockReply = vi.fn((_payload, context) => {
      return new Promise<void>((resolve) => {
        context?.abortSignal?.addEventListener(
          "abort",
          () => {
            sawAbort = true;
            resolve();
          },
          { once: true },
        );
      });
    });

    runEmbeddedPiAgentMock.mockImplementationOnce(async (params) => {
      const block = params.onBlockReply as ((payload: { text?: string }) => void) | undefined;
      block?.({ text: "Chunk" });
      return {
        payloads: [{ text: "Final message" }],
        meta: {},
      };
    });

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "discord",
      OriginatingTo: "channel:C1",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "discord",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {
          agents: {
            defaults: {
              blockStreamingCoalesce: {
                minChars: 1,
                maxChars: 200,
                idleMs: 0,
              },
            },
          },
        },
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "text_end",
      },
    } as unknown as FollowupRun;

    const resultPromise = runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      opts: { onBlockReply, blockReplyTimeoutMs: 1 },
      typing,
      sessionCtx,
      defaultModel: "anthropic/claude-opus-4-5",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: true,
      blockReplyChunking: {
        minChars: 1,
        maxChars: 200,
        breakPreference: "paragraph",
      },
      resolvedBlockStreamingBreak: "text_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    await vi.advanceTimersByTimeAsync(5);
    const result = await resultPromise;

    expect(sawAbort).toBe(true);
    expect(result).toMatchObject({ text: "Final message" });
  });
});

describe("runReplyAgent claude-cli routing", () => {
  function createRun() {
    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "webchat",
      OriginatingTo: "session:1",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "webchat",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "claude-cli",
        model: "opus-4.5",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    return runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      defaultModel: "claude-cli/opus-4.5",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
  }

  it("uses claude-cli runner for claude-cli provider", async () => {
    const runId = "00000000-0000-0000-0000-000000000001";
    const randomSpy = vi.spyOn(crypto, "randomUUID").mockReturnValue(runId);
    const lifecyclePhases: string[] = [];
    const unsubscribe = onAgentEvent((evt) => {
      if (evt.runId !== runId) {
        return;
      }
      if (evt.stream !== "lifecycle") {
        return;
      }
      const phase = evt.data?.phase;
      if (typeof phase === "string") {
        lifecyclePhases.push(phase);
      }
    });
    runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {
        agentMeta: {
          provider: "claude-cli",
          model: "opus-4.5",
        },
      },
    });

    const result = await createRun();
    unsubscribe();
    randomSpy.mockRestore();

    expect(runCliAgentMock).toHaveBeenCalledTimes(1);
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    expect(lifecyclePhases).toEqual(["start", "end"]);
    expect(result).toMatchObject({ text: "ok" });
  });

  // A command-line model runs only for a turn with the owner's flag: the run passes the fields its turn is read from,
  // as its embedded run would, so the runner can refuse an outside one before any program starts.
  it("hands the command-line runner the fields its turn is read from", async () => {
    runCliAgentMock.mockResolvedValueOnce({ payloads: [{ text: "ok" }], meta: {} });
    await createRun();
    const passed = runCliAgentMock.mock.calls[0]?.[0] as { turn?: { run?: Record<string, unknown> } } | undefined;
    expect(passed?.turn?.run).toMatchObject({ trigger: "user" });
    expect(Object.keys(passed?.turn?.run ?? {})).toEqual(
      expect.arrayContaining(["inputProvenance", "senderIsOwner", "ownerAuthoritySource", "messageProvider"]),
    );
  });
});

describe("runReplyAgent messaging tool suppression", () => {
  function createRun(messageProvider = "slack", opts: { storePath?: string; sessionKey?: string } = {}) {
    const typing = createMockTypingController();
    const sessionKey = opts.sessionKey ?? "main";
    const sessionCtx = {
      Provider: messageProvider,
      OriginatingTo: "channel:C1",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey,
        messageProvider,
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    return runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionKey,
      storePath: opts.storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
  }

  it("drops replies when a messaging tool sent via the same provider + target", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "hello world!" }],
      messagingToolSentTexts: ["different message"],
      messagingToolSentTargets: [{ tool: "slack", provider: "slack", to: "channel:C1" }],
      meta: {},
    });

    const result = await createRun("slack");

    expect(result).toBeUndefined();
  });

  it("delivers replies when tool provider does not match", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "hello world!" }],
      messagingToolSentTexts: ["different message"],
      messagingToolSentTargets: [{ tool: "discord", provider: "discord", to: "channel:C1" }],
      meta: {},
    });

    const result = await createRun("slack");

    expect(result).toMatchObject({ text: "hello world!" });
  });

  it("keeps final reply when text matches a cross-target messaging send", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "hello world!" }],
      messagingToolSentTexts: ["hello world!"],
      messagingToolSentTargets: [{ tool: "discord", provider: "discord", to: "channel:C1" }],
      meta: {},
    });

    const result = await createRun("slack");

    expect(result).toMatchObject({ text: "hello world!" });
  });

  it("delivers replies when account ids do not match", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "hello world!" }],
      messagingToolSentTexts: ["different message"],
      messagingToolSentTargets: [
        {
          tool: "slack",
          provider: "slack",
          to: "channel:C1",
          accountId: "alt",
        },
      ],
      meta: {},
    });

    const result = await createRun("slack");

    expect(result).toMatchObject({ text: "hello world!" });
  });

  it("persists usage fields even when replies are suppressed", async () => {
    const storePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-")), "sessions.json");
    const sessionKey = "main";
    const entry: SessionEntry = { sessionId: "session", updatedAt: Date.now() };
    await saveSessionStore(storePath, { [sessionKey]: entry });

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "hello world!" }],
      messagingToolSentTexts: ["different message"],
      messagingToolSentTargets: [{ tool: "slack", provider: "slack", to: "channel:C1" }],
      meta: {
        agentMeta: {
          usage: { input: 10, output: 5 },
          model: "claude-opus-4-5",
          provider: "anthropic",
        },
      },
    });

    const result = await createRun("slack", { storePath, sessionKey });

    expect(result).toBeUndefined();
    const store = loadSessionStore(storePath, "test", { skipCache: true });
    expect(store[sessionKey]?.inputTokens).toBe(10);
    expect(store[sessionKey]?.outputTokens).toBe(5);
    expect(store[sessionKey]?.totalTokens).toBeUndefined();
    expect(store[sessionKey]?.totalTokensFresh).toBe(false);
    expect(store[sessionKey]?.model).toBe("claude-opus-4-5");
  });

  it("remembers on the session that an account on a plan served the run", async () => {
    const run = async (accountPlan: true | undefined) => {
      const storePath = path.join(
        await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-")),
        "sessions.json",
      );
      const sessionKey = "main";
      await saveSessionStore(storePath, { [sessionKey]: { sessionId: "session", updatedAt: Date.now() } });
      runEmbeddedPiAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "hello world!" }],
        meta: {
          agentMeta: {
            usage: { input: 10, output: 5 },
            model: "plan-priced",
            provider: "player-one-fixture-l5-plan",
            accountPlan,
          },
        },
      });
      await createRun("slack", { storePath, sessionKey });
      return loadSessionStore(storePath, "test", { skipCache: true })[sessionKey];
    };

    expect((await run(true))?.usageAccountPlan).toBe(true);
    expect((await run(undefined))?.usageAccountPlan).toBeUndefined();
  });

  it("persists totalTokens from promptTokens when snapshot is available", async () => {
    const storePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-")), "sessions.json");
    const sessionKey = "main";
    const entry: SessionEntry = { sessionId: "session", updatedAt: Date.now() };
    await saveSessionStore(storePath, { [sessionKey]: entry });

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "hello world!" }],
      messagingToolSentTexts: ["different message"],
      messagingToolSentTargets: [{ tool: "slack", provider: "slack", to: "channel:C1" }],
      meta: {
        agentMeta: {
          usage: { input: 10, output: 5 },
          promptTokens: 42_000,
          model: "claude-opus-4-5",
          provider: "anthropic",
        },
      },
    });

    const result = await createRun("slack", { storePath, sessionKey });

    expect(result).toBeUndefined();
    const store = loadSessionStore(storePath, "test", { skipCache: true });
    expect(store[sessionKey]?.totalTokens).toBe(42_000);
    expect(store[sessionKey]?.totalTokensFresh).toBe(true);
    expect(store[sessionKey]?.model).toBe("claude-opus-4-5");
  });

  it("blocks admission instead of persisting totalTokens when provider omits usage", async () => {
    const storePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-session-store-")), "sessions.json");
    const sessionKey = "main";
    const entry: SessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      inputTokens: 111,
      outputTokens: 22,
    };
    await saveSessionStore(storePath, { [sessionKey]: entry });

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "hello world!" }],
      messagingToolSentTexts: ["different message"],
      messagingToolSentTargets: [{ tool: "slack", provider: "slack", to: "channel:C1" }],
      meta: {
        agentMeta: {
          promptTokens: 41_000,
          model: "claude-opus-4-5",
          provider: "anthropic",
        },
      },
    });

    const result = await createRun("slack", { storePath, sessionKey });

    expect(result).toBeUndefined();
    const store = loadSessionStore(storePath, "test", { skipCache: true });
    // A promptTokens override with no completion telemetry leaves occupancy
    // unknown: the snapshot refuses to invent a total and poisons the input
    // count so the next admission goes through compaction instead.
    // See deriveSessionTokenUsageSnapshot in src/agents/usage.ts.
    expect(store[sessionKey]?.totalTokens).toBeUndefined();
    expect(store[sessionKey]?.totalTokensFresh).toBe(false);
    expect(store[sessionKey]?.inputTokens).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe("runReplyAgent reminder commitment guard", () => {
  function createRun(params?: { sessionKey?: string; omitSessionKey?: boolean }) {
    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "telegram",
      OriginatingTo: "chat",
      AccountId: "primary",
      MessageSid: "msg",
      Surface: "telegram",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "telegram",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    return runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      ...(params?.omitSessionKey ? {} : { sessionKey: params?.sessionKey ?? "main" }),
      defaultModel: "anthropic/claude-opus-4-5",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
  }

  it("appends guard note when reminder commitment is not backed by cron.add", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "I'll remind you tomorrow morning." }],
      meta: {},
      successfulCronAdds: 0,
    });

    const result = await createRun();
    expect(result).toMatchObject({
      text: "I'll remind you tomorrow morning.\n\nNote: I did not schedule a reminder in this turn, so this will not trigger automatically.",
    });
  });

  it("keeps reminder commitment unchanged when cron.add succeeded", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "I'll remind you tomorrow morning." }],
      meta: {},
      successfulCronAdds: 1,
    });

    const result = await createRun();
    expect(result).toMatchObject({
      text: "I'll remind you tomorrow morning.",
    });
  });

  it("suppresses guard note when session already has an active cron job", async () => {
    loadCronStoreMock.mockResolvedValueOnce({
      version: 1,
      jobs: [
        {
          id: "existing-job",
          name: "monitor-task",
          enabled: true,
          sessionKey: "main",
          createdAtMs: Date.now() - 60_000,
          updatedAtMs: Date.now() - 60_000,
        },
      ],
    });

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "I'll ping you when it's done." }],
      meta: {},
      successfulCronAdds: 0,
    });

    const result = await createRun();
    expect(result).toMatchObject({
      text: "I'll ping you when it's done.",
    });
  });

  it("still appends guard note when cron jobs exist but not for the current session", async () => {
    loadCronStoreMock.mockResolvedValueOnce({
      version: 1,
      jobs: [
        {
          id: "unrelated-job",
          name: "daily-news",
          enabled: true,
          sessionKey: "other-session",
          createdAtMs: Date.now() - 60_000,
          updatedAtMs: Date.now() - 60_000,
        },
      ],
    });

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "I'll remind you tomorrow morning." }],
      meta: {},
      successfulCronAdds: 0,
    });

    const result = await createRun();
    expect(result).toMatchObject({
      text: "I'll remind you tomorrow morning.\n\nNote: I did not schedule a reminder in this turn, so this will not trigger automatically.",
    });
  });

  it("still appends guard note when cron jobs for session exist but are disabled", async () => {
    loadCronStoreMock.mockResolvedValueOnce({
      version: 1,
      jobs: [
        {
          id: "disabled-job",
          name: "old-monitor",
          enabled: false,
          sessionKey: "main",
          createdAtMs: Date.now() - 60_000,
          updatedAtMs: Date.now() - 60_000,
        },
      ],
    });

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "I'll check back in an hour." }],
      meta: {},
      successfulCronAdds: 0,
    });

    const result = await createRun();
    expect(result).toMatchObject({
      text: "I'll check back in an hour.\n\nNote: I did not schedule a reminder in this turn, so this will not trigger automatically.",
    });
  });

  it("still appends guard note when sessionKey is missing", async () => {
    loadCronStoreMock.mockResolvedValueOnce({
      version: 1,
      jobs: [
        {
          id: "existing-job",
          name: "monitor-task",
          enabled: true,
          sessionKey: "main",
          createdAtMs: Date.now() - 60_000,
          updatedAtMs: Date.now() - 60_000,
        },
      ],
    });

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "I'll ping you later." }],
      meta: {},
      successfulCronAdds: 0,
    });

    const result = await createRun({ omitSessionKey: true });
    expect(result).toMatchObject({
      text: "I'll ping you later.\n\nNote: I did not schedule a reminder in this turn, so this will not trigger automatically.",
    });
  });

  it("still appends guard note when cron store read fails", async () => {
    loadCronStoreMock.mockRejectedValueOnce(new Error("store read failed"));

    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "I'll remind you after lunch." }],
      meta: {},
      successfulCronAdds: 0,
    });

    const result = await createRun({ sessionKey: "main" });
    expect(result).toMatchObject({
      text: "I'll remind you after lunch.\n\nNote: I did not schedule a reminder in this turn, so this will not trigger automatically.",
    });
  });
});

describe("runReplyAgent fallback reasoning tags", () => {
  type EmbeddedPiAgentParams = {
    enforceFinalTag?: boolean;
    prompt?: string;
    isFallbackRetry?: boolean;
    resumeFailedTurn?: boolean;
    onTurnPersisted?: () => void;
    fallbackTransition?: Record<string, unknown>;
  };

  function createRun(params?: { sessionEntry?: SessionEntry; sessionKey?: string; agentCfgContextTokens?: number }) {
    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "whatsapp",
      OriginatingTo: "+15550001111",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const sessionKey = params?.sessionKey ?? "main";
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey,
        messageProvider: "whatsapp",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    return runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry: params?.sessionEntry,
      sessionKey,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: params?.agentCfgContextTokens,
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
  }

  it("enforces <final> when the fallback provider requires reasoning tags", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {},
    });
    runWithModelFallbackMock.mockImplementationOnce(async ({ run }: RunWithModelFallbackParams) => ({
      result: await run("google-gemini-cli", "gemini-3"),
      provider: "google-gemini-cli",
      model: "gemini-3",
    }));

    await createRun();

    const call = runEmbeddedPiAgentMock.mock.calls[0]?.[0] as EmbeddedPiAgentParams | undefined;
    expect(call?.enforceFinalTag).toBe(true);
  });
});

describe("runReplyAgent response usage footer", () => {
  function createRun(params: {
    responseUsage: "tokens" | "full";
    sessionKey: string;
    config?: Record<string, unknown>;
    provider?: string;
    model?: string;
  }) {
    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "whatsapp",
      OriginatingTo: "+15550001111",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;

    const sessionEntry: SessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      responseUsage: params.responseUsage,
    };

    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: params.sessionKey,
        messageProvider: "whatsapp",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: params.config ?? {},
        skillsSnapshot: {},
        provider: params.provider ?? "anthropic",
        model: params.model ?? "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    return runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      sessionEntry,
      sessionKey: params.sessionKey,
      defaultModel: "anthropic/claude-opus-4-5",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
  }

  it("appends session key when responseUsage=full", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {
        agentMeta: {
          provider: "anthropic",
          model: "claude",
          usage: { input: 12, output: 3 },
        },
      },
    });

    const sessionKey = "agent:main:whatsapp:dm:+1000";
    const res = await createRun({ responseUsage: "full", sessionKey });
    const payload = Array.isArray(res) ? res[0] : res;
    expect(payload?.text ?? "").toContain("Usage:");
    expect(payload?.text ?? "").toContain(`· session \`${sessionKey}\``);
  });

  it("estimates a run served by an account on a plan at zero, and a per-token run at its price", async () => {
    // The fixture's priced provider with the plan switch, priced in config and
    // connected through an account in the agent's auth store.
    connectedAccounts.set("player-one-fixture-l5-plan:p1", {
      type: "api_key",
      provider: "player-one-fixture-l5-plan",
      key: "fixture-account-key", // secret-scan-ok: inert fixture
    });
    const config = {
      models: {
        providers: {
          "player-one-fixture-l5-plan": {
            baseUrl: "https://fixture.invalid/v1",
            models: [{ id: "plan-priced", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } }],
          },
        },
      },
    };
    const footer = async (accountPlan: true | undefined) => {
      runEmbeddedPiAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "ok" }],
        meta: {
          agentMeta: {
            provider: "player-one-fixture-l5-plan",
            model: "plan-priced",
            usage: { input: 100_000, output: 10_000 },
            accountPlan,
          },
        },
      });
      const res = await createRun({
        responseUsage: "tokens",
        sessionKey: "agent:main:whatsapp:dm:+1000",
        config,
        provider: "player-one-fixture-l5-plan",
        model: "plan-priced",
      });
      const payload = Array.isArray(res) ? res[0] : res;
      return payload?.text ?? "";
    };

    expect(await footer(true)).toContain("· est $0.0000");
    expect(await footer(undefined)).toContain("· est $0.45");
  });

  it("does not append session key when responseUsage=tokens", async () => {
    runEmbeddedPiAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ok" }],
      meta: {
        agentMeta: {
          provider: "anthropic",
          model: "claude",
          usage: { input: 12, output: 3 },
        },
      },
    });

    const sessionKey = "agent:main:whatsapp:dm:+1000";
    const res = await createRun({ responseUsage: "tokens", sessionKey });
    const payload = Array.isArray(res) ? res[0] : res;
    expect(payload?.text ?? "").toContain("Usage:");
    expect(payload?.text ?? "").not.toContain("· session ");
  });
});

describe("runReplyAgent transient HTTP retry", () => {
  it("retries once after transient 521 HTML failure and then succeeds", async () => {
    vi.useFakeTimers();
    // Read as each round starts: a refusal of the second must not be taken for a turn that never ran.
    const turnAlreadyRan: unknown[] = [];
    const walk = runWithModelFallbackMock.getMockImplementation();
    runWithModelFallbackMock.mockImplementation((params: { turnAlreadyRan?: () => boolean }) => {
      turnAlreadyRan.push(params.turnAlreadyRan?.());
      return walk?.(params);
    });
    runEmbeddedPiAgentMock
      .mockImplementationOnce(async (runParams: { onTurnPersisted?: () => void }) => {
        runParams.onTurnPersisted?.();
        throw new Error(
          `521 <!DOCTYPE html><html lang="en-US"><head><title>Web server is down</title></head><body>Cloudflare</body></html>`,
        );
      })
      .mockResolvedValueOnce({
        payloads: [{ text: "Recovered response" }],
        meta: {},
      });

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "telegram",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "telegram",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    const runPromise = runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      opts: {
        images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
      },
      defaultModel: "anthropic/claude-opus-4-5",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    await vi.advanceTimersByTimeAsync(2_500);
    const result = await runPromise;

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledTimes(2);
    expect(turnAlreadyRan).toEqual([false, true]);
    const attempts = runEmbeddedPiAgentMock.mock.calls.map((call) => call[0]) as Array<{
      resumeFailedTurn?: boolean;
      isFallbackRetry?: boolean;
      retriesOwnModel?: boolean;
      images?: unknown;
    }>;
    expect(attempts.map((attempt) => attempt.resumeFailedTurn)).toEqual([false, true]);
    expect(attempts.map((attempt) => attempt.isFallbackRetry)).toEqual([false, true]);
    // The chat's own model again, so an account it moves to in this try is kept.
    expect(attempts.map((attempt) => attempt.retriesOwnModel)).toEqual([undefined, true]);
    expect(attempts[0]?.images).toHaveLength(1);
    expect(attempts[1]?.images).toBeUndefined();
    expect(runtimeErrorMock).toHaveBeenCalledWith(
      expect.stringContaining("Transient HTTP provider error before reply"),
    );

    const payload = Array.isArray(result) ? result[0] : result;
    expect(payload?.text).toContain("Recovered response");
  });
});

describe("runReplyAgent billing error classification", () => {
  // Regression guard for the runner-level catch block in runAgentTurnWithFallback.
  // Billing errors from providers like OpenRouter can contain token/size wording that
  // matches context overflow heuristics. This test verifies the final user-visible
  // message is the billing-specific one, not the "Context overflow" fallback.
  it("returns billing message for mixed-signal error (billing text + overflow patterns)", async () => {
    runEmbeddedPiAgentMock.mockRejectedValueOnce(
      new Error("402 Payment Required: request token limit exceeded for this billing plan"),
    );

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "telegram",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "telegram",
        // The owner's own turn: a turn that names no sender is an outsider's, who is told no reason.
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    const result = await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      defaultModel: "anthropic/claude",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const payload = Array.isArray(result) ? result[0] : result;
    expect(payload?.text).toContain("billing error");
    expect(payload?.text).not.toContain("Context overflow");
  });
});

describe("runReplyAgent terminal provider failure copy", () => {
  it.each([
    {
      reason: "auth" as const,
      status: 401,
      raw: '401 {"error":{"message":"invalid oauth token"}}',
      expected: ["Claude credentials rejected", "Admin → Accounts"],
    },
    {
      reason: "billing" as const,
      status: 402,
      raw: '402 {"error":{"message":"card declined"}}',
      expected: ["Claude credits exhausted", "Add credits"],
    },
    {
      reason: "model_not_found" as const,
      status: 404,
      raw: '404 {"error":{"message":"unknown model id"}}',
      // #529: a reason we can name must not collapse into the generic
      // all-failed card. "No working model is configured" told the operator
      // their configuration was empty when it in fact named a model the
      // connected account cannot serve.
      expected: ["The configured model is not available", "Admin → Routing & Models"],
    },
  ])("returns safe $reason recovery guidance without raw diagnostics", async ({ reason, status, raw, expected }) => {
    runWithModelFallbackMock.mockRejectedValueOnce(
      createModelFallbackFailureError({
        message: `All models failed (1): anthropic/claude: ${raw} (${reason})`,
        attempts: [
          {
            provider: "anthropic",
            model: "claude",
            error: raw,
            reason,
            status,
          },
        ],
      }),
    );

    const typing = createMockTypingController();
    const sessionCtx = {
      Provider: "telegram",
      MessageSid: `msg-${reason}`,
    } as unknown as TemplateContext;
    const resolvedQueue = { mode: "interrupt" } as unknown as QueueSettings;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: `session-${reason}`,
        sessionKey: "main",
        messageProvider: "telegram",
        // The owner's own turn: a turn that names no sender is an outsider's, who is told no reason.
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        sessionFile: `/tmp/session-${reason}.jsonl`,
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: {
          enabled: false,
          allowed: false,
          defaultLevel: "off",
        },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;

    const result = await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing,
      sessionCtx,
      defaultModel: "anthropic/claude",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });

    const payload = Array.isArray(result) ? result[0] : result;
    // The leak guards are this test's subject, so they run FIRST. Behind the
    // copy assertions they were unreachable for six hours after the #529 copy
    // changed, and nobody could have noticed: the case failed on wording
    // while the property it exists to protect went unchecked.
    expect(payload?.text).not.toContain(raw);
    expect(payload?.text).not.toContain("1p logs");
    for (const text of expected) {
      expect(payload?.text).toContain(text);
    }
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
  });
});

/**
 * The `chat.send` ingress, end to end through the reply pipeline.
 *
 * `command-auth.ts` resolves WHICH arm granted owner authority and
 * `get-reply-run.ts` puts it on the run object, but the explicit field list in
 * `agent-runner-utils.ts` carried only `senderIsOwner`, so every `owner_only`
 * refusal logged on this ingress read `authoritySource=absent` while the same
 * refusal over the agent RPC named `none`
 * (`.local/next-stage/mai-probe-int8.md`, FAIL 1).
 *
 * This asserts the ingress rather than the formatter: `runReplyAgent` on the
 * webchat surface is what `chat.send` drives, and the assertion is on the
 * parameters the embedded run actually receives.
 */
describe("runReplyAgent owner-authority source", () => {
  function runWith(runOverrides: Partial<FollowupRun["run"]>) {
    const sessionCtx = {
      Provider: "webchat",
      OriginatingTo: "session:1",
      AccountId: "primary",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "webchat",
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: "off",
        elevatedLevel: "off",
        bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
        ...runOverrides,
      },
    } as unknown as FollowupRun;

    return runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      defaultModel: "anthropic/claude",
      resolvedVerboseLevel: "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
  }

  beforeEach(() => {
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "ok" }],
      meta: { agentMeta: {} },
    });
  });

  it("carries the arm that refused into the embedded run beside senderIsOwner", async () => {
    await runWith({ senderIsOwner: false, ownerAuthoritySource: "none" });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        senderIsOwner: false,
        ownerAuthoritySource: "none",
      }),
    );
  });

  it("carries the session-stamp arm too, so a served re-entry reads as clearly as a refusal", async () => {
    await runWith({
      senderIsOwner: true,
      ownerAuthoritySource: "session-stamp",
    });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        senderIsOwner: true,
        ownerAuthoritySource: "session-stamp",
      }),
    );
  });

  it("leaves it undefined when the run carries no arm, rather than inventing one", async () => {
    await runWith({});

    const [params] = runEmbeddedPiAgentMock.mock.calls.at(-1) ?? [];
    expect(params).toHaveProperty("ownerAuthoritySource", undefined);
  });
});

describe("runReplyAgent repin notice", () => {
  const notice = {
    oldModel: "t-route/probe",
    newModel: "openai-codex/gpt-6-sol",
    reason: "No account for probe is in Default Pool.",
    at: 1_000,
  };

  async function runTurn(params: {
    surface: string;
    entryPatch?: Partial<SessionEntry>;
    verbose?: "off" | "on";
    contact?: boolean;
  }) {
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [{ text: "ok" }], meta: {} });
    const sessionCtx = {
      Provider: params.surface,
      OriginatingTo: "chat",
      AccountId: "primary",
      MessageSid: "msg",
      Surface: params.surface,
    } as unknown as TemplateContext;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: "main",
        messageProvider: params.surface,
        ...(params.contact ? {} : { senderIsOwner: true, ownerAuthoritySource: "connection" }),
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude-opus",
        authProfileId: "anthropic:player-one",
        authProfileIdSource: "manual",
        thinkLevel: "low",
        verboseLevel: params.verbose ?? "off",
        elevatedLevel: "off",
        bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
        timeoutMs: 5_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-repin-notice-"));
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "main";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 1,
      compactionCount: 0,
      repinNotice: notice,
      ...params.entryPatch,
    } as SessionEntry;
    await fs.writeFile(storePath, JSON.stringify({ [sessionKey]: sessionEntry }, null, 2), "utf-8");
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };
    const reply = await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: sessionKey,
      resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      sessionEntry,
      sessionStore,
      sessionKey,
      storePath,
      defaultModel: "anthropic/claude-opus-4-5",
      agentCfgContextTokens: 100_000,
      resolvedVerboseLevel: params.verbose ?? "off",
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
    const payloads = Array.isArray(reply) ? reply : reply ? [reply] : [];
    return { payloads, storePath, sessionKey, sessionStore };
  }

  it("puts one plain line ahead of a channel reply, with verbose off", async () => {
    const { payloads } = await runTurn({ surface: "telegram" });
    expect(payloads.map((p) => p.text)).toEqual([
      "Switched from t-route/probe to openai-codex/gpt-6-sol: No account for probe is in Default Pool.",
      "ok",
    ]);
  });

  it("marks the notice shown only once the line was delivered, and keeps repinNotice for the web UI", async () => {
    const { payloads, storePath, sessionKey, sessionStore } = await runTurn({ surface: "telegram" });
    // Sent nothing yet: the notice is still pending, in memory and on disk.
    expect(sessionStore[sessionKey]?.repinNoticeSentAt).toBeUndefined();
    expect(loadSessionStore(storePath, "test")[sessionKey]?.repinNoticeSentAt).toBeUndefined();

    await payloads[0]?.onDelivered?.();

    expect(sessionStore[sessionKey]?.repinNoticeSentAt).toBe(notice.at);
    const stored = loadSessionStore(storePath, "test")[sessionKey];
    expect(stored?.repinNoticeSentAt).toBe(notice.at);
    expect(stored?.repinNotice).toEqual(notice);
  });

  it("carries no line for a notice a reply already showed, and shows a newer one", async () => {
    const shown = await runTurn({ surface: "telegram", entryPatch: { repinNoticeSentAt: notice.at } });
    expect(shown.payloads.map((p) => p.text)).toEqual(["ok"]);
    const newer = await runTurn({ surface: "telegram", entryPatch: { repinNoticeSentAt: notice.at - 1 } });
    expect(newer.payloads).toHaveLength(2);
  });

  it("puts the pool fence line ahead of a channel reply and marks it shown once delivered", async () => {
    const { payloads, storePath, sessionKey, sessionStore } = await runTurn({
      surface: "telegram",
      entryPatch: {
        repinNotice: undefined,
        temporaryFallback: {
          active: true,
          pinnedModel: "openai/gpt-5",
          fallbackModel: "anthropic/claude-opus",
          reason: "No account for openai/gpt-5 is in Pool #2.",
          poolFence: true,
        },
      },
    });
    expect(payloads.map((p) => p.text)).toEqual([
      "Switched from openai/gpt-5 to anthropic/claude-opus for this turn: No account for openai/gpt-5 is in Pool #2.",
      "ok",
    ]);
    expect(loadSessionStore(storePath, "test")[sessionKey]?.poolFenceNoticeSentKey).toBeUndefined();
    await payloads[0]?.onDelivered?.();
    expect(sessionStore[sessionKey]?.poolFenceNoticeSentKey).toBeDefined();
    expect(loadSessionStore(storePath, "test")[sessionKey]?.poolFenceNoticeSentKey).toBe(
      sessionStore[sessionKey]?.poolFenceNoticeSentKey,
    );
  });

  it.each([
    ["the owner", false],
    ["an outside contact", true],
  ])("names another model that answered, and the line, to the owner alone: %s", async (_name, contact) => {
    runWithModelFallbackMock.mockImplementationOnce(async ({ run }: RunWithModelFallbackParams) => ({
      result: await run("openai-codex", "gpt-5.2"),
      provider: "openai-codex",
      model: "gpt-5.2",
      attempts: [
        { provider: "anthropic", model: "claude-opus", error: "limit", reason: "rate_limit", dispatched: true },
      ],
    }));
    const { payloads, sessionStore, sessionKey } = await runTurn({ surface: "telegram", verbose: "on", contact });
    const said = [expect.stringContaining("Switched from"), expect.stringContaining("Fallen back to")];
    expect(payloads.map((p) => p.text)).toEqual([...(contact ? [] : said), "ok"]);
    // Kept for the owner's next reply.
    expect(sessionStore[sessionKey]?.repinNoticeSentAt).toBeUndefined();
  });

  it("leaves a web turn alone: the web UI shows the notice itself", async () => {
    const { payloads } = await runTurn({ surface: "webchat" });
    expect(payloads.map((p) => p.text)).toEqual(["ok"]);
  });
});

describe("runReplyAgent replies to an outside contact", () => {
  async function replyTo(sender: "contact" | "owner", verbose: "off" | "on" = "off", stored = false) {
    const sessionEntry = { sessionId: "session", updatedAt: Date.now() } as SessionEntry;
    const sessionStore: Record<string, SessionEntry> = { main: sessionEntry };
    const storePath = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), "player-one-contact-replies-")),
      "sessions.json",
    );
    if (stored) {
      await fs.writeFile(storePath, JSON.stringify(sessionStore), "utf-8");
    }
    const sessionCtx = {
      Provider: "telegram",
      Surface: "telegram",
      OriginatingTo: "chat",
      MessageSid: "msg",
    } as unknown as TemplateContext;
    const followupRun = {
      prompt: "hello",
      summaryLine: "hello",
      enqueuedAt: Date.now(),
      run: {
        agentId: "main",
        agentDir: "/tmp/agent",
        sessionId: "session",
        sessionKey: "main",
        messageProvider: "telegram",
        ...(sender === "owner" ? { senderIsOwner: true, ownerAuthoritySource: "connection" } : {}),
        sessionFile: "/tmp/session.jsonl",
        workspaceDir: "/tmp",
        config: {},
        skillsSnapshot: {},
        provider: "anthropic",
        model: "claude",
        thinkLevel: "low",
        verboseLevel: verbose,
        elevatedLevel: "off",
        bashElevated: { enabled: false, allowed: false, defaultLevel: "off" },
        timeoutMs: 1_000,
        blockReplyBreak: "message_end",
      },
    } as unknown as FollowupRun;
    const reply = await runReplyAgent({
      commandBody: "hello",
      followupRun,
      queueKey: "main",
      resolvedQueue: { mode: "interrupt" } as unknown as QueueSettings,
      shouldSteer: false,
      shouldFollowup: false,
      isActive: false,
      isStreaming: false,
      typing: createMockTypingController(),
      sessionCtx,
      ...(stored ? { sessionEntry, sessionStore, sessionKey: "main", storePath } : {}),
      defaultModel: "anthropic/claude",
      resolvedVerboseLevel: verbose,
      isNewSession: false,
      blockStreamingEnabled: false,
      resolvedBlockStreamingBreak: "message_end",
      shouldInjectGroupIntro: false,
      typingMode: "instant",
    });
    return [reply].flat().map((payload) => payload?.text);
  }

  it.each(["model exploded", "prompt is too long: 250000 tokens", "402 Payment Required: add credits"])(
    "is one fixed sentence when the run throws: %s",
    async (message) => {
      runEmbeddedPiAgentMock.mockRejectedValue(new Error(message));
      expect(await replyTo("contact")).toEqual([CONTACT_FAILURE_TEXT]);
      const [told] = await replyTo("owner");
      expect(told).toBeTruthy();
      expect(told).not.toBe(CONTACT_FAILURE_TEXT);
    },
  );

  it.each(["LLM request rejected: messages.1 is not valid", "HTTP 500: upstream failed", "an error of no known kind"])(
    "is one fixed sentence when the run ends in an error reply: %s",
    async (text) => {
      const ended = { payloads: [{ text, isError: true }], meta: { stopReason: "error" } };
      runEmbeddedPiAgentMock.mockResolvedValue(ended);
      expect(await replyTo("contact")).toEqual([CONTACT_FAILURE_TEXT]);
      expect(await replyTo("owner")).toEqual([text]);
    },
  );

  it.each(["roles must alternate", "function call turn comes immediately after a user turn"])(
    "is one fixed sentence when the chat starts over: %s",
    async (message) => {
      runEmbeddedPiAgentMock.mockRejectedValue(new Error(message));
      expect(await replyTo("contact", "off", true)).toEqual([CONTACT_FAILURE_TEXT]);
      expect(await replyTo("owner", "off", true)).toEqual([expect.stringContaining("I've reset the conversation")]);
    },
  );

  it("is one fixed sentence when the run reports a message ordering error and the chat starts over", async () => {
    const error = { kind: "role_ordering", message: "roles must alternate" };
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [], meta: { error } });
    expect(await replyTo("contact", "off", true)).toEqual([CONTACT_FAILURE_TEXT]);
    expect(await replyTo("owner", "off", true)).toEqual([expect.stringContaining("I've reset the conversation")]);
  });

  it("is the answer alone when a tool failed beside it", async () => {
    const warning = "⚠️ Message to 555 failed";
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [{ text: "ok" }, { text: warning, isError: true }],
      meta: {},
    });
    expect(await replyTo("contact")).toEqual(["ok"]);
    expect(await replyTo("owner")).toEqual(["ok", warning]);
  });

  it("replaces error payloads even when meta.error.message or the first error payload is empty", async () => {
    runEmbeddedPiAgentMock.mockResolvedValue({
      payloads: [
        { text: "", isError: true },
        { text: "anthropic/secret-account: 500", isError: true },
      ],
      meta: { stopReason: "error", error: { kind: "unknown", message: "" } },
    });
    expect(await replyTo("contact")).toEqual([CONTACT_FAILURE_TEXT]);
  });
});
