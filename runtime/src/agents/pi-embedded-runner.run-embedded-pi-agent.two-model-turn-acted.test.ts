import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearModelAccountRefusals } from "../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { AgentRunWorkEvent } from "../infra/agent-run-work.js";
import {
  buildAssistant,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

/**
 * Second-model fallback truth: `turnHadBegun` in `runEmbeddedPiAgent` reads
 * `turn-acted.ts` rather than assuming every `resumeFailedTurn` had already
 * acted. A two-model walk where the first model persisted the prompt and was
 * refused without output or tools must leave `turnMayHaveActed` false and must
 * not fire `noteAgentRunWorkStarted`; a turn that wrote words, emitted
 * thinking, called a tool, or continued after a restart with no prior record
 * stays protected.
 */

type Runner = typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
type AttemptParams = { onTurnPersisted?: () => void };

const SESSION_KEY = "agent:main:chat:two-model-turn-acted";

function twoModelConfig(): PlayerOneConfig {
  const base = makeConfig({ fallbacks: ["anthropic/claude-opus-4-6"] });
  return {
    ...base,
    agents: {
      ...base.agents,
      list: [{ id: "main" }],
    },
  };
}

async function writeSingleAccountPerProvider(agentDir: string): Promise<void> {
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" },
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-anth" },
      },
      accountPlace: {
        "openai:p1": "routable",
        "anthropic:default": "routable",
      },
      order: {
        openai: ["openai:p1"],
        anthropic: ["anthropic:default"],
      },
      usageStats: {
        "openai:p1": { lastUsed: 1 },
        "anthropic:default": { lastUsed: 2 },
      },
    }),
  );
}

describe("two-model fallback turnHadBegun tracks turn-acted.ts", () => {
  let runEmbeddedPiAgent: Runner;
  let turnActed: typeof import("./no-answer/turn-acted.js");
  let runWork: typeof import("../infra/agent-run-work.js");

  beforeAll(async () => {
    ({ runEmbeddedPiAgent } = await loadEmbeddedRunner());
    turnActed = await import("./no-answer/turn-acted.js");
    runWork = await import("../infra/agent-run-work.js");
  });

  beforeEach(() => {
    resetHarnessMocks();
    clearModelAccountRefusals();
    runWork.resetAgentRunWorkListenersForTest();
  });

  afterEach(() => {
    clearModelAccountRefusals();
    runWork.resetAgentRunWorkListenersForTest();
  });

  it("keeps turnMayHaveActed false and does not fire workStarted when both models refuse before any output or tool", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeSingleAccountPerProvider(agentDir);
      const cfg = twoModelConfig();
      const runId = "run-two-model-refused-clean";
      turnActed.forgetTurnActed(runId);
      const workEvents: AgentRunWorkEvent[] = [];
      const unsubscribe = runWork.onAgentRunWorkStarted((evt) => {
        if (evt.runId === runId) {
          workEvents.push(evt);
        }
      });

      try {
        // Model 1 persists the user prompt, then the provider refuses (503) with no output or tool calls.
        runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "503 Service Unavailable: upstream overloaded",
            }),
          });
        });

        await expect(
          runEmbeddedPiAgent({
            sessionId: "sid-two-model-clean",
            sessionKey: SESSION_KEY,
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "openai",
            model: "mock-1",
            authProfileId: "openai:p1",
            authProfileIdSource: "auto",
            callerHasFallbacks: true,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:main:sender",
              sourceTool: "teammate",
              origin: "operator",
            },
            timeoutMs: 5_000,
            runId,
          }),
        ).rejects.toThrow();

        expect(turnActed.turnMayHaveActed(runId, true)).toBe(false);
        expect(workEvents).toEqual([]);

        // Model 2 resumes the persisted turn, then the provider refuses (403 plan) with no output or tool calls.
        runEmbeddedAttemptMock.mockImplementation(async () =>
          makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "403 The 'claude-opus-4-6' model is not supported on your plan.",
            }),
          }),
        );

        await expect(
          runEmbeddedPiAgent({
            sessionId: "sid-two-model-clean",
            sessionKey: SESSION_KEY,
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "anthropic",
            model: "claude-opus-4-6",
            authProfileId: "anthropic:default",
            authProfileIdSource: "auto",
            isFallbackRetry: true,
            resumeFailedTurn: true,
            callerHasFallbacks: true,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:main:sender",
              sourceTool: "teammate",
              origin: "operator",
            },
            timeoutMs: 5_000,
            runId,
          }),
        ).rejects.toThrow();

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
        expect(turnActed.turnMayHaveActed(runId, true)).toBe(false);
        expect(workEvents).toEqual([]);
      } finally {
        unsubscribe();
        turnActed.forgetTurnActed(runId);
      }
    });
  });

  it.each([
    {
      label: "wrote words",
      firstAttempt: () =>
        makeAttempt({
          preContentRetriesExhausted: true,
          assistantTexts: ["partial reply"],
          lastAssistant: buildAssistant({
            stopReason: "error",
            content: [{ type: "text", text: "partial reply" }],
            errorMessage: "503 Service Unavailable",
          }),
        }),
      expectedKind: "answer" as const,
    },
    {
      label: "called a tool",
      firstAttempt: () =>
        makeAttempt({
          preContentRetriesExhausted: true,
          toolMetas: [{ toolName: "read" }],
          lastAssistant: buildAssistant({
            stopReason: "error",
            content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }],
            errorMessage: "503 Service Unavailable",
          }),
        }),
      expectedKind: "tool" as const,
    },
    {
      label: "emitted thinking",
      firstAttempt: () =>
        makeAttempt({
          preContentRetriesExhausted: true,
          lastAssistant: buildAssistant({
            stopReason: "error",
            content: [{ type: "thinking", thinking: "planning steps" }],
            errorMessage: "503 Service Unavailable",
          }),
        }),
      expectedKind: "answer" as const,
    },
  ])("stays protected when model 1 $label before failing", async ({ label, firstAttempt, expectedKind }) => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeSingleAccountPerProvider(agentDir);
      const cfg = twoModelConfig();
      const runId = `run-two-model-${label.replaceAll(" ", "-")}`;
      turnActed.forgetTurnActed(runId);
      const workEvents: AgentRunWorkEvent[] = [];
      const unsubscribe = runWork.onAgentRunWorkStarted((evt) => {
        if (evt.runId === runId) {
          workEvents.push(evt);
        }
      });

      try {
        runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return firstAttempt();
        });

        await expect(
          runEmbeddedPiAgent({
            sessionId: "sid-two-model-acted",
            sessionKey: SESSION_KEY,
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "openai",
            model: "mock-1",
            authProfileId: "openai:p1",
            authProfileIdSource: "auto",
            callerHasFallbacks: true,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:main:sender",
              sourceTool: "teammate",
              origin: "operator",
            },
            timeoutMs: 5_000,
            runId,
          }),
        ).rejects.toThrow();

        expect(turnActed.turnMayHaveActed(runId, true)).toBe(true);
        expect(workEvents[0]?.kind).toBe(expectedKind);

        runEmbeddedAttemptMock.mockImplementation(async () =>
          makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "503 Service Unavailable",
            }),
          }),
        );

        await expect(
          runEmbeddedPiAgent({
            sessionId: "sid-two-model-acted",
            sessionKey: SESSION_KEY,
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "anthropic",
            model: "claude-opus-4-6",
            authProfileId: "anthropic:default",
            authProfileIdSource: "auto",
            isFallbackRetry: true,
            resumeFailedTurn: true,
            callerHasFallbacks: true,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:main:sender",
              sourceTool: "teammate",
              origin: "operator",
            },
            timeoutMs: 5_000,
            runId,
          }),
        ).rejects.toThrow();

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
        expect(turnActed.turnMayHaveActed(runId, true)).toBe(true);
        expect(workEvents.length).toBeGreaterThanOrEqual(2);
      } finally {
        unsubscribe();
        turnActed.forgetTurnActed(runId);
      }
    });
  });

  it("still treats a restart continuation with no prior turn-acted record as begun", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeSingleAccountPerProvider(agentDir);
      const cfg = twoModelConfig();
      const runId = "run-restart-resume-protected";
      turnActed.forgetTurnActed(runId);
      const workEvents: AgentRunWorkEvent[] = [];
      const unsubscribe = runWork.onAgentRunWorkStarted((evt) => {
        if (evt.runId === runId) {
          workEvents.push(evt);
        }
      });

      try {
        runEmbeddedAttemptMock.mockImplementation(async () =>
          makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "503 Service Unavailable",
            }),
          }),
        );

        await expect(
          runEmbeddedPiAgent({
            sessionId: "sid-restart-resume",
            sessionKey: SESSION_KEY,
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "openai",
            model: "mock-1",
            authProfileId: "openai:p1",
            authProfileIdSource: "auto",
            resumeFailedTurn: true,
            callerHasFallbacks: true,
            inputProvenance: {
              kind: "internal_system",
              sourceTool: "gateway-restart",
              origin: "operator",
            },
            timeoutMs: 5_000,
            runId,
          }),
        ).rejects.toThrow();

        expect(turnActed.turnMayHaveActed(runId, true)).toBe(true);
        expect(workEvents).toEqual([{ runId, kind: "answer" }]);
      } finally {
        unsubscribe();
        turnActed.forgetTurnActed(runId);
      }
    });
  });

  it("poisons refusal hold when account 1 times out and account 2 then refuses (429/503)", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" },
            "openai:p2": { type: "api_key", provider: "openai", key: "sk-two" },
          },
          order: { openai: ["openai:p1", "openai:p2"] },
          usageStats: {
            "openai:p1": { lastUsed: 1 },
            "openai:p2": { lastUsed: 2 },
          },
        }),
      );
      const singleModelCfg: PlayerOneConfig = {
        ...makeConfig({ fallbacks: [] }),
        agents: { ...makeConfig({ fallbacks: [] }).agents, list: [{ id: "main" }] },
      };
      const runId = "run-two-accounts-timeout-then-refusal";
      turnActed.forgetTurnActed(runId);
      const releaseWatch = runWork.markAgentRunWorkWatched(runId);
      let attemptCount = 0;

      try {
        runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
          attemptCount += 1;
          (raw as AttemptParams).onTurnPersisted?.();
          if (attemptCount === 1) {
            return makeAttempt({
              preContentRetriesExhausted: true,
              timedOut: true,
              lastAssistant: buildAssistant({
                stopReason: "error",
                errorMessage: "408 Request Timeout",
              }),
            });
          }
          return makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "429 Rate limit reached",
            }),
          });
        });

        await runEmbeddedPiAgent({
          sessionId: "sid-two-accounts-spoiled",
          sessionKey: SESSION_KEY,
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: singleModelCfg,
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:main:sender",
            sourceTool: "teammate",
            origin: "operator",
          },
          timeoutMs: 5_000,
          runId,
        });

        expect(attemptCount).toBe(2);
        expect(runWork.readAgentRunRefusedBeforeWork(runId)).toBeUndefined();
      } finally {
        releaseWatch();
        turnActed.forgetTurnActed(runId);
      }
    });
  });

  it("poisons refusal hold when lastAssistant carries a thinking block (even empty/signature-only)", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeSingleAccountPerProvider(agentDir);
      const singleModelCfg: PlayerOneConfig = {
        ...makeConfig({ fallbacks: [] }),
        agents: { ...makeConfig({ fallbacks: [] }).agents, list: [{ id: "main" }] },
      };
      const runId = "run-signature-only-thinking";
      turnActed.forgetTurnActed(runId);
      const releaseWatch = runWork.markAgentRunWorkWatched(runId);
      try {
        runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              content: [{ type: "thinking", thinking: "" }],
              errorMessage: "503 Service Unavailable",
            }),
          });
        });

        await runEmbeddedPiAgent({
          sessionId: "sid-sig-thinking",
          sessionKey: SESSION_KEY,
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: singleModelCfg,
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:main:sender",
            sourceTool: "teammate",
            origin: "operator",
          },
          timeoutMs: 5_000,
          runId,
        });

        expect(runWork.readAgentRunRefusedBeforeWork(runId)).toBeUndefined();
      } finally {
        releaseWatch();
        turnActed.forgetTurnActed(runId);
      }
    });
  });

  it("handles two-model 429 plan limit when both accounts are already resting without marking work started", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const futureReset = Date.now() + 300_000;
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" },
            "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-anth" },
          },
          accountPlace: {
            "openai:p1": "routable",
            "anthropic:default": "routable",
          },
          order: {
            openai: ["openai:p1"],
            anthropic: ["anthropic:default"],
          },
          usageStats: {
            "openai:p1": { lastUsed: 1, cooldownUntil: futureReset },
            "anthropic:default": { lastUsed: 2, cooldownUntil: futureReset },
          },
        }),
      );
      const cfg = twoModelConfig();
      const runId = "run-two-model-429-resting";
      turnActed.forgetTurnActed(runId);
      const workEvents: AgentRunWorkEvent[] = [];
      const unsubscribe = runWork.onAgentRunWorkStarted((evt) => {
        if (evt.runId === runId) {
          workEvents.push(evt);
        }
      });
      const releaseWatch = runWork.markAgentRunWorkWatched(runId);

      try {
        runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "429 Rate limit reached for plan",
            }),
          });
        });

        await expect(
          runEmbeddedPiAgent({
            sessionId: "sid-429-resting",
            sessionKey: SESSION_KEY,
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "openai",
            model: "mock-1",
            authProfileId: "openai:p1",
            authProfileIdSource: "auto",
            allowTransientCooldownProbe: true,
            callerHasFallbacks: true,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:main:sender",
              sourceTool: "teammate",
              origin: "operator",
            },
            timeoutMs: 5_000,
            runId,
          }),
        ).rejects.toThrow();

        expect(workEvents).toEqual([]);
        expect(runWork.readAgentRunRefusedBeforeWork(runId)).toEqual({ reason: "rate_limit", held: false });

        await expect(
          runEmbeddedPiAgent({
            sessionId: "sid-429-resting",
            sessionKey: SESSION_KEY,
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "anthropic",
            model: "claude-opus-4-6",
            authProfileId: "anthropic:default",
            authProfileIdSource: "auto",
            isFallbackRetry: true,
            resumeFailedTurn: true,
            allowTransientCooldownProbe: true,
            callerHasFallbacks: true,
            inputProvenance: {
              kind: "inter_session",
              sourceSessionKey: "agent:main:sender",
              sourceTool: "teammate",
              origin: "operator",
            },
            timeoutMs: 5_000,
            runId,
          }),
        ).rejects.toThrow();

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
        expect(workEvents).toEqual([]);
        expect(runWork.readAgentRunRefusedBeforeWork(runId)).toEqual({ reason: "rate_limit", held: false });
      } finally {
        releaseWatch();
        unsubscribe();
        turnActed.forgetTurnActed(runId);
      }
    });
  });

  it("poisons refusal hold on 408/timeout/unknown and suppresses premature teammate overloadedEnd while watched", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeSingleAccountPerProvider(agentDir);
      const singleModelCfg: PlayerOneConfig = {
        ...makeConfig({ fallbacks: [] }),
        agents: { ...makeConfig({ fallbacks: [] }).agents, list: [{ id: "main" }] },
      };

      // 1-model 503 watched: recorded as refusal, and teammate overloadedEnd suppressed.
      const runOverloaded = "run-one-model-overloaded-watched";
      const releaseOverloaded = runWork.markAgentRunWorkWatched(runOverloaded);
      const lifecycleEvents: Array<Record<string, unknown>> = [];
      try {
        runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "529 Overloaded",
            }),
          });
        });

        await runEmbeddedPiAgent({
          sessionId: "sid-one-model-overloaded",
          sessionKey: SESSION_KEY,
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: singleModelCfg,
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:main:sender",
            sourceTool: "teammate",
            origin: "operator",
          },
          onAgentEvent: (evt) => {
            if (evt.stream === "lifecycle" && evt.data?.phase === "error") {
              lifecycleEvents.push(evt.data);
            }
          },
          timeoutMs: 5_000,
          runId: runOverloaded,
        });

        expect(runWork.readAgentRunRefusedBeforeWork(runOverloaded)).toEqual({ reason: "overloaded", held: false });
        expect(lifecycleEvents.every((d) => d.overloadedEnd === undefined)).toBe(true);
      } finally {
        releaseOverloaded();
        turnActed.forgetTurnActed(runOverloaded);
      }

      // 1-model 408 timeout watched: poisoned (not held).
      const runTimeout = "run-one-model-408-watched";
      const releaseTimeout = runWork.markAgentRunWorkWatched(runTimeout);
      try {
        runEmbeddedAttemptMock.mockImplementation(async (raw: unknown) => {
          (raw as AttemptParams).onTurnPersisted?.();
          return makeAttempt({
            preContentRetriesExhausted: true,
            timedOut: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "408 Request Timeout",
            }),
          });
        });

        await runEmbeddedPiAgent({
          sessionId: "sid-one-model-408",
          sessionKey: SESSION_KEY,
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: singleModelCfg,
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:main:sender",
            sourceTool: "teammate",
            origin: "operator",
          },
          timeoutMs: 5_000,
          runId: runTimeout,
        });

        expect(runWork.readAgentRunRefusedBeforeWork(runTimeout)).toBeUndefined();
      } finally {
        releaseTimeout();
        turnActed.forgetTurnActed(runTimeout);
      }
    });
  });
});
