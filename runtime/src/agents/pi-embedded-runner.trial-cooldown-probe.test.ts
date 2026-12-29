import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  PLAYER_ONE_AI_MODEL_ID,
  PLAYER_ONE_PLAN_REST_REASON,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
  playerOnePlanProfileId,
} from "../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  buildAssistant,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  resetHarnessMocks,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  seedLegacyModelRouting,
  withAgentWorkspace,
} from "./test-helpers/embedded-rotation-harness.js";

const TRIAL_PROFILE = playerOnePlanProfileId("free-trial", "free-trial");

function makeTrialConfig(): PlayerOneConfig {
  return seedLegacyModelRouting({
    agents: {
      defaults: {
        model: {
          primary: `${PLAYER_ONE_TRIAL_PROVIDER_ID}/${PLAYER_ONE_AI_MODEL_ID}`,
          fallbacks: [],
        },
      },
    },
    models: {
      providers: {
        [PLAYER_ONE_TRIAL_PROVIDER_ID]: {
          api: "openai-responses",
          baseUrl: "https://router.example.test",
          models: [
            {
              id: PLAYER_ONE_AI_MODEL_ID,
              name: "Player One AI",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 16_000,
              maxTokens: 2048,
            },
          ],
        },
      },
    },
  } satisfies PlayerOneConfig);
}

let runWithModelFallback: typeof import("./model-fallback.js").runWithModelFallback;
let probeThrottleInternals: typeof import("./model-fallback.js")._probeThrottleInternals;
let recordProfileModelCooldownFn: typeof import("./auth-profiles.js").recordProfileModelCooldown;
let loadAuthProfileStoreForRuntimeFn: typeof import("./auth-profiles/store.js").loadAuthProfileStoreForRuntime;

beforeAll(async () => {
  await loadEmbeddedRunner();
  const fallbackMod = await import("./model-fallback.js");
  runWithModelFallback = fallbackMod.runWithModelFallback;
  probeThrottleInternals = fallbackMod._probeThrottleInternals;
  const authMod = await import("./auth-profiles.js");
  recordProfileModelCooldownFn = authMod.recordProfileModelCooldown;
  const storeMod = await import("./auth-profiles/store.js");
  loadAuthProfileStoreForRuntimeFn = storeMod.loadAuthProfileStoreForRuntime;
});

beforeEach(() => {
  resetHarnessMocks();
  probeThrottleInternals?.trialModelCooldownProbes.clear();
});

afterEach(() => {
  resetHarnessMocks();
  probeThrottleInternals?.trialModelCooldownProbes.clear();
});

describe("runEmbeddedPiAgent – free-trial modelCooldown probe gate", () => {
  it("probes one resting trial account once when allowed and clears modelCooldowns on success", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const now = Date.now();
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            [TRIAL_PROFILE]: {
              type: "api_key",
              provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
              key: "sk-trial-fixture", // secret-scan-ok: inert fixture
              metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
            },
          },
          usageStats: {
            [TRIAL_PROFILE]: {
              lastFailureAt: now - 10 * 60_000,
              modelCooldowns: {
                [PLAYER_ONE_AI_MODEL_ID]: {
                  until: now + 24 * 60 * 60_000,
                  untilGiven: true,
                  reason: "usage_limit_reached",
                },
              },
            },
          },
        }),
      );

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: ["back early"],
          lastAssistant: buildAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "back early" }],
          }),
        }),
      );

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:trial-probe",
        sessionKey: "agent:test:trial-probe",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeTrialConfig(),
        prompt: "hello again",
        provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
        model: PLAYER_ONE_AI_MODEL_ID,
        allowedProfileIds: [TRIAL_PROFILE],
        authProfileIdSource: "auto",
        allowTransientCooldownProbe: true,
        timeoutMs: 5_000,
        runId: "run:trial-probe",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(result.payloads?.[0]?.text ?? "").toContain("back early");
      const stored = JSON.parse(await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf-8")) as {
        usageStats?: Record<string, { modelCooldowns?: Record<string, unknown> }>;
      };
      expect(stored.usageStats?.[TRIAL_PROFILE]?.modelCooldowns).toBeUndefined();
    });
  });

  it("refuses to probe a used-up trial or a billing API key in modelCooldowns", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const now = Date.now();
      // Used-up trial (usageCooldownUntil active) must NEVER probe.
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            [TRIAL_PROFILE]: {
              type: "api_key",
              provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
              key: "sk-trial-fixture", // secret-scan-ok: inert fixture
              metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
            },
          },
          usageStats: {
            [TRIAL_PROFILE]: {
              usageCooldownUntil: now + 24 * 60 * 60_000,
              usageCooldownReason: PLAYER_ONE_PLAN_REST_REASON,
              modelCooldowns: {
                [PLAYER_ONE_AI_MODEL_ID]: {
                  until: now + 24 * 60 * 60_000,
                  untilGiven: true,
                  reason: "usage_limit_reached",
                },
              },
            },
          },
        }),
      );

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:trial-used-up",
          sessionKey: "agent:test:trial-used-up",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeTrialConfig(),
          prompt: "hello",
          provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
          model: PLAYER_ONE_AI_MODEL_ID,
          allowedProfileIds: [TRIAL_PROFILE],
          authProfileIdSource: "auto",
          allowTransientCooldownProbe: true,
          timeoutMs: 5_000,
          runId: "run:trial-used-up",
        }),
      ).rejects.toMatchObject({ name: "PlayerOnePlanUsedUpError" });
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();

      // Billing OpenAI API key in modelCooldowns must NEVER probe.
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" }, // secret-scan-ok: inert fixture
          },
          accountPlace: { "openai:p1": "routable" },
          usageStats: {
            "openai:p1": {
              modelCooldowns: {
                "mock-1": { until: now + 24 * 60 * 60_000, untilGiven: true, reason: "usage_limit_reached" },
              },
            },
          },
        }),
      );

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:billing-model-cooldown",
          sessionKey: "agent:test:billing-model-cooldown",
          sessionFile: path.join(workspaceDir, "session-billing.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig(),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          allowedProfileIds: ["openai:p1"],
          authProfileIdSource: "auto",
          allowTransientCooldownProbe: true,
          timeoutMs: 5_000,
          runId: "run:billing-model-cooldown",
        }),
      ).rejects.toThrow(/No available auth profile/);
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });
  });

  it("keeps pause and backoff in the real run loop on a single-model error reply", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const now = Date.now();
      const statedUntil = now + 24 * 60 * 60_000;
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            [TRIAL_PROFILE]: {
              type: "api_key",
              provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
              key: "sk-trial-fixture", // secret-scan-ok: inert fixture
              metadata: { vaultManaged: "player-one-plan-v1", playerOnePlanId: "free-trial" },
            },
          },
          usageStats: {
            [TRIAL_PROFILE]: {
              lastFailureAt: now - 10 * 60_000,
              modelCooldowns: {
                [PLAYER_ONE_AI_MODEL_ID]: {
                  until: statedUntil,
                  untilGiven: true,
                  reason: "usage_limit_reached",
                },
              },
            },
          },
        }),
      );

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: [],
          lastAssistant: buildAssistant({
            provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
            model: PLAYER_ONE_AI_MODEL_ID,
            stopReason: "error",
            errorMessage: '429 {"error":{"type":"usage_limit_reached"}}',
          }),
        }),
      );

      const cfg = makeTrialConfig();
      const runTurn = (runId: string) =>
        runWithModelFallback({
          cfg,
          fallbacksOverride: [],
          provider: PLAYER_ONE_TRIAL_PROVIDER_ID,
          model: PLAYER_ONE_AI_MODEL_ID,
          agentDir,
          runId,
          run: (provider, model, options) =>
            runEmbeddedPiAgentInline({
              sessionId: `session:${runId}`,
              sessionKey: `agent:test:${runId}`,
              sessionFile: path.join(workspaceDir, `${runId}.jsonl`),
              workspaceDir,
              agentDir,
              config: cfg,
              prompt: "hello",
              provider,
              model,
              allowedProfileIds: options?.allowedProfileIds,
              authProfileIdSource: "auto",
              allowTransientCooldownProbe: options?.allowTransientCooldownProbe,
              timeoutMs: 5_000,
              runId,
            }),
        });

      // Turn 1 probes once, gets a 429 error reply (no throw because no fallbacks exist) -> pause must remain.
      await runTurn("run:trial-real-loop-1");
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      const afterFirst = JSON.parse(await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf-8")) as {
        usageStats?: Record<string, { modelCooldowns?: Record<string, { until?: number; untilGiven?: boolean }> }>;
      };
      expect(afterFirst.usageStats?.[TRIAL_PROFILE]?.modelCooldowns?.[PLAYER_ONE_AI_MODEL_ID]).toMatchObject({
        until: statedUntil,
        untilGiven: true,
      });

      // Turn 2 immediately after (inside the 10m backoff) must skip without calling the provider again.
      await expect(runTurn("run:trial-real-loop-2")).rejects.toThrow();
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });

  it("does not clear a modelCooldown recorded mid-turn when a non-probe turn finishes cleanly", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const now = Date.now();
      const midTurnUntil = now + 60 * 60_000;
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" }, // secret-scan-ok: inert fixture
          },
          accountPlace: { "openai:p1": "routable" },
          usageStats: { "openai:p1": { lastUsed: 1 } },
        }),
      );

      runEmbeddedAttemptMock.mockImplementationOnce(async () => {
        // Simulate a concurrent turn recording a model cooldown while this long non-probe turn is still running.
        const liveStore = loadAuthProfileStoreForRuntimeFn(agentDir);
        await recordProfileModelCooldownFn({
          store: liveStore,
          profileId: "openai:p1",
          modelId: "mock-1",
          until: midTurnUntil,
          untilGiven: true,
          reason: "usage_limit_reached",
          now,
          agentDir,
        });
        return makeAttempt({
          assistantTexts: ["long turn done"],
          lastAssistant: buildAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "long turn done" }],
          }),
        });
      });

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:long-turn",
        sessionKey: "agent:test:long-turn",
        sessionFile: path.join(workspaceDir, "long-turn.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        allowedProfileIds: ["openai:p1"],
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:long-turn",
      });

      expect(result.payloads?.[0]?.text ?? "").toContain("long turn done");
      const stored = JSON.parse(await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf-8")) as {
        usageStats?: Record<string, { modelCooldowns?: Record<string, { until?: number; untilGiven?: boolean }> }>;
      };
      expect(stored.usageStats?.["openai:p1"]?.modelCooldowns?.["mock-1"]).toMatchObject({
        until: midTurnUntil,
        untilGiven: true,
      });
    });
  });
});
