/**
 * Where a chain may hold a model the operator keeps out of automatic use (the
 * routable model lists plan, phase 3; the runtime refuses the same writes in
 * `routing.set`, canon/model-routability.ts).
 *
 * A fallback is an automatic choice, and so is every row of the default chain
 * and of an Auto pick, so none of them takes a not-routable model. The first
 * model of a rule's or an agent's chain is a choice on purpose and may be one.
 */

/** `default`: every row is picked automatically. `rule`: the first row is on purpose, the rest are fallbacks. */
export type ChainKind = "default" | "rule";

/** The model keys in `keys` (in chain order) that this kind of chain may not hold. */
export function notRoutableFallbackKeys(
  kind: ChainKind,
  keys: readonly string[],
  notRoutable: ReadonlySet<string>,
): string[] {
  return keys.filter((key, index) => notRoutable.has(key) && !(kind === "rule" && index === 0));
}

/** The keys a change would newly put where they are refused: what `after` refuses and `before` did not. */
export function newlyRefusedKeys(
  kind: ChainKind,
  before: readonly string[],
  after: readonly string[],
  notRoutable: ReadonlySet<string>,
): string[] {
  const already = new Set(notRoutableFallbackKeys(kind, before, notRoutable));
  return notRoutableFallbackKeys(kind, after, notRoutable).filter((key) => !already.has(key));
}
