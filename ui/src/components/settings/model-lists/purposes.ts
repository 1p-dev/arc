import { resolveProviderFamily } from "@/components/modelProviders";
import type { PurposeListRow, PurposeProvider, PurposeUnusableReason } from "@/gateway/modelPurposesApi";

/**
 * The words of the admin model pages' rows, and the one way they write a pick
 * that is a setting (a voice provider's model): a merge patch through
 * `config.patch`, against the config's current hash.
 */

/** The key a pick is saved and shown by: a `provider/model` ref. */
export function choiceKey(provider: string, id: string): string {
  return `${provider}/${id}`;
}

const UNUSABLE_TEXT: Readonly<Record<PurposeUnusableReason, string>> = {
  "not-connected": "Not connected.",
  "not-used-in-arc": "Not used in Arc.",
  not_used_in_arc: "Not used in Arc.",
  "switched-off": "Switched off.",
  unavailable: "Its accounts can't be used right now.",
  "needs-api-key": "Connected by a sign-in. Add an API key to it on the Accounts page.",
  "not-for-others": "Not used for other people's work.",
  "not-for-unattended": "Not used for unattended work.",
  "only-when-picked": "Its account can't serve, and its other accounts are used only when you pick them.",
  "not-in-pool": "Not in this chat's account pool.",
};

/** What each reason tells the operator. Every use runs on the provider's one connection, so the fix is on the Accounts page. */
export function unusableText(reason: PurposeUnusableReason | undefined): string {
  if (reason && Object.hasOwn(UNUSABLE_TEXT, reason)) {
    return UNUSABLE_TEXT[reason];
  }
  return "Not connected.";
}

/** The provider's name beside a row of a kind's list: the catalogue's label for it. */
export function listRowProviderTitle(row: PurposeListRow): string {
  return row.label ?? resolveProviderFamily(row.provider).label;
}

/** The provider's name for a setting: its setting id when it has one. */
export function settingProviderId(provider: Pick<PurposeProvider, "provider" | "settingId">): string {
  return provider.settingId ?? provider.provider;
}

/** The one write of a config patch, which lives with the gateway's other calls. */
export { patchConfig } from "@/gateway/configPatch";

/** A save failure as the operator reads it. */
export function saveErrorText(what: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return /rate limit/i.test(message)
    ? `Too many changes too quickly. ${message.replace(/^.*?rate limit/i, "Rate limit")}`
    : `Couldn't save ${what}: ${message}`;
}
