import { displayModelName } from "@/components/modelProviders";

/**
 * A harness agent's model as the pages say it: the catalogue's name for a
 * `provider/model` ref, or a title made from the model's id when the catalogue
 * does not list it (a model the account offers that this installation's
 * catalogue has not caught up with is still named, never shown as a raw ref).
 */
export function harnessModelLabel(
  ref: string,
  catalogue: ReadonlyArray<{ id: string; name?: string; provider: string }>,
): string {
  const slash = ref.indexOf("/");
  const provider = slash > 0 ? ref.slice(0, slash) : undefined;
  const id = slash > 0 ? ref.slice(slash + 1) : ref;
  const listed = catalogue.find((model) => model.id === id && (provider === undefined || model.provider === provider));
  return displayModelName(listed ?? { id });
}
