import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { MANAGED_GROQ_PROFILE_MARKER } from "../../vault/managed-infrastructure-credentials.js";
import { AUTH_STORE_VERSION } from "../auth-profiles/constants.js";
import { resolveAuthProfileOrder } from "../auth-profiles/order.js";
import { providerServesChat, servedKindsOfStoredProfile } from "../auth-profiles/routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../auth-profiles/store.js";
import { providersInStore } from "../auth-profiles/stored-providers.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { evaluateAvailability } from "../availability/evaluate.js";
import { isFailoverError } from "../failover-error.js";
import { getApiKeyForModel, hasStaticProviderAuth, resolveApiKeyForProvider } from "../model-auth.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "./pools-store.js";
import { autoProvidersInRoutingOrder, flushRouterCaches, resolveProviderFlagships, resolveRoute } from "./router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

const MANAGED_GROQ_ID = "groq:easy-infrastructure";
const OPERATOR_GROQ_ID = "groq:default";
const GROQ_MODEL_REF = "groq/llama-3.3-70b-versatile";
/** Any current Anthropic chat row: the primary the chains below lead with. */
const ANTHROPIC = realCatalogue.recommended("anthropic");

const GROQ_CHAT_MODEL = {
  id: "llama-3.3-70b-versatile",
  name: "Llama 3.3 70B",
  api: "openai-completions",
  provider: "groq",
  baseUrl: "https://api.groq.com/openai/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
} as unknown as Model<Api>;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function managedGroqStore(extra: AuthProfileStore["profiles"] = {}): AuthProfileStore {
  return {
    version: AUTH_STORE_VERSION,
    profiles: {
      [MANAGED_GROQ_ID]: {
        type: "api_key",
        provider: "groq",
        key: "gsk_platform-managed-transcription-only", // secret-scan-ok -- inert test fixture
        metadata: { vaultManaged: MANAGED_GROQ_PROFILE_MARKER },
      },
      ...extra,
    },
  };
}

function seedRouting(models: string[], opts?: { withDefaultPoolOrder?: string[] }): void {
  const dir = makeTempDir("groq-chat-routing-");
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  flushRouterCaches();
  if (models.length > 0) {
    writeRoutingTable({ default: { models } });
  }
  if (opts?.withDefaultPoolOrder !== undefined) {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: opts.withDefaultPoolOrder,
      strategy: { kind: "inherit" },
    });
  }
}

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  flushRouterCaches();
  saveAuthProfileStore({ version: AUTH_STORE_VERSION, profiles: {} });
  clearRuntimeAuthProfileStoreSnapshots();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Groq live-discovered chat routing vs platform-managed Groq transcription keys (T-1206)", () => {
  it("routes chat to an operator's Groq key with or without a Default Pool row", () => {
    const store: AuthProfileStore = {
      version: AUTH_STORE_VERSION,
      profiles: {
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-ant-test" }, // secret-scan-ok
        [OPERATOR_GROQ_ID]: { type: "api_key", provider: "groq", key: "gsk-operator-test" }, // secret-scan-ok
      },
    };
    saveAuthProfileStore(store);

    expect(providerServesChat("groq")).toBe(true);
    expect(servedKindsOfStoredProfile(store, OPERATOR_GROQ_ID)).toEqual(["chat", "transcription"]);
    expect(providersInStore(store)).toEqual(["anthropic", "groq"]);

    // Without a Default Pool row in account_pools.
    seedRouting([ANTHROPIC.ref, GROQ_MODEL_REF]);
    const routeNoPool = resolveRoute({ cfg: {}, context: {} });
    expect(routeNoPool.primary).toEqual({ provider: "anthropic", model: ANTHROPIC.id });
    expect(routeNoPool.fallbacks).toContain(GROQ_MODEL_REF);

    // With a Default Pool row in account_pools (the production v4.0.51 / main state).
    seedRouting([ANTHROPIC.ref, GROQ_MODEL_REF], {
      withDefaultPoolOrder: ["anthropic:default", OPERATOR_GROQ_ID],
    });
    const routeWithPool = resolveRoute({ cfg: {}, context: {} });
    expect(routeWithPool.primary).toEqual({ provider: "anthropic", model: ANTHROPIC.id });
    expect(routeWithPool.fallbacks).toContain(GROQ_MODEL_REF);

    const verdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "groq", model: "llama-3.3-70b-versatile" },
        caller: "automatic",
      },
      { store },
    );
    expect(verdict.automatic).toBe(true);
    expect(verdict.pickable).toBe(true);
    expect(verdict.reason).toBe("ready");
    expect(verdict.readyProfiles).toEqual([OPERATOR_GROQ_ID]);
  });

  it("never gives an install with only a managed Groq key a Groq chat route or bills chat to it", async () => {
    const agentDir = makeTempDir("groq-managed-only-agent-");
    const store = managedGroqStore();
    saveAuthProfileStore(store, agentDir);
    saveAuthProfileStore(store);

    // Never counted as a customer chat connection or account.
    expect(providersInStore(store)).toEqual([]);
    expect(servedKindsOfStoredProfile(store, MANAGED_GROQ_ID)).toEqual([]);
    expect(hasStaticProviderAuth({ provider: "groq", agentDir })).toBe(false);
    expect(resolveAuthProfileOrder({ store, provider: "groq", routableFor: "chat" })).toEqual([]);

    // Implicit default route: no Groq chat route.
    seedRouting([]);
    expect(resolveRoute({ cfg: {}, context: {} }).primary).toBeUndefined();

    // Explicit chain naming Groq alone (and pinned to the managed profile): no Groq chat route.
    seedRouting([GROQ_MODEL_REF, `${GROQ_MODEL_REF}@${MANAGED_GROQ_ID}`]);
    const explicitOnly = resolveRoute({ cfg: {}, context: {} });
    expect(explicitOnly.primary).toBeUndefined();
    expect(explicitOnly.fallbacks).toEqual([]);

    // Fallback chain alongside another connected provider: Groq fallback is dropped.
    const withAnthropic = managedGroqStore({
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-ant-test" }, // secret-scan-ok
    });
    saveAuthProfileStore(withAnthropic);
    seedRouting([ANTHROPIC.ref, GROQ_MODEL_REF], {
      withDefaultPoolOrder: ["anthropic:default"],
    });
    const withFallback = resolveRoute({ cfg: {}, context: {} });
    expect(withFallback.primary).toEqual({ provider: "anthropic", model: ANTHROPIC.id });
    expect(withFallback.fallbacks).toEqual([]);

    // Availability verdict refuses Groq chat on managed-only store.
    const verdict = evaluateAvailability(
      {
        kind: "chat",
        modelRef: { provider: "groq", model: "llama-3.3-70b-versatile" },
        caller: "automatic",
      },
      { store },
    );
    expect(verdict.automatic).toBe(false);
    expect(verdict.pickable).toBe(false);
    expect(verdict.reason).toBe("not_connected");
    expect(verdict.readyProfiles).toEqual([]);

    // Credential resolution for chat/model inference refuses to return the managed key (even if pinned)
    // and surfaces a FailoverError (reason "auth") for a named managed profile so fallback walks can continue.
    await expect(getApiKeyForModel({ model: GROQ_CHAT_MODEL, store })).rejects.toThrow(
      /No API key found for provider "groq"/,
    );
    const pinnedErr = await getApiKeyForModel({
      model: GROQ_CHAT_MODEL,
      profileId: MANAGED_GROQ_ID,
      store,
    }).catch((err: unknown) => err);
    expect(isFailoverError(pinnedErr)).toBe(true);
    expect(isFailoverError(pinnedErr) ? pinnedErr.reason : undefined).toBe("auth");
    expect(pinnedErr instanceof Error ? pinnedErr.message : "").toMatch(/platform-managed infrastructure credential/);
    await expect(resolveApiKeyForProvider({ provider: "groq", store, routableFor: "chat" })).rejects.toThrow(
      /No API key found for provider "groq"/,
    );

    // Even when cfg.models.providers.groq exists (putting "groq" in raw connectivity),
    // providerServesChatInPool refuses to treat a managed-only store as a keyless chat provider.
    const cfgWithGroqModels = {
      models: {
        providers: {
          groq: {
            baseUrl: "https://api.groq.com/openai/v1",
            api: "openai-completions",
            models: [{ id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B" }],
          },
        },
      },
    } as unknown as PlayerOneConfig;
    saveAuthProfileStore(store);
    seedRouting([]);
    expect(autoProvidersInRoutingOrder(cfgWithGroqModels).providers).not.toContain("groq");
  });

  it("keeps live-discovered Groq out of implicitDefaultChain and resolveProviderFlagships so non-chat /models are never auto-picked", () => {
    const cfgWhisperFirst = {
      models: {
        providers: {
          groq: {
            baseUrl: "https://api.groq.com/openai/v1",
            api: "openai-completions",
            models: [
              { id: "whisper-large-v3-turbo", name: "Whisper Large v3 Turbo" },
              { id: "whisper-large-v3", name: "Whisper Large v3" },
              { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B" },
            ],
          },
        },
      },
    } as unknown as PlayerOneConfig;

    const groqOnlyStore: AuthProfileStore = {
      version: AUTH_STORE_VERSION,
      profiles: {
        [OPERATOR_GROQ_ID]: { type: "api_key", provider: "groq", key: "gsk-operator-key" }, // secret-scan-ok
      },
    };
    saveAuthProfileStore(groqOnlyStore);

    // No routing default, without and with Default Pool row: Groq is never auto-picked as chat primary.
    seedRouting([]);
    const implicitNoPool = resolveRoute({ cfg: cfgWhisperFirst, context: {} });
    expect(implicitNoPool.primary).toBeUndefined();
    expect(implicitNoPool.fallbacks).toEqual([]);
    expect(implicitNoPool.dropped ?? []).toEqual([]);

    seedRouting([], { withDefaultPoolOrder: [OPERATOR_GROQ_ID] });
    const implicitWithPool = resolveRoute({ cfg: cfgWhisperFirst, context: {} });
    expect(implicitWithPool.primary).toBeUndefined();
    expect(implicitWithPool.fallbacks).toEqual([]);
    expect(implicitWithPool.dropped ?? []).toEqual([]);

    // Yes-era store with no yes for Groq: also never surfaces whisper-large-v3-turbo as a dropped flagship.
    saveAuthProfileStore({ ...groqOnlyStore, accountYesSince: 1_700_000_000_000 });
    seedRouting([], { withDefaultPoolOrder: [OPERATOR_GROQ_ID] });
    const implicitYesEra = resolveRoute({ cfg: cfgWhisperFirst, context: {} });
    expect(implicitYesEra.primary).toBeUndefined();
    expect(implicitYesEra.dropped ?? []).toEqual([]);

    // resolveProviderFlagships never guesses a chat flagship for Groq.
    expect(resolveProviderFlagships(cfgWhisperFirst)).not.toHaveProperty("groq");

    // Explicit chain naming a Groq chat model alongside Anthropic still routes to groq/llama-3.3-70b-versatile.
    saveAuthProfileStore({
      version: AUTH_STORE_VERSION,
      profiles: {
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-ant-test" }, // secret-scan-ok
        [OPERATOR_GROQ_ID]: { type: "api_key", provider: "groq", key: "gsk-operator-key" }, // secret-scan-ok
      },
    });
    seedRouting([ANTHROPIC.ref, GROQ_MODEL_REF], {
      withDefaultPoolOrder: ["anthropic:default", OPERATOR_GROQ_ID],
    });
    const explicitChain = resolveRoute({ cfg: cfgWhisperFirst, context: {} });
    expect(explicitChain.primary).toEqual({ provider: "anthropic", model: ANTHROPIC.id });
    expect(explicitChain.fallbacks).toContain(GROQ_MODEL_REF);
  });

  it("never falls back to a managed Groq key behind an operator Groq key for chat", async () => {
    const store = managedGroqStore({
      [OPERATOR_GROQ_ID]: { type: "api_key", provider: "groq", key: "gsk-operator-key" }, // secret-scan-ok
    });

    expect(resolveAuthProfileOrder({ store, provider: "groq", routableFor: "chat" })).toEqual([OPERATOR_GROQ_ID]);

    const resolved = await getApiKeyForModel({ model: GROQ_CHAT_MODEL, store });
    expect(resolved.profileId).toBe(OPERATOR_GROQ_ID);
    expect(resolved.apiKey).toBe("gsk-operator-key");

    await expect(getApiKeyForModel({ model: GROQ_CHAT_MODEL, profileId: MANAGED_GROQ_ID, store })).rejects.toThrow(
      /platform-managed infrastructure credential/,
    );
  });
});
