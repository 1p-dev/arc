import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  saveAuthProfileStore,
} from "../../agents/auth-profiles/store.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import { clearRouterUpstreams, setRouterUpstreams } from "../../agents/providers/router-upstreams.js";
import {
  closeProvidersStore,
  setProviderEnabled,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { closeRoutingStore, setModelIgnored, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE } from "../../canon/voice-speech-models.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  setRuntimeConfigSnapshot,
} from "../../config/config.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { voiceTunnelSlot } from "../../voice/tunnel-slot.js";

const counters = vi.hoisted(() => ({
  hasStaticProviderAuth: 0,
  collectRoutedModelKeys: 0,
  getProvider: 0,
}));

vi.mock("../../agents/model-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-auth.js")>();
  return {
    ...actual,
    hasStaticProviderAuth: (...args: Parameters<typeof actual.hasStaticProviderAuth>) => {
      counters.hasStaticProviderAuth += 1;
      return actual.hasStaticProviderAuth(...args);
    },
  };
});

vi.mock("../../agents/routing/router.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/routing/router.js")>();
  return {
    ...actual,
    collectRoutedModelKeys: (...args: Parameters<typeof actual.collectRoutedModelKeys>) => {
      counters.collectRoutedModelKeys += 1;
      return actual.collectRoutedModelKeys(...args);
    },
  };
});

vi.mock("../../agents/providers/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/providers/store.js")>();
  return {
    ...actual,
    getProvider: (...args: Parameters<typeof actual.getProvider>) => {
      counters.getProvider += 1;
      return actual.getProvider(...args);
    },
  };
});

import { modelPurposesHandlers, modelPurposesPayload, type ModelPurposesPayload } from "./model-purposes.js";
import { modelsHandlers } from "./models.js";

const CATALOG: ModelCatalogEntry[] = [
  { id: "gpt-test-z", name: "Z", provider: "openai" },
  { id: "gpt-test-a", name: "A", provider: "openai" },
  { id: "claude-test-a", name: "CA", provider: "anthropic" },
];

function callModelsPurposes(): ModelPurposesPayload {
  const respond = vi.fn();
  void modelPurposesHandlers["models.purposes"]({
    params: {},
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-purposes", method: "models.purposes" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [boolean, ModelPurposesPayload];
  expect(ok).toBe(true);
  return payload;
}

async function callModelsList(catalog: ModelCatalogEntry[] = CATALOG) {
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => catalog } as never,
    client: null,
    req: { type: "req", id: "req-list", method: "models.list" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [
    boolean,
    {
      models: Array<ModelCatalogEntry & { availability?: { state: string; reason?: string; until?: number } }>;
      routers?: Array<{ provider: string; upstreams: unknown[] }>;
    },
  ];
  expect(ok).toBe(true);
  return payload;
}

describe("models.purposes and models.list revision-keyed caches (T-1202 Step 3)", () => {
  let root: string;
  let tempHome: Awaited<ReturnType<typeof createTempHomeEnv>>;

  beforeEach(async () => {
    counters.hasStaticProviderAuth = 0;
    counters.collectRoutedModelKeys = 0;
    counters.getProvider = 0;
    tempHome = await createTempHomeEnv("models-cache-");
    clearConfigCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "models-cache-db-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    // Mirror the live gateway: one runtime config snapshot held in memory.
    // Disable plugin discovery so tests do not jiti-compile bundled extensions from source.
    setRuntimeConfigSnapshot({ ...loadConfig(), plugins: { enabled: false } });
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearRuntimeConfigSnapshot();
    clearRouterUpstreams();
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    clearConfigCache();
    await tempHome.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("caches models.purposes across a 5-tab burst at the same revision (1 build, 4 hits)", () => {
    const first = callModelsPurposes();
    const authAfterFirst = counters.hasStaticProviderAuth;
    const providerAfterFirst = counters.getProvider;
    expect(authAfterFirst).toBeGreaterThan(0);

    // Four more tabs polling at the same revision must serve from cache with zero rebuilds.
    for (let i = 0; i < 4; i += 1) {
      const next = callModelsPurposes();
      expect(next).toEqual(first);
    }
    expect(counters.hasStaticProviderAuth).toBe(authAfterFirst);
    expect(counters.getProvider).toBe(providerAfterFirst);
  });

  it("invalidates models.purposes on routing, provider, auth, config, voice-bot, and TTL changes", () => {
    const base = callModelsPurposes();
    const afterBase = counters.hasStaticProviderAuth;

    // 1. Routing store mutation invalidates immediately.
    setModelIgnored("openai/gpt-test-z", true);
    callModelsPurposes();
    expect(counters.hasStaticProviderAuth).toBeGreaterThan(afterBase);
    const afterRouting = counters.hasStaticProviderAuth;

    // 2. Providers store mutation invalidates immediately.
    upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "operator");
    const afterDisable = callModelsPurposes();
    expect(counters.hasStaticProviderAuth).toBeGreaterThan(afterRouting);
    expect(afterDisable.purposes["image-description"].providers.find((p) => p.provider === "openai")?.reason).toBe(
      "switched-off",
    );
    const afterProvider = counters.hasStaticProviderAuth;

    // 3. Auth-profile store mutation invalidates immediately.
    replaceRuntimeAuthProfileStoreSnapshots([{ store: { version: 1, profiles: {} } }]);
    callModelsPurposes();
    expect(counters.hasStaticProviderAuth).toBeGreaterThan(afterProvider);
    const afterAuth = counters.hasStaticProviderAuth;

    // 4. Voice-bot capability change invalidates immediately.
    const slot = voiceTunnelSlot();
    const prevClient = slot.client;
    try {
      slot.client = {
        supportsCapability: (capability: string) => capability === VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE,
      } as never;
      const withVoice = callModelsPurposes();
      expect(counters.hasStaticProviderAuth).toBeGreaterThan(afterAuth);
      const elevenBefore = base.purposes.speech.providers.find((p) => p.provider === "elevenlabs");
      const elevenAfter = withVoice.purposes.speech.providers.find((p) => p.provider === "elevenlabs");
      if (elevenBefore && elevenAfter) {
        expect(elevenAfter.rows.some((row) => "liveCalls" in row)).toBe(false);
      }
    } finally {
      slot.client = prevClient;
    }

    // 4b. Catalog-changed event invalidates immediately.
    const afterVoice = counters.hasStaticProviderAuth;
    emitCatalogChanged({ reason: "providers", providerId: "openai" });
    callModelsPurposes();
    expect(counters.hasStaticProviderAuth).toBeGreaterThan(afterVoice);

    // 5. Safety TTL (5 s) forces a rebuild even with no store mutation.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 10_000);
    modelPurposesPayload();
    const beforeTtl = counters.hasStaticProviderAuth;
    vi.advanceTimersByTime(4_000);
    modelPurposesPayload();
    expect(counters.hasStaticProviderAuth).toBe(beforeTtl);
    vi.advanceTimersByTime(1_500);
    modelPurposesPayload();
    expect(counters.hasStaticProviderAuth).toBeGreaterThan(beforeTtl);
  });

  it("caches models.list across a 5-tab burst at the same revision (1 build, 4 hits)", async () => {
    const first = await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(1);

    for (let i = 0; i < 4; i += 1) {
      const next = await callModelsList();
      expect(next).toEqual(first);
    }
    expect(counters.collectRoutedModelKeys).toBe(1);
  });

  it("invalidates models.list on routing, provider, router-upstream, catalog, and cooldown expiry", async () => {
    const first = await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(1);
    expect(first.models.find((m) => m.id === "gpt-test-z")?.availability).toBeUndefined();

    // 1. Routing store change invalidates immediately.
    setModelIgnored("openai/gpt-test-z", true);
    const afterIgnore = await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(2);
    expect(afterIgnore.models.find((m) => m.id === "gpt-test-z")?.availability?.reason).toBe("model_ignored");

    // 2. Provider switch invalidates immediately.
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    await callModelsList();
    setProviderEnabled("anthropic", false, "operator");
    const afterOff = await callModelsList();
    expect(afterOff.models.find((m) => m.provider === "anthropic")?.availability?.reason).toBe("provider_disabled");

    // 3. Router upstreams change invalidates immediately; identical re-set is a cache hit.
    const buildsBeforeUpstream = counters.collectRoutedModelKeys;
    const upstreamDecl = {
      id: "codex",
      company: "openai",
      kind: "subscription" as const,
      label: "Codex",
      accounts: [{ ref: "2910a1b2c3d4e5f6", label: "Account 1", status: "active" as const }],
      models: ["gpt-test-a"],
      source: "management" as const,
    };
    setRouterUpstreams("openai", [upstreamDecl]);
    const withRouter = await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(buildsBeforeUpstream + 1);
    expect(withRouter.routers).toHaveLength(1);
    // Re-writing the identical upstream declaration must not bust the cache.
    setRouterUpstreams("openai", [{ ...upstreamDecl, accounts: [{ ...upstreamDecl.accounts[0] }] }]);
    await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(buildsBeforeUpstream + 1);
    clearRouterUpstreams();
    const withoutRouter = await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(buildsBeforeUpstream + 2);
    expect(withoutRouter.routers).toBeUndefined();

    // 3b. Catalog-changed event invalidates both models.list and models.purposes caches.
    const buildsBeforeEvent = counters.collectRoutedModelKeys;
    emitCatalogChanged({ reason: "providers", providerId: "openai" });
    await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(buildsBeforeEvent + 1);

    // 4. New catalog array invalidates immediately.
    const buildsBeforeCatalog = counters.collectRoutedModelKeys;
    await callModelsList([...CATALOG]);
    expect(counters.collectRoutedModelKeys).toBe(buildsBeforeCatalog + 1);

    // 5. Cooldown deadline (`availability.until`) expires the cache at `until` even before the 5 s TTL.
    vi.useFakeTimers();
    const baseMs = Date.now() + 10_000;
    vi.setSystemTime(baseMs);
    const coolUntil = baseMs + 1_200;
    saveAuthProfileStore(
      {
        version: 1,
        profiles: {
          "openai:default": { type: "api_key", provider: "openai", key: "test-key" },
        },
        usageStats: {
          "openai:default": { cooldownUntil: coolUntil },
        },
      },
      resolvePlayerOneCodingAgentDir(),
    );
    const cooled = await callModelsList();
    const buildsWhileCooled = counters.collectRoutedModelKeys;
    expect(cooled.models.find((m) => m.id === "gpt-test-a")?.availability).toMatchObject({
      state: "cooled",
      until: coolUntil,
    });

    // Still cached before cooldown expires.
    vi.setSystemTime(coolUntil - 200);
    await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(buildsWhileCooled);

    // Expires right at `coolUntil` (1.2 s < 5 s safety TTL).
    vi.setSystemTime(coolUntil + 10);
    const recovered = await callModelsList();
    expect(counters.collectRoutedModelKeys).toBe(buildsWhileCooled + 1);
    expect(recovered.models.find((m) => m.id === "gpt-test-a")?.availability).toBeUndefined();
  });
});
