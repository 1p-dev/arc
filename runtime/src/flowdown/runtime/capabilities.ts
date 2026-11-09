// Centralised feature-flag computation for runtime.
//
// Some features need deployment-time configuration that the image can't
// supply (a public URL the operator's reverse proxy maps to this runtime,
// for example). Rather than scatter env-var checks across modules and
// throw at use-time, every consumer reads through this module:
//
//   - Plugin boot logs one warning per unavailable feature with reason.
//   - `flow.runtime.capabilities` gateway method returns the same shape
//     so UI + LLM compiler + agent tool definitions can query.
//   - Domain modules (webhook.ts etc) call `getRuntimeCapabilities()` to
//     decide whether to hand back a structured "feature_unavailable"
//     result.
//
// Adding a new gated feature: extend the FeatureCapabilities type, add
// the computation in `getRuntimeCapabilities`, and the rest of the
// pipeline (boot warning, runtime method, UI consumer) picks it up
// without further code changes.

import { loadConfig } from "../../config/io.js";
import { readConfiguredPublicUrl } from "../../gateway/public-url.js";

export type FeatureStatus = {
  available: boolean;
  reason?: string;
};

export type FeatureCapabilities = {
  webhooks: FeatureStatus;
};

/**
 * Compute the current feature-availability snapshot.
 *
 * Pure of the env at call time — no caching. Cheap (a few string reads).
 * Callers that want a "did this change?" signal can compare snapshots.
 */
export function getRuntimeCapabilities(): FeatureCapabilities {
  return {
    webhooks: computeWebhooksCapability(),
  };
}

/**
 * Public base URL (no trailing slash) for inbound HTTP: `PLAYER_ONE_PUBLIC_URL`,
 * else `gateway.publicUrl` from the config. Returns null if neither is set.
 * Domain modules that mint URLs read this and fail gracefully if absent.
 */
export function getPublicBaseUrl(): string | null {
  const raw = process.env.PLAYER_ONE_PUBLIC_URL?.trim();
  if (!raw) {
    return readConfiguredPublicUrl() ?? null;
  }
  return raw.replace(/\/+$/, "");
}

function computeWebhooksCapability(): FeatureStatus {
  const publicUrl = getPublicBaseUrl();
  if (!publicUrl) {
    return {
      available: false,
      reason:
        "PLAYER_ONE_PUBLIC_URL is not configured on this gateway. " +
        "Set it (or gateway.publicUrl in the config) to the gateway's externally-reachable base URL " +
        "(e.g. https://your.host) so webhook URLs can be minted. " +
        "See dev-skills/operations/SKILL.md → Public URL configuration.",
    };
  }
  // A public URL alone is not enough: with `hooks.enabled` off the runtime serves
  // no inbound webhook at all, so reporting "available" here left the Webhooks page
  // showing a live-ingress banner over endpoints that could never answer (ticket
  // 2408). The gate is checked properly runtime-side on every create and request;
  // this is the advisory copy, so a config read that fails stays out of the way
  // rather than claiming the feature is off.
  if (!areInboundHooksEnabled()) {
    return {
      available: false,
      reason:
        "Inbound webhooks are switched off on this gateway (hooks.enabled is false), " +
        "so no webhook URL will accept a request until they are turned on. " +
        "Ask your agent to switch inbound webhooks on -- it can do that itself, " +
        "and it will set up the shared token at the same time.",
    };
  }
  return { available: true };
}

/** `hooks.enabled` from live config; true when it cannot be read (advisory only). */
function areInboundHooksEnabled(): boolean {
  try {
    return loadConfig().hooks?.enabled === true;
  } catch {
    return true;
  }
}

/**
 * Iterate every feature so callers (boot warning, capability listings)
 * don't need to know the keys statically.
 */
export function listFeatureStatuses(
  caps: FeatureCapabilities = getRuntimeCapabilities(),
): Array<{ name: keyof FeatureCapabilities; status: FeatureStatus }> {
  return (Object.keys(caps) as Array<keyof FeatureCapabilities>).map((name) => ({
    name,
    status: caps[name],
  }));
}
