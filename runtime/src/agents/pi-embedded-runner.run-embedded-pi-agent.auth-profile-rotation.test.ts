import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelAccountRefusals } from "../canon/model-account-refusal.js";
import type { PlayerOneConfig } from "../config/config.js";
import { redactIdentifier } from "../logging/redact-identifier.js";
import type { AuthProfileFailureReason } from "./auth-profiles.js";
import {
  buildAssistant,
  computeBackoffMock,
  installRefusingFetch,
  loadEmbeddedRunner,
  makeAttempt,
  makeConfig,
  mockSingleSuccessfulAttempt,
  readUsageStats,
  resetHarnessMocks,
  resolveCopilotApiTokenMock,
  runAutoPinnedOpenAiTurn,
  runEmbeddedAttemptMock,
  runEmbeddedPiAgentInline,
  seedLegacyModelRouting,
  sleepWithAbortMock,
  withAgentWorkspace as harnessWithAgentWorkspace,
  writeAuthStore,
} from "./test-helpers/embedded-rotation-harness.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

// Pass-through spies on what the runner hands the session's row at the turn's
// end, and on the placer's verdict it hands over. Both delegate to the real
// modules, so every other case here runs as before. vi.mock survives the
// harness's vi.resetModules, and its factory runs again for the fresh graph.
type PlacedAccountMovedAtLimit = typeof import("./auth-profiles/place-session-account.js").placedAccountMovedAtLimit;
type PersistSessionLastTurnParams = Parameters<
  typeof import("./pi-embedded-runner/run/session-last-turn-store.js").persistSessionLastTurn
>[0];
const placementSpies = vi.hoisted(() => ({
  placedAccountMovedAtLimit: vi.fn<PlacedAccountMovedAtLimit>(),
  persistSessionLastTurn: vi.fn<(params: PersistSessionLastTurnParams) => void>(),
  persistSessionAccountMove:
    vi.fn<(params: { from: string; to: string; cause: string; sessionKey?: string }) => void>(),
}));

vi.mock("./auth-profiles/place-session-account.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/place-session-account.js")>();
  placementSpies.placedAccountMovedAtLimit.mockImplementation(actual.placedAccountMovedAtLimit);
  return { ...actual, placedAccountMovedAtLimit: placementSpies.placedAccountMovedAtLimit };
});

type PlaceMovingSession = typeof import("./auth-profiles/place-moving-session.js").placeMovingSession;
const moverSpies = vi.hoisted(() => ({ placeMovingSession: vi.fn<PlaceMovingSession>() }));

vi.mock("./auth-profiles/place-moving-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/place-moving-session.js")>();
  moverSpies.placeMovingSession.mockImplementation(actual.placeMovingSession);
  return { ...actual, placeMovingSession: moverSpies.placeMovingSession };
});

// Off for every other case: the provider then allows moves between its accounts, as its real catalogue file does.
const oneAccountProvider = vi.hoisted(() => ({ id: undefined as string | undefined }));

vi.mock("../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) => {
      const account = actual.curatedProviderAccount(provider);
      return provider === oneAccountProvider.id ? { ...account, noAccountRotation: true as const } : account;
    },
  };
});

type PlanOwnStopMatcher = typeof import("./auth-profiles/plan-own-stop.js").planOwnStopMatcher;
const planStopSpies = vi.hoisted(() => ({
  planOwnStopMatcher: vi.fn<PlanOwnStopMatcher>(),
  realPlanOwnStopMatcher: undefined as PlanOwnStopMatcher | undefined,
}));

vi.mock("./auth-profiles/plan-own-stop.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/plan-own-stop.js")>();
  planStopSpies.realPlanOwnStopMatcher = actual.planOwnStopMatcher;
  planStopSpies.planOwnStopMatcher.mockImplementation(actual.planOwnStopMatcher);
  return { ...actual, planOwnStopMatcher: planStopSpies.planOwnStopMatcher };
});

vi.mock("./pi-embedded-runner/run/session-last-turn-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pi-embedded-runner/run/session-last-turn-store.js")>();
  return {
    ...actual,
    persistSessionLastTurn: async (params: PersistSessionLastTurnParams) => {
      placementSpies.persistSessionLastTurn(params);
      return await actual.persistSessionLastTurn(params);
    },
    persistSessionAccountMove: async (params: Parameters<typeof actual.persistSessionAccountMove>[0]) => {
      placementSpies.persistSessionAccountMove(params);
      return await actual.persistSessionAccountMove(params);
    },
  };
});

const REVOKED_OAUTH_ERROR = "Encountered invalidated oauth token for user, failing request";

let _runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let unregisterLogTransport: (() => void) | undefined;
let registerLogTransportFn: typeof import("../logging/logger.js").registerLogTransport;
let resetLoggerFn: typeof import("../logging/logger.js").resetLogger;
let setLoggerOverrideFn: typeof import("../logging/logger.js").setLoggerOverride;
const originalFetch = globalThis.fetch;

beforeAll(async () => {
  const loaded = await loadEmbeddedRunner();
  _runEmbeddedPiAgent = loaded.runEmbeddedPiAgent;
  registerLogTransportFn = loaded.logger.registerLogTransport;
  resetLoggerFn = loaded.logger.resetLogger;
  setLoggerOverrideFn = loaded.logger.setLoggerOverride;
  // The turns load the openai plugin. Through the loader that is a cold jiti
  // transpile of extensions/openai and the runtime graph behind it, which took
  // "#498" past 120 s on a gate (T-1207). The loader takes the module vitest
  // imports here instead (vitest-source-plugin-load.ts); the registry is
  // process-wide, so it outlives the harness's module reset.
  const [{ registerVitestBundledPluginModules }, openaiModule] = await Promise.all([
    import("../plugins/vitest-source-plugin-load.js"),
    import("../../extensions/openai/index.js"),
  ]);
  registerVitestBundledPluginModules([
    { source: fileURLToPath(new URL("../../extensions/openai/index.ts", import.meta.url)), module: openaiModule },
  ]);
});

afterAll(async () => {
  (await import("../plugins/vitest-source-plugin-load.js")).clearVitestBundledPluginModules();
});

beforeEach(() => {
  vi.useRealTimers();
  resetHarnessMocks();
  globalThis.fetch = installRefusingFetch();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  unregisterLogTransport?.();
  unregisterLogTransport = undefined;
  setLoggerOverrideFn(null);
  resetLoggerFn();
});

// The router keeps a chain row only for a connected provider (#1000), and it
// reads stored accounts from the coding agent dir. These tests keep their
// accounts in their own agentDir, so point that dir at it: openai is then
// connected exactly when the test stored an openai account, and the fallback
// predicate sees the chain the test declared.
function useAgentDirForRouting(agentDir: string): void {
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", agentDir);
}

function withAgentWorkspace<T>(run: (ctx: { agentDir: string; workspaceDir: string }) => Promise<T>) {
  return harnessWithAgentWorkspace(async (ctx) => {
    useAgentDirForRouting(ctx.agentDir);
    return await run(ctx);
  });
}

// Seeded like makeConfig: the router reads chains from the routing store, not
// from cfg, so an unseeded config declares an agent chain nothing can resolve.
// Without this the agent-scope fallback predicate is false and the run throws a
// raw Error instead of the FailoverError this test is about (#504).
const makeAgentOverrideOnlyFallbackConfig = (agentId: string): PlayerOneConfig =>
  seedLegacyModelRouting({
    agents: {
      defaults: {
        model: {
          // Declares the primary but NOT any fallbacks, which is the shape this
          // test is named for. Without a primary the migration falls back to
          // legacyImplicitPrimary and heads the chain with the PLATFORM default
          // (anthropic/claude-opus-4-8) -- a model this config never defines --
          // so the run's own openai/mock-1 is absent from its chain and resolves
          // zero fallbacks. Measured migrated chain before this line:
          //   main: ["anthropic/claude-opus-4-8"]
          //   agent-support: ["anthropic/claude-opus-4-8", "openai/mock-2"]
          primary: "openai/mock-1",
          fallbacks: [],
        },
      },
      list: [
        {
          id: agentId,
          model: {
            fallbacks: ["openai/mock-2"],
          },
        },
      ],
    },
    models: {
      providers: {
        openai: {
          api: "openai-responses",
          baseUrl: "https://example.com",
          models: [
            {
              id: "mock-1",
              name: "Mock 1",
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

const copilotModelId = "gpt-4o";

const makeCopilotConfig = (): PlayerOneConfig =>
  ({
    models: {
      providers: {
        "github-copilot": {
          api: "openai-responses",
          baseUrl: "https://api.copilot.example",
          models: [
            {
              id: copilotModelId,
              name: "Copilot GPT-4o",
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
  }) satisfies PlayerOneConfig;

const writeCopilotAuthStore = async (agentDir: string, token = "gh-token") => {
  const authPath = path.join(agentDir, "auth-profiles.json");
  const payload = {
    version: 1,
    profiles: {
      "github-copilot:github": { type: "token", provider: "github-copilot", token },
    },
  };
  await fs.writeFile(authPath, JSON.stringify(payload));
};

const buildCopilotAssistant = (overrides: Partial<AssistantMessage> = {}) =>
  buildAssistant({ provider: "github-copilot", model: copilotModelId, ...overrides });

const mockFailedThenSuccessfulAttempt = (errorMessage = "rate limit") => {
  runEmbeddedAttemptMock
    .mockImplementationOnce(async (rawParams) => {
      (rawParams as { onTurnPersisted?: () => void }).onTurnPersisted?.();
      return makeAttempt({
        assistantTexts: [],
        lastAssistant: buildAssistant({
          stopReason: "error",
          errorMessage,
        }),
      });
    })
    .mockResolvedValueOnce(
      makeAttempt({
        assistantTexts: ["ok"],
        lastAssistant: buildAssistant({
          stopReason: "stop",
          content: [{ type: "text", text: "ok" }],
        }),
      }),
    );
};

const mockPromptErrorThenSuccessfulAttempt = (errorMessage: string, firstTurnPersisted = true) => {
  runEmbeddedAttemptMock
    .mockImplementationOnce(async (rawParams) => {
      if (firstTurnPersisted) {
        (rawParams as { onTurnPersisted?: () => void }).onTurnPersisted?.();
      }
      return makeAttempt({
        promptError: new Error(errorMessage),
      });
    })
    .mockResolvedValueOnce(
      makeAttempt({
        assistantTexts: ["ok"],
        lastAssistant: buildAssistant({
          stopReason: "stop",
          content: [{ type: "text", text: "ok" }],
        }),
      }),
    );
};

async function expectProfileP2UsageUnchanged(agentDir: string) {
  const usageStats = await readUsageStats(agentDir);
  expect(usageStats["openai:p2"]?.lastUsed).toBe(2);
}

async function runAutoPinnedRotationCase(params: {
  errorMessage: string;
  sessionKey: string;
  runId: string;
  authProfileIdSource?: "auto" | "user";
  keepSessionAccount?: true;
}) {
  runEmbeddedAttemptMock.mockReset();
  return withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
    await writeAuthStore(agentDir);
    mockFailedThenSuccessfulAttempt(params.errorMessage);
    await runAutoPinnedOpenAiTurn({
      agentDir,
      workspaceDir,
      sessionKey: params.sessionKey,
      runId: params.runId,
      authProfileIdSource: params.authProfileIdSource,
      ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
    });

    expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
    const usageStats = await readUsageStats(agentDir);
    return { usageStats };
  });
}

async function runAutoPinnedPromptErrorRotationCase(params: {
  errorMessage: string;
  sessionKey: string;
  runId: string;
}) {
  runEmbeddedAttemptMock.mockReset();
  return withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
    await writeAuthStore(agentDir);
    mockPromptErrorThenSuccessfulAttempt(params.errorMessage);
    await runAutoPinnedOpenAiTurn({
      agentDir,
      workspaceDir,
      sessionKey: params.sessionKey,
      runId: params.runId,
    });

    expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
    const usageStats = await readUsageStats(agentDir);
    return { usageStats };
  });
}

function expectInitialPromptThenFailedTurnContinuation() {
  const firstAttempt = runEmbeddedAttemptMock.mock.calls[0]?.[0] as
    | { resumeFailedTurn?: boolean; fallbackTransition?: unknown }
    | undefined;
  const secondAttempt = runEmbeddedAttemptMock.mock.calls[1]?.[0] as
    | { resumeFailedTurn?: boolean; fallbackTransition?: unknown }
    | undefined;
  expect(firstAttempt).toMatchObject({ resumeFailedTurn: false });
  expect(secondAttempt).toMatchObject({ resumeFailedTurn: true });
  expect(firstAttempt?.fallbackTransition).toBeUndefined();
  expect(secondAttempt?.fallbackTransition).toBeUndefined();
}

function mockSingleErrorAttempt(params: { errorMessage: string; provider?: string; model?: string }) {
  runEmbeddedAttemptMock.mockResolvedValueOnce(
    makeAttempt({
      assistantTexts: [],
      lastAssistant: buildAssistant({
        stopReason: "error",
        errorMessage: params.errorMessage,
        ...(params.provider ? { provider: params.provider } : {}),
        ...(params.model ? { model: params.model } : {}),
      }),
    }),
  );
}

async function withTimedAgentWorkspace<T>(
  run: (ctx: { agentDir: string; workspaceDir: string; now: number }) => Promise<T>,
) {
  vi.useFakeTimers();
  try {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-"));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-"));
    const now = Date.now();
    vi.setSystemTime(now);
    useAgentDirForRouting(agentDir);

    try {
      return await run({ agentDir, workspaceDir, now });
    } finally {
      await fs.rm(agentDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  } finally {
    vi.useRealTimers();
  }
}

async function runTurnWithCooldownSeed(params: {
  sessionKey: string;
  runId: string;
  authProfileId: string | undefined;
  authProfileIdSource: "auto" | "user";
}) {
  return await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
    await writeAuthStore(agentDir, {
      usageStats: {
        "openai:p1": { lastUsed: 1, cooldownUntil: now + 60 * 60 * 1000 },
        "openai:p2": { lastUsed: 2 },
      },
    });
    mockSingleSuccessfulAttempt();

    await runEmbeddedPiAgentInline({
      sessionId: "session:test",
      sessionKey: params.sessionKey,
      sessionFile: path.join(workspaceDir, "session.jsonl"),
      workspaceDir,
      agentDir,
      config: makeConfig(),
      prompt: "hello",
      provider: "openai",
      model: "mock-1",
      authProfileId: params.authProfileId,
      authProfileIdSource: params.authProfileIdSource,
      timeoutMs: 5_000,
      runId: params.runId,
    });

    expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    return { usageStats: await readUsageStats(agentDir), now };
  });
}

describe("runEmbeddedPiAgent auth profile rotation", () => {
  it("refreshes copilot token after auth error and retries once", async () => {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-"));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-"));
    try {
      await writeCopilotAuthStore(agentDir);
      const now = Date.now();

      resolveCopilotApiTokenMock
        .mockResolvedValueOnce({
          token: "copilot-initial",
          // Keep expiry beyond the runtime refresh margin so the test only
          // exercises auth-error refresh, not the background scheduler.
          expiresAt: now + 10 * 60 * 1000,
          source: "mock",
          baseUrl: "https://api.copilot.example",
        })
        .mockResolvedValueOnce({
          token: "copilot-refresh",
          expiresAt: now + 60 * 60 * 1000,
          source: "mock",
          baseUrl: "https://api.copilot.example",
        });

      runEmbeddedAttemptMock
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            lastAssistant: buildCopilotAssistant({
              stopReason: "error",
              errorMessage: "unauthorized",
            }),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: ["ok"],
            lastAssistant: buildCopilotAssistant({
              stopReason: "stop",
              content: [{ type: "text", text: "ok" }],
            }),
          }),
        );

      await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:copilot-auth-error",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeCopilotConfig(),
        prompt: "hello",
        provider: "github-copilot",
        model: copilotModelId,
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:copilot-auth-error",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      expect(resolveCopilotApiTokenMock).toHaveBeenCalledTimes(2);
    } finally {
      await fs.rm(agentDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("allows another auth refresh after a successful retry", async () => {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-"));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-"));
    try {
      await writeCopilotAuthStore(agentDir);
      const now = Date.now();

      resolveCopilotApiTokenMock
        .mockResolvedValueOnce({
          token: "copilot-initial",
          // Avoid an immediate scheduled refresh racing the explicit auth retry.
          expiresAt: now + 10 * 60 * 1000,
          source: "mock",
          baseUrl: "https://api.copilot.example",
        })
        .mockResolvedValueOnce({
          token: "copilot-refresh-1",
          expiresAt: now + 10 * 60 * 1000,
          source: "mock",
          baseUrl: "https://api.copilot.example",
        })
        .mockResolvedValueOnce({
          token: "copilot-refresh-2",
          expiresAt: now + 40 * 60 * 1000,
          source: "mock",
          baseUrl: "https://api.copilot.example",
        });

      runEmbeddedAttemptMock
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            lastAssistant: buildCopilotAssistant({
              stopReason: "error",
              errorMessage: "401 unauthorized",
            }),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            promptError: new Error("supported values are: low, medium"),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            lastAssistant: buildCopilotAssistant({
              stopReason: "error",
              errorMessage: "token has expired",
            }),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: ["ok"],
            lastAssistant: buildCopilotAssistant({
              stopReason: "stop",
              content: [{ type: "text", text: "ok" }],
            }),
          }),
        );

      await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:copilot-auth-repeat",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeCopilotConfig(),
        prompt: "hello",
        provider: "github-copilot",
        model: copilotModelId,
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:copilot-auth-repeat",
      });
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(4);
      expect(resolveCopilotApiTokenMock).toHaveBeenCalledTimes(3);
    } finally {
      await fs.rm(agentDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("does not reschedule copilot refresh after shutdown", async () => {
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-"));
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-"));
    vi.useFakeTimers();
    try {
      await writeCopilotAuthStore(agentDir);
      const now = Date.now();
      vi.setSystemTime(now);

      resolveCopilotApiTokenMock.mockResolvedValue({
        token: "copilot-initial",
        expiresAt: now + 60 * 60 * 1000,
        source: "mock",
        baseUrl: "https://api.copilot.example",
      });

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: ["ok"],
          lastAssistant: buildCopilotAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "ok" }],
          }),
        }),
      );

      const runPromise = runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:copilot-shutdown",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeCopilotConfig(),
        prompt: "hello",
        provider: "github-copilot",
        model: copilotModelId,
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:copilot-shutdown",
      });

      await vi.advanceTimersByTimeAsync(1);
      await runPromise;
      const refreshCalls = resolveCopilotApiTokenMock.mock.calls.length;

      await vi.advanceTimersByTimeAsync(2 * 60 * 1000);

      expect(resolveCopilotApiTokenMock.mock.calls.length).toBe(refreshCalls);
    } finally {
      vi.useRealTimers();
      await fs.rm(agentDir, { recursive: true, force: true });
      await fs.rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("rotates for auto-pinned profiles across retryable stream failures", async () => {
    const { usageStats } = await runAutoPinnedRotationCase({
      errorMessage: "rate limit",
      sessionKey: "agent:test:auto",
      runId: "run:auto",
    });
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
    expectInitialPromptThenFailedTurnContinuation();
  });

  it("rotates a user-pinned profile after a revoked OAuth token", async () => {
    const { usageStats } = await runAutoPinnedRotationCase({
      errorMessage: REVOKED_OAUTH_ERROR,
      sessionKey: "agent:test:revoked-oauth-rotation",
      runId: "run:revoked-oauth-rotation",
      authProfileIdSource: "user",
    });

    expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
    expect(runEmbeddedAttemptMock.mock.calls[0]?.[0]).toMatchObject({
      authProfileId: "openai:p1",
      authProfileIdSource: "user",
    });
    expect(runEmbeddedAttemptMock.mock.calls[1]?.[0]).toMatchObject({
      authProfileId: "openai:p2",
      authProfileIdSource: "auto",
    });
    expect(usageStats["openai:p1"]).toMatchObject({
      lastUsed: 1,
      disabledReason: "auth_permanent",
    });
    expect(typeof usageStats["openai:p1"]?.disabledUntil).toBe("number");
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
    expectInitialPromptThenFailedTurnContinuation();
  });

  it("rescues a stale-token auth failure in place: same profile retries, nothing benches (#498)", async () => {
    runEmbeddedAttemptMock.mockReset();
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const authPath = path.join(agentDir, "auth-profiles.json");
      // The lie shape: the store claims a week of validity while the provider
      // rejects the access token. The refresh chain is alive.
      const weekOut = Date.now() + 7 * 24 * 60 * 60_000;
      await fs.writeFile(
        authPath,
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": {
              type: "oauth",
              provider: "openai",
              access: "stale-access",
              refresh: "alive-refresh",
              expires: weekOut,
            },
            "openai:p2": { type: "api_key", provider: "openai", key: "sk-two" },
          },
          usageStats: {
            "openai:p1": { lastUsed: 1 },
            "openai:p2": { lastUsed: 2 },
          },
        }),
      );
      // Same module instance run.ts holds (imported after the registry reset).
      const { __testing: rescueTesting } = await import("./auth-profiles/oauth-refresh-rescue.js");
      const refresh = vi.fn(async () => ({
        status: "updated" as const,
        store: { version: 1, profiles: {} } as never,
        credential: {
          type: "oauth",
          provider: "openai",
          access: "fresh-access",
          refresh: "alive-refresh",
          expires: weekOut,
        } as never,
      }));
      rescueTesting.setRefreshForTest(refresh as never);
      try {
        mockFailedThenSuccessfulAttempt(
          "Authentication failed for openai. Reconnect this provider under Admin → Accounts & Pools.",
        );
        await runAutoPinnedOpenAiTurn({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:refresh-rescue",
          runId: "run:refresh-rescue",
        });

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
        // The SAME account both times -- rescue, not rotation.
        expect(runEmbeddedAttemptMock.mock.calls[0]?.[0]).toMatchObject({
          authProfileId: "openai:p1",
        });
        expect(runEmbeddedAttemptMock.mock.calls[1]?.[0]).toMatchObject({
          authProfileId: "openai:p1",
        });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalledWith(
          expect.objectContaining({
            profileId: "openai:p1",
            source: "reactive_rescue",
            force: true,
          }),
        );
        // A rescued attempt records no durable verdict, and the sibling was
        // never touched.
        const usageStats = await readUsageStats(agentDir);
        expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
        expect(usageStats["openai:p1"]?.disabledReason).toBeUndefined();
        expect(usageStats["openai:p2"]?.lastUsed).toBe(2);
      } finally {
        rescueTesting.setRefreshForTest(null);
      }
    });
  });

  it("does not mark a lone revoked OAuth profile successful", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const authPath = path.join(agentDir, "auth-profiles.json");
      await fs.writeFile(
        authPath,
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": {
              type: "api_key",
              provider: "openai",
              key: "sk-one",
            },
          },
          usageStats: {
            "openai:p1": { lastUsed: 1 },
          },
        }),
      );
      mockSingleErrorAttempt({ errorMessage: REVOKED_OAUTH_ERROR });

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:revoked-oauth-terminal",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: "openai:p1",
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:revoked-oauth-terminal",
      });

      const stored = JSON.parse(await fs.readFile(authPath, "utf-8")) as {
        lastGood?: Record<string, string>;
        usageStats?: Record<
          string,
          {
            lastUsed?: number;
            disabledUntil?: number;
            disabledReason?: AuthProfileFailureReason;
          }
        >;
      };
      expect(result.meta.stopReason).toBe("error");
      expect(result.payloads?.[0]?.text).toContain("OAuth token was revoked");
      expect(stored.lastGood?.openai).toBeUndefined();
      expect(stored.usageStats?.["openai:p1"]).toMatchObject({
        lastUsed: 1,
        disabledReason: "auth_permanent",
      });
      expect(typeof stored.usageStats?.["openai:p1"]?.disabledUntil).toBe("number");
    });
  });

  it("rotates for overloaded assistant failures across auto-pinned profiles", async () => {
    const { usageStats } = await runAutoPinnedRotationCase({
      errorMessage: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      sessionKey: "agent:test:overloaded-rotation",
      runId: "run:overloaded-rotation",
    });
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
    // p1 rotates away but is NOT benched. `overloaded` is a provider-side
    // signal, and canon reason-policy.ts:117 sets benchesProfile:false for it,
    // with the rationale on the column itself (:63): a provider saying it is
    // busy says nothing bad about THIS account, so cooling it would burn a
    // healthy account on the provider's weather. Asserted as absence, because
    // before fa424afb2 this wrote a cooldown and the suite still expects one.
    expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
    expect(computeBackoffMock).toHaveBeenCalledTimes(1);
    expect(computeBackoffMock).toHaveBeenCalledWith(
      expect.objectContaining({
        initialMs: 250,
        maxMs: 1500,
        factor: 2,
        jitter: 0.2,
      }),
      1,
    );
    expect(sleepWithAbortMock).toHaveBeenCalledTimes(1);
    expect(sleepWithAbortMock).toHaveBeenCalledWith(321, undefined);
  });

  it("logs structured failover decision metadata for overloaded assistant rotation", async () => {
    const records: Array<Record<string, unknown>> = [];
    setLoggerOverrideFn({
      level: "trace",
      consoleLevel: "silent",
      file: path.join(os.tmpdir(), `player-one-auth-rotation-${Date.now()}.log`),
    });
    unregisterLogTransport = registerLogTransportFn((record) => {
      records.push(record);
    });

    await runAutoPinnedRotationCase({
      errorMessage:
        '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_overload"}',
      sessionKey: "agent:test:overloaded-logging",
      runId: "run:overloaded-logging",
    });

    const decisionRecord = records.find(
      (record) =>
        record["2"] === "embedded run failover decision" &&
        record["1"] &&
        typeof record["1"] === "object" &&
        (record["1"] as Record<string, unknown>).decision === "rotate_profile",
    );

    expect(decisionRecord).toBeDefined();
    const safeProfileId = redactIdentifier("openai:p1", { len: 12 });
    expect((decisionRecord as Record<string, unknown>)["1"]).toMatchObject({
      event: "embedded_run_failover_decision",
      runId: "run:overloaded-logging",
      decision: "rotate_profile",
      failoverReason: "overloaded",
      profileId: safeProfileId,
      providerErrorType: "overloaded_error",
      rawErrorPreview: expect.stringContaining('"request_id":"sha256:'),
    });

    // The rotation is logged, but NO failure state is recorded against p1.
    // canon reason-policy.ts:117 gives `overloaded` benchesProfile:false, so
    // there is deliberately nothing to write: the account did not fail, the
    // provider was busy. This asserted the opposite before fa424afb2, which is
    // the whole reason it is pinned here rather than deleted -- the absence is
    // the ruling, and a later change that starts benching again should fail.
    const stateRecord = records.find(
      (record) =>
        record["2"] === "auth profile failure state updated" &&
        record["1"] &&
        typeof record["1"] === "object" &&
        (record["1"] as Record<string, unknown>).profileId === safeProfileId,
    );

    expect(stateRecord).toBeUndefined();
  });

  it("rotates for overloaded prompt failures across auto-pinned profiles", async () => {
    const { usageStats } = await runAutoPinnedPromptErrorRotationCase({
      errorMessage: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      sessionKey: "agent:test:overloaded-prompt-rotation",
      runId: "run:overloaded-prompt-rotation",
    });
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
    // p1 rotates away but is NOT benched. `overloaded` is a provider-side
    // signal, and canon reason-policy.ts:117 sets benchesProfile:false for it,
    // with the rationale on the column itself (:63): a provider saying it is
    // busy says nothing bad about THIS account, so cooling it would burn a
    // healthy account on the provider's weather. Asserted as absence, because
    // before fa424afb2 this wrote a cooldown and the suite still expects one.
    expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
    expect(computeBackoffMock).toHaveBeenCalledTimes(1);
    expect(computeBackoffMock).toHaveBeenCalledWith(
      expect.objectContaining({
        initialMs: 250,
        maxMs: 1500,
        factor: 2,
        jitter: 0.2,
      }),
      1,
    );
    expect(sleepWithAbortMock).toHaveBeenCalledTimes(1);
    expect(sleepWithAbortMock).toHaveBeenCalledWith(321, undefined);
  });

  it("continues the persisted turn after prompt-stage profile rotation", async () => {
    const { usageStats } = await runAutoPinnedPromptErrorRotationCase({
      errorMessage: "rate limit",
      sessionKey: "agent:test:prompt-continuation",
      runId: "run:prompt-continuation",
    });
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
    expectInitialPromptThenFailedTurnContinuation();
  });

  it("re-submits the original prompt when profile rotation follows a pre-persistence error", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockPromptErrorThenSuccessfulAttempt("rate limit", false);

      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:pre-persistence-rotation",
        runId: "run:pre-persistence-rotation",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      const attempts = runEmbeddedAttemptMock.mock.calls.map((call) => call[0] as { resumeFailedTurn?: boolean });
      expect(attempts.map((attempt) => attempt.resumeFailedTurn)).toEqual([false, false]);
    });
  });

  it("rotates on timeout without cooling down the timed-out profile after exhausting its same-account retry", async () => {
    runEmbeddedAttemptMock.mockReset();
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      runEmbeddedAttemptMock
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "request ended without sending any chunks",
            }),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "request ended without sending any chunks",
            }),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: ["ok"],
            lastAssistant: buildAssistant({
              stopReason: "stop",
              content: [{ type: "text", text: "ok" }],
            }),
          }),
        );

      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:timeout-no-cooldown",
        runId: "run:timeout-no-cooldown",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(3);
      const profiles = runEmbeddedAttemptMock.mock.calls.map(
        (call) => (call[0] as { authProfileId?: string }).authProfileId,
      );
      expect(profiles).toEqual(["openai:p1", "openai:p1", "openai:p2"]);
      const usageStats = await readUsageStats(agentDir);
      expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(computeBackoffMock).not.toHaveBeenCalled();
      expect(sleepWithAbortMock).not.toHaveBeenCalled();
    });
  });

  it("retries 408, Connection error. and a bare terminated on the same healthy account before rotating or falling back", async () => {
    for (const errorMessage of ["408 Request timed out.", "Connection error.", "terminated"]) {
      runEmbeddedAttemptMock.mockReset();
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        await writeAuthStore(agentDir);
        mockFailedThenSuccessfulAttempt(errorMessage);

        const result = await runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: `agent:test:t1213-same-account:${errorMessage}`,
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: `run:t1213-same-account:${errorMessage}`,
        });

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
        const profiles = runEmbeddedAttemptMock.mock.calls.map(
          (call) => (call[0] as { authProfileId?: string }).authProfileId,
        );
        expect(profiles).toEqual(["openai:p1", "openai:p1"]);
        expect(result.meta.agentMeta?.provider).toBe("openai");
        expect(result.meta.agentMeta?.model).toBe("mock-1");
        expect(result.payloads?.[0]?.text).toBe("ok");
        await expectProfileP2UsageUnchanged(agentDir);
      });
    }
  });

  it("rotates to sibling pool accounts on prompt-stage 408 after one same-account retry before falling back (T-1213)", async () => {
    runEmbeddedAttemptMock.mockReset();
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      runEmbeddedAttemptMock
        .mockResolvedValueOnce(
          makeAttempt({ promptError: Object.assign(new Error("408 Request timed out."), { status: 408 }) }),
        )
        .mockResolvedValueOnce(
          makeAttempt({ promptError: Object.assign(new Error("408 Request timed out."), { status: 408 }) }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: ["ok-on-p2"],
            lastAssistant: buildAssistant({
              stopReason: "stop",
              content: [{ type: "text", text: "ok-on-p2" }],
            }),
          }),
        );

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:t1213-prompt-408",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig({ fallbacks: ["openai/mock-2"] }),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: "openai:p1",
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:t1213-prompt-408",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(3);
      const profiles = runEmbeddedAttemptMock.mock.calls.map(
        (call) => (call[0] as { authProfileId?: string }).authProfileId,
      );
      expect(profiles).toEqual(["openai:p1", "openai:p1", "openai:p2"]);
      expect(result.payloads?.[0]?.text).toBe("ok-on-p2");
    });
  });

  it("does not double-retry the same account when preContentRetriesExhausted is already set (T-1213)", async () => {
    runEmbeddedAttemptMock.mockReset();
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      runEmbeddedAttemptMock
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            preContentRetriesExhausted: true,
            lastAssistant: buildAssistant({
              stopReason: "error",
              errorMessage: "Connection error.",
            }),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: ["ok-on-p2"],
            lastAssistant: buildAssistant({
              stopReason: "stop",
              content: [{ type: "text", text: "ok-on-p2" }],
            }),
          }),
        );

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:t1213-no-double-retry",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig({ fallbacks: ["openai/mock-2"] }),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: "openai:p1",
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:t1213-no-double-retry",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      const profiles = runEmbeddedAttemptMock.mock.calls.map(
        (call) => (call[0] as { authProfileId?: string }).authProfileId,
      );
      expect(profiles).toEqual(["openai:p1", "openai:p2"]);
      expect(result.payloads?.[0]?.text).toBe("ok-on-p2");
    });
  });

  it("retries once on the sole non-cooling account before falling back to another model when siblings are cooling (T-1213)", async () => {
    runEmbeddedAttemptMock.mockReset();
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const authPath = path.join(agentDir, "auth-profiles.json");
      await fs.writeFile(
        authPath,
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "k1" },
            "openai:p2": { type: "api_key", provider: "openai", key: "k2" },
          },
          usageStats: {
            "openai:p2": { usageCooldownUntil: Date.now() + 60 * 60 * 1000, usageCooldownReason: "5h-limit" },
          },
        }),
      );
      runEmbeddedAttemptMock
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "Connection error." }),
          }),
        )
        .mockResolvedValueOnce(
          makeAttempt({
            assistantTexts: [],
            lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "Connection error." }),
          }),
        );

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:t1213-sole-account-exhausted",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: "run:t1213-sole-account-exhausted",
        }),
      ).rejects.toMatchObject({ reason: "timeout", status: 408 });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      const profiles = runEmbeddedAttemptMock.mock.calls.map(
        (call) => (call[0] as { authProfileId?: string }).authProfileId,
      );
      expect(profiles).toEqual(["openai:p1", "openai:p1"]);
    });
  });

  it("does not retry a cooling probed account on 408 (T-1213)", async () => {
    runEmbeddedAttemptMock.mockReset();
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const authPath = path.join(agentDir, "auth-profiles.json");
      await fs.writeFile(
        authPath,
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "k1" },
          },
          usageStats: {
            "openai:p1": { cooldownUntil: Date.now() + 60_000, failureCounts: { rate_limit: 1 } },
          },
        }),
      );
      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: [],
          lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "408 Request timed out." }),
        }),
      );

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:t1213-cooling-probe-no-retry",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          allowTransientCooldownProbe: true,
          timeoutMs: 5_000,
          runId: "run:t1213-cooling-probe-no-retry",
        }),
      ).rejects.toMatchObject({ reason: "timeout", status: 408 });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(runEmbeddedAttemptMock.mock.calls[0]?.[0]).toMatchObject({ skipPreContentRetry: true });
    });
  });

  it("does not take a run-level same-account retry when an errored assistant already emitted partial text or a tool call (T-1213)", async () => {
    const cases: Array<{ label: string; content: AssistantMessage["content"] }> = [
      { label: "partial-text", content: [{ type: "text", text: "partial answer" }] },
      { label: "tool-call", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }] },
    ];

    for (const testCase of cases) {
      runEmbeddedAttemptMock.mockReset();
      const logMessages: string[] = [];
      unregisterLogTransport?.();
      unregisterLogTransport = registerLogTransportFn((record) => {
        logMessages.push(JSON.stringify(record));
      });
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        await writeAuthStore(agentDir);
        runEmbeddedAttemptMock
          .mockResolvedValueOnce(
            makeAttempt({
              assistantTexts: testCase.label === "partial-text" ? ["partial answer"] : [],
              lastAssistant: buildAssistant({
                stopReason: "error",
                errorMessage: "Connection error.",
                content: testCase.content,
              }),
            }),
          )
          .mockResolvedValueOnce(
            makeAttempt({
              assistantTexts: ["ok-on-p2"],
              lastAssistant: buildAssistant({
                stopReason: "stop",
                content: [{ type: "text", text: "ok-on-p2" }],
              }),
            }),
          );

        const result = await runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: `agent:test:t1213-no-retry-after-output:${testCase.label}`,
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: `run:t1213-no-retry-after-output:${testCase.label}`,
        });

        expect(runEmbeddedAttemptMock, testCase.label).toHaveBeenCalledTimes(2);
        const profiles = runEmbeddedAttemptMock.mock.calls.map(
          (call) => (call[0] as { authProfileId?: string }).authProfileId,
        );
        expect(profiles, testCase.label).toEqual(["openai:p1", "openai:p2"]);
        expect(result.payloads?.[0]?.text, testCase.label).toBe("ok-on-p2");
        expect(
          logMessages.some((line) => line.includes("transient_same_account_retry")),
          testCase.label,
        ).toBe(false);
      });
    }
  });

  it("rotates on bare service unavailable without cooling down the profile", async () => {
    const { usageStats } = await runAutoPinnedRotationCase({
      errorMessage: "LLM error: service unavailable",
      sessionKey: "agent:test:service-unavailable-no-cooldown",
      runId: "run:service-unavailable-no-cooldown",
    });
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
    expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
  });

  it("does not rotate for compaction timeouts", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          aborted: true,
          timedOut: true,
          timedOutDuringCompaction: true,
          assistantTexts: ["partial"],
          lastAssistant: buildAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "partial" }],
          }),
        }),
      );

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:compaction-timeout",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: "openai:p1",
        authProfileIdSource: "auto",
        timeoutMs: 5_000,
        runId: "run:compaction-timeout",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(result.meta.aborted).toBe(true);

      await expectProfileP2UsageUnchanged(agentDir);
    });
  });

  it("does not rotate for user-pinned profiles", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);

      mockSingleErrorAttempt({ errorMessage: "rate limit" });

      await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:user",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: "openai:p1",
        authProfileIdSource: "user",
        timeoutMs: 5_000,
        runId: "run:user",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      await expectProfileP2UsageUnchanged(agentDir);
    });
  });

  describe("a user-pinned account with too many requests open", () => {
    const BUSY = "429: API key concurrency limit reached: 1 active requests of 1 allowed.";

    it.each([
      ["in the reply", mockFailedThenSuccessfulAttempt],
      ["before the reply", mockPromptErrorThenSuccessfulAttempt],
    ])("hands this turn to another account, and the next turn starts on the pin (%s)", async (_stage, mockBusy) => {
      const { onAgentEvent } = await import("../infra/agent-events.js");
      placementSpies.persistSessionAccountMove.mockClear();
      runEmbeddedAttemptMock.mockReset();
      const notices: unknown[] = [];
      const stopEvents = onAgentEvent((evt) => {
        if (evt.stream === "lifecycle" && evt.data?.phase === "account_failover") {
          notices.push(evt.data.text);
        }
      });
      try {
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          await writeAuthStore(agentDir);
          const turn = (runId: string) =>
            runAutoPinnedOpenAiTurn({
              agentDir,
              workspaceDir,
              sessionKey: "agent:test:busy-pin",
              runId,
              authProfileIdSource: "user",
            });

          mockBusy(BUSY);
          await turn("run:busy-pin-1");
          expect(notices).toEqual([expect.stringContaining("is busy with other requests; moved this turn to")]);
          const p1 = (await readUsageStats(agentDir))["openai:p1"] as Record<string, unknown> | undefined;
          for (const rest of ["cooldownUntil", "usageCooldownUntil", "disabledUntil", "failureCounts"]) {
            expect(p1?.[rest]).toBeUndefined();
          }

          mockSingleSuccessfulAttempt();
          await turn("run:busy-pin-2");
        });
      } finally {
        stopEvents();
      }

      expect(runEmbeddedAttemptMock.mock.calls.map(([call]) => call)).toMatchObject([
        { authProfileId: "openai:p1", authProfileIdSource: "user" },
        { authProfileId: "openai:p2", authProfileIdSource: "auto" },
        { authProfileId: "openai:p1", authProfileIdSource: "user" },
      ]);
      expect(notices).toHaveLength(1);
      expect(placementSpies.persistSessionAccountMove).not.toHaveBeenCalled();
    });

    it("leaves the turn to the fallback model when the pin may use no other account", async () => {
      runEmbeddedAttemptMock.mockReset();
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        await writeAuthStore(agentDir);
        mockSingleErrorAttempt({ errorMessage: BUSY });

        await expect(
          runEmbeddedPiAgentInline({
            sessionId: "session:test",
            sessionKey: "agent:test:busy-pin-alone",
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: makeConfig({ fallbacks: ["openai/mock-2"] }),
            prompt: "hello",
            provider: "openai",
            model: "mock-1",
            authProfileId: "openai:p1",
            authProfileIdSource: "user",
            allowedProfileIds: ["openai:p1"],
            timeoutMs: 5_000,
            runId: "run:busy-pin-alone",
          }),
        ).rejects.toMatchObject({ name: "FailoverError", reason: "rate_limit" });

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
        await expectProfileP2UsageUnchanged(agentDir);
      });
    });

    it("stays on the pin for any other passing refusal", async () => {
      runEmbeddedAttemptMock.mockReset();
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        await writeAuthStore(agentDir);
        mockSingleErrorAttempt({ errorMessage: "Rate limited" });
        await runAutoPinnedOpenAiTurn({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:throttled-pin",
          runId: "run:throttled-pin",
          authProfileIdSource: "user",
        });

        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
        await expectProfileP2UsageUnchanged(agentDir);
      });
    });
  });

  // Was "honors user-pinned profiles even when in cooldown". 62a9a37b7 closed
  // that as the order.ts preferred-to-front leak: select.ts:95 no longer passes
  // the pin to the ordering primitive, so "a cooled pin can never jump ahead of
  // a healthy account". The pin is not ignored -- the selection records
  // yieldedFromPin so the runner can tell the operator it moved -- but the turn
  // runs on the healthy account.
  it("yields a cooled user pin to a healthy account and leaves the pin untouched", async () => {
    const { usageStats, now } = await runTurnWithCooldownSeed({
      sessionKey: "agent:test:user-cooldown",
      runId: "run:user-cooldown",
      authProfileId: "openai:p1",
      authProfileIdSource: "user",
    });

    // p1 is passed over entirely: its seeded cooldown stands to the millisecond
    // and its lastUsed never moves off the seed.
    expect(usageStats["openai:p1"]?.cooldownUntil).toBe(now + 60 * 60 * 1000);
    expect(usageStats["openai:p1"]?.lastUsed).toBe(1);

    // p2 ran the turn, so its lastUsed moves off ITS seed of 2.
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
    expect(usageStats["openai:p2"]?.lastUsed).not.toBe(2);
  });

  it("isolates an explicit account probe while bypassing that account's active disable", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      await writeAuthStore(agentDir, {
        usageStats: {
          "openai:p1": {
            lastUsed: 1,
            disabledUntil: now + 60 * 60 * 1000,
            disabledReason: "billing",
            failureCounts: { billing: 1 },
          },
          "openai:p2": { lastUsed: 2 },
        },
      });
      mockSingleSuccessfulAttempt();

      await runEmbeddedPiAgentInline({
        sessionId: "probe-openai-test",
        sessionKey: "agent:test:isolated-account-probe",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: "openai:p1",
        authProfileIdSource: "user",
        authProfileProbe: true,
        timeoutMs: 5_000,
        runId: "run:isolated-account-probe",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]?.disabledUntil).toBeUndefined();
      expect(usageStats["openai:p1"]?.lastUsed).toBe(now);
      expect(usageStats["openai:p2"]?.lastUsed).toBe(2);
    });
  });

  it("surfaces an isolated account probe failure without rotating to a sibling", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockSingleErrorAttempt({
        errorMessage: "429 Insufficient balance or no resource package. Please recharge.",
      });

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "probe-openai-failure",
          sessionKey: "agent:test:isolated-account-probe-failure",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig(),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "user",
          authProfileProbe: true,
          timeoutMs: 5_000,
          runId: "run:isolated-account-probe-failure",
        }),
      ).rejects.toMatchObject({ reason: "billing", profileId: "openai:p1" });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]).toMatchObject({
        disabledReason: "billing",
        failureCounts: { billing: 1 },
      });
      expect(usageStats["openai:p2"]).toEqual({ lastUsed: 2 });
    });
  });

  it("ignores user-locked profile when provider mismatches", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir, { includeAnthropic: true });

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: ["ok"],
          lastAssistant: buildAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "ok" }],
          }),
        }),
      );

      await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:mismatch",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileId: "anthropic:default",
        authProfileIdSource: "user",
        timeoutMs: 5_000,
        runId: "run:mismatch",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });

  it("skips profiles in cooldown during initial selection", async () => {
    const { usageStats, now } = await runTurnWithCooldownSeed({
      sessionKey: "agent:test:skip-cooldown",
      runId: "run:skip-cooldown",
      authProfileId: undefined,
      authProfileIdSource: "auto",
    });

    expect(usageStats["openai:p1"]?.cooldownUntil).toBe(now + 60 * 60 * 1000);
    expect(typeof usageStats["openai:p2"]?.lastUsed).toBe("number");
  });

  it("fails over when all profiles are in cooldown and fallbacks are configured", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      await writeAuthStore(agentDir, {
        usageStats: {
          "openai:p1": { lastUsed: 1, cooldownUntil: now + 60 * 60 * 1000 },
          "openai:p2": { lastUsed: 2, cooldownUntil: now + 60 * 60 * 1000 },
        },
      });

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:cooldown-failover",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: "run:cooldown-failover",
        }),
      ).rejects.toMatchObject({
        name: "FailoverError",
        reason: "unknown",
        provider: "openai",
        model: "mock-1",
      });

      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });
  });

  it.each([true, false])(
    "names usage-limited accounts by their stand-ins only in a sandboxed session (sandboxed: %s)",
    async (sandboxed) => {
      await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
        await writeAuthStore(agentDir, {
          usageStats: {
            "openai:p1": { lastUsed: 1, usageCooldownUntil: now + 60 * 60 * 1000, usageCooldownReason: "5h-limit" },
            "openai:p2": { lastUsed: 2, usageCooldownUntil: now + 60 * 60 * 1000, usageCooldownReason: "5h-limit" },
          },
        });
        const base = makeConfig();
        const config = sandboxed
          ? {
              ...base,
              agents: { ...base.agents, defaults: { ...base.agents?.defaults, sandbox: { mode: "all" as const } } },
            }
          : base;
        const error = await runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:resting-accounts",
          // The operator's own turn: an outside one is told no account at all.
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config,
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: "run:resting-accounts",
        }).then(
          () => undefined,
          (err: unknown) => err as Error,
        );
        const said = String(error?.message);
        expect(said).toMatch(/usage limit/);
        if (sandboxed) {
          expect(said).not.toMatch(/\bp1\b|\bp2\b/);
          expect(said).toMatch(/openai:acct-[0-9a-f]+/);
        } else {
          expect(said).toMatch(/\bp1\b|\bp2\b/);
        }
        expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      });
    },
  );

  it.each([true, false])(
    "names no account id when the picked account's extension is not installed (sandboxed: %s)",
    async (sandboxed) => {
      const extensionReady = await import("./auth-profiles/extension-ready.js");
      const absent = vi.spyOn(extensionReady, "isAbsentDirectSubscriptionProfile").mockReturnValue(true);
      try {
        await withTimedAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          await writeAuthStore(agentDir);
          const base = makeConfig();
          const config = sandboxed
            ? {
                ...base,
                agents: { ...base.agents, defaults: { ...base.agents?.defaults, sandbox: { mode: "all" as const } } },
              }
            : base;
          const error = await runEmbeddedPiAgentInline({
            sessionId: "session:test",
            sessionKey: "agent:test:missing-extension",
            senderIsOwner: true,
            ownerAuthoritySource: "connection",
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config,
            prompt: "hello",
            provider: "openai",
            model: "mock-1",
            authProfileId: "openai:p1",
            authProfileIdSource: "user",
            timeoutMs: 5_000,
            runId: "run:missing-extension",
          }).then(
            () => undefined,
            (err: unknown) => err as Error,
          );
          expect(error?.message).toContain("extension is not installed");
          expect(error?.message).not.toContain("openai:p1");
          expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
        });
      } finally {
        absent.mockRestore();
      }
    },
  );

  it("can probe one cooldowned profile when transient cooldown probe is explicitly allowed", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      await writeAuthStore(agentDir, {
        usageStats: {
          "openai:p1": { lastUsed: 1, cooldownUntil: now + 60 * 60 * 1000 },
          "openai:p2": { lastUsed: 2, cooldownUntil: now + 60 * 60 * 1000 },
        },
      });

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: ["ok"],
          lastAssistant: buildAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "ok" }],
          }),
        }),
      );

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:cooldown-probe",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig({ fallbacks: ["openai/mock-2"] }),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileIdSource: "auto",
        allowTransientCooldownProbe: true,
        timeoutMs: 5_000,
        runId: "run:cooldown-probe",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(result.payloads?.[0]?.text ?? "").toContain("ok");
    });
  });

  it("can probe one cooldowned profile when overloaded cooldown is explicitly probeable", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      await writeAuthStore(agentDir, {
        usageStats: {
          "openai:p1": {
            lastUsed: 1,
            cooldownUntil: now + 60 * 60 * 1000,
            failureCounts: { overloaded: 4 },
          },
          "openai:p2": {
            lastUsed: 2,
            cooldownUntil: now + 60 * 60 * 1000,
            failureCounts: { overloaded: 4 },
          },
        },
      });

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: ["ok"],
          lastAssistant: buildAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "ok" }],
          }),
        }),
      );

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:overloaded-cooldown-probe",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig({ fallbacks: ["openai/mock-2"] }),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileIdSource: "auto",
        allowTransientCooldownProbe: true,
        timeoutMs: 5_000,
        runId: "run:overloaded-cooldown-probe",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(result.payloads?.[0]?.text ?? "").toContain("ok");
    });
  });

  it("can probe one billing-disabled profile when transient cooldown probe is allowed without fallback models", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      await writeAuthStore(agentDir, {
        usageStats: {
          "openai:p1": {
            lastUsed: 1,
            disabledUntil: now + 60 * 60 * 1000,
            disabledReason: "billing",
          },
          "openai:p2": {
            lastUsed: 2,
            disabledUntil: now + 60 * 60 * 1000,
            disabledReason: "billing",
          },
        },
      });

      runEmbeddedAttemptMock.mockResolvedValueOnce(
        makeAttempt({
          assistantTexts: ["ok"],
          lastAssistant: buildAssistant({
            stopReason: "stop",
            content: [{ type: "text", text: "ok" }],
          }),
        }),
      );

      const result = await runEmbeddedPiAgentInline({
        sessionId: "session:test",
        sessionKey: "agent:test:billing-cooldown-probe-no-fallbacks",
        sessionFile: path.join(workspaceDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeConfig(),
        prompt: "hello",
        provider: "openai",
        model: "mock-1",
        authProfileIdSource: "auto",
        allowTransientCooldownProbe: true,
        timeoutMs: 5_000,
        runId: "run:billing-cooldown-probe-no-fallbacks",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      expect(result.payloads?.[0]?.text ?? "").toContain("ok");
    });
  });

  it("treats agent-level fallbacks as configured when defaults have none", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      await writeAuthStore(agentDir, {
        usageStats: {
          "openai:p1": { lastUsed: 1, cooldownUntil: now + 60 * 60 * 1000 },
          "openai:p2": { lastUsed: 2, cooldownUntil: now + 60 * 60 * 1000 },
        },
      });

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:support:cooldown-failover",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeAgentOverrideOnlyFallbackConfig("support"),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: "run:agent-override-fallback",
          agentId: "support",
        }),
      ).rejects.toMatchObject({
        name: "FailoverError",
        reason: "unknown",
        provider: "openai",
        model: "mock-1",
      });

      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });
  });

  it("fails over with disabled reason when all profiles are unavailable", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      await writeAuthStore(agentDir, {
        usageStats: {
          "openai:p1": {
            lastUsed: 1,
            disabledUntil: now + 60 * 60 * 1000,
            disabledReason: "billing",
            failureCounts: { rate_limit: 4 },
          },
          "openai:p2": {
            lastUsed: 2,
            disabledUntil: now + 60 * 60 * 1000,
            disabledReason: "billing",
          },
        },
      });

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:disabled-failover",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: "run:disabled-failover",
        }),
      ).rejects.toMatchObject({
        name: "FailoverError",
        reason: "billing",
        provider: "openai",
        model: "mock-1",
      });

      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });
  });

  it("fails over when auth is unavailable and fallbacks are configured", async () => {
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        const authPath = path.join(agentDir, "auth-profiles.json");
        await fs.writeFile(authPath, JSON.stringify({ version: 1, profiles: {}, usageStats: {} }));
        // No stored account, so seed an enabled openai row in providers.db for this test:
        // the operator set openai up, and its credential is what is missing.
        const providersStore = await import("./providers/store.js");
        const routerModule = await import("./routing/router.js");
        providersStore.setProvidersDbPathForTests(path.join(agentDir, "providers.db"));
        providersStore.upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
        routerModule.flushRouterCaches();
        const config = makeConfig({ fallbacks: ["openai/mock-2"] });

        try {
          await expect(
            runEmbeddedPiAgentInline({
              sessionId: "session:test",
              sessionKey: "agent:test:auth-unavailable",
              sessionFile: path.join(workspaceDir, "session.jsonl"),
              workspaceDir,
              agentDir,
              config,
              prompt: "hello",
              provider: "openai",
              model: "mock-1",
              authProfileIdSource: "auto",
              timeoutMs: 5_000,
              runId: "run:auth-unavailable",
            }),
          ).rejects.toMatchObject({ name: "FailoverError", reason: "auth" });
        } finally {
          providersStore.setProvidersDbPathForTests(null);
          routerModule.flushRouterCaches();
        }

        expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      });
    } finally {
      if (previousOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previousOpenAiKey;
      }
    }
  });

  it("uses the active erroring model in billing failover errors", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      // TWO queued errors, because ruling 27 makes the walk try every account
      // that could serve the model before it leaves the provider: "it's meant
      // to fan out to all accounts that could serve the model in the chain
      // before quitting". billing is rotation-worthy, so p1's failure sends the
      // turn to p2 rather than ending it. This queued one and asserted a single
      // call, which was the pre-ruling-27 shape.
      mockSingleErrorAttempt({
        errorMessage: "insufficient credits",
        provider: "openai",
        model: "mock-rotated",
      });
      mockSingleErrorAttempt({
        errorMessage: "insufficient credits",
        provider: "openai",
        model: "mock-rotated",
      });

      let thrown: unknown;
      try {
        await runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:billing-failover-active-model",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "user",
          timeoutMs: 5_000,
          runId: "run:billing-failover-active-model",
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toMatchObject({
        name: "FailoverError",
        reason: "billing",
        provider: "openai",
        model: "mock-rotated",
      });
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain("openai (mock-rotated) returned a billing error");

      // The fan-out itself, asserted rather than implied by the count alone:
      // both accounts were tried and both carry the billing verdict.
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]?.failureCounts?.billing).toBe(1);
      expect(usageStats["openai:p2"]?.failureCounts?.billing).toBe(1);
      expect(usageStats["openai:p1"]?.disabledReason).toBe("billing");
      expect(usageStats["openai:p2"]?.disabledReason).toBe("billing");
    });
  });

  it("turns OpenRouter's no-endpoints response into a model fallback signal", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockSingleErrorAttempt({
        errorMessage: "404 No endpoints found for orcea-ai/trinity-large-preview:free",
        provider: "openai",
        model: "mock-1",
      });

      await expect(
        runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:openrouter-no-endpoints",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig({ fallbacks: ["openai/mock-2"] }),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          authProfileId: "openai:p1",
          authProfileIdSource: "user",
          authProfileProbe: true,
          timeoutMs: 5_000,
          runId: "run:openrouter-no-endpoints",
        }),
      ).rejects.toMatchObject({
        name: "FailoverError",
        reason: "model_not_found",
        provider: "openai",
        model: "mock-1",
        status: 404,
      });
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
    });
  });

  it("skips profiles in cooldown when rotating after failure", async () => {
    await withTimedAgentWorkspace(async ({ agentDir, workspaceDir, now }) => {
      const authPath = path.join(agentDir, "auth-profiles.json");
      const payload = {
        version: 1,
        profiles: {
          "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" },
          "openai:p2": { type: "api_key", provider: "openai", key: "sk-two" },
          "openai:p3": { type: "api_key", provider: "openai", key: "sk-three" },
        },
        usageStats: {
          "openai:p1": { lastUsed: 1 },
          "openai:p2": { cooldownUntil: now + 60 * 60 * 1000 }, // p2 in cooldown
          "openai:p3": { lastUsed: 3 },
        },
      };
      await fs.writeFile(authPath, JSON.stringify(payload));

      mockFailedThenSuccessfulAttempt("rate limit");
      await runAutoPinnedOpenAiTurn({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:rotate-skip-cooldown",
        runId: "run:rotate-skip-cooldown",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      const usageStats = await readUsageStats(agentDir);
      expect(typeof usageStats["openai:p1"]?.lastUsed).toBe("number");
      expect(typeof usageStats["openai:p3"]?.lastUsed).toBe("number");
      expect(usageStats["openai:p2"]?.cooldownUntil).toBe(now + 60 * 60 * 1000);
    });
  });

  describe("the placed account a run moved off at a limit", () => {
    // The verdict itself (a usage cooldown on the account it started on) is
    // place-session-account.test.ts's; here the runner must ask it with what the
    // run started and served on, and hand its answer to the session's row.
    beforeEach(() => {
      placementSpies.placedAccountMovedAtLimit.mockClear();
      placementSpies.persistSessionLastTurn.mockClear();
      placementSpies.persistSessionAccountMove.mockClear();
    });

    it("writes the move on the row the moment it leaves the placed account at a limit, and not again at the end", async () => {
      placementSpies.placedAccountMovedAtLimit.mockReturnValueOnce("openai:p1");
      await runAutoPinnedRotationCase({
        errorMessage: "rate limit",
        sessionKey: "agent:test:placed-moved",
        runId: "run:placed-moved",
      });

      expect(placementSpies.placedAccountMovedAtLimit.mock.calls[0]?.[0]).toMatchObject({
        startedOn: "openai:p1",
        startedOnSource: "auto",
        servedOn: "openai:p2",
      });
      expect(placementSpies.persistSessionAccountMove).toHaveBeenCalledTimes(1);
      expect(placementSpies.persistSessionAccountMove.mock.calls[0]?.[0]).toMatchObject({
        sessionKey: "agent:test:placed-moved",
        from: "openai:p1",
        to: "openai:p2",
        cause: "limit",
      });
      // The turn's end starts from the account the row now names, so it writes no second move.
      expect(placementSpies.placedAccountMovedAtLimit.mock.calls.at(-1)?.[0]).toMatchObject({
        startedOn: "openai:p2",
        servedOn: "openai:p2",
      });
      expect(placementSpies.persistSessionLastTurn).toHaveBeenCalledTimes(1);
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]).toMatchObject({ authProfileId: "openai:p2" });
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]?.accountMovedFrom).toBeUndefined();
    });

    it("keeps the move when the turn fails after it, with no turn end to write it (A-1125-18)", async () => {
      const { resetRateLimitLogForTests } = await import("./cooldown/rate-limit-log.js");
      resetRateLimitLogForTests();
      runEmbeddedAttemptMock.mockReset();
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        await writeAuthStore(agentDir);
        runEmbeddedAttemptMock
          .mockImplementationOnce(async (rawParams) => {
            (rawParams as { onTurnPersisted?: () => void }).onTurnPersisted?.();
            return makeAttempt({
              assistantTexts: [],
              lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "429 rate limit exceeded" }),
            });
          })
          // The account it moved to then fails the turn in a way that ends it without a reply.
          .mockResolvedValueOnce(makeAttempt({ promptError: new Error("incorrect role information") }));
        await runAutoPinnedOpenAiTurn({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:moved-then-failed",
          runId: "run:moved-then-failed",
        });
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      expect(placementSpies.persistSessionLastTurn).not.toHaveBeenCalled();
      expect(placementSpies.persistSessionAccountMove).toHaveBeenCalledTimes(1);
      expect(placementSpies.persistSessionAccountMove.mock.calls[0]?.[0]).toMatchObject({
        from: "openai:p1",
        to: "openai:p2",
        cause: "limit",
      });
    });

    it("keeps the move on the first limit turn, before any usage cooldown is written (T-b9d12684d84c)", async () => {
      // The real verdict, end to end: one genuine limit is below the burst the
      // generic cooldown needs, so the store holds no usage cooldown when the
      // turn ends. The run's own verdict still keeps the move.
      const { resetRateLimitLogForTests } = await import("./cooldown/rate-limit-log.js");
      resetRateLimitLogForTests();
      const { usageStats } = await runAutoPinnedRotationCase({
        errorMessage: "429 rate limit exceeded",
        sessionKey: "agent:test:first-limit",
        runId: "run:first-limit",
      });

      const p1 = usageStats["openai:p1"] as { usageCooldownUntil?: number } | undefined;
      expect(p1?.usageCooldownUntil).toBeUndefined();
      expect(placementSpies.placedAccountMovedAtLimit.mock.results[0]?.value).toBe("openai:p1");
      expect(placementSpies.persistSessionAccountMove.mock.calls[0]?.[0]).toMatchObject({
        from: "openai:p1",
        to: "openai:p2",
      });
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]).toMatchObject({ authProfileId: "openai:p2" });
    });

    it("moves a run with its own model to the next account, and writes nothing on the chat's row", async () => {
      await runAutoPinnedRotationCase({
        errorMessage: "429 rate limit exceeded",
        sessionKey: "agent:test:own-model-limit",
        runId: "run:own-model-limit",
        keepSessionAccount: true,
      });
      expect(placementSpies.persistSessionAccountMove).not.toHaveBeenCalled();
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]).toMatchObject({ authProfileId: "openai:p2" });
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]?.accountMovedFrom).toBeUndefined();
    });

    describe("where the provider allows no move between accounts", () => {
      beforeEach(() => {
        oneAccountProvider.id = "openai";
        runEmbeddedAttemptMock.mockReset();
      });
      afterEach(() => {
        oneAccountProvider.id = undefined;
        // An account that refused the model is passed over for a day, by every case after the one it refused in.
        clearModelAccountRefusals();
      });

      it("ends the turn at the placed account's limit, and asks no other account", async () => {
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          await writeAuthStore(agentDir);
          mockFailedThenSuccessfulAttempt("429 rate limit exceeded");
          await runAutoPinnedOpenAiTurn({
            agentDir,
            workspaceDir,
            sessionKey: "agent:test:one-account-limit",
            runId: "run:one-account-limit",
          });
          await expectProfileP2UsageUnchanged(agentDir);
        });
        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
        expect(placementSpies.persistSessionAccountMove).not.toHaveBeenCalled();
      });

      it.each([
        ["an overload", '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'],
        ["a 404", "404 model not found"],
        [
          "a refusal of the model by the account",
          "The 'mock-1' model is not supported when using Codex with a ChatGPT account.",
        ],
      ])("ends the turn at %s, and asks no other account", async (_name, errorMessage) => {
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          await writeAuthStore(agentDir);
          mockFailedThenSuccessfulAttempt(errorMessage);
          await runAutoPinnedOpenAiTurn({
            agentDir,
            workspaceDir,
            sessionKey: "agent:test:one-account-failure",
            runId: "run:one-account-failure",
          }).catch(() => undefined);
          await expectProfileP2UsageUnchanged(agentDir);
        });
        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
        expect(placementSpies.persistSessionAccountMove).not.toHaveBeenCalled();
      });

      it("tries a timed-out request once more on the same account, and asks no other", async () => {
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          await writeAuthStore(agentDir);
          const timedOut = async (rawParams: unknown) => {
            (rawParams as { onTurnPersisted?: () => void }).onTurnPersisted?.();
            return makeAttempt({
              assistantTexts: [],
              lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "408 Request timed out." }),
            });
          };
          runEmbeddedAttemptMock.mockImplementation(timedOut);
          await runAutoPinnedOpenAiTurn({
            agentDir,
            workspaceDir,
            sessionKey: "agent:test:one-account-timeout",
            runId: "run:one-account-timeout",
          }).catch(() => undefined);
          await expectProfileP2UsageUnchanged(agentDir);
        });
        expect(
          runEmbeddedAttemptMock.mock.calls.map((call) => (call[0] as { authProfileId?: string }).authProfileId),
        ).toEqual(["openai:p1", "openai:p1"]);
      });

      it("starts no turn on another account while the placed one is at its limit", async () => {
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          await writeAuthStore(agentDir, {
            usageStats: {
              "openai:p1": { lastUsed: 1, usageCooldownUntil: Date.now() + 60 * 60 * 1000 },
              "openai:p2": { lastUsed: 2 },
            },
          });
          await expect(
            runAutoPinnedOpenAiTurn({
              agentDir,
              workspaceDir,
              sessionKey: "agent:test:one-account-resting",
              runId: "run:one-account-resting",
            }),
          ).rejects.toThrow();
          await expectProfileP2UsageUnchanged(agentDir);
        });
        expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      });

      it("asks a turn's second model there on the account its first one used, for a turn that came from elsewhere", async () => {
        const { runWithModelFallback } = await import("./model-fallback.js");
        const asked: Array<[string | undefined, string | undefined]> = [];
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          await writeAuthStore(agentDir);
          runEmbeddedAttemptMock.mockImplementation(async (rawParams) => {
            const attempt = rawParams as { modelId?: string; authProfileId?: string; onTurnPersisted?: () => void };
            attempt.onTurnPersisted?.();
            asked.push([attempt.modelId, attempt.authProfileId]);
            return makeAttempt({
              assistantTexts: [],
              lastAssistant: buildAssistant({
                stopReason: "error",
                errorMessage: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
              }),
            });
          });
          const config = makeConfig({ fallbacks: ["openai/mock-2"] });
          await runWithModelFallback({
            cfg: config,
            provider: "elsewhere",
            model: "first",
            agentDir,
            fallbacksOverride: ["openai/mock-1", "openai/mock-2"],
            run: async (provider, model) => {
              if (provider === "elsewhere") {
                throw Object.assign(new Error("529 overloaded"), { status: 529 });
              }
              // The other account became the pool's first meanwhile: the turn still stays on its own.
              if (model === "mock-2") {
                await writeAuthStore(agentDir, {
                  usageStats: { "openai:p1": { lastUsed: 9 }, "openai:p2": { lastUsed: 1 } },
                });
              }
              return await runEmbeddedPiAgentInline({
                sessionId: "session:one-account-two-models",
                sessionKey: "agent:test:one-account-two-models",
                sessionFile: path.join(workspaceDir, "session.jsonl"),
                workspaceDir,
                agentDir,
                config,
                prompt: "hello",
                provider,
                model,
                callerHasFallbacks: true,
                timeoutMs: 5_000,
                runId: "run:one-account-two-models",
              });
            },
          }).catch(() => undefined);
        });
        expect(new Set(asked.map(([model]) => model))).toEqual(new Set(["mock-1", "mock-2"]));
        expect(new Set(asked.map(([, account]) => account)).size).toBe(1);
      });

      it("still moves on when the account's sign-in is refused", async () => {
        await runAutoPinnedRotationCase({
          errorMessage: "403 terminated",
          sessionKey: "agent:test:one-account-refused",
          runId: "run:one-account-refused",
        });
        expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]).toMatchObject({ authProfileId: "openai:p2" });
      });
    });

    it("keeps the chat on the account that answered after a failure that is not a limit, and asks the placer nothing", async () => {
      moverSpies.placeMovingSession.mockClear();
      await runAutoPinnedRotationCase({
        errorMessage: "403 terminated",
        sessionKey: "agent:test:not-a-limit",
        runId: "run:not-a-limit",
      });
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]).toMatchObject({
        accountMovedFrom: "openai:p1",
        accountMoveCause: "unavailable",
        authProfileId: "openai:p2",
      });
      // Nothing is written as the run leaves the account: only an answer moves the chat.
      expect(placementSpies.persistSessionAccountMove).not.toHaveBeenCalled();
      expect(moverSpies.placeMovingSession).not.toHaveBeenCalled();
    });

    it("writes that move at the new account's first answer, while the turn still works", async () => {
      runEmbeddedAttemptMock.mockReset();
      let writtenDuringTurn = 0;
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        await writeAuthStore(agentDir);
        runEmbeddedAttemptMock
          .mockImplementationOnce(async (rawParams) => {
            (rawParams as { onTurnPersisted?: () => void }).onTurnPersisted?.();
            return makeAttempt({
              assistantTexts: [],
              lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "403 terminated" }),
            });
          })
          .mockImplementationOnce(async (rawParams) => {
            const { onProviderPromptTokens } = rawParams as { onProviderPromptTokens?: (count: number) => void };
            onProviderPromptTokens?.(100);
            onProviderPromptTokens?.(200);
            writtenDuringTurn = placementSpies.persistSessionAccountMove.mock.calls.length;
            return makeAttempt({
              assistantTexts: ["ok"],
              lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }),
            });
          });
        await runAutoPinnedOpenAiTurn({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:busy-overload",
          runId: "run:busy-overload",
        });
      });
      expect(writtenDuringTurn).toBe(1);
      expect(placementSpies.persistSessionAccountMove).toHaveBeenCalledTimes(1);
      expect(placementSpies.persistSessionAccountMove.mock.calls[0]?.[0]).toMatchObject({
        from: "openai:p1",
        to: "openai:p2",
        cause: "unavailable",
      });
      // Written already, so the turn's end writes no second move.
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]?.accountMovedFrom).toBeUndefined();
    });

    it("asks the placer where to go when the run leaves its account", async () => {
      moverSpies.placeMovingSession.mockClear();
      await runAutoPinnedRotationCase({
        errorMessage: "429 rate limit exceeded",
        sessionKey: "agent:test:placer-asked",
        runId: "run:placer-asked",
      });
      expect(moverSpies.placeMovingSession).toHaveBeenCalled();
      expect(moverSpies.placeMovingSession.mock.calls.at(-1)?.[0]).toMatchObject({
        provider: "openai",
        among: ["openai:p2"],
      });
    });

    it("hands the row no account moved from, when the run served on the account it started on", async () => {
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        await writeAuthStore(agentDir);
        mockSingleSuccessfulAttempt();
        await runAutoPinnedOpenAiTurn({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:placed-kept",
          runId: "run:placed-kept",
        });
      });

      expect(placementSpies.placedAccountMovedAtLimit.mock.calls[0]?.[0]).toMatchObject({
        startedOn: "openai:p1",
        startedOnSource: "auto",
        servedOn: "openai:p1",
      });
      expect(placementSpies.persistSessionLastTurn).toHaveBeenCalledTimes(1);
      const persisted = placementSpies.persistSessionLastTurn.mock.calls[0]?.[0];
      expect(persisted?.authProfileId).toBe("openai:p1");
      expect(persisted?.accountMovedFrom).toBeUndefined();
    });

    it("rotates past an account past its plan's own stop onto the next open account", async () => {
      planStopSpies.planOwnStopMatcher.mockClear();
      planStopSpies.planOwnStopMatcher.mockReturnValue((profileId) => profileId === "openai:p2");
      try {
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          const authPath = path.join(agentDir, "auth-profiles.json");
          await fs.writeFile(
            authPath,
            JSON.stringify({
              version: 1,
              profiles: {
                "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" },
                "openai:p2": { type: "api_key", provider: "openai", key: "sk-two" },
                "openai:p3": { type: "api_key", provider: "openai", key: "sk-three" },
              },
              order: { openai: ["openai:p1", "openai:p2", "openai:p3"] },
              usageStats: {
                "openai:p1": { lastUsed: 1 },
                "openai:p2": { lastUsed: 2 },
                "openai:p3": { lastUsed: 3 },
              },
            }),
          );
          runEmbeddedAttemptMock
            .mockResolvedValueOnce(
              makeAttempt({
                assistantTexts: [],
                lastAssistant: buildAssistant({ stopReason: "error", errorMessage: "403 terminated" }),
              }),
            )
            .mockResolvedValueOnce(
              makeAttempt({
                assistantTexts: ["ok"],
                lastAssistant: buildAssistant({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }),
              }),
            );

          await runAutoPinnedOpenAiTurn({
            agentDir,
            workspaceDir,
            sessionKey: "agent:test:rotate-skip-plan-stop",
            runId: "run:rotate-skip-plan-stop",
          });
        });
      } finally {
        if (planStopSpies.realPlanOwnStopMatcher) {
          planStopSpies.planOwnStopMatcher.mockImplementation(planStopSpies.realPlanOwnStopMatcher);
        }
      }

      expect(planStopSpies.planOwnStopMatcher).toHaveBeenCalled();
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      expect(placementSpies.persistSessionLastTurn).toHaveBeenCalledTimes(1);
      expect(placementSpies.persistSessionLastTurn.mock.calls[0]?.[0]?.authProfileId).toBe("openai:p3");
    });
  });

  describe("accounts switched off for the turn's kind", () => {
    type RunParams = Parameters<typeof runEmbeddedPiAgentInline>[0];
    const OUTSIDER = { senderIsOwner: false } satisfies Partial<RunParams>;
    const OWNER = { senderIsOwner: true, ownerAuthoritySource: "connection" } satisfies Partial<RunParams>;
    const SCHEDULED = { trigger: "cron" } satisfies Partial<RunParams>;

    /**
     * One turn over the accounts of `allowed`, tried in that order: true for one that may serve what `use` names, false
     * for one switched off for it. Those in `onlyWhenPicked` are not on for Chat. Answers the accounts the turn was
     * sent on.
     */
    async function accountsAsked(params: {
      use: "othersUse" | "unattendedUse" | "arcUse";
      allowed: Record<string, boolean>;
      onlyWhenPicked?: readonly string[];
      poolId?: string;
      turn: Partial<RunParams>;
    }): Promise<Array<string | undefined>> {
      const ids = Object.keys(params.allowed);
      await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
        if (params.poolId) {
          const { writeAccountPool } = await import("./routing/pools-store.js");
          writeAccountPool({
            id: params.poolId,
            name: "Account Use Pool",
            isDefault: false,
            accountOrder: ids,
            strategy: { kind: "inherit" },
          });
        }
        await fs.writeFile(
          path.join(agentDir, "auth-profiles.json"),
          JSON.stringify({
            version: 1,
            profiles: Object.fromEntries(
              ids.map((id) => [id, { type: "api_key", provider: "openai", key: `test-${id}` }]),
            ),
            order: { openai: ids },
            ...(params.onlyWhenPicked
              ? {
                  accountPlace: Object.fromEntries(
                    ids.map((id) => [id, params.onlyWhenPicked?.includes(id) ? "not_routable" : "routable"]),
                  ),
                }
              : {}),
            [params.use]: Object.fromEntries(
              ids.map((id) => [id, { allowed: params.allowed[id], by: "operator", at: "2026-12-01T00:00:00.000Z" }]),
            ),
          }),
        );
        await runEmbeddedPiAgentInline({
          sessionId: "session:test",
          sessionKey: "agent:test:account-use",
          sessionFile: path.join(workspaceDir, "session.jsonl"),
          workspaceDir,
          agentDir,
          config: makeConfig(),
          prompt: "hello",
          provider: "openai",
          model: "mock-1",
          timeoutMs: 5_000,
          runId: "run:account-use",
          ...(params.poolId ? { poolId: params.poolId } : {}),
          ...params.turn,
        });
      });
      return runEmbeddedAttemptMock.mock.calls.map(
        ([attempt]) => (attempt as { authProfileId?: string }).authProfileId,
      );
    }

    it.each([
      ["in the accounts' own order", {}],
      ["kept from an earlier turn", { authProfileId: "openai:p1", authProfileIdSource: "auto" }],
      ["picked for the chat", { authProfileId: "openai:p1", authProfileIdSource: "user" }],
    ] as const)(
      "answers an outside message on the next allowed account when the first is off for others: %s",
      async (_name, chosen) => {
        mockSingleSuccessfulAttempt();

        const asked = await accountsAsked({
          use: "othersUse",
          allowed: { "openai:p1": false, "openai:p2": true },
          turn: { ...OUTSIDER, ...chosen },
        });

        expect(asked).toEqual(["openai:p2"]);
      },
    );

    it("leaves an account that is off for others out when an allowed one reaches its limit", async () => {
      moverSpies.placeMovingSession.mockClear();
      mockFailedThenSuccessfulAttempt("429 rate limit exceeded");

      const asked = await accountsAsked({
        use: "othersUse",
        allowed: { "openai:p1": true, "openai:p2": false, "openai:p3": true },
        turn: { ...OUTSIDER, authProfileId: "openai:p1", authProfileIdSource: "auto" },
      });

      expect(asked).toEqual(["openai:p1", "openai:p3"]);
      expect(moverSpies.placeMovingSession.mock.calls.at(-1)?.[0].among).toEqual(["openai:p3"]);
    });

    it("refuses an outside message, and asks no account, when every account is off for others", async () => {
      await expect(
        accountsAsked({
          use: "othersUse",
          allowed: { "openai:p1": false, "openai:p2": false },
          turn: OUTSIDER,
        }),
      ).rejects.toMatchObject({ name: "FailoverError", reason: "no_usable_account", code: "not_for_others" });

      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });

    describe("with accounts that are only when picked", () => {
      const PICKED = { authProfileId: "openai:p1", authProfileIdSource: "user" } satisfies Partial<RunParams>;
      const BOTH = ["openai:p1", "openai:p2"];
      const PICKED_FIRST = { "openai:p1": false, "openai:p2": true };
      const PICKED_LAST = { "openai:p2": true, "openai:p1": false };

      it.each([
        ["an outside message", "first", "othersUse", OUTSIDER, PICKED_FIRST, "not_for_others"],
        ["an outside message", "last", "othersUse", OUTSIDER, PICKED_LAST, "not_for_others"],
        ["a scheduled turn", "first", "unattendedUse", SCHEDULED, PICKED_FIRST, "not_for_unattended"],
        ["a scheduled turn", "last", "unattendedUse", SCHEDULED, PICKED_LAST, "not_for_unattended"],
      ] as const)(
        "refuses %s, and asks no other account, when the picked one, %s in the order, is off for it",
        async (_name, _place, use, turn, allowed, code) => {
          await expect(
            accountsAsked({ use, allowed, onlyWhenPicked: BOTH, turn: { ...turn, ...PICKED } }),
          ).rejects.toMatchObject({ name: "FailoverError", reason: "no_usable_account", code });

          expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
        },
      );

      it.each([
        ["first", PICKED_FIRST],
        ["last", PICKED_LAST],
      ] as const)(
        "refuses it in a named pool with the same reason, the picked one %s in the pool",
        async (_place, allowed) => {
          await expect(
            accountsAsked({
              use: "othersUse",
              allowed,
              onlyWhenPicked: BOTH,
              poolId: "pool-account-use",
              turn: { ...OUTSIDER, ...PICKED },
            }),
          ).rejects.toMatchObject({ name: "FailoverError", reason: "no_usable_account", code: "not_for_others" });

          expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
        },
      );

      it.each([
        ["with no pool", PICKED_FIRST, {}],
        ["with no pool, the picked one last", PICKED_LAST, {}],
        ["in a named pool", PICKED_FIRST, { poolId: "pool-account-use" }],
      ] as const)(
        "refuses the owner's own message with the picked account's reason when it is off in Arc: %s",
        async (_name, allowed, pool) => {
          await expect(
            accountsAsked({ use: "arcUse", allowed, onlyWhenPicked: BOTH, turn: { ...OWNER, ...PICKED }, ...pool }),
          ).rejects.toMatchObject({
            name: "FailoverError",
            reason: "no_usable_account",
            code: "not_used_in_arc",
            profileId: "openai:p1",
          });

          expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
        },
      );

      it("answers the owner's own message on an account that is on for Chat when the picked one is off in Arc", async () => {
        mockSingleSuccessfulAttempt();

        const asked = await accountsAsked({
          use: "arcUse",
          allowed: { ...PICKED_FIRST, "openai:p3": true },
          onlyWhenPicked: BOTH,
          turn: { ...OWNER, ...PICKED },
        });

        expect(asked).toEqual(["openai:p3"]);
      });

      it("answers an outside message on another account that is on for Chat and allowed", async () => {
        mockSingleSuccessfulAttempt();

        const asked = await accountsAsked({
          use: "othersUse",
          allowed: { ...PICKED_FIRST, "openai:p3": true },
          onlyWhenPicked: BOTH,
          turn: { ...OUTSIDER, ...PICKED },
        });

        expect(asked).toEqual(["openai:p3"]);
      });

      it.each([
        ["an outside message", "othersUse", OUTSIDER, "not_for_others"],
        ["a scheduled turn", "unattendedUse", SCHEDULED, "not_for_unattended"],
        [
          "a scheduled turn whose job names the account",
          "unattendedUse",
          {
            ...SCHEDULED,
            authProfileId: "openai:p1",
            authProfileIdSource: "auto",
            allowedProfileIds: ["openai:p1", "openai:p2"],
          },
          "not_for_unattended",
        ],
      ] as const)(
        "refuses %s when no account was picked for the chat and the first in the order is off for it",
        async (_name, use, turn, code) => {
          await expect(
            accountsAsked({
              use,
              allowed: PICKED_FIRST,
              onlyWhenPicked: BOTH,
              turn: turn as Partial<RunParams>,
            }),
          ).rejects.toMatchObject({ name: "FailoverError", reason: "no_usable_account", code });

          expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
        },
      );

      it("answers an outside message on the first account in the order when it is allowed and none was picked", async () => {
        mockSingleSuccessfulAttempt();

        const asked = await accountsAsked({
          use: "othersUse",
          allowed: PICKED_LAST,
          onlyWhenPicked: BOTH,
          turn: OUTSIDER,
        });

        expect(asked).toEqual(["openai:p2"]);
      });

      it("answers the owner's own message on the account he picked", async () => {
        mockSingleSuccessfulAttempt();

        const asked = await accountsAsked({
          use: "othersUse",
          allowed: PICKED_LAST,
          onlyWhenPicked: BOTH,
          turn: { ...OWNER, ...PICKED },
        });

        expect(asked).toEqual(["openai:p1"]);
      });
    });

    it("runs a scheduled turn on the next allowed account when the first is off for unattended work", async () => {
      mockSingleSuccessfulAttempt();

      const asked = await accountsAsked({
        use: "unattendedUse",
        allowed: { "openai:p1": false, "openai:p2": true },
        turn: SCHEDULED,
      });

      expect(asked).toEqual(["openai:p2"]);
    });

    it("answers the owner's own message on the first account, though it is off for others", async () => {
      mockSingleSuccessfulAttempt();

      const asked = await accountsAsked({
        use: "othersUse",
        allowed: { "openai:p1": false, "openai:p2": true },
        turn: OWNER,
      });

      expect(asked).toEqual(["openai:p1"]);
    });

    describe("operator-picked router model", () => {
      const ROUTER_CONNECTION = "cliproxy:default";
      const SYNCED_ACCOUNT = "anthropic:via:cliproxy:a1";
      const POOL_ID = "pool-router-pick";

      async function runRouterPickTurn(params: {
        turn: Partial<RunParams>;
        syncedOffForOthers?: boolean;
      }): Promise<Array<string | undefined>> {
        await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
          const cfg = makeConfig();
          const { writeAccountPool } = await import("./routing/pools-store.js");
          writeAccountPool({
            id: POOL_ID,
            name: "Router Pick Pool",
            isDefault: false,
            accountOrder: [SYNCED_ACCOUNT],
            strategy: { kind: "inherit" },
          });
          await fs.writeFile(
            path.join(agentDir, "auth-profiles.json"),
            JSON.stringify({
              version: 1,
              profiles: {
                [ROUTER_CONNECTION]: { type: "api_key", provider: "cliproxy", key: "test-router-key" },
                [SYNCED_ACCOUNT]: {
                  type: "api_key",
                  provider: "anthropic",
                  key: "test-copy-key",
                  accountKind: "subscription",
                  servedModels: ["claude-sonnet-5"],
                  servedKinds: ["chat"],
                  via: {
                    adapter: "cliproxy",
                    connectionProfileId: ROUTER_CONNECTION,
                    prefix: "a1",
                    ref: "ref-a1",
                    label: "CLIProxyAPI",
                  },
                },
              },
              ...(params.syncedOffForOthers
                ? {
                    othersUse: {
                      [SYNCED_ACCOUNT]: { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" },
                    },
                  }
                : {}),
            }),
          );
          await runEmbeddedPiAgentInline({
            sessionId: "session:router-pick",
            sessionKey: "agent:test:router-pick",
            sessionFile: path.join(workspaceDir, "session.jsonl"),
            workspaceDir,
            agentDir,
            config: cfg,
            prompt: "hello",
            provider: "cliproxy",
            model: "unlisted-router-model",
            poolId: POOL_ID,
            timeoutMs: 5_000,
            runId: "run:router-pick",
            ...params.turn,
          });
        });
        return runEmbeddedAttemptMock.mock.calls.map(
          ([attempt]) => (attempt as { authProfileId?: string }).authProfileId,
        );
      }

      it("answers the operator's pick on the router's connection when no synced account serves that model", async () => {
        mockSingleSuccessfulAttempt();

        const asked = await runRouterPickTurn({
          turn: { ...OWNER, operatorPickedModel: true },
        });

        expect(asked).toEqual([ROUTER_CONNECTION]);
      });

      it("asks no account for the same turn without the operator's model pick flag", async () => {
        await expect(runRouterPickTurn({ turn: OWNER })).rejects.toThrow();

        expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      });

      it("does not use the router's connection on an outside turn when a synced account behind it is off for others", async () => {
        await expect(
          runRouterPickTurn({
            turn: { ...OUTSIDER, operatorPickedModel: true },
            syncedOffForOthers: true,
          }),
        ).rejects.toThrow();

        expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
      });
    });
  });
});
