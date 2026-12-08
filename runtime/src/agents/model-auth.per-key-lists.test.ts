/**
 * T-1207 step 4: a router that lists models per key (Player One Provider: cpa-key-billing answers `/v1/models` with
 * only what each key's plan lets it call) sends a model only to an account whose own list carries it. Picking another
 * account would hit that plan's refusal, and its plan re-check, on every turn. An account with no list yet is let
 * through; when every account's list lacks the model, the refusal names the model, never a missing key.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { AuthProfileStore } from "./auth-profiles.js";
import { FailoverError } from "./failover-error.js";
import { resolveApiKeyForProvider } from "./model-auth.js";
import { recordAccountModelList, resetAccountModelListsForTests } from "./providers/router-account-lists.js";

const PROVIDER = "player-one-provider";
const KEY_A = "fixture-key-a"; // secret-scan-ok: inert fixture
const KEY_B = "fixture-key-b"; // secret-scan-ok: inert fixture

const row = (id: string) => ({
  id,
  name: id,
  reasoning: false,
  input: ["text" as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
});

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [`${PROVIDER}:default`]: { type: "api_key", provider: PROVIDER, key: KEY_A },
      [`${PROVIDER}:team`]: { type: "api_key", provider: PROVIDER, key: KEY_B },
    },
    order: { [PROVIDER]: [`${PROVIDER}:default`, `${PROVIDER}:team`] },
  } as AuthProfileStore;
}

const pick = (modelId: string) =>
  resolveApiKeyForProvider({ provider: PROVIDER, store: store(), modelId, allowProviderPlugins: false });

afterEach(() => {
  resetAccountModelListsForTests();
});

describe("account choice on a per-key router", () => {
  it("skips an account whose own list lacks the model", async () => {
    await recordAccountModelList(PROVIDER, `${PROVIDER}:default`, { models: [row("claude-opus-5-5")], fetchedAt: 1 });
    await recordAccountModelList(PROVIDER, `${PROVIDER}:team`, { models: [row("gpt-6.2-sol")], fetchedAt: 1 });
    await expect(pick("gpt-6.2-sol")).resolves.toMatchObject({ apiKey: KEY_B, profileId: `${PROVIDER}:team` });
    await expect(pick("claude-opus-5-5")).resolves.toMatchObject({ apiKey: KEY_A, profileId: `${PROVIDER}:default` });
  });

  it("lets an account with no list yet through", async () => {
    await recordAccountModelList(PROVIDER, `${PROVIDER}:default`, { models: [row("claude-opus-5-5")], fetchedAt: 1 });
    await expect(pick("gpt-6.2-sol")).resolves.toMatchObject({ profileId: `${PROVIDER}:team` });
    resetAccountModelListsForTests();
    await expect(pick("gpt-6.2-sol")).resolves.toMatchObject({ profileId: `${PROVIDER}:default` });
  });

  it("refuses by the model, not by a missing key, when no account's list carries it", async () => {
    await recordAccountModelList(PROVIDER, `${PROVIDER}:default`, { models: [row("claude-opus-5-5")], fetchedAt: 1 });
    await recordAccountModelList(PROVIDER, `${PROVIDER}:team`, { models: [row("claude-opus-5-5")], fetchedAt: 1 });
    const refused = pick("grok-4.7");
    await expect(refused).rejects.toBeInstanceOf(FailoverError);
    await expect(refused).rejects.toMatchObject({
      reason: "model_unavailable_on_account",
      provider: PROVIDER,
      model: "grok-4.7",
    });
  });
});
