import { backfillAccountProfiles } from "../../../agents/auth-profiles/account-identity.js";
import { checkOnboardStatus, type OnboardStatus } from "../../../agents/auth-profiles/onboard-status.js";
import { getAuthProfileStoreGeneration } from "../../../agents/auth-profiles/store.js";
import { getCatalogChangeGeneration } from "../../../agents/providers/events.js";
import { resolvePlayerOneStateDir } from "../../../canon/paths.js";
import { getConfigSourcesGeneration } from "../../../config/config-source-key.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { roleScopesAllow } from "../../../shared/operator-scope-compat.js";
import { WRITE_SCOPE } from "../../method-scopes.js";
import type { Snapshot } from "../../protocol/index.js";
import { isOnboardingCompletedAsync } from "../../server-methods/platform-status.js";

export type HelloOnboardingSnapshot = NonNullable<Snapshot["onboarding"]>;

export interface HelloOnboardingLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

export interface HelloOnboardingDeps {
  hasCredentials?: () => boolean | Promise<boolean>;
  isOnboarded?: () => boolean | Promise<boolean>;
  readOnboardStatus?: (stateDir: string) => OnboardStatus;
  stateDir?: () => string;
}

export interface HelloAccountBackfillDeps {
  stateDir?: () => string;
  readOnboardStatus?: (stateDir: string) => OnboardStatus;
  backfill?: (stateDir: string, status: OnboardStatus, log: HelloOnboardingLogger) => Promise<void>;
  schedule?: (fn: () => void) => void;
}

type CachedOnboardStatus = {
  stateDir: string;
  authGen: number;
  catalogGen: number;
  configGen: number;
  explicitGen: number;
  status: OnboardStatus;
};

type HelloOnboardingCacheState = {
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

/**
 * Clear the cached `OnboardStatus` read used by `hello-ok` handshakes.
 *
 * Called on provider-auth broadcasts and config hot-reloads in addition to the
 * process-wide auth-profile, catalog, and config-source generation counters.
 */
export function invalidateHelloOnboardingCache(): void {
  cacheState.explicitGen += 1;
  cacheState.entry = null;
}

function readCachedOnboardStatus(
  stateDir: string,
  readStatus: (dir: string) => OnboardStatus = checkOnboardStatus,
): OnboardStatus {
  const authGen = getAuthProfileStoreGeneration();
  const catalogGen = getCatalogChangeGeneration();
  const configGen = getConfigSourcesGeneration();
  const explicitGen = cacheState.explicitGen;
  const cached = cacheState.entry;
  if (
    cached &&
    cached.stateDir === stateDir &&
    cached.authGen === authGen &&
    cached.catalogGen === catalogGen &&
    cached.configGen === configGen &&
    cached.explicitGen === explicitGen
  ) {
    return cached.status;
  }
  const status = readStatus(stateDir);
  cacheState.entry = {
    stateDir,
    authGen,
    catalogGen,
    configGen,
    explicitGen,
    status,
  };
  return status;
}

/**
 * Resolve the onboarding readiness flags carried on `hello-ok.snapshot.onboarding`.
 *
 * Scoped strictly to operator connections that already hold the same WRITE scope
 * required by `onboard.status` and `onboarding.status`: nodes, sandboxed Arc app
 * sockets, local-runtime capability sockets, and read-only operators receive no
 * onboarding block. Any projection failure omits the field rather than failing
 * the WebSocket handshake so the UI falls back to the RPCs.
 *
 * `hasCredentials` is served from an in-memory cache invalidated on every auth
 * profile, provider catalog, or config mutation (zero directory scans and zero
 * repeated sync disk reads on steady-state handshakes). `onboarded` uses the
 * async reader (sticky in memory once complete).
 */
export async function resolveHelloOnboardingSnapshot(
  params: {
    role: string;
    scopes: readonly string[];
    isAppSession: boolean;
    isLocalRuntimeCapability: boolean;
  },
  deps: HelloOnboardingDeps = {},
): Promise<HelloOnboardingSnapshot | undefined> {
  if (params.isLocalRuntimeCapability || params.isAppSession || params.role !== "operator") {
    return undefined;
  }
  if (!roleScopesAllow({ role: params.role, requestedScopes: [WRITE_SCOPE], allowedScopes: params.scopes })) {
    return undefined;
  }
  try {
    const readHasCredentials =
      deps.hasCredentials ??
      (() =>
        readCachedOnboardStatus(
          (deps.stateDir ?? resolvePlayerOneStateDir)(),
          deps.readOnboardStatus ?? checkOnboardStatus,
        ).hasCredentials); // secret-scan-ok: boolean readiness reader
    const readIsOnboarded = deps.isOnboarded ?? isOnboardingCompletedAsync;
    const hasCredentials = Boolean(await readHasCredentials()); // secret-scan-ok: boolean readiness flag
    const onboarded = Boolean(await readIsOnboarded());
    return {
      hasCredentials, // secret-scan-ok: boolean readiness flag
      onboarded,
    };
  } catch {
    return undefined;
  }
}

/**
 * Restore the connect-time `backfillAccountProfiles` pass that `onboard.status`
 * used to trigger on every page load, running off the handshake critical path
 * after `hello-ok` has been sent. Single-flight guarded so concurrent connects
 * coalesce, and reuses the cached `OnboardStatus` with no extra disk scan.
 */
export function scheduleHelloAccountProfileBackfill(
  log: HelloOnboardingLogger,
  deps: HelloAccountBackfillDeps = {},
): void {
  if (cacheState.backfillInFlight) {
    return;
  }
  cacheState.backfillInFlight = true;
  const schedule = deps.schedule ?? ((fn: () => void) => setImmediate(fn));
  schedule(() => {
    void (async () => {
      try {
        const stateDir = (deps.stateDir ?? resolvePlayerOneStateDir)();
        const status = readCachedOnboardStatus(stateDir, deps.readOnboardStatus ?? checkOnboardStatus);
        const runBackfill = deps.backfill ?? backfillAccountProfiles;
        await runBackfill(stateDir, status, log);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn(`post-connect account profile backfill failed: ${message}`);
      } finally {
        cacheState.backfillInFlight = false;
      }
    })();
  });
}
