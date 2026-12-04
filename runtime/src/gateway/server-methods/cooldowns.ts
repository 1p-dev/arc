import { authProfileDisplayName } from "../../agents/auth-profiles/accounts.js";
import { isManagedInfrastructureCredential } from "../../agents/auth-profiles/credential-state.js";
import { pruneModelCooldowns } from "../../agents/auth-profiles/model-cooldowns.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import type { ProfileUsageStats } from "../../agents/auth-profiles/types.js";
import { clearAuthProfileCooldown } from "../../agents/auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { emitCooldownEvent } from "../../agents/cooldown/events.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import {
  getVirtualAccountAdapter,
  type AdapterConnectionContext,
} from "../../agents/providers/virtual-account-adapter.js";
import { resolveVirtualAccountUsageAuthForProfile } from "../../infra/provider-usage.auth.js";
import { invalidateProviderUsageSummaryCache, loadProviderUsageSummary } from "../../infra/provider-usage.load.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { guardRouterManagementFetch } from "../router-panel/management-hold.js";
import { isAuthoritativeRouterOperator } from "../router-panel/rpc.js";
import { consumeSharedRouterClearApproval } from "./shared-router-clear-approval.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Per-account cooldown control surface. A cooldown is one ACCOUNT's fact (an
 * auth profile maxed on its meter, rate-limited, transiently disabled, or
 * per-model cooled). There is no provider-level cooldown store: the Model
 * Router excludes a cooled account via auth-profile rotation, falling back to
 * another model only when EVERY account of the provider is cooled.
 *
 * `cooldowns.list` is READ-scoped; `cooldowns.clear` is an operational lift
 * (WRITE-scoped) -- it clears EVERY Arc pause layer on one account (`profileId`)
 * or every account of a `provider` (`usageCooldownUntil`, `cooldownUntil`,
 * `disabledUntil`, `modelCooldowns`, and in-memory `model-account-refusal`),
 * invalidates its cached `ProviderUsageSnapshot`, and invokes optional
 * `adapter.clearCooldown(conn, account)` for `via` virtual accounts (reporting
 * any remaining router-side holds in `routerHolds`).
 * Drives the header meter's "Clear cooldown" button and the `providers` tool.
 */

export type ActiveAccountCooldown = {
  profileId: string;
  provider: string;
  /** Account label (the part after the provider prefix), e.g. "work". */
  label: string;
  /** epoch ms when the cooldown ends. */
  until: number;
  reason: string;
  /** Whether the whole account is cooled down or only specific model(s) on it. */
  scope: "account" | "model";
  /** Present when `scope === "model"`: the model IDs currently cooled on this account. */
  models?: string[];
};

export type CooldownClearRouterHold = {
  profileId: string;
  routerStillHolding: boolean;
  retryAt?: number;
  note?: string;
  requiresConfirm?: boolean;
  upstreamNotChecked?: boolean;
};

const EXPLICIT_CLEAR_USAGE_REFRESH_TIMEOUT_MS = 3500;

function accountLabel(profileId: string): string {
  const idx = profileId.indexOf(":");
  return idx >= 0 ? profileId.slice(idx + 1) : "default";
}

function resolveActiveCooldownForList(
  stats: ProfileUsageStats | undefined,
  now: number,
): { until: number; reason: string; scope: "account" | "model"; models?: string[] } | undefined {
  if (!stats) {
    return undefined;
  }
  const usageUntil = stats.usageCooldownUntil;
  if (typeof usageUntil === "number" && Number.isFinite(usageUntil) && usageUntil > now) {
    return {
      until: usageUntil,
      reason: stats.usageCooldownReason ?? "rate-limit",
      scope: "account",
    };
  }
  const transientUntil = stats.cooldownUntil;
  if (typeof transientUntil === "number" && Number.isFinite(transientUntil) && transientUntil > now) {
    return {
      until: transientUntil,
      reason: "rate-limit",
      scope: "account",
    };
  }
  const disabledUntil = stats.disabledUntil;
  if (typeof disabledUntil === "number" && Number.isFinite(disabledUntil) && disabledUntil > now) {
    return {
      until: disabledUntil,
      reason: stats.disabledReason ?? "disabled",
      scope: "account",
    };
  }
  const activeModels = pruneModelCooldowns(stats.modelCooldowns, now);
  if (activeModels) {
    const models = Object.keys(activeModels).toSorted();
    let soonest: { until: number; reason: string } | undefined;
    for (const entry of Object.values(activeModels)) {
      if (!soonest || entry.until < soonest.until) {
        soonest = { until: entry.until, reason: entry.reason };
      }
    }
    if (soonest && models.length > 0) {
      return {
        until: soonest.until,
        reason: soonest.reason,
        scope: "model",
        models,
      };
    }
  }
  return undefined;
}

export const cooldownsHandlers: GatewayRequestHandlers = {
  "cooldowns.list": async ({ respond }) => {
    const now = Date.now();
    const store = loadAuthProfileStoreForRuntime();
    const cooldowns: ActiveAccountCooldown[] = [];
    for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
      const active = resolveActiveCooldownForList(stats, now);
      if (!active) {
        continue;
      }
      cooldowns.push({
        profileId,
        provider: store.profiles[profileId]?.provider ?? profileId.split(":")[0] ?? profileId,
        label: authProfileDisplayName(store.profiles[profileId]) ?? accountLabel(profileId),
        until: active.until,
        reason: active.reason,
        scope: active.scope,
        ...(active.models ? { models: active.models } : {}),
      });
    }
    cooldowns.sort((a, b) => a.until - b.until);
    respond(true, { cooldowns }, undefined);
  },

  "cooldowns.clear": async ({ params, client, respond }) => {
    const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
    const provider = typeof params.provider === "string" ? params.provider.trim() : "";
    const trustedOperator = isAuthoritativeRouterOperator(client);
    const operatorConfirmedSharedRouter = trustedOperator && params.confirmSharedRouter === true;
    const approvalToken =
      typeof params.sharedRouterApprovalToken === "string" ? params.sharedRouterApprovalToken.trim() : "";
    // Redeem a server-issued one-shot approval token at most once per call; untrusted callers
    // (including agent tools over loopback) can NEVER authorise a remote/shared router clear
    // via a raw `confirmSharedRouter: true` boolean.
    const approvedSharedRouterProfiles = approvalToken ? consumeSharedRouterClearApproval(approvalToken) : null;
    if (!profileId && !provider) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "cooldowns.clear needs a profileId or provider"),
      );
      return;
    }
    try {
      const store = loadAuthProfileStoreForRuntime();
      const normalizedTargetProvider = provider ? normalizeProviderId(provider) : "";
      const targets = profileId
        ? [profileId]
        : Array.from(
            new Set([
              ...Object.keys(store.usageStats ?? {}),
              ...Object.entries(store.profiles ?? {})
                .filter(([, cred]) => cred && !isManagedInfrastructureCredential(cred) && cred.type !== "machine")
                .map(([id]) => id),
            ]),
          ).filter(
            (id) =>
              normalizeProviderId(store.profiles[id]?.provider ?? id.split(":")[0] ?? "") === normalizedTargetProvider,
          );

      const routerHolds: CooldownClearRouterHold[] = [];
      const refreshProviders = new Set<string>();
      for (const id of targets) {
        await clearAuthProfileCooldown({ store, profileId: id });
        invalidateProviderUsageSummaryCache({ profileId: id });
        const targetProvider = normalizeProviderId(store.profiles[id]?.provider ?? id.split(":")[0] ?? "");
        if (targetProvider) {
          refreshProviders.add(targetProvider);
        }
        emitCooldownEvent({
          type: "cleared",
          profileId: id,
          provider: store.profiles[id]?.provider ?? id.split(":")[0] ?? id,
        });

        const cred = store.profiles[id];
        if (!isVirtualAccountCredential(cred)) {
          continue;
        }
        const adapter = getVirtualAccountAdapter(cred.via.adapter);
        if (!adapter?.clearCooldown) {
          routerHolds.push({
            profileId: id,
            routerStillHolding: false,
            upstreamNotChecked: true,
            note: `Arc cleared its own cooldowns, but ${cred.via.label || cred.via.adapter} has no router cooldown-clear hook, so upstream router state was not checked.`,
          });
          continue;
        }
        const tokenApproved = Boolean(approvedSharedRouterProfiles?.has(id));
        // Upstream router cooldown resets mutate router state (disable/re-enable) on BOTH local
        // (127.0.0.1) and remote/shared routers: require either a trusted operator caller or a
        // redeemed one-shot operator approval token BEFORE invoking `adapter.clearCooldown`.
        if (!trustedOperator && !tokenApproved) {
          routerHolds.push({
            profileId: id,
            routerStillHolding: true,
            requiresConfirm: true,
            note: `Arc cleared its own cooldowns, but clearing cooldown on ${cred.via.label || cred.via.adapter} requires operator approval (briefly disables and re-enables the account on the router).`,
          });
          continue;
        }
        try {
          const auth = await resolveVirtualAccountUsageAuthForProfile({ store, profileId: id });
          const virtual = auth?.virtualAccount;
          if (!virtual || !auth?.token) {
            routerHolds.push({
              profileId: id,
              routerStillHolding: true,
              note:
                auth?.resolutionIssue?.message ??
                "Router management key is not linked; Arc cleared its own cooldowns, but the router's state could not be checked.",
            });
            continue;
          }
          const guarded = guardRouterManagementFetch({
            provider: virtual.connectionProviderId,
            managementKey: auth.token,
            fetchFn: fetch,
          });
          const conn: AdapterConnectionContext = {
            providerId: virtual.connectionProviderId,
            connectionProfileId: virtual.via.connectionProfileId,
            baseUrl: virtual.baseUrl,
            managementToken: auth.token, // secret-scan-ok: parent router management key
            managementRoot: virtual.routerRoot,
            upstreamProvider: virtual.upstreamProvider,
            accountKind: virtual.accountKind,
            ...(virtual.planHint ? { planHint: virtual.planHint } : {}),
            fetchFn: fetch,
            managementFetch: guarded.fetchFn,
            managementHeldUntil: guarded.heldUntil,
          };
          const allowSharedRouterClear = operatorConfirmedSharedRouter || tokenApproved;
          const clearedRouter = await adapter.clearCooldown(
            conn,
            cred.via,
            allowSharedRouterClear ? { confirmSharedRouter: true } : undefined,
          );
          if (clearedRouter.routerStillHolding) {
            routerHolds.push({
              profileId: id,
              routerStillHolding: true,
              ...(clearedRouter.retryAt !== undefined ? { retryAt: clearedRouter.retryAt } : {}),
              ...(clearedRouter.note ? { note: clearedRouter.note } : {}),
              ...(clearedRouter.requiresConfirm ? { requiresConfirm: true } : {}),
            });
          }
        } catch (routerErr) {
          routerHolds.push({
            profileId: id,
            routerStillHolding: true,
            note: routerErr instanceof Error ? routerErr.message : String(routerErr),
          });
        }
      }
      if (refreshProviders.size > 0) {
        // Explicit clear forces a fresh usage read so callers and header meters see live post-clear
        // state rather than a stale invalidated snapshot until the next background poll.
        await loadProviderUsageSummary({
          providers: [...refreshProviders],
          force: true,
          timeoutMs: EXPLICIT_CLEAR_USAGE_REFRESH_TIMEOUT_MS,
        }).catch(() => {});
      }
      respond(
        true,
        {
          ok: true,
          cleared: targets,
          ...(routerHolds.length > 0 ? { routerHolds } : {}),
        },
        undefined,
      );
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
