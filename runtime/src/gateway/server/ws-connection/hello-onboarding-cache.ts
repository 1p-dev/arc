import type { OnboardStatus } from "../../../agents/auth-profiles/onboard-status.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";

export type CachedOnboardStatus = {
  stateDir: string;
  authGen: number;
  catalogGen: number;
  configGen: number;
  explicitGen: number;
  status: OnboardStatus;
};

export type HelloOnboardingCacheState = {
  explicitGen: number;
  entry: CachedOnboardStatus | null;
  backfillInFlight: boolean;
};

const HELLO_ONBOARDING_CACHE_KEY = Symbol.for("player-one.gateway.hello-onboarding-cache");

const cacheState = resolveGlobalSingleton<HelloOnboardingCacheState>(HELLO_ONBOARDING_CACHE_KEY, () => ({
  explicitGen: 0,
  entry: null,
  backfillInFlight: false,
}));

export function getHelloOnboardingCacheState(): HelloOnboardingCacheState {
  return cacheState;
}

/**
 * Clear the cached `OnboardStatus` read used by `hello-ok` handshakes.
 *
 * Kept in a zero-runtime-dependency leaf so callers such as `onboard.ts` and
 * `server-reload-handlers.ts` can invalidate the cache without pulling
 * `platform-status.ts` or `account-identity.ts` into their import graph.
 */
export function invalidateHelloOnboardingCache(): void {
  cacheState.explicitGen += 1;
  cacheState.entry = null;
}
