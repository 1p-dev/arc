/**
 * Player One Provider (canon/player-one-voice.ts) serves voice and nothing else, and the
 * platform key it holds can no longer reach chat by the old route.
 *
 * Before: the platform's GROQ_API_KEY sat in the store as a `groq` account
 * (and in the gateway's environment), so an explicit `groq/<model>` pick, the
 * raw proxy or a fallback could run customer chat on it. Now the key belongs to
 * `player-one-voice`, a platform credential is never an environment API key, and
 * every chat surface refuses `player-one-voice`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLAYER_ONE_VOICE_PROFILE_ID,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  isVoiceOnlyProvider,
} from "../canon/player-one-voice.js";
import {
  ChainEntrySchema,
  ModelRoutingSchema,
  SessionRoutingOverrideSchema,
} from "../config/zod-schema.model-routing.js";
import { resolveProtocolProxyModel } from "../gateway/protocol-proxy-inference.js";
import { MANAGED_GROQ_PROFILE_MARKER } from "../vault/managed-infrastructure-credentials.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { resolveEnvApiKey } from "./model-auth-env.js";
import { getApiKeyForModel, resolveApiKeyForProvider } from "./model-auth.js";
import { resolveAllowedModelRef } from "./model-selection.js";
import { getEnvApiKey } from "./pi-api-registry.js";
import { resolveModel, resolveModelAsync } from "./pi-embedded-runner/model.js";

const PLATFORM_KEY = "gsk_platform-voice-key"; // secret-scan-ok: inert fixture

/** The store as the boot sync leaves it on an installation the platform gives its key. */
function storeAfterSync(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [PLAYER_ONE_VOICE_PROFILE_ID]: {
        type: "api_key",
        provider: PLAYER_ONE_VOICE_PROVIDER_ID,
        keyRef: { source: "vault", provider: "player-one", id: "managed-item" },
        metadata: {
          vaultCutover: "player-one-vault-v1",
          vaultCutoverMode: "secure",
          vaultManaged: MANAGED_GROQ_PROFILE_MARKER,
        },
      },
    },
  };
}

const groqChatModel = {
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

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("an explicit groq/<model> chat pick cannot reach the platform key", () => {
  it("finds no Groq key: not in the store, and never from the platform's environment variable", async () => {
    vi.stubEnv("GROQ_API_KEY", PLATFORM_KEY);
    const store = storeAfterSync();

    // The run attempt and the raw proxy both authenticate through this.
    await expect(getApiKeyForModel({ model: groqChatModel, store })).rejects.toThrow(
      /No API key found for provider "groq"/,
    );
    await expect(resolveApiKeyForProvider({ provider: "groq", store })).rejects.toThrow(
      /No API key found for provider "groq"/,
    );
    // Nor at stream time, where a request with no key of its own reads the environment.
    expect(getEnvApiKey("groq")).toBeUndefined();
    expect(resolveEnvApiKey("groq")).toBeNull();
  });

  it("still reads an ordinary provider key from the environment", () => {
    vi.stubEnv("MISTRAL_API_KEY", "mistral-env-key"); // secret-scan-ok: inert fixture
    expect(getEnvApiKey("mistral")).toBe("mistral-env-key");
    expect(resolveEnvApiKey("mistral")?.apiKey).toBe("mistral-env-key");
  });
});

describe("Player One Provider is refused by every chat surface", () => {
  const ref = `${PLAYER_ONE_VOICE_PROVIDER_ID}/whisper-large-v3-turbo`;

  it("is voice-only under any spelling", () => {
    expect(isVoiceOnlyProvider("player-one-voice")).toBe(true);
    expect(isVoiceOnlyProvider(" Player_One_Voice ")).toBe(true);
    expect(isVoiceOnlyProvider("groq")).toBe(false);
    expect(isVoiceOnlyProvider(undefined)).toBe(false);
  });

  it("the chat model resolver refuses it, for a turn and for every fallback", async () => {
    const registry = {} as never;
    const sync = resolveModel(PLAYER_ONE_VOICE_PROVIDER_ID, "whisper-large-v3-turbo", "/tmp/unused", undefined, {
      modelRegistry: registry,
      authStorage: {} as never,
    });
    expect(sync.model).toBeUndefined();
    expect(sync.error).toMatch(/Player One Provider, which only transcribes voice/);

    const async = await resolveModelAsync(
      PLAYER_ONE_VOICE_PROVIDER_ID,
      "whisper-large-v3-turbo",
      "/tmp/unused",
      undefined,
      {
        modelRegistry: registry,
        authStorage: {} as never,
      },
    );
    expect(async.model).toBeUndefined();
    expect(async.error).toMatch(/Player One Provider/);
  });

  it("the raw protocol proxy (passthrough agents) never forwards to it", async () => {
    await expect(resolveProtocolProxyModel({ requested: ref })).resolves.toBeUndefined();
  });

  it("a pick refuses it (session model, the models tool, cron)", () => {
    const result = resolveAllowedModelRef({ cfg: {}, catalog: [], raw: ref });
    expect(result).toEqual({ error: expect.stringMatching(/Player One Provider, which only transcribes voice/) });
  });

  it("no routing chain, per-chat route, need pick or provider order may name it", () => {
    expect(ChainEntrySchema.safeParse(ref).success).toBe(false);
    expect(ChainEntrySchema.safeParse(`${ref}[high]`).success).toBe(false);
    expect(ModelRoutingSchema.safeParse({ default: { models: ["anthropic/claude-opus-5-5", ref] } }).success).toBe(
      false,
    );
    expect(SessionRoutingOverrideSchema.safeParse({ models: [ref] }).success).toBe(false);
    expect(ModelRoutingSchema.safeParse({ providerOrder: ["anthropic", PLAYER_ONE_VOICE_PROVIDER_ID] }).success).toBe(
      false,
    );
    // An operator's own Groq stays routable.
    expect(ModelRoutingSchema.safeParse({ default: { models: ["groq/llama-3.3-70b-versatile"] } }).success).toBe(true);
    expect(ModelRoutingSchema.safeParse({ providerOrder: ["groq", "anthropic"] }).success).toBe(true);
  });
});
