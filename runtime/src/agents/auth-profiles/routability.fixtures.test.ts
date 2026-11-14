import { describe, expect, it } from "vitest";
import { DEV_FAKE_PROVIDER_ID, isFixtureProvider, TEST_HARNESS_PROVIDER_ID } from "../../canon/fixture-providers.js";
import { ROUTING_KINDS } from "../../canon/routing-kinds.js";
import { resolveKeptOutProviders, resetKeptOutProviderCache } from "../routing/kept-out-providers.js";
import { providerRoutability } from "./routability.js";
import type { AuthProfileStore } from "./types.js";

// The two fixture providers have no account, so the rule had nothing to read and they read as automatic: on mai
// Agent Models counted 8 fake and 61 harness models as used automatically.
const empty: AuthProfileStore = { version: 1, profiles: {} };

describe("the fixture providers are never used by themselves", () => {
  it("names both, in any case", () => {
    expect(isFixtureProvider(DEV_FAKE_PROVIDER_ID)).toBe(true);
    expect(isFixtureProvider(` ${TEST_HARNESS_PROVIDER_ID.toUpperCase()} `)).toBe(true);
    expect(isFixtureProvider("openai")).toBe(false);
  });

  it.each([DEV_FAKE_PROVIDER_ID, TEST_HARNESS_PROVIDER_ID])(
    "keeps %s out of every kind, with an empty store",
    (provider) => {
      for (const kind of ROUTING_KINDS) {
        expect(providerRoutability({ store: empty, provider, kind }), kind).toMatchObject({
          routable: false,
          reason: "placed_not_routable",
        });
      }
    },
  );

  it("leaves a real provider with no account routable, as before", () => {
    expect(providerRoutability({ store: empty, provider: "openai", kind: "chat" })).toEqual({ routable: true });
  });

  it("keeps them in the router's kept-out set whatever the store holds", () => {
    resetKeptOutProviderCache();
    const kept = resolveKeptOutProviders({ connectedIds: ["openai", DEV_FAKE_PROVIDER_ID, TEST_HARNESS_PROVIDER_ID] });
    expect([...kept.keys()].toSorted()).toEqual([DEV_FAKE_PROVIDER_ID, TEST_HARNESS_PROVIDER_ID]);
    resetKeptOutProviderCache();
  });
});
