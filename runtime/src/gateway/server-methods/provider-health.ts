import { describeStoredProviderAccount } from "../../agents/auth-profiles/account-subject.js";
import { adapterConnectionProfileId } from "../../agents/auth-profiles/adapter-sync.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore, ProfileUsageStats } from "../../agents/auth-profiles/types.js";
import { resolveProfilesUnavailableReason } from "../../agents/auth-profiles/usage.js";
import { parseModelRef } from "../../agents/model-selection.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { accountProviderFamily, testChatAccount } from "../../agents/providers/account-test/chat.js";
import { listDiscoverableProviderSnapshots } from "../../agents/providers/discovery-cache.js";
import { resolveProviderDisplay } from "../../agents/providers/provider-display.js";
import { presentProviderIssue } from "../../agents/providers/provider-issue.js";
import { isLoopbackPortOccupied } from "../../agents/tools/host-app/process-alive.js";
import { isLoopbackRouterMount, parseLoopbackRouterPort } from "../../agents/tools/host-app/reconciler.js";
import type { AppStatus } from "../../agents/tools/host-app/types.js";
import { listHostApps } from "../../agents/tools/host-site.js";
import { isProviderStatedUsageWindowReason } from "../../canon/availability.js";
import { describeOAuthRefreshFailure } from "../../canon/oauth-refresh-codes.js";
import { listFaults, type FaultRecord } from "../../faults/injection-store.js";
import { redactSensitiveText } from "../../logging/redact.js";
import type { ProviderIssue } from "../../shared/provider-issue.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

export type ProviderAccountIssue = ProviderIssue & {
  profileId: string;
  provider: string;
  label: string;
  /**
   * The account named the way every operator notice must name it: the
   * provider's consumer label and the account's own label, "xAI (FRANK)".
   *
   * `label` alone is the ACCOUNT half, and a surface that shows only that told
   * the operator "default" could no longer log in (2026-09-15) -- true, and
   * useless, because nothing on the row said xAI. Composed runtime-side so the
   * UI cannot re-derive it differently; the canon owns the rule.
   */
  accountSubject: string;
  /**
   * Why the sign-in died, in consumer words ("its sign-in expired"), when the
   * refresh failure carried a code. A sentence fragment: callers compose it
   * after their own subject. Never a raw code and never a provider error
   * string.
   */
  refreshReason?: string;
  credentialType: "api_key" | "token" | "oauth";
  source: "disabled" | "cooldown" | "usage_cooldown" | "oauth_refresh" | "fault_injection" | "local_router";
  until?: number;
  /**
   * Whose figure `until` is.
   *
   * Two sources can hold a reset time for the same account and give different
   * answers, and until now nothing on the row said which was whose: the
   * 0.3.244 shakedown read `until 2026-09-27T06:00Z` here for openai-codex
   * while the Codex harness's own refusal said "try again at Sep 24th, 2026
   * 5:00 AM", and had no way to tell an authoritative window from a floor we
   * had invented (abnormality 17).
   *
   * `provider` means the provider itself stated this time: a maxed
   * account-wide usage window's own reset, read from the provider's usage
   * meter, with `stateReason` naming the window ("weekly-limit", "5h-limit").
   * `derived` means a floor this runtime worked out, and `source` with
   * `stateReason` names which one -- the flat hour after a burst of genuine
   * rate-limits ("rate-limit-burst"), the transient failover backoff, an
   * account disable, or an injected fault's expiry.
   *
   * Composed runtime-side from the canon's own predicate, for the same reason
   * `accountSubject` is: a client that re-derived it from `stateReason` would
   * be keeping a second copy of a rule that already has one home.
   */
  untilSource?: "provider" | "derived";
  stateReason?: string;
  lastFailureAt?: number;
};

/** An active fault as the health surface shows it: the full record minus the
 * requester (that detail stays on the ADMIN faults.list surface). */
export type ProviderHealthFault = Omit<FaultRecord, "requestedBy">;

/** Live reachability observation for one enabled loopback router provider. */
export type LocalRouterHealthCheck = {
  providerId: string;
  baseUrl: string;
  port: number;
  reachable: boolean;
  appId?: string;
  appName?: string;
  appStatus?: AppStatus;
  lastError?: string;
};

const LOCAL_ROUTER_HEALTH_PROBE_TIMEOUT_MS = 200;

function formatLocalRouterEndpoint(baseUrl: string, port: number): string {
  try {
    const parsed = new URL(baseUrl.trim());
    return `${parsed.hostname}:${port}`;
  } catch {
    return `127.0.0.1:${port}`;
  }
}

function resolveLocalRouterProfile(
  store: AuthProfileStore,
  providerId: string,
): { profileId: string; credentialType: "api_key" | "token" | "oauth"; hasProfile: boolean } {
  const connectionProfileId = adapterConnectionProfileId(store, providerId);
  if (connectionProfileId) {
    const cred = store.profiles[connectionProfileId]; // secret-scan-ok -- metadata only
    const credType = cred && cred.type !== "machine" ? cred.type : "api_key";
    return { profileId: connectionProfileId, credentialType: credType, hasProfile: true };
  }
  const providerKey = normalizeProviderIdForAuth(providerId);
  for (const [profileId, credential] of Object.entries(store.profiles ?? {})) {
    if (normalizeProviderIdForAuth(credential.provider) === providerKey && credential.type !== "machine") {
      return { profileId, credentialType: credential.type, hasProfile: true };
    }
  }
  return { profileId: `${providerId}:router`, credentialType: "api_key", hasProfile: false };
}

function buildLocalRouterIssue(store: AuthProfileStore, check: LocalRouterHealthCheck): ProviderAccountIssue {
  const providerLabel = resolveProviderDisplay(check.providerId).name;
  const endpoint = formatLocalRouterEndpoint(check.baseUrl, check.port);
  const { profileId, credentialType, hasProfile } = resolveLocalRouterProfile(store, check.providerId);
  const described = hasProfile ? describeStoredProviderAccount(store, profileId, check.providerId) : null;
  const appName = check.appName?.trim() || check.appId?.trim() || check.providerId;
  const sanitisedLastError = check.lastError?.trim()
    ? redactSensitiveText(check.lastError.trim(), { mode: "tools" }).trim()
    : undefined;

  let title: string;
  let message: string;
  let detail: string;
  let stateReason: string;

  if (check.appStatus === "stopped") {
    title = `${providerLabel} local router is stopped`;
    message = `The local router at ${endpoint} is stopped. Start it again from Hosting, or check its setup.`;
    detail = sanitisedLastError || `Local router ${appName} is stopped (port ${check.port} is not listening).`;
    stateReason = "local_router_stopped";
  } else if (check.appStatus === "failed" || check.appStatus === "crashed") {
    title = `${providerLabel} local router is down`;
    message = `The local router at ${endpoint} stopped responding (${check.appStatus}). Check its logs in Hosting, or restart it.`;
    detail =
      sanitisedLastError || `Local router ${appName} is ${check.appStatus} (port ${check.port} is not listening).`;
    stateReason = check.appStatus === "failed" ? "local_router_failed" : "local_router_crashed";
  } else {
    title = `${providerLabel} local router is unreachable`;
    message = `Could not connect to the local router at ${endpoint}. Check that it is running.`;
    detail = `Connection refused on ${endpoint}.`;
    stateReason = "local_router_unreachable";
  }

  return {
    reason: "timeout",
    severity: "error",
    title,
    message,
    action: "review_setup",
    actionLabel: "Review provider setup",
    detail,
    attention: true,
    profileId,
    provider: check.providerId,
    label: described?.account ?? described?.provider ?? providerLabel,
    accountSubject: described?.subject ?? providerLabel,
    credentialType,
    source: "local_router",
    stateReason,
  };
}

/**
 * Cheap on-read reachability check for enabled discoverable loopback router
 * providers: one bounded 200 ms loopback TCP connect per configured local
 * router, never run on a timer and zero work when no loopback router exists.
 */
export async function collectLocalRouterHealth(): Promise<LocalRouterHealthCheck[]> {
  let providers: ReturnType<typeof listDiscoverableProviderSnapshots>;
  try {
    providers = listDiscoverableProviderSnapshots();
  } catch {
    return [];
  }
  const loopbackTargets: Array<{ providerId: string; baseUrl: string; host: string; port: number }> = [];
  for (const provider of providers) {
    const port = parseLoopbackRouterPort(provider);
    if (port === null || !provider.baseUrl) {
      continue;
    }
    let host = "127.0.0.1";
    try {
      host = new URL(provider.baseUrl.trim()).hostname;
    } catch {
      // keep default loopback host
    }
    loopbackTargets.push({ providerId: provider.id, baseUrl: provider.baseUrl, host, port });
  }
  if (loopbackTargets.length === 0) {
    return [];
  }

  const probed = await Promise.all(
    loopbackTargets.map(async (target) => ({
      ...target,
      reachable: await isLoopbackPortOccupied(target.port, LOCAL_ROUTER_HEALTH_PROBE_TIMEOUT_MS, target.host),
    })),
  );
  if (probed.every((entry) => entry.reachable)) {
    return probed.map(({ providerId, baseUrl, port, reachable }) => ({ providerId, baseUrl, port, reachable }));
  }

  let hostApps: Awaited<ReturnType<typeof listHostApps>> = [];
  try {
    hostApps = await listHostApps();
  } catch {
    hostApps = [];
  }

  return probed.map((entry) => {
    if (entry.reachable) {
      return {
        providerId: entry.providerId,
        baseUrl: entry.baseUrl,
        port: entry.port,
        reachable: true,
      };
    }
    const portSet = new Set([entry.port]);
    const matchedApp =
      hostApps.find((app) => app.app.port === entry.port) ??
      hostApps.find((app) =>
        isLoopbackRouterMount({ kind: "app", permanent: app.permanent, app: app.app, appState: app.appState }, portSet),
      );
    return {
      providerId: entry.providerId,
      baseUrl: entry.baseUrl,
      port: entry.port,
      reachable: false,
      ...(matchedApp
        ? {
            appId: matchedApp.id,
            ...(matchedApp.name ? { appName: matchedApp.name } : {}),
            ...(matchedApp.appState?.status ? { appStatus: matchedApp.appState.status } : {}),
            ...(matchedApp.appState?.lastError ? { lastError: matchedApp.appState.lastError } : {}),
          }
        : {}),
    };
  });
}

function toHealthFault(record: FaultRecord): ProviderHealthFault {
  const { requestedBy: _requestedBy, ...rest } = record;
  return rest;
}

function isActive(until: number | undefined, now: number): until is number {
  return typeof until === "number" && Number.isFinite(until) && until > now;
}

function resolveActiveState(params: {
  store: AuthProfileStore;
  profileId: string;
  stats: ProfileUsageStats;
  now: number;
}):
  | (Pick<ProviderAccountIssue, "reason" | "source" | "until" | "untilSource" | "stateReason" | "lastFailureAt"> & {
      /** The provider's own code for the refusal behind a disable (`ProfileUsageStats.disabledCode`). */
      code?: string;
    })
  | null {
  const { stats, now } = params;
  const credential = params.store.profiles[params.profileId]; // secret-scan-ok -- shape only
  const refreshFailure = stats.oauthRefreshFailure;
  // A failed refresh cannot invalidate access which is still live. Once that
  // access expires, a terminal rejection or durable in-flight checkpoint
  // requires reconnect: there is no cross-process proof that an in-flight
  // owner survived, while a live owner clears the checkpoint when it commits.
  // Project this generic profile state even when the provider has no usage
  // reader of its own.
  if (
    credential?.type === "oauth" &&
    Number.isFinite(credential.expires) &&
    credential.expires <= now &&
    (refreshFailure?.kind === "terminal" || refreshFailure?.kind === "in_flight")
  ) {
    return {
      reason: "auth_permanent",
      source: "oauth_refresh",
      stateReason: refreshFailure.kind,
      lastFailureAt: refreshFailure.failedAt,
    };
  }
  if (isActive(stats.disabledUntil, now)) {
    return {
      reason: stats.disabledReason ?? "unknown",
      source: "disabled",
      until: stats.disabledUntil,
      untilSource: "derived",
      stateReason: stats.disabledReason,
      ...(stats.disabledCode ? { code: stats.disabledCode } : {}),
    };
  }
  if (isActive(stats.usageCooldownUntil, now)) {
    const startedAt =
      typeof stats.usageCooldownStartedAt === "number" && Number.isFinite(stats.usageCooldownStartedAt)
        ? stats.usageCooldownStartedAt
        : undefined;
    return {
      reason: "rate_limit",
      source: "usage_cooldown",
      until: stats.usageCooldownUntil,
      // The one place that tells a window the provider stated from a floor we
      // inferred; the canon owns the rule and both sides read it there.
      untilSource: isProviderStatedUsageWindowReason(stats.usageCooldownReason) ? "provider" : "derived",
      stateReason: stats.usageCooldownReason,
      ...(startedAt !== undefined ? { lastFailureAt: startedAt } : {}),
    };
  }
  if (isActive(stats.cooldownUntil, now)) {
    return {
      reason:
        resolveProfilesUnavailableReason({
          store: params.store,
          profileIds: [params.profileId],
          now,
        }) ?? "unknown",
      source: "cooldown",
      until: stats.cooldownUntil,
      untilSource: "derived",
    };
  }
  return null;
}

/**
 * Pure projection of router-owned account state for RPC and unit tests.
 *
 * Active injection faults (W5 drill tooling) ride the same issue pipeline so
 * every UI derivation shows attention without new plumbing: an account-level
 * fault becomes an issue with source "fault_injection", and every active fault
 * appears in the top-level `faults` array so a running drill is loud on the
 * health surface (operator ruling; the transcript stays undistinguished, the
 * health surface does not).
 */
export function buildProviderHealthSnapshot(
  store: AuthProfileStore,
  now: number = Date.now(),
  faults: FaultRecord[] = [],
  localRouters: readonly LocalRouterHealthCheck[] = [],
): { updatedAt: number; issues: ProviderAccountIssue[]; faults: ProviderHealthFault[] } {
  const issues: ProviderAccountIssue[] = [];
  for (const fault of faults) {
    if (fault.entity.kind !== "account" || fault.expiresAt <= now) {
      continue;
    }
    const profileId = fault.entity.profileId;
    const credential = store.profiles[profileId]; // secret-scan-ok -- shape only
    // A sign-in held on a computer is never reconnected here: its status and its rest show on its Accounts row.
    if (!credential || credential.type === "machine") {
      // A fault on an unknown row still shows in `faults`; there is no
      // account row to attach an issue to.
      continue;
    }
    const presentation = presentProviderIssue({
      provider: credential.provider,
      reason: fault.reasonVerdict ?? "unknown",
      credentialType: credential.type,
      activeAccountState: true,
    });
    const described = describeStoredProviderAccount(store, profileId, credential.provider);
    issues.push({
      ...presentation,
      profileId,
      provider: credential.provider,
      label: described.account ?? described.provider,
      accountSubject: described.subject,
      credentialType: credential.type,
      source: "fault_injection",
      until: fault.expiresAt,
      untilSource: "derived",
      stateReason: `injected:${fault.state}`,
    });
  }
  for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
    const credential = store.profiles[profileId]; // secret-scan-ok -- metadata only; no credential value is returned
    if (!credential || credential.type === "machine" || !stats) {
      continue;
    }
    const active = resolveActiveState({ store, profileId, stats, now });
    if (!active) {
      continue;
    }
    const presentation = presentProviderIssue({
      provider: credential.provider,
      reason: active.reason,
      credentialType: credential.type,
      activeAccountState: true,
      ...(active.code ? { code: active.code } : {}),
    });
    const described = describeStoredProviderAccount(store, profileId, credential.provider);
    const refreshCode = active.source === "oauth_refresh" ? stats.oauthRefreshFailure?.code : undefined;
    issues.push({
      ...presentation,
      profileId,
      provider: credential.provider,
      label: described.account ?? described.provider,
      accountSubject: described.subject,
      // Same posture as the transcript card: this source is reached only from a
      // terminal or in-flight refresh failure, so an absent code means the
      // provider refused it, not that nothing is known.
      ...(active.source === "oauth_refresh"
        ? { refreshReason: describeOAuthRefreshFailure(refreshCode, "refused") }
        : {}),
      credentialType: credential.type,
      source: active.source,
      ...(typeof active.until === "number" ? { until: active.until, untilSource: active.untilSource } : {}),
      ...(active.stateReason ? { stateReason: active.stateReason } : {}),
      ...(typeof active.lastFailureAt === "number"
        ? { lastFailureAt: active.lastFailureAt }
        : typeof stats.lastFailureAt === "number"
          ? { lastFailureAt: stats.lastFailureAt }
          : {}),
    });
  }
  for (const router of localRouters) {
    if (!router.reachable) {
      issues.push(buildLocalRouterIssue(store, router));
    }
  }
  issues.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === "error" ? -1 : 1;
    }
    return (a.until ?? Number.MAX_SAFE_INTEGER) - (b.until ?? Number.MAX_SAFE_INTEGER);
  });
  return {
    updatedAt: now,
    issues,
    faults: faults.filter((fault) => fault.expiresAt > now).map(toHealthFault),
  };
}

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export const providerHealthHandlers: GatewayRequestHandlers = {
  "providers.health": async ({ respond }) => {
    const localRouters = await collectLocalRouterHealth();
    respond(
      true,
      buildProviderHealthSnapshot(loadAuthProfileStoreForRuntime(), Date.now(), listFaults(), localRouters),
      undefined,
    );
  },

  "providers.probe": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may probe provider models."),
      );
      return;
    }
    const provider = requiredString(params.provider);
    const modelRef = requiredString(params.model);
    const profileId = requiredString(params.profileId) || undefined;
    if (!provider || !modelRef) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe needs provider and model"));
      return;
    }
    const parsedModel = parseModelRef(modelRef, provider);
    if (!parsedModel || accountProviderFamily(parsedModel.provider) !== accountProviderFamily(provider)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe model must belong to provider"),
      );
      return;
    }

    const store = loadAuthProfileStoreForRuntime();
    const credential = profileId ? store.profiles[profileId] : undefined;
    if (profileId && (!credential || accountProviderFamily(credential.provider) !== accountProviderFamily(provider))) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe profile does not belong to provider"),
      );
      return;
    }

    try {
      const result = await testChatAccount({
        provider,
        modelProvider: parsedModel.provider,
        model: parsedModel.model,
        profileId,
        credential,
      });
      respond(true, { result }, undefined);
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          redactSensitiveText(error instanceof Error ? error.message : String(error), {
            mode: "tools",
          }),
        ),
      );
    }
  },
};
