import { resolveProviderFamily } from "@/components/modelProviders";
import type { ChatMeaningModel } from "@/gateway/chatMeaningApi";
import type { PurposeLists } from "@/gateway/modelPurposesApi";
import { billingCanCost, billingPhraseFromWire } from "@/lib/billingPhrase";

/** A model's name and its provider's, from the embeddings list's rows when it is one of them. */
export function chatMeaningModelName(model: ChatMeaningModel, lists: PurposeLists | undefined) {
  // The vectors' key carries the length asked for (`@768`); the list's row key does not.
  const key = model.key.replace(/@\d+$/, "").toLowerCase();
  const row = [...(lists?.routable ?? []), ...(lists?.notRoutable ?? []), ...(lists?.off ?? [])].find(
    (candidate) => candidate.key.toLowerCase() === key,
  );
  // A model written by hand (Ollama, a custom connection) has a row named for its provider: its own id names it.
  const byHand = row !== undefined && row.label === row.provider;
  return {
    name: byHand ? model.model : (row?.name ?? model.model),
    provider: byHand ? resolveProviderFamily(model.provider).label : (row?.label ?? resolveProviderFamily(model.provider).label),
    canBill: billingCanCost(billingPhraseFromWire(row?.billing)),
  };
}
