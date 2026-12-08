import type { Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "./auth-profiles.js";
import { resolveApiKeyForProfile } from "./auth-profiles/oauth.js";
import { getApiKeyForModel, resolveApiKeyForProvider } from "./model-auth.js";

// Use in Arc (T-1206, review of #1020, P1): an account off in Arc gets no key, even when a call names it. Every path
// that names an account hands its key out here: simple-completion side jobs and the spoken-reply summary
// (getApiKeyForModel with the chat's profileId), image understanding (getApiKeyForModel with the media entry's
// profile), discovery (resolveApiKeyForProvider with each profileId) and an account's Test (getApiKeyForModel with the
// tested profileId). The refusal sits in resolveApiKeyForProvider's named-account branch, which all of them reach.

const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "openai:off": { type: "api_key", provider: "openai", key: "test-off" }, // secret-scan-ok
      "openai:on": { type: "api_key", provider: "openai", key: "test-on" }, // secret-scan-ok
    },
    arcUse: { "openai:off": OFF },
  };
}

const model = {
  id: "gpt-test",
  name: "GPT test",
  provider: "openai",
  api: "openai-completions",
  baseUrl: "https://api.openai.com/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8000,
  maxTokens: 1000,
} as unknown as Model<"openai-completions">;

/** The operator's own turn: the refusal names the account and its switch (an unknown turn is told the reason only). */
const OPERATOR = { outside: false, unattended: false };

describe("a named account off in Arc gets no key", () => {
  it("is refused where a call names it, not deeper: the profile's own hand-out still serves router reads", async () => {
    await expect(resolveApiKeyForProfile({ store: store(), profileId: "openai:off" })).resolves.toMatchObject({
      apiKey: "test-off",
    });
    await expect(
      resolveApiKeyForProvider({ provider: "openai", profileId: "openai:off", store: store(), turnContext: OPERATOR }),
    ).rejects.toThrow(/is not used in Arc\. Turn it on in its account window\./u);
    // A call that names no turn, inside no run, is an unknown turn: refused the same, told the reason only (T-1207).
    await expect(
      resolveApiKeyForProvider({ provider: "openai", profileId: "openai:off", store: store() }),
    ).rejects.toThrow(/^This isn't available\.$/u);
  });

  it("through resolveApiKeyForProvider, with or without a kind", async () => {
    await expect(
      resolveApiKeyForProvider({ provider: "openai", profileId: "openai:off", store: store(), turnContext: OPERATOR }),
    ).rejects.toThrow(/not used in Arc/u);
    await expect(
      resolveApiKeyForProvider({
        provider: "openai",
        profileId: "openai:off",
        store: store(),
        routableFor: "chat",
        turnContext: OPERATOR,
      }),
    ).rejects.toThrow(/not used in Arc/u);
  });

  it("through getApiKeyForModel naming it", async () => {
    await expect(
      getApiKeyForModel({
        model,
        profileId: "openai:off",
        store: store(),
        allowProviderPlugins: false,
        turnContext: OPERATOR,
      }),
    ).rejects.toThrow(/not used in Arc/u);
    await expect(
      getApiKeyForModel({ model, profileId: "openai:on", store: store(), allowProviderPlugins: false }),
    ).resolves.toMatchObject({ profileId: "openai:on" });
  });

  it("and an unnamed call takes the account still on", async () => {
    await expect(resolveApiKeyForProvider({ provider: "openai", store: store() })).resolves.toMatchObject({
      profileId: "openai:on",
    });
  });
});
