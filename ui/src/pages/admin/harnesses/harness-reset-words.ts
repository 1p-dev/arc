import { FALLBACK_QUOTA_HOLD_PERCENT, type HarnessPoolView } from "@/gateway/harnessPool";
import type { HarnessSettingsResetAnswer } from "@/gateway/harnessSettingsReset";

/** The words for the reset of a harness's damaged settings: what it loses, what it did, and why it was refused. */

function reportingLoss(settings: HarnessPoolView["settings"]): string[] {
  const lost = [...(settings?.reporting ? ["reporting"] : []), ...(settings?.connectors ? ["connectors"] : [])];
  if (lost.length === 0) return [];
  const words = lost.join(" and ");
  const back = words === "reporting" ? "goes" : "go";
  return [`${words.charAt(0).toUpperCase()}${words.slice(1)}, which ${back} back to off`];
}

/**
 * What a reset loses when nothing stored can be read. Which harness has reporting or connectors comes from its
 * definition in the runtime, not from the damaged settings, so it can be trusted here.
 */
export function settingsLostByReset(name: string, view: HarnessPoolView, usesPool: boolean): string[] {
  if (usesPool) {
    return [
      `${name}'s own account list and its order`,
      "Your approvals in that list for accounts that can add to a bill",
      "Its routing profile, which goes back to the built-in one",
      ...reportingLoss(view.settings),
    ];
  }
  const hold = view.quotaHold?.defaultPercent ?? FALLBACK_QUOTA_HOLD_PERCENT;
  return [
    "Its own list of sign-ins and their order",
    ...reportingLoss(view.settings),
    `The quota hold, which goes back to ${hold}%, even if you had changed it or turned it off. New coders wait when that much of the quota is left`,
  ];
}

/** Says what the runtime kept, which can be more than the person was shown. */
export function resetDoneMessage(name: string, kept: HarnessSettingsResetAnswer["kept"], poolName?: string): string {
  const rest =
    kept === "rest"
      ? "Its other settings were kept, except any that couldn't be read."
      : "Its other settings are back on their defaults.";
  return poolName ? `${name} now uses ${poolName}. ${rest}` : `${name}'s settings were reset. ${rest}`;
}

/**
 * Why a reset was refused. `not_damaged` can follow a reset that worked and whose answer was lost, so it doesn't say
 * that nothing changed.
 */
export function resetRefusalMessage(
  code: string | undefined,
  { name, poolName, message }: { name: string; poolName?: string; message: string },
): string {
  switch (code) {
    case "owner_only":
      return `Nothing was changed: only the operator can reset ${name}'s settings.`;
    case "invalid_harness":
      return `Nothing was changed: Arc has no settings to reset for ${name}.`;
    case "pool_required":
      return `Nothing was changed: choose a pool for ${name} first.`;
    case "pool_not_used":
      return `Nothing was changed: ${name} doesn't use an account pool.`;
    case "pool_not_found":
      return `Nothing was changed: ${poolName ?? "that pool"} no longer exists, so choose another one.`;
    case "not_damaged":
      return `${name}'s saved settings are no longer damaged, so this reset did nothing. They may have been reset already${poolName ? ": check which pool it uses" : ""}.`;
    case "settings_unavailable":
      return `Nothing was changed: ${name}'s settings can't be read or saved right now, so try again in a moment.`;
    case "copy_failed":
      return "Arc couldn't keep a copy of the damaged settings, so nothing was reset. Try again.";
    case "would_lose_more":
      return `Nothing was changed: none of ${name}'s settings can be read any more, so a reset would now lose them all.`;
    case "reset_keeps_required":
      return `Nothing was changed: Arc couldn't tell what you had agreed to lose, so reload the page and try again.`;
    default:
      return `Couldn't reset ${name}'s settings: ${message}`;
  }
}

/** No answer came back, so the reset may have been made. */
export function resetUnansweredMessage(name: string): string {
  return `Arc didn't answer, so check whether ${name}'s settings were reset before you try again.`;
}
