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
// sibling in the same turn. Antigravity alone is off. The same store as an agent's own, read before its upgrade has run
// (per-agent stores, the lazy path): `account-use-upgrade.agent-store.test.ts`.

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

const { recordAccountUsesInStore } = await import("./account-use-upgrade.js");
const { accountUseRefusal, accountUsableInArc } = await import("./account-use-refusal.js");
const { resolveAuthProfileOrder } = await import("./order.js");
const { clearRuntimeAuthProfileStoreSnapshots } = await import("./store.js");
const { getApiKeyForModel } = await import("../model-auth.js");
const { runInTurnUseScope } = await import("../turn-use-scope.js");
const { __testing: rotationTesting, runWithAuthProfileRotation } = await import("../auth-profile-rotation.js");
const { providerAccountFailureTesting } = await import("../cooldown/provider-account-failure.js");
const { resolveProviderAuths } = await import("../../infra/provider-usage.auth.js");
const { setProvidersDbPathForTests } = await import("../providers/store.js");
const { flushRouterCaches, primeRouterCatalog, resolveRoute } = await import("../routing/router.js");
const { setRoutingDbPathForTests, writeRoutingTable } = await import("../routing/store.js");
const { clearVirtualAccountAdaptersForTests, registerVirtualAccountAdapter } =
  await import("../providers/virtual-account-adapter.js");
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

function model(provider: string, id: string, api: string, baseUrl = "https://example.test/v1"): Model<Api> {
  return {
    id,
    name: id,
    provider,
    api,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8_000,
  } as unknown as Model<Api>;
}

const MODELS: Record<(typeof WORKING)[number], Model<Api>> = {
  [KEY]: model("anthropic", "claude-test-opus", "anthropic-messages"),
  // A ChatGPT sign-in is sent only to OpenAI Codex's own service.
  [CODEX]: model("openai-codex", "gpt-test-codex", "openai-codex-responses", "https://chatgpt.com/backend-api"),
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

/** The operator's own turn: what "as at base" means for a key, since a call that names no turn is judged outside (T-1207). */
const OPERATORS_TURN = { outside: false, unattended: false };
const OUTSIDERS_TURN = { outside: true, unattended: false };

async function keyFor(
  profileId: (typeof WORKING)[number],
  turn: typeof OPERATORS_TURN = OPERATORS_TURN,
): Promise<unknown> {
  return runInTurnUseScope(turn, () => keyForTurn(profileId));
}

async function keyForTurn(profileId: (typeof WORKING)[number]): Promise<unknown> {
  try {
    const resolved = await getApiKeyForModel({
      model: MODELS[profileId],
      profileId,
      store: held.store as AuthProfileStore,
      allowProviderPlugins: false,
    });
    return { profileId: resolved.profileId, apiKey: resolved.apiKey, mode: resolved.mode };
  } catch (err) {
    return { refused: String(err), code: (err as { code?: unknown }).code };
  }
}

/** A turn on the Anthropic key whose credential is rejected: where it goes next, and with which key. */
async function failover(): Promise<{ seen: (string | undefined)[]; keys: (string | undefined)[]; result: string }> {
  const seen: (string | undefined)[] = [];
  const keys: (string | undefined)[] = [];
  const result = await runInTurnUseScope(OPERATORS_TURN, () =>
    runWithAuthProfileRotation({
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
    }),
  );
  return { seen, keys, result };
}

/** The same answer read from the store as it was (the base) and after the upgrade. */
async function atBaseAndAfter<T>(read: () => T | Promise<T>): Promise<{ base: T; after: T }> {
  use(installStore());
  const base = await read();
  use(upgraded());
  const after = await read();
  return { base, after };
}

function verdictsAndOrder() {
  const store = held.store as AuthProfileStore;
  return {
    verdicts: Object.fromEntries(
      [...WORKING, ANTIGRAVITY_COPY].map((id) => [id, accountUseRefusal(store, id) ?? "used"]),
    ),
    order: {
      anthropic: resolveAuthProfileOrder({ store, provider: "anthropic" }),
      "openai-codex": resolveAuthProfileOrder({ store, provider: "openai-codex" }),
      "google-antigravity": resolveAuthProfileOrder({ store, provider: "google-antigravity" }),
    },
  };
}

function route() {
  const resolved = resolveRoute({ cfg: {}, context: { agentId: "coder" } });
  return {
    primary: resolved.primary,
    primaryProfileId: resolved.primaryProfileId,
    fallbacks: resolved.fallbacks,
    dropped: resolved.dropped,
  };
}

async function keys() {
  return Object.fromEntries(await Promise.all(WORKING.map(async (id) => [id, await keyFor(id)] as const)));
}

async function metered() {
  const auths = await resolveProviderAuths({
    providers: ["anthropic", "openai-codex", "google-antigravity"],
    agentDir: "/unused-agent-dir",
    config: { plugins: { enabled: false } } as never,
  });
  return auths.map((auth) => ({ provider: auth.provider, profileId: auth.profileId, token: auth.token }));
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
  clearVirtualAccountAdaptersForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: () => null,
    fetchAccountUsage: async () => {
      throw new Error("unused");
    },
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "test",
      trace: { connectionProfileId: "cliproxy:default", status: 500 },
    }),
    connectionHealth: () => ({ healthy: true }),
  } as never);
  await freshRouting();
});

afterEach(() => {
  clearVirtualAccountAdaptersForTests();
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
    expect(store.arcUse).toEqual({
      [ANTIGRAVITY_COPY]: { allowed: false, by: "upgrade", at: new Date(NOW).toISOString() },
    });
    for (const id of WORKING) {
      expect(accountUsableInArc(store, id)).toBe(true);
    }
    expect(accountUsableInArc(store, ANTIGRAVITY_COPY)).toBe(false);
  });

  it("the verdict and the account order are exactly as at base; Antigravity alone is off", async () => {
    const { base, after } = await atBaseAndAfter(verdictsAndOrder);
    expect(after).toEqual(base);
    expect(after.verdicts).toEqual({
      [KEY]: "used",
      [CODEX]: "used",
      [CLAUDE_COPY]: "used",
      [ANTIGRAVITY_COPY]: "not_used_in_arc",
    });
    expect(after.order.anthropic).toEqual([KEY, CLAUDE_COPY]);
    expect(after.order["openai-codex"]).toEqual([CODEX]);
    expect(after.order["google-antigravity"]).toEqual([]);
  });

  it("a rule's model@profile pins route exactly as at base: Antigravity's passed over, the Claude copy's serves", async () => {
    const { base, after } = await atBaseAndAfter(route);
    expect(after).toEqual(base);
    expect(after.primaryProfileId).toBe(CLAUDE_COPY);
    expect(after.dropped).toContainEqual(expect.objectContaining({ reason: "not_used_in_arc" }));
  });

  it("each of the three is handed its own key, exactly as at base", async () => {
    const { base, after } = await atBaseAndAfter(keys);
    expect(after).toEqual(base);
    expect(after).toEqual({
      [KEY]: expect.objectContaining({ profileId: KEY, apiKey: "test-anthropic-key" }), // secret-scan-ok -- test fixture
      [CODEX]: expect.objectContaining({ profileId: CODEX, apiKey: "test-codex-access" }), // secret-scan-ok -- test fixture
      [CLAUDE_COPY]: expect.objectContaining({ profileId: CLAUDE_COPY, apiKey: "test-router-client-a1" }), // secret-scan-ok -- test fixture
    });
  });

  it("an outsider's turn is refused the pay-per-use key the upgrade turned off for others, naming that one switch", async () => {
    use(upgraded());
    expect(await keyFor(KEY, OUTSIDERS_TURN)).toMatchObject({ code: "not_for_others" });
    expect(await keyFor(CLAUDE_COPY, OUTSIDERS_TURN)).toEqual(
      expect.objectContaining({ profileId: CLAUDE_COPY, apiKey: "test-router-client-a1" }), // secret-scan-ok -- test fixture
    );
  });

  it("the usage meter reads the same accounts as at base", async () => {
    const { base, after } = await atBaseAndAfter(metered);
    expect(after).toEqual(base);
    // The router copy's quota is read through its router, as before; which accounts have a meter is the base's answer.
    expect(after.map((auth) => auth.profileId)).toContain(CLAUDE_COPY);
  });

  it("a turn whose key is rejected fails over to the healthy Claude copy in the same turn, as at base", async () => {
    const { base, after } = await atBaseAndAfter(failover);
    expect(after).toEqual(base);
    expect(after).toEqual({
      seen: [KEY, CLAUDE_COPY],
      keys: ["test-anthropic-key", "test-router-client-a1"], // secret-scan-ok -- test fixture
      result: "answered",
    });
    expect(markAuthProfileFailure).toHaveBeenCalledWith(expect.objectContaining({ profileId: KEY }));
  });
});
