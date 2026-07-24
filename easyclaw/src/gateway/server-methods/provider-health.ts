import { authProfileDisplayName } from "../../agents/auth-profiles/accounts.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore, ProfileUsageStats } from "../../agents/auth-profiles/types.js";
import { resolveProfilesUnavailableReason } from "../../agents/auth-profiles/usage.js";
import { normalizeProviderIdForAuth, parseModelRef } from "../../agents/model-selection.js";
import {
  MIN_PROVIDER_PROBE_OUTPUT_TOKENS,
  probeProviderAccount,
} from "../../agents/providers/account-probe.js";
import { presentProviderIssue } from "../../agents/providers/provider-issue.js";
import { loadConfig } from "../../config/config.js";
import { redactSensitiveText } from "../../logging/redact.js";
import type { ProviderIssue } from "../../shared/provider-issue.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

export type ProviderAccountIssue = ProviderIssue & {
  profileId: string;
  provider: string;
  label: string;
  credentialType: "api_key" | "token" | "oauth";
  source: "disabled" | "cooldown" | "usage_cooldown";
  until: number;
  stateReason?: string;
  lastFailureAt?: number;
};

function accountLabel(profileId: string): string {
  const separator = profileId.indexOf(":");
  return separator >= 0 ? profileId.slice(separator + 1) : "default";
}

function isActive(until: number | undefined, now: number): until is number {
  return typeof until === "number" && Number.isFinite(until) && until > now;
}

function resolveActiveState(params: {
  store: AuthProfileStore;
  profileId: string;
  stats: ProfileUsageStats;
  now: number;
}): Pick<ProviderAccountIssue, "reason" | "source" | "until" | "stateReason"> | null {
  const { stats, now } = params;
  if (isActive(stats.disabledUntil, now)) {
    return {
      reason: stats.disabledReason ?? "unknown",
      source: "disabled",
      until: stats.disabledUntil,
      stateReason: stats.disabledReason,
    };
  }
  if (isActive(stats.usageCooldownUntil, now)) {
    return {
      reason: "rate_limit",
      source: "usage_cooldown",
      until: stats.usageCooldownUntil,
      stateReason: stats.usageCooldownReason,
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
    };
  }
  return null;
}

/** Pure projection of router-owned account state for RPC and unit tests. */
export function buildProviderHealthSnapshot(
  store: AuthProfileStore,
  now: number = Date.now(),
): { updatedAt: number; issues: ProviderAccountIssue[] } {
  const issues: ProviderAccountIssue[] = [];
  for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
    const credential = store.profiles[profileId]; // secret-scan-ok -- metadata only; no credential value is returned
    if (!credential || !stats) {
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
    });
    issues.push({
      ...presentation,
      profileId,
      provider: credential.provider,
      label: authProfileDisplayName(credential) ?? accountLabel(profileId),
      credentialType: credential.type,
      source: active.source,
      until: active.until,
      ...(active.stateReason ? { stateReason: active.stateReason } : {}),
      ...(typeof stats.lastFailureAt === "number" ? { lastFailureAt: stats.lastFailureAt } : {}),
    });
  }
  issues.sort((a, b) => {
    if (a.severity !== b.severity) {
      return a.severity === "error" ? -1 : 1;
    }
    return a.until - b.until;
  });
  return { updatedAt: now, issues };
}

function requiredString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Credential-compatible provider family used only to validate manual probes. */
function probeProviderFamily(provider: string): string {
  const normalised = normalizeProviderIdForAuth(provider);
  // Google AI Studio is exposed under both ids and uses the same credential.
  // Vertex remains separate and must never pass this check.
  return normalised === "google" || normalised === "gemini" ? "google-ai-studio" : normalised;
}

export const providerHealthHandlers: GatewayRequestHandlers = {
  "providers.health": async ({ respond }) => {
    respond(true, buildProviderHealthSnapshot(loadAuthProfileStoreForRuntime()), undefined);
  },

  "providers.probe": async ({ params, respond }) => {
    const provider = requiredString(params.provider);
    const modelRef = requiredString(params.model);
    const profileId = requiredString(params.profileId) || undefined;
    if (!provider || !modelRef) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe needs provider and model"),
      );
      return;
    }
    const parsedModel = parseModelRef(modelRef, provider);
    if (
      !parsedModel ||
      probeProviderFamily(parsedModel.provider) !== probeProviderFamily(provider)
    ) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "providers.probe model must belong to provider"),
      );
      return;
    }

    const store = loadAuthProfileStoreForRuntime();
    const credential = profileId ? store.profiles[profileId] : undefined;
    if (
      profileId &&
      (!credential || probeProviderFamily(credential.provider) !== probeProviderFamily(provider))
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "providers.probe profile does not belong to provider",
        ),
      );
      return;
    }

    try {
      const result = await probeProviderAccount({
        config: loadConfig(),
        provider: parsedModel.provider,
        model: parsedModel.model,
        profileId,
        timeoutMs: 60_000,
        maxTokens: MIN_PROVIDER_PROBE_OUTPUT_TOKENS, // secret-scan-ok -- numeric output budget
      });
      const issue =
        result.status === "ok"
          ? undefined
          : presentProviderIssue({
              provider,
              reason: result.reason ?? "unknown",
              credentialType: credential?.type,
              detail: result.error,
            });
      respond(true, { result: { ...result, ...(issue ? { issue } : {}) } }, undefined);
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
