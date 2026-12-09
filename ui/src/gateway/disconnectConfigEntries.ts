/**
 * Disconnecting a provider whose `1p.json` still carries `models.providers.<id>` (or orphan config entries) asks once
 * naming every `1p.json` entry that will be removed (`config_entries_remove_confirm`, T-1209). The same call sent
 * again with `confirmConfigEntries` matching that exact list goes ahead (`runtime/src/gateway/server-methods/onboard.ts`
 * and `providers.ts`).
 */

export const CONFIG_ENTRIES_REMOVE_CONFIRM_CODE = "config_entries_remove_confirm";

export type DisconnectConfigEntriesAsk = {
  provider: string;
  configEntries: string[];
  message: string;
};

/** Read a `config_entries_remove_confirm` refusal from `onboard.auth.remove` or `providers.delete`. */
export function configEntriesConfirmOf(
  res: { ok?: boolean; error?: unknown } | undefined,
): DisconnectConfigEntriesAsk | undefined {
  const error = res?.error as
    | { code?: string; message?: string; details?: { provider?: unknown; configEntries?: unknown } }
    | undefined;
  if (res?.ok || error?.code !== CONFIG_ENTRIES_REMOVE_CONFIRM_CODE) return undefined;
  const rawEntries = error.details?.configEntries;
  if (!Array.isArray(rawEntries)) return undefined;
  const configEntries = rawEntries
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim());
  if (configEntries.length === 0) return undefined;
  return {
    provider: typeof error.details?.provider === "string" ? error.details.provider : "",
    configEntries,
    message:
      typeof error.message === "string" && error.message.trim().length > 0
        ? error.message
        : `Disconnecting removes these 1p.json entries: ${configEntries.join(", ")}.`,
  };
}
