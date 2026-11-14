import type { GatewayClient } from "@/gateway/client";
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

/** What each reason tells the operator. Every use runs on the provider's one connection, so the fix is on the Providers page. */
export function unusableText(reason: PurposeUnusableReason | undefined): string {
  switch (reason) {
    case "switched-off":
      return "Switched off.";
    case "unavailable":
      return "Its accounts can't be used right now.";
    case "needs-api-key":
      return "Connected by a sign-in. Add an API key to it on the Providers page.";
    default:
      return "Not connected.";
  }
}

/** The provider's name beside a row of a kind's list: the catalogue's label for it. */
export function listRowProviderTitle(row: PurposeListRow): string {
  return row.label ?? resolveProviderFamily(row.provider).label;
}

/** The provider's name for a setting: its setting id when it has one. */
export function settingProviderId(provider: Pick<PurposeProvider, "provider" | "settingId">): string {
  return provider.settingId ?? provider.provider;
}

type GatewayResponse = { ok: boolean; payload?: unknown; error?: { message?: string } };

/**
 * Apply `patch` (a JSON merge patch: `null` deletes) to the runtime config,
 * against the config's current hash so a concurrent edit is refused rather
 * than overwritten. Throws with the runtime's message when it refuses.
 */
export async function patchConfig(gateway: GatewayClient, patch: Record<string, unknown>): Promise<void> {
  const current = (await gateway.request("config.get", {})) as GatewayResponse;
  if (!current.ok) throw new Error(current.error?.message ?? "Couldn't read the config");
  const hash = (current.payload as { hash?: string } | undefined)?.hash;
  const params: Record<string, unknown> = {
    raw: JSON.stringify(patch),
    // [g1-patch] config.patch requires acknowledged_skills_loaded: the operator
    // is making this change on the page, so the UI acknowledges for them.
    acknowledged_skills_loaded: true,
    ...(hash ? { baseHash: hash } : {}),
  };
  const result = (await gateway.request("config.patch", params)) as GatewayResponse;
  if (!result.ok) throw new Error(result.error?.message ?? "The change was not saved");
}

/** A save failure as the operator reads it. */
export function saveErrorText(what: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return /rate limit/i.test(message)
    ? `Too many changes too quickly. ${message.replace(/^.*?rate limit/i, "Rate limit")}`
    : `Couldn't save ${what}: ${message}`;
}
