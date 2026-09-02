import { authProfileDisplayName } from "../../agents/auth-profiles/accounts.js";
import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import { clearProfileUsageCooldown } from "../../agents/auth-profiles/usage.js";
import { emitCooldownEvent } from "../../agents/cooldown/events.js";
import { normalizeProviderId } from "../../agents/model-selection.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Per-account cooldown control surface. A cooldown is one ACCOUNT's fact (an
 * auth profile maxed on its meter, or genuinely rate-limited too often), held
 * in the auth-profile store at `usageStats[profileId].usageCooldownUntil`. There
 * is no provider-level cooldown store: the Model Router excludes a cooled
 * account via the existing auth-profile rotation, falling back to another model
 * only when EVERY account of the provider is cooled.
 *
 * `cooldowns.list` is READ-scoped; `cooldowns.clear` is an operational lift
 * (WRITE-scoped) -- it clears one account (`profileId`) or every account of a
 * `provider`. The system re-cools on the next genuine failure if still limited.
 * Both are cheap, bounded reads of the auth store; never a usage-API call.
 * Drives the header meter's "Clear cooldown" button and the `providers` tool.
 */

type ActiveAccountCooldown = {
  profileId: string;
  provider: string;
  /** Account label (the part after the provider prefix), e.g. "work". */
  label: string;
  /** epoch ms when the cooldown ends. */
  until: number;
  reason: string;
};

function accountLabel(profileId: string): string {
  const idx = profileId.indexOf(":");
  return idx >= 0 ? profileId.slice(idx + 1) : "default";
}

export const cooldownsHandlers: GatewayRequestHandlers = {
  "cooldowns.list": async ({ respond }) => {
    const now = Date.now();
    const store = loadAuthProfileStoreForRuntime();
    const cooldowns: ActiveAccountCooldown[] = [];
    for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
      const until = stats?.usageCooldownUntil;
      if (typeof until !== "number" || !Number.isFinite(until) || until <= now) {
        continue;
      }
      cooldowns.push({
        profileId,
        provider: store.profiles[profileId]?.provider ?? profileId.split(":")[0] ?? profileId,
        label: authProfileDisplayName(store.profiles[profileId]) ?? accountLabel(profileId),
        until,
        reason: stats?.usageCooldownReason ?? "rate-limit",
      });
    }
    cooldowns.sort((a, b) => a.until - b.until);
    respond(true, { cooldowns }, undefined);
  },

  "cooldowns.clear": async ({ params, respond }) => {
    const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
    const provider = typeof params.provider === "string" ? params.provider.trim() : "";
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
      const targets = profileId
        ? [profileId]
        : Object.keys(store.usageStats ?? {}).filter(
            (id) =>
              normalizeProviderId(store.profiles[id]?.provider ?? id.split(":")[0] ?? "") ===
              normalizeProviderId(provider),
          );
      for (const id of targets) {
        await clearProfileUsageCooldown({ store, profileId: id });
        emitCooldownEvent({
          type: "cleared",
          profileId: id,
          provider: store.profiles[id]?.provider ?? id.split(":")[0] ?? id,
        });
      }
      respond(true, { ok: true, cleared: targets }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
