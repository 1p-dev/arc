import { resolveProviderFamily } from "@/components/modelProviders";
import type { ChatMeaningModel } from "@/gateway/chatMeaningApi";
import type { PurposeLists } from "@/gateway/modelPurposesApi";

/** A model's name and its provider's, from the embeddings list's rows when it is one of them. */
export function chatMeaningModelName(model: ChatMeaningModel, lists: PurposeLists | undefined) {
  // The vectors' key carries the length asked for (`@768`); the list's row key does not.
  const key = model.key.replace(/@\d+$/, "");
  const row = [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])].find((candidate) => candidate.key === key);
  return {
    name: row?.name ?? model.model,
    provider: row?.label ?? resolveProviderFamily(model.provider).label,
  };
}
