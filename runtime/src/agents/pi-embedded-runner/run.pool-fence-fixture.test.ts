import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { buildProviderEntry, resolveDevFakePort } from "../../dev-fake/catalog.js";
import { recordDevFakeListeningPort } from "../../dev-fake/gate.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import * as poolFenceSeen from "../routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  UNREADABLE_ACCOUNT_POOL_ID,
  writeAccountPool,
} from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { currentTurnUseScope } from "../turn-use-scope.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

// Same seams as `auth-profiles/pool-payer-fence.test.ts` ("key lookup and auth-profile rotation refusals ..."), which
// covers the runner's pool refusal: the attempt, model resolution, plugin runtime auth and context engine are stood in,
// so `runEmbeddedPiAgent` runs its real account pick (`resolveUsableProfile`) and real key resolution.
const runEmbeddedAttemptMock = vi.fn<(params: unknown) => Promise<EmbeddedRunAttemptResult>>();

vi.mock("./run/attempt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run/attempt.js")>();
  return {
    ...actual,
    runEmbeddedAttempt: (params: unknown) => runEmbeddedAttemptMock(params),
  };
});

vi.mock("../models-config.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../models-config.js")>();
  return {
    ...mod,
    ensurePlayerOneModelsJson: vi.fn(async () => ({ wrote: false })),
  };
});

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => undefined),
}));

vi.mock("../../context-engine/index.js", () => ({
  ensureContextEnginesInitialized: vi.fn(),
  resolveContextEngine: vi.fn(async () => ({
    dispose: async () => undefined,
  })),
}));

vi.mock("../runtime-plugins.js", () => ({
  ensureRuntimePluginsLoaded: vi.fn(),
}));

const setRuntimeApiKeyMock = vi.fn();

vi.mock("./model.js", () => ({
  resolveModelAsync: async (provider: string, modelId: string) => ({
    model: {
      id: modelId,
      name: modelId,
      api: provider === "player-one-dev-fake" ? "openai-completions" : "anthropic-messages",
      provider,
      baseUrl: provider === "player-one-dev-fake" ? "http://127.0.0.1:19790/v1" : `https://example.com/${provider}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 2048,
    },
    error: undefined,
    authStorage: {
      setRuntimeApiKey: setRuntimeApiKeyMock,
    },
    modelRegistry: {},
  }),
}));

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../plugins/provider-runtime.js")>();
  return {
    ...actual,
    prepareProviderRuntimeAuth: vi.fn(async () => undefined),
    resolveProviderCapabilitiesWithPlugin: vi.fn(() => undefined),
    readProviderPlacementProfileWithPlugin: vi.fn(() => undefined),
    formatProviderAuthProfileApiKeyWithPlugin: vi.fn(() => undefined),
  };
});

import { runEmbeddedPiAgent } from "./run.js";

const DEV_FAKE = "player-one-dev-fake";
const ANTHROPIC_ACCT = "anthropic:acct-real";
const POOL_REFUSAL = /isn't in this chat's account pool/;
const ENV_KEYS = [
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_DEV_FAKE_PROVIDER",
  "PLAYER_ONE_TEST_HARNESS_PROVIDER",
  "ANTHROPIC_API_KEY",
] as const;

function makeCfg(): PlayerOneConfig {
  return {
    models: { providers: { [DEV_FAKE]: buildProviderEntry() } },
  } as unknown as PlayerOneConfig;
}

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [ANTHROPIC_ACCT]: {
        type: "api_key",
        provider: "anthropic",
        key: "test-anthropic-real-key", // secret-scan-ok -- inert test fixture
      },
    },
    accountPlace: { [ANTHROPIC_ACCT]: "routable" },
  };
}

function makeAssistantMessage(provider: string, model: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    api: "openai-completions",
    provider,
    model,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  };
}

// Pool g1 is a hard fence: the run's own account pick refuses a provider with no account in it with the pool's reason.
// Default (once its row exists) offers only its own accounts, but keeps the keyless and env fallbacks for a provider
// with no stored account in it (`order.ts`), so the run never reaches the pool refusal there: a fixture provider runs
// keyless switched on or off, and a real provider's refusal is "no key". Both pools are pinned so a change shows.
describe.each([
  { poolId: "g1", otherPool: DEFAULT_ACCOUNT_POOL_ID, hard: true },
  { poolId: DEFAULT_ACCOUNT_POOL_ID, otherPool: "g1", hard: false },
])(
  "runEmbeddedPiAgent account pick: fixture provider and the pool payer fence (turn pool $poolId)",
  ({ poolId, otherPool, hard }) => {
    const realRefusal = hard ? POOL_REFUSAL : /No API key found for provider "anthropic"/;
    let stateDir = "";
    let agentDir = "";
    let workspaceDir = "";
    const prevEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

    function seedPools() {
      // The anthropic account sits in the pool the turn is NOT in; nothing is stored for the dev fake.
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: DEFAULT_ACCOUNT_POOL_NAME,
        isDefault: true,
        accountOrder: otherPool === DEFAULT_ACCOUNT_POOL_ID ? [ANTHROPIC_ACCT] : [],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: otherPool === "g1" ? [ANTHROPIC_ACCT] : [],
        strategy: { kind: "inherit" },
      });
    }

    function run(provider: string, model: string, extra: Partial<Parameters<typeof runEmbeddedPiAgent>[0]> = {}) {
      return runEmbeddedPiAgent({
        sessionId: `sess-fixture-${poolId}`,
        sessionFile: path.join(stateDir, "session.jsonl"),
        workspaceDir,
        agentDir,
        config: makeCfg(),
        prompt: "hi",
        provider,
        model,
        poolId,
        senderIsOwner: true,
        inputProvenance: { kind: "external_user", origin: "operator" },
        timeoutMs: 10_000,
        runId: `run-fixture-${poolId}-${provider}`,
        ...extra,
      });
    }

    beforeEach(() => {
      recordDevFakeListeningPort(resolveDevFakePort());
      for (const key of ENV_KEYS) {
        prevEnv[key] = process.env[key];
      }
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;
      delete process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER;
      stateDir = mkdtempSync(path.join(os.tmpdir(), "p1-run-fixture-fence-"));
      process.env.PLAYER_ONE_STATE_DIR = stateDir;
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
      recheckAuthSingleStoreEnabled();
      agentDir = path.join(stateDir, "agents", "main", "agent");
      workspaceDir = path.join(stateDir, "workspace");
      mkdirSync(agentDir, { recursive: true });
      mkdirSync(workspaceDir, { recursive: true });
      closePlayerOneDb();
      poolFenceSeen.resetRoutingDbDegradedWarnForTests();
      setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
      seedPools();
      writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(makeStore()), "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      runEmbeddedAttemptMock.mockReset();
      setRuntimeApiKeyMock.mockReset();
      runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
        const p = params as { provider?: string; modelId?: string };
        return {
          aborted: false,
          promptError: null,
          timedOut: false,
          timedOutDuringCompaction: false,
          sessionIdUsed: `sess-fixture-${poolId}`,
          messagesSnapshot: [],
          assistantTexts: ["ok"],
          lastAssistant: makeAssistantMessage(p.provider ?? DEV_FAKE, p.modelId ?? "echo-error"),
          toolMetas: [],
          didSendViaMessagingTool: false,
          messagingToolSentTexts: [],
          messagingToolSentMediaUrls: [],
          messagingToolSentTargets: [],
          cloudCodeAssistFormatError: false,
        };
      });
    });

    afterEach(() => {
      recordDevFakeListeningPort(undefined);
      vi.restoreAllMocks();
      clearRuntimeAuthProfileStoreSnapshots();
      setRoutingDbPathForTests(null);
      closePlayerOneDb();
      poolFenceSeen.resetRoutingDbDegradedWarnForTests();
      for (const key of ENV_KEYS) {
        if (prevEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = prevEnv[key];
        }
      }
      recheckAuthSingleStoreEnabled();
      if (stateDir) {
        rmSync(stateDir, { recursive: true, force: true });
        stateDir = "";
      }
    });

    it("runs a switched-on dev fake with no stored account on the keyless path", async () => {
      process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
      await expect(run(DEV_FAKE, "echo-error")).resolves.toBeDefined();
      expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
      const attempt = runEmbeddedAttemptMock.mock.calls[0]?.[0] as { provider?: string; authProfileId?: string };
      expect(attempt.provider).toBe(DEV_FAKE);
      expect(attempt.authProfileId).toBeUndefined();
      // The key reached the run from the keyless source, not from any stored account.
      expect(setRuntimeApiKeyMock).toHaveBeenCalled();
      expect(setRuntimeApiKeyMock.mock.calls.map((call) => call[1])).not.toContain("test-anthropic-real-key");
    });

    it.runIf(hard)("refuses the dev fake with the pool's reason when its switch is off", async () => {
      const err = await run(DEV_FAKE, "echo-error").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(POOL_REFUSAL);
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });

    it.runIf(!hard)(
      "runs the dev fake keyless in Default even when its switch is off (no pool refusal there)",
      async () => {
        await expect(run(DEV_FAKE, "echo-error")).resolves.toBeDefined();
        expect(runEmbeddedAttemptMock).toHaveBeenCalledTimes(1);
        const attempt = runEmbeddedAttemptMock.mock.calls[0]?.[0] as { provider?: string; authProfileId?: string };
        expect(attempt.authProfileId).toBeUndefined();
      },
    );

    it("pays with no stored account while the pools can't be read, and hands its side calls none", async () => {
      process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
      // The account sits in the very pool the run is given, which only stands in.
      writeAccountPool({
        id: poolId,
        name: poolId,
        isDefault: poolId === DEFAULT_ACCOUNT_POOL_ID,
        accountOrder: [ANTHROPIC_ACCT],
        strategy: { kind: "inherit" },
      });
      const err = await run("anthropic", "claude-sonnet-5-5", { poolStoreUnavailableFenced: true }).catch(
        (e: unknown) => e,
      );
      expect((err as Error).message).toContain("Could not read the account pools");
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();

      let sidePool: string | undefined;
      const answer = runEmbeddedAttemptMock.getMockImplementation();
      runEmbeddedAttemptMock.mockImplementation(async (params: unknown) => {
        sidePool = currentTurnUseScope()?.poolId;
        return await answer!(params);
      });
      await expect(run(DEV_FAKE, "echo-error", { poolStoreUnavailableFenced: true })).resolves.toBeDefined();
      expect(sidePool).toBe(UNREADABLE_ACCOUNT_POOL_ID);
    });

    it("stays on the named account that needs no sign-in where the provider also holds a keyed one", async () => {
      const local = "anthropic:local";
      const store = makeStore();
      store.profiles[local] = { type: "api_key", provider: "anthropic", key: "custom-local" }; // secret-scan-ok: local marker
      store.accountPlace = { ...store.accountPlace, [local]: "routable" };
      writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
      clearRuntimeAuthProfileStoreSnapshots();
      writeAccountPool({
        id: poolId,
        name: poolId,
        isDefault: poolId === DEFAULT_ACCOUNT_POOL_ID,
        accountOrder: [local, ANTHROPIC_ACCT],
        strategy: { kind: "inherit" },
      });

      await run("anthropic", "claude-sonnet-5-5", {
        poolStoreUnavailableFenced: true,
        authProfileId: local,
        authProfileIdSource: "user",
      });

      const attempt = runEmbeddedAttemptMock.mock.calls[0]?.[0] as {
        authProfileId?: string;
        allowedProfileIds?: string[];
      };
      expect(attempt).toMatchObject({ authProfileId: local, allowedProfileIds: [local] });
      expect(setRuntimeApiKeyMock.mock.calls.map((call) => call[1])).not.toContain("test-anthropic-real-key");
    });

    it("refuses a real provider whose only account is in another pool, fixtures on", async () => {
      process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
      process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
      const err = await run("anthropic", "claude-sonnet-5-5").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(realRefusal);
      expect(runEmbeddedAttemptMock).not.toHaveBeenCalled();
    });
  },
);
