import { displayModelName } from "@/components/modelProviders";
import { parseChainEntryRef, resolveChainEntryModel } from "@/lib/chainEntryDisplay";

/**
 * A harness agent's model as the pages say it: the catalogue's name for a
 * `provider/model` ref, or a title made from the model's id when the catalogue
 * does not list it (a model the account offers that this installation's
 * catalogue has not caught up with is still named, never shown as a raw ref).
 */
export function harnessModelLabel(
  ref: string,
  catalogue: ReadonlyArray<{ id: string; name?: string; provider: string; foldedIds?: string[] }>,
): string {
  const { modelRef } = parseChainEntryRef(ref);
  const slash = modelRef.indexOf("/");
  const provider = slash > 0 ? modelRef.slice(0, slash) : undefined;
  const id = slash > 0 ? modelRef.slice(slash + 1) : modelRef;
  const listed = resolveChainEntryModel(ref, catalogue);
  return displayModelName(listed ?? { id, provider });
}
