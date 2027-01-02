import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDevFakeListeningPort } from "../../dev-fake/gate.js";

vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadModelCatalog: vi.fn(async () => [
    { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", provider: "anthropic" },
    { id: "gpt-5", name: "GPT-5", provider: "openai" },
    { id: "echo-error", name: "echo-error", provider: "player-one-dev-fake" },
  ]),
}));

import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import * as poolFenceSeen from "../../agents/routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  writeAccountPool,
} from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { buildProviderEntry, resolveDevFakePort } from "../../dev-fake/catalog.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createModelSelectionState } from "./model-selection.js";

const DEV_FAKE = "player-one-dev-fake";
const ANTHROPIC_ACCT = "anthropic:acct-real";
const OPENAI_ACCT = "openai:acct-route";
const ENV_KEYS = [
  "PLAYER_ONE_DEV_FAKE_PROVIDER",
  "PLAYER_ONE_TEST_HARNESS_PROVIDER",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
] as const;

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [ANTHROPIC_ACCT]: {
        type: "api_key",
        provider: "anthropic",
        key: "test-anthropic-real-key", // secret-scan-ok -- inert test fixture
      },
      [OPENAI_ACCT]: {
        type: "api_key",
        provider: "openai",
        key: "test-openai-route-key", // secret-scan-ok -- inert test fixture
      },
    },
    accountPlace: {
      [ANTHROPIC_ACCT]: "routable",
      [OPENAI_ACCT]: "routable",
    },
  };
}

function makeCfg(): PlayerOneConfig {
  return {
    models: {
      providers: {
        [DEV_FAKE]: buildProviderEntry(),
      },
    },
  } as PlayerOneConfig;
}

describe("reply-path pin admission: fixture provider and the pool payer fence", () => {
  let tempDir = "";
  const prevEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  /** Default and g1 both exist, so both are fenced; the anthropic account sits in `anthropicPool` only. */
  function seedPools(anthropicPool: "default" | "g1") {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: anthropicPool === "default" ? [ANTHROPIC_ACCT, OPENAI_ACCT] : [OPENAI_ACCT],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: anthropicPool === "g1" ? [ANTHROPIC_ACCT, OPENAI_ACCT] : [OPENAI_ACCT],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();
  }

  /** The chat's row as the last `selectFor` left it. */
  let chat: SessionEntry | undefined;

  async function selectFor(poolId: string, pin: { provider: string; model: string }) {
    const sessionKey = `agent:main:telegram:fixture-${poolId}-${pin.provider}`;
    const entry: SessionEntry = {
      sessionId: `fixture-${poolId}`,
      updatedAt: Date.now(),
      poolId,
      poolAssignedBy: "operator",
      providerOverride: pin.provider,
      modelOverride: pin.model,
    };
    chat = entry;
    return createModelSelectionState({
      cfg: makeCfg(),
      agentId: "main",
      agentCfg: undefined,
      sessionEntry: entry,
      sessionStore: { [sessionKey]: entry },
      sessionKey,
      defaultProvider: "openai",
      defaultModel: "gpt-5",
      provider: "openai",
      model: "gpt-5",
      hasModelDirective: false,
      route: {
        primary: { provider: "openai", model: "gpt-5" },
        fallbacks: [],
        source: "default",
        poolId,
        poolName: poolId === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : "G1",
      },
    });
  }

  beforeEach(() => {
    recordDevFakeListeningPort(resolveDevFakePort());
    for (const key of ENV_KEYS) {
      prevEnv[key] = process.env[key];
    }
    delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;
    delete process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    tempDir = mkdtempSync(path.join(os.tmpdir(), "p1-reply-fixture-fence-"));
    const agentDir = path.join(tempDir, "agents", "main", "agent");
    mkdirSync(agentDir, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tempDir, "providers.db"));
    setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
    saveAuthProfileStore(makeStore(), agentDir);
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
  });

  afterEach(() => {
    recordDevFakeListeningPort(undefined);
    vi.restoreAllMocks();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    for (const key of ENV_KEYS) {
      if (prevEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prevEnv[key];
      }
    }
    recheckAuthSingleStoreEnabled();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  for (const poolId of ["g1", DEFAULT_ACCOUNT_POOL_ID]) {
    // The real provider's account sits in the other pool, so the turn's pool holds none of it.
    const otherPool = poolId === "g1" ? "default" : "g1";

    describe(`turn pool ${poolId}`, () => {
      it("admits a dev-fake pin when the fixture is switched on", async () => {
        seedPools(otherPool);
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
        const state = await selectFor(poolId, { provider: DEV_FAKE, model: "echo-error" });
        expect(state.provider).toBe(DEV_FAKE);
        expect(state.model).toBe("echo-error");
      });

      it("records a pool notice for a dev-fake pin only while the fixture is off", async () => {
        seedPools(otherPool);
        const pin = { provider: DEV_FAKE, model: "echo-error" };
        await selectFor(poolId, pin);
        expect(chat?.temporaryFallback).toMatchObject({ active: true, poolFence: true });
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
        await selectFor(poolId, pin);
        expect(chat?.temporaryFallback).toBeUndefined();
      });

      it("still fences a dev-fake pin when the fixture is off (id claimed by a provider config)", async () => {
        seedPools(otherPool);
        const state = await selectFor(poolId, { provider: DEV_FAKE, model: "echo-error" });
        expect(state.provider).toBe("openai");
        expect(state.model).toBe("gpt-5");
      });

      it("still fences a dev-fake pin, switch on, while the fake server is not listening", async () => {
        seedPools(otherPool);
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
        recordDevFakeListeningPort(undefined);
        const state = await selectFor(poolId, { provider: DEV_FAKE, model: "echo-error" });
        expect(state.provider).toBe("openai");
        expect(state.model).toBe("gpt-5");
      });

      it("still fences a real-provider pin with no account in the turn's pool, fixture on", async () => {
        seedPools(otherPool);
        process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
        process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
        const state = await selectFor(poolId, { provider: "anthropic", model: "claude-sonnet-5-6" });
        expect(state.provider).toBe("openai");
        expect(state.model).toBe("gpt-5");
      });

      it("control: the same real-provider pin is admitted when its account is in the turn's pool", async () => {
        seedPools(poolId === "g1" ? "g1" : "default");
        const state = await selectFor(poolId, { provider: "anthropic", model: "claude-sonnet-5-6" });
        expect(state.provider).toBe("anthropic");
        expect(state.model).toBe("claude-sonnet-5-6");
      });
    });
  }
});
