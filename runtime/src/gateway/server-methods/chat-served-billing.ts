import { billingPhraseOfAccount, storedAccountProvider } from "../../agents/model-billing.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import type { SessionEntry } from "../../config/sessions/types.js";

/** How the account a chat runs on bills, for one provider: no profile id and no email reach the page. */
export type ChatAccountBilling = { provider: string; billing: BillingPhrase };

type ChatAccountRow = Pick<SessionEntry, "sessionId" | "authProfileOverride" | "lastTurn" | "modelProvider" | "model">;

/**
 * How the chat's own accounts bill, for `chat.activity`: the account its next turn runs on (`authProfileOverride`,
 * which a limit failover moves at once), then the account its last turn ran on (`lastTurn.request`), one row per
 * provider. The chip's "Pay per use" note reads the row for the provider of the model it shows, so a turn that moved
 * from a plan sign-in onto the same provider's key says so; the provider's own phrase (`models.get`) reads such a
 * provider as in-plan (T-cbf778d4a8f4, D-1201: a fall-through to pay-per-use must be visible). Empty when the row
 * names no account; fail-open, as the rest of the activity read.
 */
export function chatAccountBilling(entry: ChatAccountRow | undefined): ChatAccountBilling[] {
  if (!entry) {
    return [];
  }
  try {
    const last = entry.lastTurn && entry.lastTurn.sessionId === entry.sessionId ? entry.lastTurn.request : undefined;
    const rows: ChatAccountBilling[] = [];
    for (const profileId of [entry.authProfileOverride, last?.authProfileId]) {
      const id = profileId?.trim();
      const provider = id ? storedAccountProvider(id) : undefined;
      if (!id || !provider || rows.some((row) => row.provider === provider)) {
        continue;
      }
      const sameProvider = (value: string | undefined) => value?.trim().toLowerCase() === provider;
      // A router's per-model billing needs the model: the one the chat last ran on this provider, else its own.
      const model = sameProvider(last?.provider)
        ? last?.model
        : sameProvider(entry.modelProvider)
          ? entry.model
          : undefined;
      const billing = billingPhraseOfAccount(provider, id, model);
      if (billing) {
        rows.push({ provider, billing });
      }
    }
    return rows;
  } catch {
    return [];
  }
}
