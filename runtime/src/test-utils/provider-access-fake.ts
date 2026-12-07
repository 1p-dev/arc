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

/**
 * A stand-in for the seam that judges each call by its turn (T-1207, "Other people's use covers side calls"): a
 * provider in `othersOff` answers `not-for-others`, naming its account as the seam does, exactly when the turn the call
 * passes (joined with the run's scope, `effectiveTurnUseContext`) is outside. A caller that drops the turn is judged an
 * unknown turn, outside, so an inside turn shows whether it was carried. Create the state with `vi.hoisted`:
 *
 *   const seam = vi.hoisted(() => ({ othersOff: new Set<string>(), notConnected: new Set<string>(), judged: [] }));
 *   vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
 *     (await import("../test-utils/provider-access-fake.js")).turnAwareProviderAccessModule(await importOriginal(), seam),
 *   );
 */
export type TurnAwareProviderAccess = {
  /** Providers whose every account has "Other people's use" off. */
  othersOff: Set<string>;
  /** Providers not connected at all. */
  notConnected: Set<string>;
  /** The turn each call was judged by, in order. */
  judged: Array<{ provider: string; outside: boolean }>;
};

export async function turnAwareProviderAccessModule<T extends object>(actual: T, fake: TurnAwareProviderAccess) {
  const { effectiveTurnUseContext } = await import("../agents/turn-use-scope.js");
  const answer = (params: {
    provider: string;
    turnContext?: import("../agents/turn-use-scope.js").TurnContextInput;
  }) => {
    const id = params.provider.trim().toLowerCase();
    const outside = effectiveTurnUseContext(params.turnContext).outside;
    fake.judged.push({ provider: id, outside });
    if (fake.notConnected.has(id)) {
      return { ok: false as const, provider: id, reason: "not-connected" as const };
    }
    if (outside && fake.othersOff.has(id)) {
      return {
        ok: false as const,
        provider: id,
        reason: "not-for-others" as const,
        profileId: `${id}:main`,
        refusal: "not_for_others" as const,
        message: `${id} (main) is not used for other people's work. Turn it on in its account window.`,
      };
    }
    return { ok: true as const, provider: id, profileId: `${id}:main` };
  };
  return {
    ...actual,
    providerAccessStatus: answer,
    resolveProviderAccess: async (params: Parameters<typeof answer>[0]) => {
      const status = answer(params);
      return status.ok ? { ...status, apiKey: fakeConnectionKey(status.provider) } : status;
    },
  };
}
