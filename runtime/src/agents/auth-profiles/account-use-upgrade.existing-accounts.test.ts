import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Existing accounts with no Use in Arc setting still work after the upgrade (Use in Arc, T-1206, plan section 05; the
// Arc lead's proof for #1021). One install's store holds an Anthropic API key, a ChatGPT (openai-codex) sign-in, a
// router copy of a Claude account and a router copy of an Antigravity account, none with a setting. After the upgrade
// every answer a turn depends on is exactly what the same store gives before it (the base): the verdict, the account
// order, a rule's `model@profile` pin, the key handed out, the usage meter's accounts, and failover to a healthy
// sibling in the same turn. Antigravity alone is off. The same holds for an agent's own store read before its upgrade
// has run (per-agent stores, the lazy path).

const held = vi.hoisted(() => ({ store: undefined as unknown }));
const loadModelCatalog = vi.hoisted(() => vi.fn());

// Antigravity's "Use in Arc" default is off in its catalogue file (#1017, `google-antigravity.jsonc` `account`). Given
// here as that file gives it, so this proof stands with or without #1017 merged beside it.
vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...actual,
    curatedProviderAccount: (provider: string) => {
      const account = actual.curatedProviderAccount(provider);
      return provider === "google-antigravity"
        ? {
            ...account,
            arcUseDefault: "off",
            arcUseWarning: "Google's terms forbid using Antigravity's sign-in inside third-party software.",
          }
        : account;
    },
  };
});
vi.mock("./store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store.js")>();
  return {
    ...actual,
    ensureAuthProfileStore: (...args: Parameters<typeof actual.ensureAuthProfileStore>) =>
      (held.store as ReturnType<typeof actual.ensureAuthProfileStore> | undefined) ??
      actual.ensureAuthProfileStore(...args),
  };
});
vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  resolveProviderUsageAuthWithPlugin: async () => null,
}));
vi.mock("../../gateway/router-panel/usage-key.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/router-panel/usage-key.js")>()),
  resolveRouterManagementUsageKey: async () => ({
    ok: true,
    secret: "test-router-management", // secret-scan-ok -- test fixture
    routerRoot: "http://router.test",
  }),
}));

const { recordAccountUsesInStore, resetAgentStoreUpgradesForTests, upgradeAgentStoreOnFirstRead } =
  await import("./account-use-upgrade.js");
const { accountUseRefusal, accountUsableInArc } = await import("./account-use-refusal.js");
const { resolveAuthProfileOrder } = await import("./order.js");
const { clearRuntimeAuthProfileStoreSnapshots, setUnmarkedAgentStoreHook } = await import("./store.js");
const { getApiKeyForModel } = await import("../model-auth.js");
const { __testing: rotationTesting, runWithAuthProfileRotation } = await import("../auth-profile-rotation.js");
const { providerAccountFailureTesting } = await import("../cooldown/provider-account-failure.js");
const { resolveProviderAuths } = await import("../../infra/provider-usage.auth.js");
const { setProvidersDbPathForTests } = await import("../providers/store.js");
const { flushRouterCaches, primeRouterCatalog, resolveRoute } = await import("../routing/router.js");
const { setRoutingDbPathForTests, writeRoutingTable } = await import("../routing/store.js");
import type { AuthProfileStore } from "./types.js";

const NOW = Date.parse("2026-12-06T23:00:00.000Z");
const FAR = Date.parse("2027-12-01T00:00:00.000Z");

const KEY = "anthropic:key";
const CODEX = "openai-codex:default";
const CLAUDE_COPY = "anthropic:via:cliproxy:a1";
const ANTIGRAVITY_COPY = "google-antigravity:via:cliproxy:a8";
const WORKING = [KEY, CODEX, CLAUDE_COPY] as const;

function routerCopy(provider: string, prefix: string, model: string) {
  return {
    type: "api_key" as const,
    provider,
    key: `test-router-client-${prefix}`, // secret-scan-ok -- test fixture
    accountKind: "subscription" as const,
    servedModels: [model],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix,
      ref: `auth-${prefix}`,
      label: "CLIProxyAPI",
    },
  };
}

/** The install's store as it stands before the upgrade: no Use in Arc setting on any account. */
function installStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [KEY]: { type: "api_key", provider: "anthropic", key: "test-anthropic-key" }, // secret-scan-ok
      [CODEX]: {
        type: "oauth",
        provider: "openai-codex",
        access: "test-codex-access", // secret-scan-ok
        refresh: "test-codex-refresh", // secret-scan-ok
        expires: FAR,
      },
      [CLAUDE_COPY]: routerCopy("anthropic", "a1", "claude-test-opus"),
      [ANTIGRAVITY_COPY]: routerCopy("google-antigravity", "a8", "gemini-test-pro"),
    },
    order: { anthropic: [KEY, CLAUDE_COPY] },
  } as unknown as AuthProfileStore;
}

function upgraded(): AuthProfileStore {
  const store = installStore();
  recordAccountUsesInStore(store, NOW);
  return store;
}

function model(provider: string, id: string, api: string): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api,
    baseUrl: "https://example.test/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_000,
  } as unknown as Model<Api>;
}

const MODELS: Record<(typeof WORKING)[number], Model<Api>> = {
  [KEY]: model("anthropic", "claude-test-opus", "anthropic-messages"),
  [CODEX]: model("openai-codex", "gpt-test-codex", "openai-codex-responses"),
  [CLAUDE_COPY]: model("anthropic", "claude-test-opus", "anthropic-messages"),
};

const CATALOG = [
  { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "openai-codex", id: "gpt-test-codex", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "google-antigravity", id: "gemini-test-pro", contextWindow: 200_000, input: ["text"], recommended: true },
];

/** A rule pinning each account by `model@profile`, Antigravity's copy first, as an install's rules name them. */
const RULE = {
  id: "agent-coder",
  when: [{ provider: "agent", value: "coder" }],
  use: {
    models: [
      `google-antigravity/gemini-test-pro@${ANTIGRAVITY_COPY}`,
      `anthropic/claude-test-opus@${CLAUDE_COPY}`,
      `openai-codex/gpt-test-codex@${CODEX}`,
      `anthropic/claude-test-opus@${KEY}`,
    ],
  },
};

async function freshRouting(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-use-existing-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(CATALOG);
  await primeRouterCatalog({});
  writeRoutingTable({ rules: [RULE], default: { models: ["anthropic/claude-test-opus"] } } as never);
}

/** Make `store` the install's store for every reader, as a write in this process would. */
function use(store: AuthProfileStore): void {
  held.store = store;
  clearRuntimeAuthProfileStoreSnapshots();
  flushRouterCaches();
}

async function keyFor(profileId: (typeof WORKING)[number]): Promise<unknown> {
  try {
    const resolved = await getApiKeyForModel({
      model: MODELS[profileId],
      profileId,
      store: held.store as AuthProfileStore,
      allowProviderPlugins: false,
    });
    return { profileId: resolved.profileId, apiKey: resolved.apiKey, mode: resolved.mode };
  } catch (err) {
    return { refused: String(err) };
  }
}

/** A turn on the Anthropic key whose credential is rejected: where it goes next, and with which key. */
async function failover(): Promise<{ seen: (string | undefined)[]; keys: (string | undefined)[]; result: string }> {
  const seen: (string | undefined)[] = [];
  const keys: (string | undefined)[] = [];
  const result = await runWithAuthProfileRotation({
    model: MODELS[KEY],
    preferredProfileId: KEY,
    fallback: { apiKey: "inherited" },
    now: () => NOW,
    attempt: async (binding) => {
      seen.push(binding.profileId);
      keys.push(binding.apiKey);
      if (binding.profileId === KEY) {
        throw new Error("403 terminated");
      }
      return "answered";
    },
  });
  return { seen, keys, result };
}

/** Everything a turn depends on, read from the store now in use. */
async function observe() {
  const store = held.store as AuthProfileStore;
  const route = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
  const metered = await resolveProviderAuths({
    providers: ["anthropic", "openai-codex", "google-antigravity"],
    agentDir: "/unused-agent-dir",
    config: { plugins: { enabled: false } } as never,
  });
  return {
    verdicts: Object.fromEntries(
      [...WORKING, ANTIGRAVITY_COPY].map((id) => [id, accountUseRefusal(store, id) ?? "used"]),
    ),
    order: {
      anthropic: resolveAuthProfileOrder({ store, provider: "anthropic" }),
      "openai-codex": resolveAuthProfileOrder({ store, provider: "openai-codex" }),
      "google-antigravity": resolveAuthProfileOrder({ store, provider: "google-antigravity" }),
    },
    route: {
      primary: route.primary,
      primaryProfileId: route.primaryProfileId,
      fallbacks: route.fallbacks,
      dropped: route.dropped,
    },
    keys: Object.fromEntries(await Promise.all(WORKING.map(async (id) => [id, await keyFor(id)] as const))),
    metered: metered.map((auth) => ({ provider: auth.provider, profileId: auth.profileId, token: auth.token })),
    failover: await failover(),
  };
}

const markAuthProfileFailure = vi.fn(async () => {});

beforeEach(async () => {
  markAuthProfileFailure.mockClear();
  providerAccountFailureTesting.setDepsForTest({
    markAuthProfileFailure,
    noteGenuineProviderRateLimitAsync: vi.fn(async () => {}),
  } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
  rotationTesting.setDepsForTest({
    loadAuthProfileStoreForRuntime: () => held.store as AuthProfileStore,
  } as unknown as Parameters<typeof rotationTesting.setDepsForTest>[0]);
  await freshRouting();
});

afterEach(() => {
  rotationTesting.setDepsForTest(null);
  providerAccountFailureTesting.setDepsForTest(null);
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  held.store = undefined;
  clearRuntimeAuthProfileStoreSnapshots();
});

describe("existing accounts with no Use in Arc setting, after the upgrade", () => {
  it("the upgrade records Antigravity's copy off and nothing else off", () => {
    const store = upgraded();
    expect(store.arcUse).toEqual({ [ANTIGRAVITY_COPY]: { allowed: false, by: "upgrade", at: new Date(NOW).toISOString() } });
    for (const id of WORKING) {
      expect(accountUsableInArc(store, id)).toBe(true);
    }
    expect(accountUsableInArc(store, ANTIGRAVITY_COPY)).toBe(false);
  });

  it("every answer a turn depends on is exactly as at base", async () => {
    use(installStore());
    const base = await observe();
    use(upgraded());
    const after = await observe();
    expect(after).toEqual(base);
  });

  it("the three still route, take their keys, are metered and fail over; Antigravity alone is off", async () => {
    use(upgraded());
    const seen = await observe();
    expect(seen.verdicts).toEqual({ [KEY]: "used", [CODEX]: "used", [CLAUDE_COPY]: "used", [ANTIGRAVITY_COPY]: "not_used_in_arc" });
    expect(seen.order.anthropic).toEqual([KEY, CLAUDE_COPY]);
    expect(seen.order["openai-codex"]).toEqual([CODEX]);
    expect(seen.order["google-antigravity"]).toEqual([]);
    // The rule's first pin is Antigravity's copy: passed over, kept in the rule; the Claude copy's pin serves.
    expect(seen.route.primaryProfileId).toBe(CLAUDE_COPY);
    expect(seen.route.dropped).toContainEqual(expect.objectContaining({ reason: "not_used_in_arc" }));
    expect(seen.keys).toEqual({
      [KEY]: expect.objectContaining({ profileId: KEY, apiKey: "test-anthropic-key" }), // secret-scan-ok -- test fixture
      [CODEX]: expect.objectContaining({ profileId: CODEX, apiKey: "test-codex-access" }), // secret-scan-ok -- test fixture
      [CLAUDE_COPY]: expect.objectContaining({ profileId: CLAUDE_COPY, apiKey: "test-router-client-a1" }), // secret-scan-ok -- test fixture
    });
    expect(seen.metered.map((auth) => auth.profileId)).toEqual(expect.arrayContaining([KEY, CODEX, CLAUDE_COPY]));
    expect(seen.failover).toEqual({
      seen: [KEY, CLAUDE_COPY],
      keys: ["test-anthropic-key", "test-router-client-a1"], // secret-scan-ok -- test fixture
      result: "answered",
    });
    expect(markAuthProfileFailure).toHaveBeenCalledWith(expect.objectContaining({ profileId: KEY }));
  });
});

describe("an agent's own store, read before its upgrade has run (per-agent stores)", () => {
  let agentDir: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-use-existing-agent-"));
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(installStore()));
    resetAgentStoreUpgradesForTests();
  });

  afterEach(() => {
    setUnmarkedAgentStoreHook();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("is upgraded on that first read, and the turn sees the three working and Antigravity off", async () => {
    const persist = vi.fn(async () => undefined);
    setUnmarkedAgentStoreHook((params) => upgradeAgentStoreOnFirstRead(params, { persist }));
    const { ensureAuthProfileStore } = await vi.importActual<typeof import("./store.js")>("./store.js");
    const read = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(persist).toHaveBeenCalledWith(agentDir);
    expect(read.arcUse?.[ANTIGRAVITY_COPY]).toMatchObject({ allowed: false, by: "upgrade" });
    for (const id of WORKING) {
      expect(accountUsableInArc(read, id)).toBe(true);
    }
    expect(resolveAuthProfileOrder({ store: read, provider: "anthropic" })).toEqual(
      resolveAuthProfileOrder({ store: installStore(), provider: "anthropic" }),
    );
    expect(resolveAuthProfileOrder({ store: read, provider: "openai-codex" })).toEqual([CODEX]);
    expect(resolveAuthProfileOrder({ store: read, provider: "google-antigravity" })).toEqual([]);
    held.store = read;
    expect(await keyFor(KEY)).toEqual(expect.objectContaining({ profileId: KEY, apiKey: "test-anthropic-key" })); // secret-scan-ok -- test fixture
    expect(await keyFor(CLAUDE_COPY)).toEqual(
      expect.objectContaining({ profileId: CLAUDE_COPY, apiKey: "test-router-client-a1" }), // secret-scan-ok -- test fixture
    );
  });
});
