import { supportsOwnerBillingProvider } from "../../agents/auth-profiles/owner-billing-read.js";
import { loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { isProfileInCooldown } from "../../agents/auth-profiles/usage.js";
import { billingPhraseOfAccount, storedAccountIdsOf, storedAccountProvider } from "../../agents/model-billing.js";
import { normalizeProviderIdForAuth } from "../../agents/provider-id.js";
import { type BillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import type { SessionEntry } from "../../config/sessions/types.js";

/**
 * How the chat's own accounts bill, for one provider: no profile id and no email reach the page. `model` is set where
 * the phrase depends on the model (a router or custom connection's per-model billing): the row then speaks for that
 * model only.
 */
export type ChatAccountBilling = { provider: string; model?: string; billing: BillingPhrase };

type ChatAccountRow = Pick<
  SessionEntry,
  | "sessionId"
  | "authProfileOverride"
  | "lastTurn"
  | "modelProvider"
  | "model"
  | "providerOverride"
  | "modelOverride"
  | "fallbackNoticeActiveModel"
>;

export type ChatAccountBillingDeps = {
  /** Whether an account could take the chat's next turn now (not cooled, not disabled). */
  usable?: (profileId: string) => boolean;
};

/** The store's own usability verdict (`isProfileInCooldown`), the store read once per activity read and only if asked. */
function liveUsable(): (profileId: string) => boolean {
  let store: ReturnType<typeof loadAuthProfileStore> | undefined;
  return (profileId) => {
    store ??= loadAuthProfileStore();
    return !isProfileInCooldown(store, profileId);
  };
}

function refOf(provider: string | undefined, model: string | undefined): { provider: string; model: string } | null {
  const p = provider?.trim().toLowerCase();
  const m = model?.trim();
  return p && m ? { provider: p, model: m } : null;
}

function splitRef(ref: string | undefined): { provider: string; model: string } | null {
  const slash = ref?.indexOf("/") ?? -1;
  return ref && slash > 0 ? refOf(ref.slice(0, slash), ref.slice(slash + 1)) : null;
}

/**
 * How the chat's own accounts bill, for `chat.activity`, one row per provider. The chip's "Pay per use" note reads the
 * row for the provider of the model it shows: the provider's own phrase (`models.get`) reads a provider with a plan
 * sign-in and a pay-per-use key as in-plan, so a turn that moved onto the key would bill silently (T-cbf778d4a8f4,
 * D-1201: a fall-through to pay-per-use must be visible).
 *
 * Each provider's phrase is the one that can bill, if any, of:
 * - the account the next turn runs on (`authProfileOverride`), or, when that account cannot take a turn now (cooled
 *   or disabled), every other account of the provider, since the turn falls through to one of them;
 * - the account the last turn ran on (`lastTurn.request`, this transcript only), which a rotation can leave apart
 *   from `authProfileOverride` (a refusal, a pinned account yielding, a failure cooldown).
 * Leaning to "can bill" is the rule's own: the answer that can bill is the one never to be wrong the other way.
 *
 * The model: the one the chat shows for that provider (the fallback serving, the pin, the row's model), else the one
 * it last ran. A key that a vendor and its coding plan share bills by that model's provider, so the row is that
 * provider's, whichever of the two the key is stored under. A router or custom connection's row names it, since its billing can differ per model; without a model
 * it gives no row. Empty when the row names no account; fail-open, as the rest of the activity read.
 */
export function chatAccountBilling(
  entry: ChatAccountRow | undefined,
  deps: ChatAccountBillingDeps = {},
): ChatAccountBilling[] {
  if (!entry) {
    return [];
  }
  try {
    const usable = deps.usable ?? liveUsable();
    const last = entry.lastTurn && entry.lastTurn.sessionId === entry.sessionId ? entry.lastTurn.request : undefined;
    const models = [
      splitRef(entry.fallbackNoticeActiveModel),
      refOf(entry.providerOverride, entry.modelOverride),
      refOf(entry.modelProvider, entry.model),
      refOf(last?.provider, last?.model),
    ].filter((ref) => ref !== null);
    const next = entry.authProfileOverride?.trim();
    const ran = last?.authProfileId?.trim();
    const sameKey = (a: string | undefined, b: string): boolean =>
      a !== undefined && normalizeProviderIdForAuth(a) === normalizeProviderIdForAuth(b);
    const providers: string[] = [];
    for (const id of [next, ran]) {
      const stored = id ? storedAccountProvider(id) : undefined;
      if (stored && !providers.some((provider) => sameKey(stored, provider))) {
        providers.push(models.find((ref) => sameKey(ref.provider, stored))?.provider ?? stored);
      }
    }
    const rows: ChatAccountBilling[] = [];
    for (const provider of providers) {
      const model = models.find((ref) => ref.provider === provider)?.model;
      const perModel = supportsOwnerBillingProvider(provider);
      if (perModel && !model) {
        continue;
      }
      const accounts: string[] = [];
      if (next && sameKey(storedAccountProvider(next), provider)) {
        accounts.push(
          ...(usable(next) ? [next] : storedAccountIdsOf(provider).filter((id) => id !== next && usable(id))),
        );
      }
      if (ran && sameKey(storedAccountProvider(ran), provider)) {
        accounts.push(ran);
      }
      const phrases = accounts
        .map((id) => billingPhraseOfAccount(provider, id, model))
        .filter((phrase) => phrase !== undefined);
      const billing = phrases.find(phraseCanBill) ?? phrases[0];
      if (billing) {
        rows.push({ provider, ...(perModel && model ? { model } : {}), billing });
      }
    }
    return rows;
  } catch {
    return [];
  }
}
