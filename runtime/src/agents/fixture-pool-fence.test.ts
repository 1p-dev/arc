import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEV_FAKE_PROVIDER_ID, TEST_HARNESS_PROVIDER_ID } from "../canon/fixture-providers.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { buildProviderEntry, devFakeBaseUrl } from "../dev-fake/catalog.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { __testing as rotationTesting, runWithAuthProfileRotation } from "./auth-profile-rotation.js";
import { recheckAuthSingleStoreEnabled } from "./auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveCompactionAccount } from "./compaction-account.js";
import { fixtureProviderPassesPoolFence } from "./fixture-pool-fence.js";
import { resolveApiKeyForProvider } from "./model-auth.js";
import { runWithModelFallback } from "./model-fallback.js";
import * as poolFenceSeen from "./routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "./routing/pools-store.js";
import { setRoutingDbPathForTests } from "./routing/store.js";

// Real-shaped install: a Default Pool row and a named pool G1, an Anthropic key placed in the pool the turn is not in,
// and the dev fake's own provider entry (the one `dev-fake/index.ts` writes into 1p.json when it is switched on).
const ANTHROPIC_KEY = "anthropic:default-key";
const DEV_FAKE_STORED = `${DEV_FAKE_PROVIDER_ID}:stored`;
const STORED_DEV_FAKE_SECRET = "sk-stored-in-other-pool"; // secret-scan-ok -- inert test fixture
const POOL_REFUSAL = /account pool/;

function devFakeConfig(): PlayerOneConfig {
  return {
    models: { providers: { [DEV_FAKE_PROVIDER_ID]: buildProviderEntry() } },
  } as unknown as PlayerOneConfig;
}

function makeStore(extra?: AuthProfileStore["profiles"]): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [ANTHROPIC_KEY]: {
        type: "api_key",
        provider: "anthropic",
        key: "sk-ant-inert-key", // secret-scan-ok -- inert test fixture
      },
      ...extra,
    },
  };
}

const DEV_FAKE_MODEL: Model<Api> = {
  id: "echo-error",
  name: "echo-error",
  api: "openai-completions",
  provider: DEV_FAKE_PROVIDER_ID,
  baseUrl: devFakeBaseUrl(),
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384,
  maxTokens: 1024,
};

const ANTHROPIC_MODEL: Model<Api> = {
  ...DEV_FAKE_MODEL,
  id: "claude-sonnet-4-6",
  name: "claude-sonnet-4-6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
};

describe("fixtureProviderPassesPoolFence", () => {
  it("passes only a fixture provider that is switched on", () => {
    expect(fixtureProviderPassesPoolFence(DEV_FAKE_PROVIDER_ID, { PLAYER_ONE_DEV_FAKE_PROVIDER: "1" })).toBe(true);
    expect(fixtureProviderPassesPoolFence(" Player-One-Dev-Fake ", { PLAYER_ONE_DEV_FAKE_PROVIDER: "1" })).toBe(true);
    expect(fixtureProviderPassesPoolFence(TEST_HARNESS_PROVIDER_ID, { PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" })).toBe(
      true,
    );
  });

  it("fences a fixture id while its own switch is off (an operator's provider config may claim the id)", () => {
    expect(fixtureProviderPassesPoolFence(DEV_FAKE_PROVIDER_ID, {})).toBe(false);
    expect(fixtureProviderPassesPoolFence(TEST_HARNESS_PROVIDER_ID, {})).toBe(false);
    // One fixture's switch never opens the other.
    expect(fixtureProviderPassesPoolFence(DEV_FAKE_PROVIDER_ID, { PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" })).toBe(false);
    expect(fixtureProviderPassesPoolFence(TEST_HARNESS_PROVIDER_ID, { PLAYER_ONE_DEV_FAKE_PROVIDER: "1" })).toBe(false);
  });

  it("never passes a real provider or a look-alike id", () => {
    const on = { PLAYER_ONE_DEV_FAKE_PROVIDER: "1", PLAYER_ONE_TEST_HARNESS_PROVIDER: "1" };
    for (const provider of ["anthropic", "openai", "cliproxy", "player-one-dev-fake-x", "player-one-fixture-a", ""]) {
      expect(fixtureProviderPassesPoolFence(provider, on)).toBe(false);
    }
    expect(fixtureProviderPassesPoolFence(undefined, on)).toBe(false);
  });
});

// A named pool is a hard fence: a provider with no account in it is refused at every layer. Default (once its row
// exists) offers only its own accounts too, but keeps the keyless and env fallbacks for a provider with no stored
// account in it (`order.ts`), so past pin admission it never refused a fixture provider, and its real-provider refusal
// is "no key" rather than the pool's reason. Both are pinned here so a change to either shows.
describe.each([
  { pool: "g1", otherPool: DEFAULT_ACCOUNT_POOL_ID, hard: true },
  { pool: DEFAULT_ACCOUNT_POOL_ID, otherPool: "g1", hard: false },
])("pool payer fence passes a switched-on fixture provider (turn pool $pool)", ({ pool, otherPool, hard }) => {
  const realRefusal = hard ? POOL_REFUSAL : /No API key found for provider "anthropic"/;
  let stateDir = "";
  let agentDir = "";
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_AUTH_SINGLE_STORE",
    "PLAYER_ONE_DEV_FAKE_PROVIDER",
    "PLAYER_ONE_TEST_HARNESS_PROVIDER",
    "ANTHROPIC_API_KEY",
  ];

  function writeAgentStore(store: AuthProfileStore) {
    writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  // The real account sits in the pool the turn is NOT in; `otherPoolExtra` adds more members there.
  function seedPools(otherPoolExtra: string[] = []) {
    const members = [ANTHROPIC_KEY, ...otherPoolExtra];
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: otherPool === DEFAULT_ACCOUNT_POOL_ID ? members : [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: otherPool === "g1" ? members : [],
      strategy: { kind: "inherit" },
    });
  }

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER;
    process.env.PLAYER_ONE_DEV_FAKE_PROVIDER = "1";
    stateDir = mkdtempSync(path.join(os.tmpdir(), "p1-fixture-fence-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    agentDir = path.join(stateDir, "agents", "main", "agent");
    mkdirSync(agentDir, { recursive: true });
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    seedPools();
    writeAgentStore(makeStore());
  });

  afterEach(() => {
    rotationTesting.setDepsForTest(null);
    clearRuntimeAuthProfileStoreSnapshots();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    poolFenceSeen.resetRoutingDbDegradedWarnForTests();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    recheckAuthSingleStoreEnabled();
    rmSync(stateDir, { recursive: true, force: true });
  });

  describe("walk (runWithModelFallback)", () => {
    async function walk(provider: string, model: string) {
      const ran: string[] = [];
      const outcome = await runWithModelFallback({
        cfg: devFakeConfig(),
        provider,
        model,
        agentDir,
        poolId: pool,
        fallbacksOverride: [],
        run: async (p, m) => {
          ran.push(`${p}/${m}`);
          return "ok";
        },
      }).then(
        () => ({ ok: true as const, error: "" }),
        (error: unknown) => ({ ok: false as const, error: String(error) }),
      );
      return { ran, outcome };
    }

    it("runs a switched-on dev-fake model the pool lists no account for", async () => {
      const { ran, outcome } = await walk(DEV_FAKE_PROVIDER_ID, "echo-error");
      expect(outcome).toEqual({ ok: true, error: "" });
      expect(ran).toEqual([`${DEV_FAKE_PROVIDER_ID}/echo-error`]);
    });

    it.runIf(hard)("still passes over the dev-fake when its switch is off", async () => {
      delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;
      const { ran, outcome } = await walk(DEV_FAKE_PROVIDER_ID, "echo-error");
      expect(ran).toEqual([]);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toMatch(POOL_REFUSAL);
    });

    it.runIf(hard)("still passes over a real provider whose only account is in another pool", async () => {
      const { ran, outcome } = await walk("anthropic", "claude-sonnet-4-6");
      expect(ran).toEqual([]);
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toMatch(POOL_REFUSAL);
    });
  });

  describe("key resolution (resolveApiKeyForProvider)", () => {
    function resolveDevFake(extra?: { profileId?: string }) {
      return resolveApiKeyForProvider({
        provider: DEV_FAKE_PROVIDER_ID,
        cfg: devFakeConfig(),
        agentDir,
        modelId: "echo-error",
        poolId: pool,
        routableFor: "chat",
        ...extra,
      });
    }

    it("gives a switched-on dev-fake its keyless loopback key", async () => {
      const auth = await resolveDevFake();
      expect(auth.profileId).toBeUndefined();
      expect(auth.source).toContain("synthetic local key");
    });

    it("never uses a stored credential under the dev-fake id that sits in another pool", async () => {
      writeAgentStore(
        makeStore({
          [DEV_FAKE_STORED]: { type: "api_key", provider: DEV_FAKE_PROVIDER_ID, key: STORED_DEV_FAKE_SECRET },
        }),
      );
      seedPools([DEV_FAKE_STORED]);
      const auth = await resolveDevFake();
      expect(auth.profileId).toBeUndefined();
      expect(auth.apiKey).not.toBe(STORED_DEV_FAKE_SECRET);
      expect(auth.source).toContain("synthetic local key");
      // Named for the call, it is still not used: it is not in the turn's pool.
      const named = await resolveDevFake({ profileId: DEV_FAKE_STORED });
      expect(named.profileId).toBeUndefined();
      expect(named.apiKey).not.toBe(STORED_DEV_FAKE_SECRET);
    });

    it.runIf(hard)("refuses the dev-fake with the pool's reason when its switch is off", async () => {
      delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;
      await expect(resolveDevFake()).rejects.toThrow(POOL_REFUSAL);
    });

    it("refuses a real provider whose only account is in another pool", async () => {
      await expect(
        resolveApiKeyForProvider({
          provider: "anthropic",
          cfg: devFakeConfig(),
          agentDir,
          modelId: "claude-sonnet-4-6",
          poolId: pool,
          routableFor: "chat",
        }),
      ).rejects.toThrow(realRefusal);
    });
  });

  // Rotation is not a fence for a provider with no stored account: it runs the caller's own binding (resolved through
  // key resolution above). With a stored account under the fixture id outside the pool it still refuses, switched on or
  // not, so a stored credential is only ever reached through the pool's own order.
  describe("rotation (runWithAuthProfileRotation)", () => {
    function rotate(model: Model<Api>, store: AuthProfileStore) {
      const bindings: Array<string | undefined> = [];
      rotationTesting.setDepsForTest({
        loadAuthProfileStoreForRuntime: () => store,
        prepareProviderRuntimeAuth: async () => undefined,
      });
      const run = runWithAuthProfileRotation({
        model,
        agentDir,
        poolId: pool,
        allowCooldownProbe: false,
        fallback: { apiKey: "fallback-binding" }, // secret-scan-ok -- inert test fixture
        attempt: async (binding) => {
          bindings.push(binding.apiKey);
          return "ok";
        },
      });
      return { bindings, run };
    }

    it("runs a switched-on dev-fake on the caller's own binding", async () => {
      const { bindings, run } = rotate(DEV_FAKE_MODEL, makeStore());
      await expect(run).resolves.toBe("ok");
      expect(bindings).toEqual(["fallback-binding"]);
    });

    it.runIf(hard)("never rotates onto a stored dev-fake credential in another pool", async () => {
      const store = makeStore({
        [DEV_FAKE_STORED]: { type: "api_key", provider: DEV_FAKE_PROVIDER_ID, key: STORED_DEV_FAKE_SECRET },
      });
      seedPools([DEV_FAKE_STORED]);
      const { bindings, run } = rotate(DEV_FAKE_MODEL, store);
      await expect(run).rejects.toThrow(POOL_REFUSAL);
      expect(bindings).toEqual([]);
    });

    it.runIf(hard)("refuses a real provider whose only account is in another pool", async () => {
      const { bindings, run } = rotate(ANTHROPIC_MODEL, makeStore());
      await expect(run).rejects.toThrow(POOL_REFUSAL);
      expect(bindings).toEqual([]);
    });
  });

  describe("compaction account (resolveCompactionAccount)", () => {
    const entry = { sessionId: "s1", updatedAt: Date.now() } as SessionEntry;
    function decide(provider: string) {
      return resolveCompactionAccount({ cfg: devFakeConfig(), entry, provider, agentDir, poolId: pool });
    }

    it("lets a switched-on dev-fake compact keyless, as unfenced", () => {
      expect(decide(DEV_FAKE_PROVIDER_ID)).toEqual({});
    });

    it.runIf(hard)("skips the dev-fake when its switch is off", () => {
      delete process.env.PLAYER_ONE_DEV_FAKE_PROVIDER;
      expect(decide(DEV_FAKE_PROVIDER_ID)).toEqual({ skip: "account_unavailable" });
    });

    it.runIf(hard)("skips a real provider whose only account is in another pool", () => {
      expect(decide("anthropic")).toEqual({ skip: "account_unavailable" });
    });
  });
});
