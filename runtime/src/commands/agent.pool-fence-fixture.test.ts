import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { withTempHome } from "../../test/helpers/temp-home.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import "../cron/isolated-agent.mocks.js";
import * as authProfilesModule from "../agents/auth-profiles.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import * as modelFallbackModule from "../agents/model-fallback.js";
import * as modelSelectionModule from "../agents/model-selection.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import * as poolFenceSeen from "../agents/routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { clearSessionStoreCacheForTest, type SessionEntry } from "../config/sessions.js";
import { buildProviderEntry, resolveDevFakePort } from "../dev-fake/catalog.js";
import { recordDevFakeListeningPort } from "../dev-fake/gate.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCommand } from "./agent.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

vi.mock("../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/auth-profiles.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: vi.fn(() => ({ version: 1, profiles: {} })),
  };
});

vi.mock("../agents/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/workspace.js")>();
  return {
    ...actual,
    ensureAgentWorkspace: vi.fn(async ({ dir }: { dir: string }) => ({ dir })),
  };
});

vi.mock("../agents/command/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/command/session-store.js")>();
  return {
    ...actual,
    updateSessionStoreAfterAgentRun: vi.fn(async () => undefined),
  };
});

vi.mock("../agents/skills.js", () => ({
  buildWorkspaceSkillSnapshot: vi.fn(() => undefined),
}));

vi.mock("../agents/skills/refresh.js", () => ({
  getSkillsSnapshotVersion: vi.fn(() => 0),
}));

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(() => {
    throw new Error("exit");
  }),
};

const DEV_FAKE = "player-one-dev-fake";
const ANTHROPIC_ACCT = "anthropic:acct-real";
const OPENAI_ACCT = "openai:acct-route";
const ENV_KEYS = [
  "PLAYER_ONE_DEV_FAKE_PROVIDER",
  "PLAYER_ONE_TEST_HARNESS_PROVIDER",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
] as const;

type Observed = {
  turnPoolId?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  fallbackPoolId?: string;
  runProvider?: string;
  runModel?: string;
};

/**
 * One agent turn on a session whose stored pool is `poolId` and whose stored pin is `pin`. Default and g1 both exist,
 * so both are fenced; the anthropic account sits only in `anthropicPool`, the route's openai account in both.
 */
async function runPinnedTurn(params: {
  poolId: string;
  anthropicPool: "default" | "g1";
  pin: { provider: string; model: string };
}): Promise<Observed> {
  return withTempHome(async (home) => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR ?? path.join(home, ".1p");
    fs.mkdirSync(stateDir, { recursive: true });
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setProvidersDbPathForTests(path.join(home, "providers.db"));

    const storePath = path.join(home, "sessions.json");
    const sessionKey = `agent:main:aa:fixture-pin-${params.poolId}`;
    const seed: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId: `s-fixture-${params.poolId}`,
        updatedAt: Date.now(),
        poolId: params.poolId,
        poolAssignedBy: "operator",
        providerOverride: params.pin.provider,
        modelOverride: params.pin.model,
      },
    };
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(seed, null, 2));

    const authStore: authProfilesModule.AuthProfileStore = {
      version: 1,
      profiles: {
        [ANTHROPIC_ACCT]: {
          type: "api_key",
          provider: "anthropic",
          key: "test-anthropic-real-key", // secret-scan-ok: inert fixture
        },
        [OPENAI_ACCT]: {
          type: "api_key",
          provider: "openai",
          key: "test-openai-route-key", // secret-scan-ok: inert fixture
        },
      },
      accountPlace: {
        [ANTHROPIC_ACCT]: "routable",
        [OPENAI_ACCT]: "routable",
      },
      arcUse: {
        [ANTHROPIC_ACCT]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
        [OPENAI_ACCT]: { allowed: true, by: "operator", at: "2026-12-12T12:00:00Z" },
      },
    };
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue(authStore);

    const cfg = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5" },
          workspace: path.join(home, "player-one"),
        },
      },
      models: {
        providers: {
          [DEV_FAKE]: buildProviderEntry(),
        },
      },
      session: { store: storePath, mainKey: "main" },
    } as PlayerOneConfig;
    for (const id of ["anthropic", "openai"]) {
      if (!getProvider(id)) {
        upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
      }
    }
    vi.spyOn(configModule, "loadConfig").mockReturnValue(cfg);
    authProfilesModule.saveAuthProfileStore(authStore);
    authProfilesModule.saveAuthProfileStore(authStore, resolveAgentDir(cfg, "main"));

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: params.anthropicPool === "default" ? [ANTHROPIC_ACCT, OPENAI_ACCT] : [OPENAI_ACCT],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: params.anthropicPool === "g1" ? [ANTHROPIC_ACCT, OPENAI_ACCT] : [OPENAI_ACCT],
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({ default: { models: ["openai/gpt-5"] } });
    flushRouterCaches();

    const observed: Observed = {};
    const fallbackSpy = vi.spyOn(modelFallbackModule, "runWithModelFallback");
    vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (callParams) => {
      observed.runProvider = callParams.provider;
      observed.runModel = callParams.model;
      return {
        payloads: [{ text: "ok" }],
        meta: {
          durationMs: 5,
          agentMeta: {
            sessionId: `s-fixture-${params.poolId}`,
            provider: callParams.provider ?? "",
            model: callParams.model ?? "",
          },
        },
      };
    });

    await agentCommand(
      {
        message: "pinned turn",
        sessionKey,
        onTurnUseContext: (ctx) => {
          observed.turnPoolId = ctx.poolId;
        },
      },
      runtime,
    );

    expect(fallbackSpy).toHaveBeenCalledTimes(1);
    const fallbackParams = fallbackSpy.mock.calls[0]?.[0];
    observed.fallbackProvider = fallbackParams?.provider;
    observed.fallbackModel = fallbackParams?.model;
    observed.fallbackPoolId = fallbackParams?.poolId;
    return observed;
  });
}

describe("agentCommand pin admission: fixture provider and the pool payer fence", () => {
  const prevEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(() => {
    recordDevFakeListeningPort(resolveDevFakePort());
    vi.clearAllMocks();
    for (const key of ENV_KEYS) {
      prevEnv[key] = process.env[key];
      delete process.env[key];
    }
    clearSessionStoreCacheForTest();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    vi.mocked(loadModelCatalog).mockResolvedValue([]);
    vi.mocked(modelSelectionModule.isCliProvider).mockImplementation(() => false);
  });

  afterEach(() => {
    recordDevFakeListeningPort(undefined);
    vi.restoreAllMocks();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    setProvidersDbPathForTests(null);
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    clearSessionStoreCacheForTest();
    for (const key of ENV_KEYS) {
      if (prevEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prevEnv[key];
      }
    }
  });

  for (const poolId of ["g1", DEFAULT_ACCOUNT_POOL_ID]) {
    // The real provider's account sits in the other pool, so the turn's pool holds none of it.
    const otherPool = poolId === "g1" ? "default" : "g1";

    describe(`turn pool ${poolId}`, () => {
      it("admits a dev-fake pin when the fixture is switched on, and the run gets it", async () => {
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
        const observed = await runPinnedTurn({
          poolId,
          anthropicPool: otherPool,
          pin: { provider: DEV_FAKE, model: "echo-error" },
        });
        expect(observed.turnPoolId).toBe(poolId);
        expect(observed.fallbackPoolId).toBe(poolId);
        expect(observed.fallbackProvider).toBe(DEV_FAKE);
        expect(observed.fallbackModel).toBe("echo-error");
        expect(observed.runProvider).toBe(DEV_FAKE);
        expect(observed.runModel).toBe("echo-error");
      });

      it("still fences a dev-fake pin when the fixture is off (id claimed by a provider config)", async () => {
        const observed = await runPinnedTurn({
          poolId,
          anthropicPool: otherPool,
          pin: { provider: DEV_FAKE, model: "echo-error" },
        });
        expect(observed.turnPoolId).toBe(poolId);
        expect(observed.fallbackProvider).toBe("openai");
        expect(observed.fallbackModel).toBe("gpt-5");
        expect(observed.runProvider).toBe("openai");
      });

      it("still fences a dev-fake pin, switch on, while the fake server is not listening", async () => {
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
        recordDevFakeListeningPort(undefined);
        const observed = await runPinnedTurn({
          poolId,
          anthropicPool: otherPool,
          pin: { provider: DEV_FAKE, model: "echo-error" },
        });
        expect(observed.turnPoolId).toBe(poolId);
        expect(observed.fallbackProvider).toBe("openai");
        expect(observed.runProvider).toBe("openai");
      });

      it("still fences a real-provider pin with no account in the turn's pool, fixtures on", async () => {
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
        process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
        const observed = await runPinnedTurn({
          poolId,
          anthropicPool: otherPool,
          pin: { provider: "anthropic", model: "claude-sonnet-5-5" },
        });
        expect(observed.turnPoolId).toBe(poolId);
        expect(observed.fallbackProvider).toBe("openai");
        expect(observed.fallbackModel).toBe("gpt-5");
        expect(observed.runProvider).toBe("openai");
      });

      it("control: the same real-provider pin is admitted when its account is in the turn's pool", async () => {
        const observed = await runPinnedTurn({
          poolId,
          anthropicPool: poolId === "g1" ? "g1" : "default",
          pin: { provider: "anthropic", model: "claude-sonnet-5-5" },
        });
        expect(observed.fallbackProvider).toBe("anthropic");
        expect(observed.fallbackModel).toBe("claude-sonnet-5-5");
        expect(observed.runProvider).toBe("anthropic");
      });
    });
  }
});
