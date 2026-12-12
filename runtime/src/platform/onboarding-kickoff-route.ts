/**
 * Bounded route-readiness check for the first-run `onboarding.kickoff` RPC
 * (T-1212).
 *
 * Ensures the welcome turn does not enqueue while a first provider save's live
 * discovery pass or the first sign-in Player One plan check is still in flight,
 * or before `primedCatalog` has loaded the newly connected provider's models.
 * Every wait is strictly bounded so `onboarding.kickoff` never hangs.
 */
import { waitForProviderDiscoveryInFlight } from "../agents/providers/discovery-cache.js";
import { waitForPlayerOnePlanCheckInFlight } from "../agents/providers/player-one-plans.js";
import { flushRouterCaches, primeRouterCatalog, resolveRoute } from "../agents/routing/router.js";
import { applyOnboardingKickoffRouting } from "../commands/agent-onboarding-kickoff.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { ONBOARDING_KICKOFF_TYPE, ONBOARDING_SESSION_KEY } from "./onboarding-constants.js";

/**
 * Maximum time `onboarding.kickoff` will wait for an in-flight provider
 * discovery pass, Player One claim plan check, or router catalogue prime
 * before returning `{ ensured: false, reason: "waiting_for_route" }`.
 */
export const ONBOARDING_KICKOFF_ROUTE_WAIT_MS = 3_000;

export type OnboardingKickoffRouteDeps = {
  budgetMs?: number;
  now?: () => number;
  loadConfig?: () => PlayerOneConfig;
  waitForPlanCheck?: (timeoutMs: number) => Promise<boolean>;
  waitForDiscovery?: (timeoutMs: number) => Promise<boolean>;
  invalidateRouteCache?: () => void;
  primeCatalog?: (cfg?: PlayerOneConfig) => Promise<void>;
  resolveRoute?: typeof resolveRoute;
};

async function runBounded<T>(work: () => Promise<T>, budgetMs: number, fallback: T): Promise<T> {
  if (budgetMs <= 0) {
    return fallback;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Check whether the onboarding kickoff turn currently resolves to a usable
 * primary model, waiting up to `budgetMs` (default 3 s) for any in-flight
 * Player One plan check, live provider discovery pass, or router catalogue
 * prime to finish. Never throws and never exceeds `budgetMs`.
 */
export async function ensureOnboardingKickoffRouteReady(deps: OnboardingKickoffRouteDeps = {}): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const budgetMs = Math.max(0, deps.budgetMs ?? ONBOARDING_KICKOFF_ROUTE_WAIT_MS);
  const deadline = now() + budgetMs;
  const remainingMs = () => Math.max(0, deadline - now());

  const readConfig = deps.loadConfig ?? loadConfig;
  const waitForPlanCheck = deps.waitForPlanCheck ?? waitForPlayerOnePlanCheckInFlight;
  const waitForDiscovery = deps.waitForDiscovery ?? waitForProviderDiscoveryInFlight;
  const invalidateRouteCache = deps.invalidateRouteCache ?? (() => flushRouterCaches({ keepPrimedCatalog: true }));
  const primeCatalog = deps.primeCatalog ?? primeRouterCatalog;
  const resolveKickoffRoute = deps.resolveRoute ?? resolveRoute;

  const hasUsableRoute = (): boolean => {
    try {
      const cfg = readConfig();
      const context = applyOnboardingKickoffRouting(
        { agentId: "main", sessionId: ONBOARDING_SESSION_KEY, surface: "web" },
        { type: ONBOARDING_KICKOFF_TYPE },
      );
      const route = resolveKickoffRoute({ cfg, context });
      return Boolean(route.primary);
    } catch {
      return false;
    }
  };

  // 1. Wait (bounded) for any in-flight claim plan check, then any in-flight
  //    live provider discovery pass (including paid-plan discovery started by
  //    the claim check above).
  await waitForPlanCheck(remainingMs()).catch(() => false);
  await waitForDiscovery(remainingMs()).catch(() => false);

  // 2. Fast path: if a route is already primed and usable, avoid extra work.
  if (hasUsableRoute()) {
    return true;
  }

  // 3. Discovery or a plan check may have just landed without re-priming the
  //    router catalogue yet; refresh caches (keeping any prior prime live) and
  //    re-prime within the remaining budget before checking again.
  const primeBudget = remainingMs();
  if (primeBudget > 0) {
    invalidateRouteCache();
    await runBounded(
      () =>
        primeCatalog(readConfig()).then(
          () => true,
          () => false,
        ),
      primeBudget,
      false,
    );
    if (hasUsableRoute()) {
      return true;
    }
  }

  return false;
}
