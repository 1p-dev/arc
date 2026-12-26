/**
 * Lives in the UNIT lane, and the name is load-bearing: do not restore the
 * `.e2e` suffix. Nothing here is end-to-end. Every attempt is mocked, the only
 * URLs are example.com and are never dialled, and there is no runtime, network
 * or tenant. The suffix used to route it to vitest.e2e.config.ts, which only
 * `test:e2e` invokes and nobody invokes, so it was collected by a lane that
 * never ran.
 *
 * That is exactly how the sibling rotation suite rotted (#504): three separate
 * policy decisions moved account behaviour underneath it while nothing ran it,
 * and it was nine tests red before anyone noticed. This one was measured at the
 * same time and was still green at 11 passed, so it is being moved BEFORE it
 * rots rather than after.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import type { AuthProfileFailureReason } from "./auth-profiles.js";
import { runWithModelFallback } from "./model-fallback.js";
import { TurnContinuationError } from "./pi-embedded-runner/run/continued-turn-error.js";
import type { EmbeddedRunAttemptResult } from "./pi-embedded-runner/run/types.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const runEmbeddedAttemptMock = vi.fn<(params: unknown) => Promise<EmbeddedRunAttemptResult>>();
const { computeBackoffMock, sleepWithAbortMock } = vi.hoisted(() => ({
  computeBackoffMock: vi.fn(
    (_policy: { initialMs: number; maxMs: number; factor: number; jitter: number }, _attempt: number) => 321,
  ),
  sleepWithAbortMock: vi.fn(async (_ms: number, _abortSignal?: AbortSignal) => undefined),
}));

vi.mock("./pi-embedded-runner/run/attempt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pi-embedded-runner/run/attempt.js")>();
  return {
    ...actual,
    runEmbeddedAttempt: (params: unknown) => runEmbeddedAttemptMock(params),
  };
});

vi.mock("../infra/backoff.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/backoff.js")>();
  return {
    ...actual,
    computeBackoff: (policy: { initialMs: number; maxMs: number; factor: number; jitter: number }, attempt: number) =>
      computeBackoffMock(policy, attempt),
    sleepWithAbort: (ms: number, abortSignal?: AbortSignal) => sleepWithAbortMock(ms, abortSignal),
  };
});

vi.mock("./models-config.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./models-config.js")>();
  return {
    ...mod,
    ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
  };
});

const installRunEmbeddedMocks = () => {
  vi.doMock("../plugins/hook-runner-global.js", () => ({
    getGlobalHookRunner: vi.fn(() => undefined),
  }));
  vi.doMock("../context-engine/index.js", () => ({
    ensureContextEnginesInitialized: vi.fn(),
    resolveContextEngine: vi.fn(async () => ({
      dispose: async () => undefined,
    })),
  }));
  vi.doMock("./runtime-plugins.js", () => ({
    ensureRuntimePluginsLoaded: vi.fn(),
  }));
  vi.doMock("./pi-embedded-runner/model.js", () => ({
    resolveModelAsync: async (provider: string, modelId: string) => ({
      model: {
        id: modelId,
        name: modelId,
        api: "openai-responses",
        provider,
        baseUrl: `https://example.com/${provider}`,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 16_000,
        maxTokens: 2048,
        // Suffix convention for the tool-support fallback cases: this is the
        // one model property that empties the whole per-turn tool array.
        ...(modelId.endsWith("-notools") ? { compat: { supportsTools: false } } : {}),
      },
      error: undefined,
      authStorage: {
        setRuntimeApiKey: vi.fn(),
      },
      modelRegistry: {},
    }),
  }));
  vi.doMock("../plugins/provider-runtime.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../plugins/provider-runtime.js")>();
    return {
      ...actual,
      prepareProviderRuntimeAuth: vi.fn(async () => undefined),
      resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
    };
  });
};

let runEmbeddedPiAgent: typeof import("./pi-embedded-runner/run.js").runEmbeddedPiAgent;
let routingDir: string | undefined;
let prevTestRoutingDb: string | undefined;
const routingCleanups: Array<() => void> = [];

beforeAll(async () => {
  // Seed the declared primary -> fallback chain in a temp routing DB shared
  // across both module graphs (pre- and post-resetModules): resolveRoute reads
  // the SQLite routing store rather than legacy agents.defaults.model, and
  // live-discovered providers like groq are not guessed by implicitDefaultChain.
  routingDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-model-fallback-routing-"));
  prevTestRoutingDb = process.env.PLAYER_ONE_TEST_ROUTING_DB;
  process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(routingDir, "routing.db");

  const preStore = await import("./routing/store.js");
  const preRouter = await import("./routing/router.js");
  preStore.closeRoutingStore();
  preRouter.flushRouterCaches();
  preStore.writeRoutingTable({
    default: { models: ["openai/mock-1", "groq/mock-2"] },
  });
  routingCleanups.push(() => {
    preStore.closeRoutingStore();
    preRouter.flushRouterCaches();
  });

  vi.resetModules();
  installRunEmbeddedMocks();
  const postStore = await import("./routing/store.js");
  const postRouter = await import("./routing/router.js");
  routingCleanups.push(() => {
    postStore.closeRoutingStore();
    postRouter.flushRouterCaches();
  });
  ({ runEmbeddedPiAgent } = await import("./pi-embedded-runner/run.js"));
});

afterAll(async () => {
  if (prevTestRoutingDb === undefined) {
    delete process.env.PLAYER_ONE_TEST_ROUTING_DB;
  } else {
    process.env.PLAYER_ONE_TEST_ROUTING_DB = prevTestRoutingDb;
  }
  for (const cleanup of routingCleanups) {
    cleanup();
  }
  routingCleanups.length = 0;
  if (routingDir) {
    await fs.rm(routingDir, { recursive: true, force: true });
    routingDir = undefined;
  }
});

beforeEach(() => {
  runEmbeddedAttemptMock.mockReset();
  computeBackoffMock.mockClear();
  sleepWithAbortMock.mockClear();
});

const baseUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const OVERLOADED_ERROR_PAYLOAD = '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
const REVOKED_OAUTH_ERROR = "Encountered invalidated oauth token for user, failing request";

const buildAssistant = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: "openai-responses",
  provider: "openai",
  model: "mock-1",
  usage: baseUsage,
  stopReason: "stop",
  timestamp: Date.now(),
  ...overrides,
});

const makeAttempt = (overrides: Partial<EmbeddedRunAttemptResult>): EmbeddedRunAttemptResult => ({
  aborted: false,
  timedOut: false,
  timedOutDuringCompaction: false,
  promptError: null,
  sessionIdUsed: "session:test",
  systemPromptReport: undefined,
  messagesSnapshot: [],
  assistantTexts: [],
  toolMetas: [],
  lastAssistant: undefined,
  didSendViaMessagingTool: false,
  messagingToolSentTexts: [],
  messagingToolSentMediaUrls: [],
  messagingToolSentTargets: [],
  cloudCodeAssistFormatError: false,
  ...overrides,
});

// Each provider is connected through an account (the agent's auth store holds
// the keys). A key on a config row is retired, and the router does not count a
// catalogue row such as openai's without an account. Listing the accounts makes
// them the provider's profile order, so every one a test stores is named; one a
// test's store lacks is skipped.
function makeConfig(): PlayerOneConfig {
  return {
    auth: {
      profiles: {
        "openai:p1": { provider: "openai", mode: "api_key" },
        "openai:p2": { provider: "openai", mode: "api_key" },
        "groq:p1": { provider: "groq", mode: "api_key" },
      },
    },
    agents: {
      defaults: {
        model: {
          primary: "openai/mock-1",
          fallbacks: ["groq/mock-2"],
        },
      },
    },
    models: {
      providers: {
        openai: {
          api: "openai-responses",
          baseUrl: "https://example.com/openai",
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
        groq: {
          api: "openai-responses",
          baseUrl: "https://example.com/groq",
          models: [
            {
              id: "mock-2",
              name: "Mock 2",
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
  } satisfies PlayerOneConfig;
}

async function withAgentWorkspace<T>(fn: (ctx: { agentDir: string; workspaceDir: string }) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-model-fallback-"));
  const agentDir = path.join(root, "agent");
  const workspaceDir = path.join(root, "workspace");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  try {
    return await fn({ agentDir, workspaceDir });
  } finally {
    if (prevAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function writeAuthStore(
  agentDir: string,
  usageStats?: Record<
    string,
    {
      lastUsed?: number;
      cooldownUntil?: number;
      disabledUntil?: number;
      disabledReason?: AuthProfileFailureReason;
      failureCounts?: Partial<Record<AuthProfileFailureReason, number>>;
    }
  >,
) {
  await fs.writeFile(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "openai:p1": { type: "api_key", provider: "openai", key: "sk-openai" },
        "groq:p1": { type: "api_key", provider: "groq", key: "sk-groq" },
        "mistral:p1": { type: "api_key", provider: "mistral", key: "sk-mistral" },
      },
      usageStats:
        usageStats ??
        ({
          "openai:p1": { lastUsed: 1 },
          "groq:p1": { lastUsed: 2 },
          "mistral:p1": { lastUsed: 3 },
        } as const),
    }),
  );
}

async function readUsageStats(agentDir: string) {
  const raw = await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf-8");
  return JSON.parse(raw).usageStats as Record<string, Record<string, unknown> | undefined>;
}

async function runEmbeddedFallback(params: {
  agentDir: string;
  workspaceDir: string;
  sessionKey: string;
  runId: string;
  abortSignal?: AbortSignal;
  fallbacksOverride?: string[];
  includeFallbackTransition?: boolean;
}) {
  const cfg = makeConfig();
  return await runWithModelFallback({
    cfg,
    provider: "openai",
    model: "mock-1",
    runId: params.runId,
    agentDir: params.agentDir,
    ...(params.fallbacksOverride ? { fallbacksOverride: params.fallbacksOverride } : {}),
    ...(params.includeFallbackTransition ? { includeFallbackTransition: true } : {}),
    run: (provider, model, options) =>
      runEmbeddedPiAgent({
        fallbackTransition: options?.fallbackTransition,
        // The chain has fallbacks on every candidate, a next one only while it is queued.
        callerHasFallbacks: true,
        ...(options?.hasNextCandidate ? { callerHasNextCandidate: true } : {}),
        sessionId: `session:${params.runId}`,
        sessionKey: params.sessionKey,
        sessionFile: path.join(params.workspaceDir, `${params.runId}.jsonl`),
        workspaceDir: params.workspaceDir,
        agentDir: params.agentDir,
        config: cfg,
        prompt: "hello",
        provider,
        model,
        authProfileIdSource: "auto",
        allowTransientCooldownProbe: options?.allowTransientCooldownProbe,
        timeoutMs: 5_000,
        runId: params.runId,
        abortSignal: params.abortSignal,
        enqueue: async (task) => await task(),
      }),
  });
}

function mockPrimaryOverloadedThenFallbackSuccess() {
  mockPrimaryErrorThenFallbackSuccess(OVERLOADED_ERROR_PAYLOAD);
}

function mockPrimaryErrorThenFallbackSuccess(errorMessage: string) {
  runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
    const attemptParams = params as { provider: string; modelId: string; authProfileId?: string };
    if (attemptParams.provider === "openai") {
      return makeAttempt({
        assistantTexts: [],
        lastAssistant: buildAssistant({
          provider: "openai",
          model: "mock-1",
          stopReason: "error",
          errorMessage,
        }),
      });
    }
    if (attemptParams.provider === "groq") {
      return makeAttempt({
        assistantTexts: ["fallback ok"],
        lastAssistant: buildAssistant({
          provider: "groq",
          model: "mock-2",
          stopReason: "stop",
          content: [{ type: "text", text: "fallback ok" }],
        }),
      });
    }
    throw new Error(`Unexpected provider ${attemptParams.provider}`);
  });
}

function expectOpenAiThenGroqAttemptOrder(params?: { expectOpenAiAuthProfileId?: string }) {
  expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
  const firstCall = runEmbeddedAttemptMock.mock.calls[0]?.[0] as
    | { provider?: string; authProfileId?: string }
    | undefined;
  const secondCall = runEmbeddedAttemptMock.mock.calls[1]?.[0] as { provider?: string } | undefined;
  expect(firstCall).toBeDefined();
  expect(secondCall).toBeDefined();
  expect(firstCall?.provider).toBe("openai");
  if (params?.expectOpenAiAuthProfileId) {
    expect(firstCall?.authProfileId).toBe(params.expectOpenAiAuthProfileId);
  }
  expect(secondCall?.provider).toBe("groq");
}

function mockAllProvidersOverloaded() {
  runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
    const attemptParams = params as { provider: string; modelId: string; authProfileId?: string };
    if (attemptParams.provider === "openai" || attemptParams.provider === "groq") {
      return makeAttempt({
        assistantTexts: [],
        lastAssistant: buildAssistant({
          provider: attemptParams.provider,
          model: attemptParams.provider === "openai" ? "mock-1" : "mock-2",
          stopReason: "error",
          errorMessage: OVERLOADED_ERROR_PAYLOAD,
        }),
      });
    }
    throw new Error(`Unexpected provider ${attemptParams.provider}`);
  });
}

describe("runWithModelFallback + runEmbeddedPiAgent overload policy", () => {
  it("falls back across providers after an overloaded primary failure WITHOUT benching the account", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockPrimaryOverloadedThenFallbackSuccess();

      const result = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:overloaded-cross-provider",
        runId: "run:overloaded-cross-provider",
      });

      expect(result.provider).toBe("groq");
      expect(result.model).toBe("mock-2");
      expect(result.attempts[0]?.reason).toBe("overloaded");
      expect(result.result.payloads?.[0]?.text ?? "").toContain("fallback ok");

      const usageStats = await readUsageStats(agentDir);
      // Overloaded (HTTP 529) is a provider-wide transient signal, not an account
      // problem -> the cross-provider fallback still happens, but the primary's
      // profile must NOT be benched (no transient cooldown, no failure counts).
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStats["openai:p1"]?.failureCounts).toBeUndefined();
      expect(typeof usageStats["groq:p1"]?.lastUsed).toBe("number");

      expectOpenAiThenGroqAttemptOrder();
      expect(computeBackoffMock).toHaveBeenCalledTimes(1);
      expect(sleepWithAbortMock).toHaveBeenCalledTimes(1);
    });
  });

  it("rotates revoked OAuth profiles before falling back to another model", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const authPath = path.join(agentDir, "auth-profiles.json");
      await fs.writeFile(
        authPath,
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "sk-openai-one" },
            "openai:p2": { type: "api_key", provider: "openai", key: "sk-openai-two" },
            "groq:p1": { type: "api_key", provider: "groq", key: "sk-groq" },
          },
          usageStats: {
            "openai:p1": { lastUsed: 1 },
            "openai:p2": { lastUsed: 2 },
            "groq:p1": { lastUsed: 3 },
          },
        }),
      );
      mockPrimaryErrorThenFallbackSuccess(REVOKED_OAUTH_ERROR);

      const result = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:revoked-oauth-model-fallback",
        runId: "run:revoked-oauth-model-fallback",
      });

      expect(result.provider).toBe("groq");
      expect(result.model).toBe("mock-2");
      expect(result.attempts[0]?.reason).toBe("auth_permanent");
      expect(result.result.payloads?.[0]?.text ?? "").toContain("fallback ok");

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(3);
      expect(
        runEmbeddedAttemptMock.mock.calls.map((call) => {
          const params = call[0] as { provider?: string; authProfileId?: string };
          return [params.provider, params.authProfileId];
        }),
      ).toEqual([
        ["openai", "openai:p1"],
        ["openai", "openai:p2"],
        ["groq", "groq:p1"],
      ]);

      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]).toMatchObject({
        lastUsed: 1,
        disabledReason: "auth_permanent",
      });
      expect(usageStats["openai:p2"]).toMatchObject({
        lastUsed: 2,
        disabledReason: "auth_permanent",
      });
      expect(typeof usageStats["openai:p1"]?.disabledUntil).toBe("number");
      expect(typeof usageStats["openai:p2"]?.disabledUntil).toBe("number");
      expect(typeof usageStats["groq:p1"]?.lastUsed).toBe("number");
    });
  });

  it("asks no other account, and rests none, when the turn itself could not be continued", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await fs.writeFile(
        path.join(agentDir, "auth-profiles.json"),
        JSON.stringify({
          version: 1,
          profiles: {
            "openai:p1": { type: "api_key", provider: "openai", key: "sk-openai-one" },
            "openai:p2": { type: "api_key", provider: "openai", key: "sk-openai-two" },
            "groq:p1": { type: "api_key", provider: "groq", key: "sk-groq" },
          },
          usageStats: { "openai:p1": { lastUsed: 1 }, "openai:p2": { lastUsed: 2 }, "groq:p1": { lastUsed: 3 } },
        }),
      );
      runEmbeddedAttemptMock.mockImplementation(async (params: unknown) =>
        (params as { provider: string }).provider === "openai"
          ? makeAttempt({ promptError: new TurnContinuationError("nothing to act on") })
          : makeAttempt({
              assistantTexts: ["fallback ok"],
              lastAssistant: buildAssistant({ provider: "groq", model: "mock-2", stopReason: "stop" }),
            }),
      );

      const result = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:turn-not-continued",
        runId: "run:turn-not-continued",
      });

      expect(result.provider).toBe("groq");
      expectOpenAiThenGroqAttemptOrder({ expectOpenAiAuthProfileId: "openai:p1" });
      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStats["openai:p1"]?.failureCounts).toBeUndefined();
    });
  });

  it("surfaces a bounded overloaded summary when every fallback candidate is overloaded", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockAllProvidersOverloaded();

      let thrown: unknown;
      try {
        await runEmbeddedFallback({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:all-overloaded",
          runId: "run:all-overloaded",
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toMatch(/^All models failed \(2\): /);
      expect((thrown as Error).message).toMatch(/openai\/mock-1: .* \(overloaded\) \| groq\/mock-2: .* \(overloaded\)/);

      const usageStats = await readUsageStats(agentDir);
      // Every candidate overloaded -> the bounded summary surfaces, but no account
      // is benched for a transient provider-capacity problem.
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStats["groq:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStats["openai:p1"]?.failureCounts).toBeUndefined();
      expect(usageStats["groq:p1"]?.failureCounts).toBeUndefined();
      expect(usageStats["openai:p1"]?.disabledUntil).toBeUndefined();
      expect(usageStats["groq:p1"]?.disabledUntil).toBeUndefined();

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(2);
      expect(computeBackoffMock).toHaveBeenCalledTimes(2);
      expect(sleepWithAbortMock).toHaveBeenCalledTimes(2);
    });
  });

  it("probes a provider already in an overloaded cooldown before falling back", async () => {
    // The probe-a-cooled-primary mechanism is reason-agnostic: a profile already in
    // a cooldown (however it got there) is still probed once before the chain moves
    // on. (Runs no longer CREATE an overloaded cooldown -- see the unit coverage in
    // cooldown/failure-signal.test.ts -- but a pre-existing one is still honoured.)
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      const now = Date.now();
      await writeAuthStore(agentDir, {
        "openai:p1": {
          lastUsed: 1,
          cooldownUntil: now + 60_000,
          failureCounts: { overloaded: 2 },
        },
        "groq:p1": { lastUsed: 2 },
      });
      mockPrimaryOverloadedThenFallbackSuccess();

      const result = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:overloaded-probe-fallback",
        runId: "run:overloaded-probe-fallback",
      });

      expect(result.provider).toBe("groq");
      expectOpenAiThenGroqAttemptOrder({ expectOpenAiAuthProfileId: "openai:p1" });
    });
  });

  it("does NOT persist an overloaded cooldown across turns (each turn fails over fresh)", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockPrimaryOverloadedThenFallbackSuccess();

      const firstResult = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:overloaded-two-turns:first",
        runId: "run:overloaded-two-turns:first",
      });

      expect(firstResult.provider).toBe("groq");

      // The first overload left no cooldown behind, so the second turn re-tries the
      // primary from a clean slate (no "all in cooldown" lock) and fails over again.
      const usageStatsAfterFirst = await readUsageStats(agentDir);
      expect(usageStatsAfterFirst["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStatsAfterFirst["openai:p1"]?.failureCounts).toBeUndefined();

      runEmbeddedAttemptMock.mockClear();
      computeBackoffMock.mockClear();
      sleepWithAbortMock.mockClear();

      mockPrimaryOverloadedThenFallbackSuccess();

      const secondResult = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:overloaded-two-turns:second",
        runId: "run:overloaded-two-turns:second",
      });

      expect(secondResult.provider).toBe("groq");
      expectOpenAiThenGroqAttemptOrder();

      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStats["openai:p1"]?.failureCounts).toBeUndefined();
      expect(computeBackoffMock).toHaveBeenCalledTimes(1);
      expect(sleepWithAbortMock).toHaveBeenCalledTimes(1);
    });
  });

  // The genuine-vs-transient gate (overloaded/transient throttle skip the cooldown,
  // a real usage ceiling benches the account) is unit-tested directly in
  // cooldown/failure-signal.test.ts -- this harness drives the inline-key path on
  // some envs, so the marking is exercised at the unit layer where it is reliable.

  it("keeps bare service-unavailable failures in the timeout lane without persisting cooldown", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockPrimaryErrorThenFallbackSuccess("LLM error: service unavailable");

      const result = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:timeout-cross-provider",
        runId: "run:timeout-cross-provider",
      });

      expect(result.provider).toBe("groq");
      expect(result.attempts[0]?.reason).toBe("timeout");

      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
      expect(usageStats["openai:p1"]?.failureCounts).toBeUndefined();
      expect(computeBackoffMock).not.toHaveBeenCalled();
      expect(sleepWithAbortMock).not.toHaveBeenCalled();
    });
  });

  it("rethrows AbortError during overload backoff instead of falling through fallback", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      const controller = new AbortController();
      mockPrimaryOverloadedThenFallbackSuccess();
      sleepWithAbortMock.mockImplementationOnce(async () => {
        controller.abort();
        throw new Error("aborted");
      });

      await expect(
        runEmbeddedFallback({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:overloaded-backoff-abort",
          runId: "run:overloaded-backoff-abort",
          abortSignal: controller.signal,
        }),
      ).rejects.toMatchObject({
        name: "AbortError",
        message: "Operation aborted",
      });

      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      const firstCall = runEmbeddedAttemptMock.mock.calls[0]?.[0] as { provider?: string } | undefined;
      expect(firstCall?.provider).toBe("openai");
    });
  });
});

/**
 * old tracker #283: after a fallback the main agent stayed online but every
 * tool answered "Tool <name> not found" -- `context_search`, `tools_load`, file
 * reading, skill loading, agent creation. A model whose `compat.supportsTools`
 * is false empties the entire per-turn tool array in the runner, and nothing
 * between the fallback chain and that point filtered such a model out. These
 * cases pin the reported sequence: primary at its usage limit, the next
 * provider rate-limited, and whatever survives must not answer without tools.
 */
describe("runWithModelFallback + runEmbeddedPiAgent tool-support policy", () => {
  const usageLimit = (message: string) => message;

  function mockChain(behaviour: Record<string, "fail" | "ok">) {
    runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
      const { provider, modelId } = params as { provider: string; modelId: string };
      const key = `${provider}/${modelId}`;
      const outcome = behaviour[key];
      if (!outcome) {
        throw new Error(`Unexpected candidate ${key}`);
      }
      if (outcome === "fail") {
        return makeAttempt({
          assistantTexts: [],
          lastAssistant: buildAssistant({
            provider,
            model: modelId,
            stopReason: "error",
            errorMessage: usageLimit(
              '{"type":"error","error":{"type":"rate_limit_error","message":"usage limit reached"}}',
            ),
          }),
        });
      }
      return makeAttempt({
        assistantTexts: [`${key} ok`],
        lastAssistant: buildAssistant({
          provider,
          model: modelId,
          stopReason: "stop",
          content: [{ type: "text", text: `${key} ok` }],
        }),
      });
    });
  }

  const attemptedCandidates = () =>
    runEmbeddedAttemptMock.mock.calls.map((call) => {
      const { provider, modelId } = call[0] as { provider: string; modelId: string };
      return `${provider}/${modelId}`;
    });

  it("refuses a fallback candidate that cannot carry the tools the run had", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockChain({ "openai/mock-1": "fail", "groq/mock-2": "fail" });

      await expect(
        runEmbeddedFallback({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:fallback-tool-support",
          runId: "run:fallback-tool-support",
          fallbacksOverride: ["groq/mock-2", "mistral/mock-3-notools"],
          includeFallbackTransition: true,
        }),
      ).rejects.toThrow(/All models failed/);

      // The tool-less candidate never ran: answering there is the failure this
      // guard exists to prevent, not a success.
      expect(attemptedCandidates()).toEqual(["openai/mock-1", "groq/mock-2"]);
    });
  });

  it("lets a limited account go at once only while another model is queued", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockChain({ "openai/mock-1": "fail", "groq/mock-2": "fail", "mistral/mock-3": "ok" });

      await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:fallback-next-candidate",
        runId: "run:fallback-next-candidate",
        fallbacksOverride: ["groq/mock-2", "mistral/mock-3"],
        includeFallbackTransition: true,
      });

      expect(attemptedCandidates()).toEqual(["openai/mock-1", "groq/mock-2", "mistral/mock-3"]);
      expect(
        runEmbeddedAttemptMock.mock.calls.map(
          (call) => (call[0] as { canLeaveLimitedAccount?: boolean }).canLeaveLimitedAccount,
        ),
      ).toEqual([true, true, false]);
    });
  });

  it("records why the tool-less candidate was skipped", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockChain({ "openai/mock-1": "fail", "groq/mock-2": "fail" });

      let message = "";
      try {
        await runEmbeddedFallback({
          agentDir,
          workspaceDir,
          sessionKey: "agent:test:fallback-tool-support-reason",
          runId: "run:fallback-tool-support-reason",
          fallbacksOverride: ["groq/mock-2", "mistral/mock-3-notools"],
          includeFallbackTransition: true,
        });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }

      expect(message).toContain("cannot use tools");
      expect(message).toContain("mistral/mock-3-notools");
    });
  });

  it("still uses a fallback candidate that can carry tools", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockChain({ "openai/mock-1": "fail", "groq/mock-2": "fail", "mistral/mock-3": "ok" });

      const result = await runEmbeddedFallback({
        agentDir,
        workspaceDir,
        sessionKey: "agent:test:fallback-tool-support-ok",
        runId: "run:fallback-tool-support-ok",
        fallbacksOverride: ["groq/mock-2", "mistral/mock-3"],
        includeFallbackTransition: true,
      });

      expect(result.provider).toBe("mistral");
      expect(result.model).toBe("mock-3");
      expect(attemptedCandidates()).toEqual(["openai/mock-1", "groq/mock-2", "mistral/mock-3"]);
    });
  });

  it("leaves a chain that never had tools alone", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      mockChain({ "openai/mock-1-notools": "fail", "mistral/mock-3-notools": "ok" });

      const result = await runWithModelFallback({
        cfg: makeConfig(),
        provider: "openai",
        model: "mock-1-notools",
        runId: "run:fallback-tool-less-chain",
        agentDir,
        fallbacksOverride: ["mistral/mock-3-notools"],
        includeFallbackTransition: true,
        run: (provider, model, options) =>
          runEmbeddedPiAgent({
            fallbackTransition: options?.fallbackTransition,
            sessionId: "session:run:fallback-tool-less-chain",
            sessionKey: "agent:test:fallback-tool-less-chain",
            sessionFile: path.join(workspaceDir, "tool-less-chain.jsonl"),
            workspaceDir,
            agentDir,
            config: makeConfig(),
            prompt: "hello",
            provider,
            model,
            authProfileIdSource: "auto",
            allowTransientCooldownProbe: options?.allowTransientCooldownProbe,
            timeoutMs: 5_000,
            runId: "run:fallback-tool-less-chain",
            enqueue: async (task) => await task(),
          }),
      });

      // Nothing to preserve, so the degraded-but-working chain must not break.
      expect(result.provider).toBe("mistral");
      expect(result.model).toBe("mock-3-notools");
    });
  });
});

/**
 * An agent's own model switch, mid-turn (private-repo/1p/tasks/model-switch-mid-turn.md),
 * driven through the real runner and walk: the attempt stops at a safe seam
 * with the switch, and the target's attempt resumes the persisted turn.
 */
describe("runWithModelFallback + runEmbeddedPiAgent: an agent's mid-turn model switch", () => {
  async function runSwitching(params: { agentDir: string; workspaceDir: string; runId: string; realLanes?: boolean }) {
    const cfg = makeConfig();
    let index = 0;
    return await runWithModelFallback({
      cfg,
      provider: "openai",
      model: "mock-1",
      runId: params.runId,
      agentDir: params.agentDir,
      includeFallbackTransition: true,
      run: (provider, model, options) => {
        // As the walk's callers do: every call after the first resumes the
        // turn the first one persisted.
        const isFallbackRetry = options?.fallbackTransition !== undefined || index > 0;
        index += 1;
        return runEmbeddedPiAgent({
          fallbackTransition: options?.fallbackTransition,
          sessionId: `session:${params.runId}`,
          sessionKey: "agent:test:switch",
          sessionFile: path.join(params.workspaceDir, `${params.runId}.jsonl`),
          workspaceDir: params.workspaceDir,
          agentDir: params.agentDir,
          config: cfg,
          prompt: "hello",
          provider,
          model,
          authProfileIdSource: "auto",
          timeoutMs: 5_000,
          runId: params.runId,
          isFallbackRetry,
          resumeFailedTurn: isFallbackRetry,
          acceptsModelSwitch: true,
          ...(params.realLanes ? {} : { enqueue: async (task) => await task() }),
        });
      },
    });
  }

  it("goes on with the turn before a message that was already waiting in the chat", async () => {
    const outsideTheTurn = AsyncLocalStorage.snapshot();
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      const order: string[] = [];
      const waiting: Promise<void>[] = [];
      runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
        const { provider } = params as { provider: string };
        order.push(provider);
        if (provider === "openai") {
          waiting.push(
            outsideTheTurn(() =>
              enqueueCommandInLane("session:agent:test:switch", async () => {
                order.push("waiting message");
              }),
            ),
          );
          return makeAttempt({
            lastAssistant: buildAssistant({ provider: "openai", model: "mock-1", stopReason: "toolUse" }),
            modelSwitchRequest: { provider: "mistral", model: "mock-3" },
          });
        }
        return makeAttempt({
          assistantTexts: ["done on mistral"],
          lastAssistant: buildAssistant({ provider: "mistral", model: "mock-3", stopReason: "stop" }),
        });
      });

      const result = await runSwitching({ agentDir, workspaceDir, runId: "run:switch-lane", realLanes: true });
      await Promise.all(waiting);

      expect(result.provider).toBe("mistral");
      expect(order).toEqual(["openai", "mistral", "waiting message"]);
    });
  });

  it("continues the same turn on the model the agent switched to", async () => {
    await withAgentWorkspace(async ({ agentDir, workspaceDir }) => {
      await writeAuthStore(agentDir);
      runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
        const attemptParams = params as { provider: string };
        if (attemptParams.provider === "openai") {
          // The models tool ran; the next provider call met the seam.
          return makeAttempt({
            lastAssistant: buildAssistant({ provider: "openai", model: "mock-1", stopReason: "toolUse" }),
            modelSwitchRequest: { provider: "mistral", model: "mock-3" },
          });
        }
        return makeAttempt({
          assistantTexts: ["done on mistral"],
          lastAssistant: buildAssistant({ provider: "mistral", model: "mock-3", stopReason: "stop" }),
        });
      });

      const result = await runSwitching({ agentDir, workspaceDir, runId: "run:switch" });

      expect(result.provider).toBe("mistral");
      expect(result.model).toBe("mock-3");
      expect(result.result.payloads?.[0]?.text).toContain("done on mistral");
      const calls = runEmbeddedAttemptMock.mock.calls.map(
        ([p]) => p as { provider: string; modelId: string; resumeFailedTurn?: boolean; acceptsModelSwitch?: boolean },
      );
      expect(calls.map((c) => `${c.provider}/${c.modelId}`)).toEqual(["openai/mock-1", "mistral/mock-3"]);
      // The new model resumes the persisted turn, and can itself switch again.
      expect(calls[1]).toMatchObject({ resumeFailedTurn: true, acceptsModelSwitch: true });
      // A switch is not a failure: the account it left is not marked.
      const usageStats = await readUsageStats(agentDir);
      expect(usageStats["openai:p1"]?.failureCounts).toBeUndefined();
      expect(usageStats["openai:p1"]?.cooldownUntil).toBeUndefined();
    });
  });
});
