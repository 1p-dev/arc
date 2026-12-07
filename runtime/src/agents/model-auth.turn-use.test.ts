/**
 * The key pick for a turn never hands it an account its switches keep from that kind of turn (Use in Arc step 7,
 * T-1206): not when the call names the account, and not from the order.
 */
import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "./auth-profiles.js";
import { resolveApiKeyForProvider } from "./model-auth.js";

const OFF_KEY = "fixture-off-key"; // secret-scan-ok: inert fixture
const ON_KEY = "fixture-on-key"; // secret-scan-ok: inert fixture
const OFF = { allowed: false, by: "operator", at: "2026-12-06T17:00:00.000Z" };

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:off": { type: "api_key", provider: "anthropic", key: OFF_KEY },
      "anthropic:on": { type: "api_key", provider: "anthropic", key: ON_KEY },
    },
    order: { anthropic: ["anthropic:off", "anthropic:on"] },
    othersUse: { "anthropic:off": OFF },
  } as AuthProfileStore;
}

describe("resolveApiKeyForProvider for a turn from outside", () => {
  it("refuses an account named for the call when it is switched off for other people's use", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "anthropic",
        store: store(),
        profileId: "anthropic:off",
        allowProviderPlugins: false,
        turnContext: { outside: true },
      }),
    ).rejects.toThrow(/not used for other people's work/);
  });

  it("still gives the named account to a call with no turn context", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "anthropic",
        store: store(),
        profileId: "anthropic:off",
        allowProviderPlugins: false,
      }),
    ).resolves.toMatchObject({ profileId: "anthropic:off" });
  });

  it("skips it in the order and takes the next account", async () => {
    await expect(
      resolveApiKeyForProvider({
        provider: "anthropic",
        store: store(),
        allowProviderPlugins: false,
        turnContext: { outside: true },
      }),
    ).resolves.toMatchObject({ profileId: "anthropic:on", apiKey: ON_KEY }); // secret-scan-ok: inert fixture
  });
});
