import type { ProviderAccessReason } from "../agents/providers/provider-access.js";

/**
 * A test's stand-in for the provider access seam (agents/providers/provider-access.ts):
 * each provider answers "ok", with its connection's key and endpoint, or a
 * reason. Create the state with `vi.hoisted` and hand it to
 * `fakeProviderAccessModule` from the module mock's factory:
 *
 *   const access = vi.hoisted(() => ({ state: new Map(), fallback: "ok", calls: [] }));
 *   vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
 *     (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
 *   );
 */
export type FakeProviderAccess = {
  /** Each provider's answer; one not listed answers `fallback`. */
  state: Map<string, ProviderAccessReason | "ok">;
  fallback: ProviderAccessReason | "ok";
  /** Every key request, in order, with the account it preferred. */
  calls: Array<{ provider: string; preferredProfile?: string }>;
  /** A connected provider's endpoint; absent, the seam gives none and the adapter uses its default. */
  baseUrls?: Map<string, string>;
};

/** The key a connected provider answers with in a fake: inert, and named for the provider. */
export function fakeConnectionKey(provider: string): string {
  return `${provider}-connection-key`; // secret-scan-ok: inert fixture
}

export function fakeProviderAccessModule<T extends object>(actual: T, fake: FakeProviderAccess) {
  const stateOf = (provider: string) => fake.state.get(provider) ?? fake.fallback;
  return {
    ...actual,
    providerAccessStatus: ({ provider }: { provider: string }) => {
      const id = provider.trim().toLowerCase();
      const state = stateOf(id);
      return state === "ok"
        ? { ok: true as const, provider: id, profileId: `${id}:default` }
        : { ok: false as const, provider: id, reason: state };
    },
    resolveProviderAccess: async ({ provider, preferredProfile }: { provider: string; preferredProfile?: string }) => {
      const id = provider.trim().toLowerCase();
      fake.calls.push({ provider: id, ...(preferredProfile ? { preferredProfile } : {}) });
      const state = stateOf(id);
      if (state !== "ok") {
        return { ok: false as const, provider: id, reason: state };
      }
      const baseUrl = fake.baseUrls?.get(id);
      return {
        ok: true as const,
        provider: id,
        apiKey: fakeConnectionKey(id), // secret-scan-ok: inert fixture
        profileId: `${id}:default`,
        ...(baseUrl ? { baseUrl } : {}),
      };
    },
  };
}
