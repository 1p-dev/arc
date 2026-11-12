import type { GatewayClient } from "@/gateway/client";
import type { PurposeAnswer, PurposeProvider, PurposeRow, PurposeUnusableReason } from "@/gateway/modelPurposesApi";
import type { ModelChoiceGroup, ModelChoiceRow } from "./ModelChoiceList";

/**
 * Turning a `models.purposes` answer into the list's groups, and the one way
 * the admin model pages write a pick: a merge patch through `config.patch`,
 * against the config's current hash.
 */

/** The key a pick is saved and shown by: a `provider/model` ref. */
export function choiceKey(provider: string, id: string): string {
  return `${provider}/${id}`;
}

/** What each reason tells the operator. `no-key` depends on the job, so the page says what key. */
export function unusableText(reason: PurposeUnusableReason | undefined, noKeyText: string): string {
  switch (reason) {
    case "no-key":
      return noKeyText;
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

export function purposeGroups(
  answer: PurposeAnswer | undefined,
  opts: {
    noKeyText?: string;
    /** Where a provider with no key of its own for the job gets one (null: no link). */
    noKeyFix?: { to: string; label: string } | null;
    facts?: (row: PurposeRow) => string[];
  } = {},
): ModelChoiceGroup[] {
  return (answer?.providers ?? [])
    .filter((provider) => provider.rows.length > 0)
    .map((provider) => ({
      provider: provider.provider,
      ...(provider.label ? { label: provider.label } : {}),
      rows: provider.rows.map(
        (row): ModelChoiceRow => ({
          id: row.id,
          name: row.name,
          ...(row.tagline ? { tagline: row.tagline } : {}),
          ...(row.description ? { description: row.description } : {}),
          ...(row.releasedAt ? { releasedAt: row.releasedAt } : {}),
          ...(opts.facts ? { facts: opts.facts(row) } : {}),
        }),
      ),
      ...(provider.default ? { defaultId: provider.default } : {}),
      usable: provider.usable,
      ...(provider.usable
        ? {}
        : { unusableText: unusableText(provider.reason, opts.noKeyText ?? "Connected, but this needs its own key.") }),
      ...(!provider.usable && provider.reason === "no-key" && opts.noKeyFix !== undefined ? { fix: opts.noKeyFix } : {}),
      ...(provider.accountKind ? { accountKind: provider.accountKind } : {}),
    }));
}

/** The provider holding the saved choice, if any. */
export function savedProvider(answer: PurposeAnswer | undefined): PurposeProvider | undefined {
  return answer?.providers.find((provider) => provider.current !== undefined);
}

/** The card the saved choice lands on (the row the runtime uses for it), or null. */
export function selectedChoice(answer: PurposeAnswer | undefined): { provider: string; id: string } | null {
  const provider = savedProvider(answer);
  const row = provider?.current?.row;
  return provider && row ? { provider: provider.provider, id: row } : null;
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
