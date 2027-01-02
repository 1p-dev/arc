import { backfillAccountProfiles } from "../../../agents/auth-profiles/account-identity.js";
import { checkOnboardStatus, type OnboardStatus } from "../../../agents/auth-profiles/onboard-status.js";
import { getAuthProfileStoreGeneration } from "../../../agents/auth-profiles/store.js";
import { getCatalogChangeGeneration } from "../../../agents/providers/events.js";
import { listImportsByStatus } from "../../../backup/registry.js";
import { unreleasedHold } from "../../../backup/restore-state.js";
import { resolvePlayerOneStateDir } from "../../../canon/paths.js";
import { getConfigSourcesGeneration } from "../../../config/config-source-key.js";
import { roleScopesAllow } from "../../../shared/operator-scope-compat.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "../../method-scopes.js";
import { peekProcessPlayerOneAuthService } from "../../player-one-auth-process.js";
import type { Snapshot } from "../../protocol/index.js";
import { isOnboardingCompletedAsync } from "../../server-methods/platform-status.js";
import { getHelloOnboardingCacheState, invalidateHelloOnboardingCache } from "./hello-onboarding-cache.js";

export { invalidateHelloOnboardingCache };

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
  isAdminDevice?: (deviceId: string) => boolean;
  findPendingRestoreImportId?: () => string | undefined;
}

export interface PreAccountRestoreCallerParams {
  role: string;
  scopes: readonly string[];
  deviceId?: string;
  isAppSession?: boolean;
  isLocalRuntimeCapability?: boolean;
  isPlatformToken?: boolean;
  isPlatformCaller?: boolean;
  isLocalHostOperator?: boolean;
  isApiKeyCaller?: boolean;
}

function isSignedInAdministratorDevice(deviceId: string): boolean {
  const service = peekProcessPlayerOneAuthService();
  const user = service?.getUserByDeviceId(deviceId);
  return Boolean(user && (user.role === "admin" || user.isSeedUser));
}

/**
 * True only when the requesting browser connection belongs to a signed-in
 * owner/administrator holding `operator.admin` (never an app, capability,
 * platform-caller, CLI, read-only, or non-admin user connection). Matches the
 * server-side administrator rule enforced by `verifyReauthProof`.
 */
export function isSignedInAdminRestoreCaller(
  params: PreAccountRestoreCallerParams,
  deps?: Pick<HelloOnboardingDeps, "isAdminDevice">,
): boolean {
  if (
    params.role !== "operator" ||
    params.isAppSession ||
    params.isLocalRuntimeCapability ||
    params.isPlatformToken ||
    params.isPlatformCaller ||
    params.isLocalHostOperator ||
    params.isApiKeyCaller
  ) {
    return false;
  }
  if (!roleScopesAllow({ role: params.role, requestedScopes: [ADMIN_SCOPE], allowedScopes: params.scopes })) {
    return false;
  }
  const deviceId = params.deviceId?.trim();
  if (!deviceId) {
    return false;
  }
  return (deps?.isAdminDevice ?? isSignedInAdministratorDevice)(deviceId);
}

/**
 * The newest full restore still waiting on its restart or on Go live (an
 * unreleased hold with at least one held item), or undefined. Only consulted
 * when an administrator connects before any AI account exists so a restore
 * that brought no account is never covered by the first screen after restart.
 */
export function findPendingPreAccountRestoreImportId(): string | undefined {
  try {
    const records = listImportsByStatus(["awaiting_restart", "applied", "needs_attention"]);
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const rec = records[i];
      if (rec.status === "awaiting_restart") {
        return rec.id;
      }
      const hold = unreleasedHold(rec);
      if (hold && hold.items.length > 0) {
        return rec.id;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolvePreAccountRestoreFields(
  params: PreAccountRestoreCallerParams & { hasCredentials: boolean; providers?: OnboardStatus["providers"] },
  deps?: Pick<HelloOnboardingDeps, "isAdminDevice" | "findPendingRestoreImportId">,
): { canRestoreBeforeAccount?: true; pendingRestoreImportId?: string } {
  if (params.hasCredentials || !isSignedInAdminRestoreCaller(params, deps)) {
    return {};
  }
  const pendingRestoreImportId = (deps?.findPendingRestoreImportId ?? findPendingPreAccountRestoreImportId)();
  const routerKeyOnly = Boolean(params.providers?.some((row) => row.source === "profile" && row.routerKeyLinked));
  if (routerKeyOnly && !pendingRestoreImportId) {
    return {};
  }
  return {
    canRestoreBeforeAccount: true,
    ...(pendingRestoreImportId ? { pendingRestoreImportId } : {}),
  };
}

export interface HelloAccountBackfillDeps {
  stateDir?: () => string;
  readOnboardStatus?: (stateDir: string) => OnboardStatus;
  backfill?: (stateDir: string, status: OnboardStatus, log: HelloOnboardingLogger) => Promise<void>;
  schedule?: (fn: () => void) => void;
}

const cacheState = getHelloOnboardingCacheState();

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
  params: PreAccountRestoreCallerParams,
  deps: HelloOnboardingDeps = {},
): Promise<HelloOnboardingSnapshot | undefined> {
  if (params.isLocalRuntimeCapability || params.isAppSession || params.role !== "operator") {
    return undefined;
  }
  if (!roleScopesAllow({ role: params.role, requestedScopes: [WRITE_SCOPE], allowedScopes: params.scopes })) {
    return undefined;
  }
  try {
    const status = deps.hasCredentials
      ? undefined
      : readCachedOnboardStatus(
          (deps.stateDir ?? resolvePlayerOneStateDir)(),
          deps.readOnboardStatus ?? checkOnboardStatus,
        );
    const readIsOnboarded = deps.isOnboarded ?? isOnboardingCompletedAsync;
    const hasCredentials = Boolean(deps.hasCredentials ? await deps.hasCredentials() : status?.hasCredentials); // secret-scan-ok: boolean readiness flag
    const onboarded = Boolean(await readIsOnboarded());
    const providers = status?.providers;
    const restoreFields = resolvePreAccountRestoreFields({ ...params, hasCredentials, providers }, deps);
    return {
      hasCredentials, // secret-scan-ok: boolean readiness flag
      onboarded,
      ...restoreFields,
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
