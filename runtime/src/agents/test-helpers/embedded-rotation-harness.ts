/**
 * The embedded-runner rotation harness, lifted from the auth-profile-rotation
 * e2e file so the SAME mocks, builders and turn runner drive both the e2e
 * suite and the unit-collected selection-stage tests (ruling 27: a test nobody
 * runs is not coverage). One owner, one harness: import these, never copy them.
 *
 * Usage: call `loadEmbeddedRunner()` in `beforeAll` (it resets modules,
 * installs the mocks, and dynamically imports the runner), then drive turns
 * with `runAutoPinnedOpenAiTurn` / `runEmbeddedPiAgentInline`; arrange the
 * store with `writeAuthStore`, read it back with `readUsageStats`.
 */

import { mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { AuthProfileFailureReason } from "../auth-profiles.js";
import type { EmbeddedRunAttemptResult } from "../pi-embedded-runner/run/types.js";
import { getKnownProvider } from "../providers/known-providers.js";
import type { buildMigratedRoutingTable as BuildMigratedRoutingTable } from "../routing/migrate.js";
import type { flushRouterCaches as FlushRouterCaches } from "../routing/router.js";
import type {
  closeRoutingStore as CloseRoutingStore,
  writeRoutingTable as WriteRoutingTable,
} from "../routing/store.js";

// The rotation suites exercise the per-agent store file, not the single store.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

// The router resolves through a routing STORE, and a hermetic suite gets an
// empty in-memory one unless it says otherwise -- so every fixture chain these
// suites declared was invisible and `resolveRoute` returned no fallbacks
// (#504). `setRoutingDbPathForTests` only reaches one module instance and
// these suites run behind a mock graph, so the store is pointed at a temp file
// through the environment, which every instance shares. Same reason and same
// shape as the reply-directive harness.
// The DIRECTORY carries the per-process uniqueness, not the filename. An
// interpolated name under a shared tmpdir is what src/security/temp-path-guard
// forbids (it walks runtime source under src/, and test-helpers is runtime
// source to it -- which is why the hermetic suites stayed green while the guard
// went red). mkdtemp gives uniqueness the guard is satisfied by, and it is what
// the reply-directive harness was already doing, so the sentence above becomes
// true rather than needing a rewrite.
const ROTATION_TEST_DIR = mkdtempSync(path.join(os.tmpdir(), "player-one-rotation-routing-"));
export const ROTATION_TEST_ROUTING_DB = path.join(ROTATION_TEST_DIR, "routing.db");
process.env.PLAYER_ONE_TEST_ROUTING_DB = ROTATION_TEST_ROUTING_DB;

/**
 * Replay the boot-time legacy-to-store migration for one fixture config.
 *
 * Only the runtime may migrate (migrate.ts is deliberately not lazy, so unit
 * tests can never write a developer's real routing.db), which is exactly why a
 * hermetic suite has to do it by hand.
 */
/**
 * The routing modules the RUNNER resolves through.
 *
 * `loadEmbeddedRunner` calls `vi.resetModules()`, so a static import at the top
 * of this file is a DIFFERENT module instance from the one the runner gets --
 * same file, same exported names, different objects and different caches. The
 * sqlite file is shared through PLAYER_ONE_TEST_ROUTING_DB so the seeded rows do
 * cross, but `flushRouterCaches()` and `closeRoutingStore()` reach only the
 * instance that called them. Seeding through the pre-reset copy therefore wrote
 * the rows and left the runner's compiled route cache untouched, which is why
 * nine rotation tests saw no fallbacks however the fixture was written (#504).
 *
 * Proven rather than assumed: asserting
 * `(await import(router)).flushRouterCaches === <static import>` after
 * `loadEmbeddedRunner()` fails on Object.is -- two distinct functions.
 *
 * So these are captured AFTER the reset, from the same module registry the
 * runner will import from.
 */
let runnerRouting: {
  closeRoutingStore: typeof CloseRoutingStore;
  writeRoutingTable: typeof WriteRoutingTable;
  flushRouterCaches: typeof FlushRouterCaches;
  buildMigratedRoutingTable: typeof BuildMigratedRoutingTable;
} | null = null;

export function seedLegacyModelRouting(cfg: PlayerOneConfig): PlayerOneConfig {
  if (!runnerRouting) {
    // Deliberately fatal rather than falling back to the static import: seeding
    // through the wrong instance is silent and produces exactly the #504
    // symptom -- rows present, runner blind to them. A loud failure here costs
    // one confused minute; the silent version cost this suite nine red tests.
    throw new Error(
      "embedded-rotation-harness: call loadEmbeddedRunner() before makeConfig()/seeding -- " +
        "the routing store must be seeded through the runner's own module instance",
    );
  }
  runnerRouting.closeRoutingStore();
  runnerRouting.flushRouterCaches();
  runnerRouting.writeRoutingTable(runnerRouting.buildMigratedRoutingTable(cfg));
  return cfg;
}

export const runEmbeddedAttemptMock = vi.fn<(params: unknown) => Promise<EmbeddedRunAttemptResult>>();
export const resolveCopilotApiTokenMock = vi.fn();
export const computeBackoffMock = vi.fn(
  (_policy: { initialMs: number; maxMs: number; factor: number; jitter: number }, _attempt: number) => 321,
);
export const sleepWithAbortMock = vi.fn(async (_ms: number, _abortSignal?: AbortSignal) => undefined);

/**
 * The listed cost the mocked model resolution gives every model, read at each
 * resolution. Zero unless a suite sets it: a suite that checks how a turn is
 * priced (the account-plan cost seam) needs a model that costs something, and
 * restores `{ ...ZERO_MODEL_COST }` after.
 */
export const ZERO_MODEL_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
export const harnessModelCost: { input: number; output: number; cacheRead: number; cacheWrite: number } = {
  ...ZERO_MODEL_COST,
};

/** Install the module mocks the runner needs; call after `vi.resetModules()`. */
export const installRunEmbeddedMocks = () => {
  vi.doMock("../../plugins/hook-runner-global.js", () => ({
    getGlobalHookRunner: vi.fn(() => undefined),
  }));
  vi.doMock("../../context-engine/index.js", () => ({
    ensureContextEnginesInitialized: vi.fn(),
    resolveContextEngine: vi.fn(async () => ({
      dispose: async () => undefined,
    })),
  }));
  vi.doMock("../runtime-plugins.js", () => ({
    ensureRuntimePluginsLoaded: vi.fn(),
  }));
  vi.doMock("../pi-embedded-runner/model.js", () => ({
    resolveModelAsync: async (provider: string, modelId: string) => ({
      model: {
        id: modelId,
        name: modelId,
        api: "openai-responses",
        provider,
        // A known provider's own address: a sign-in is sent nowhere else (sign-in-destination.ts). Copilot's host is
        // its dispatch seam's, so its fixture host stays.
        baseUrl:
          provider === "github-copilot"
            ? "https://api.copilot.example"
            : (getKnownProvider(provider)?.baseUrl ?? "https://example.com"),
        reasoning: false,
        input: ["text"],
        cost: { ...harnessModelCost },
        contextWindow: 16_000,
        maxTokens: 2048,
      },
      error: undefined,
      authStorage: {
        setRuntimeApiKey: vi.fn(),
      },
      modelRegistry: {},
    }),
  }));
  vi.doMock("../pi-embedded-runner/run/attempt.js", () => ({
    runEmbeddedAttempt: (params: unknown) => runEmbeddedAttemptMock(params),
  }));
  vi.doMock("../../plugins/provider-runtime.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../plugins/provider-runtime.js")>();
    return {
      ...actual,
      prepareProviderRuntimeAuth: async (params: { provider: string; context: { apiKey: string } }) => {
        if (params.provider !== "github-copilot") {
          return undefined;
        }
        const token = await resolveCopilotApiTokenMock(params.context.apiKey);
        return {
          apiKey: token.token,
          baseUrl: token.baseUrl,
          expiresAt: token.expiresAt,
        };
      },
    };
  });
  vi.doMock("../../infra/backoff.js", () => ({
    computeBackoff: (policy: { initialMs: number; maxMs: number; factor: number; jitter: number }, attempt: number) =>
      computeBackoffMock(policy, attempt),
    sleepWithAbort: (ms: number, abortSignal?: AbortSignal) => sleepWithAbortMock(ms, abortSignal),
  }));
  vi.doMock("../pi-embedded-runner/compact.js", () => ({
    compactEmbeddedPiSessionDirect: vi.fn(async () => {
      throw new Error("compact should not run in auth profile rotation tests");
    }),
  }));
  vi.doMock("../models-config.js", async (importOriginal) => {
    const mod = await importOriginal<typeof import("../models-config.js")>();
    return {
      ...mod,
      ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
    };
  });
};

type RunEmbeddedPiAgent = typeof import("../pi-embedded-runner/run.js").runEmbeddedPiAgent;
let loadedRunner: RunEmbeddedPiAgent | undefined;

/**
 * Reset the module graph, install the mocks, import the runner. Returns the
 * runner and the logger module for suites that register log transports.
 */
export async function loadEmbeddedRunner(): Promise<{
  runEmbeddedPiAgent: RunEmbeddedPiAgent;
  logger: typeof import("../../logging/logger.js");
}> {
  vi.resetModules();
  installRunEmbeddedMocks();
  // Capture the routing modules from the POST-reset registry, so seeding and
  // the runner share one instance (and one router cache). See seedLegacyModelRouting.
  const [store, router, migrate] = await Promise.all([
    import("../routing/store.js"),
    import("../routing/router.js"),
    import("../routing/migrate.js"),
  ]);
  runnerRouting = {
    closeRoutingStore: store.closeRoutingStore,
    writeRoutingTable: store.writeRoutingTable,
    flushRouterCaches: router.flushRouterCaches,
    buildMigratedRoutingTable: migrate.buildMigratedRoutingTable,
  };
  const { runEmbeddedPiAgent } = await import("../pi-embedded-runner/run.js");
  const logger = await import("../../logging/logger.js");
  loadedRunner = runEmbeddedPiAgent;
  return { runEmbeddedPiAgent, logger };
}

/** Run the embedded runner with an inline enqueue (no lanes). */
export async function runEmbeddedPiAgentInline(
  params: Parameters<RunEmbeddedPiAgent>[0],
): Promise<Awaited<ReturnType<RunEmbeddedPiAgent>>> {
  if (!loadedRunner) {
    throw new Error("embedded-rotation-harness: call loadEmbeddedRunner() in beforeAll first");
  }
  return await loadedRunner({
    ...params,
    enqueue: async (task) => await task(),
  });
}

/** Default per-test mock posture: every unexpected call fails loudly. */
export function resetHarnessMocks(): void {
  runEmbeddedAttemptMock.mockReset();
  runEmbeddedAttemptMock.mockImplementation(async () => {
    throw new Error("unexpected extra runEmbeddedAttempt call");
  });
  resolveCopilotApiTokenMock.mockReset();
  resolveCopilotApiTokenMock.mockImplementation(async () => {
    throw new Error("unexpected extra Copilot token refresh");
  });
  computeBackoffMock.mockClear();
  sleepWithAbortMock.mockClear();
}

/** A fetch that refuses: these suites never reach a network. */
export function installRefusingFetch(): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    throw new Error(`Unexpected fetch in test: ${url}`);
  }) as typeof fetch;
}

export const baseUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export const buildAssistant = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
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

export const makeAttempt = (overrides: Partial<EmbeddedRunAttemptResult>): EmbeddedRunAttemptResult => ({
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

/**
 * One openai provider with one mock model; optional fallbacks.
 *
 * Declares `primary` as well as `fallbacks`. The legacy resolver took the
 * primary from the run's own `model` argument, so the fixtures never needed
 * one; the migration does, and without it `legacyImplicitPrimary` heads the
 * chain with the platform default (`anthropic/claude-opus-5-5`) because openai
 * is not a legacy implicit-safe provider -- a model this config does not
 * define (#504). Seeds the migrated chain into the store as a side effect, so
 * every existing call site keeps working unchanged.
 */
export const makeConfig = (opts?: { fallbacks?: string[] }): PlayerOneConfig =>
  seedLegacyModelRouting({
    agents: {
      defaults: {
        model: {
          primary: "openai/mock-1",
          fallbacks: opts?.fallbacks ?? [],
        },
      },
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

export type HarnessUsageStats = Record<
  string,
  {
    lastUsed?: number;
    cooldownUntil?: number;
    usageCooldownUntil?: number;
    usageCooldownReason?: string;
    disabledUntil?: number;
    disabledReason?: AuthProfileFailureReason;
    failureCounts?: Partial<Record<AuthProfileFailureReason, number>>;
  }
>;

/** Two openai api_key accounts (p1, p2), optional anthropic; usageStats seed. */
export const writeAuthStore = async (
  agentDir: string,
  opts?: {
    includeAnthropic?: boolean;
    usageStats?: HarnessUsageStats;
  },
) => {
  const authPath = path.join(agentDir, "auth-profiles.json");
  const payload = {
    version: 1,
    profiles: {
      "openai:p1": { type: "api_key", provider: "openai", key: "sk-one" },
      "openai:p2": { type: "api_key", provider: "openai", key: "sk-two" },
      ...(opts?.includeAnthropic
        ? { "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-anth" } }
        : {}),
    },
    usageStats:
      opts?.usageStats ??
      ({
        "openai:p1": { lastUsed: 1 },
        "openai:p2": { lastUsed: 2 },
      } as Record<string, { lastUsed?: number }>),
  };
  await fs.writeFile(authPath, JSON.stringify(payload));
};

export async function withAgentWorkspace<T>(run: (ctx: { agentDir: string; workspaceDir: string }) => Promise<T>) {
  const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-"));
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-workspace-"));
  try {
    return await run({ agentDir, workspaceDir });
  } finally {
    await fs.rm(agentDir, { recursive: true, force: true });
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}

/** One turn on openai/mock-1 with an (auto-)pinned account, default openai:p1. */
export async function runAutoPinnedOpenAiTurn(params: {
  agentDir: string;
  workspaceDir: string;
  sessionKey: string;
  runId: string;
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  /** Vary the dispatched model to exercise a mid-run model change. */
  model?: string;
  /** The run names its own model, so the chat keeps its saved account. */
  keepSessionAccount?: true;
}) {
  await runEmbeddedPiAgentInline({
    sessionId: "session:test",
    sessionKey: params.sessionKey,
    sessionFile: path.join(params.workspaceDir, "session.jsonl"),
    workspaceDir: params.workspaceDir,
    agentDir: params.agentDir,
    config: makeConfig(),
    prompt: "hello",
    provider: "openai",
    model: params.model ?? "mock-1",
    authProfileId: params.authProfileId ?? "openai:p1",
    authProfileIdSource: params.authProfileIdSource ?? "auto",
    ...(params.keepSessionAccount ? { keepSessionAccount: true } : {}),
    timeoutMs: 5_000,
    runId: params.runId,
  });
}

/** The store after a turn: the falsifying measurement for "was it tried". */
export async function readUsageStats(agentDir: string) {
  const stored = JSON.parse(await fs.readFile(path.join(agentDir, "auth-profiles.json"), "utf-8")) as {
    usageStats?: Record<
      string,
      {
        lastUsed?: number;
        cooldownUntil?: number;
        disabledUntil?: number;
        disabledReason?: AuthProfileFailureReason;
        // The store writes this whenever a reason benches an account, so tests
        // asserting WHICH failure was recorded need it. It was missing from
        // this cast, which made a true assertion about the file's contents a
        // type error.
        failureCounts?: Partial<Record<AuthProfileFailureReason, number>>;
        oauthRefreshFailure?: { kind?: string };
      }
    >;
  };
  return stored.usageStats ?? {};
}

export function mockSingleSuccessfulAttempt() {
  runEmbeddedAttemptMock.mockResolvedValueOnce(
    makeAttempt({
      assistantTexts: ["ok"],
      lastAssistant: buildAssistant({
        stopReason: "stop",
        content: [{ type: "text", text: "ok" }],
      }),
    }),
  );
}
