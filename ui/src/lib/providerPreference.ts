/**
 * The provider-preference rule, UI copy. The runtime owner is
 * runtime/src/canon/provider-preference.ts; the UI cannot import it, so this
 * copy is pinned to it by runtime/src/canon/provider-preference.ui-parity.test.ts
 * (which loads this file directly, so it must import nothing).
 *
 * The rule: the operator's provider order first (a provider it does not list
 * ranks after every listed one), then a subscription before a per-token key.
 * The model pickers order their provider groups by it. On mai the OpenAI API
 * group sat above the ChatGPT subscription in a fixed order, and a pick from
 * the first group spent the API key (2026-09-25).
 */

export type ServingProvider = { provider: string; subscription: boolean };

export function normaliseProviderForOrder(id: string): string {
  return id.trim().toLowerCase();
}

export function providerOrderRank(provider: string, order: readonly string[]): number {
  const target = normaliseProviderForOrder(provider);
  const index = order.findIndex((id) => normaliseProviderForOrder(id) === target);
  return index >= 0 ? index : order.length;
}

export function compareServingProviders(a: ServingProvider, b: ServingProvider, order: readonly string[]): number {
  const byOrder = providerOrderRank(a.provider, order) - providerOrderRank(b.provider, order);
  if (byOrder !== 0) {
    return byOrder;
  }
  if (a.subscription !== b.subscription) {
    return a.subscription ? -1 : 1;
  }
  return 0;
}
