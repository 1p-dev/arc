/**
 * Provider display ordering comparator (parity-pinned with `ui/src/lib/providerPreference.ts`
 * via `provider-preference.ui-parity.test.ts`).
 *
 * Cross-provider model folding (`preferredSubscription`, `orderSubscriptionsFirst`,
 * `orderSameModelRows`) was deleted under D-1203: direct and `via` accounts of the same
 * service share canonical `provider`, so rotation stays strictly within the same provider's
 * active pool account order and third-party quotas (e.g. Antigravity) never hijack pins.
 */

export type ServingProvider = { provider: string; subscription: boolean };

/** Provider ids compare trimmed and case-insensitively, as the order is written by hand. */
export function normaliseProviderForOrder(id: string): string {
  return id.trim().toLowerCase();
}

/** The provider's place in the operator's order; every unlisted provider shares the place after the last. */
export function providerOrderRank(provider: string, order: readonly string[]): number {
  const target = normaliseProviderForOrder(provider);
  const index = order.findIndex((id) => normaliseProviderForOrder(id) === target);
  return index >= 0 ? index : order.length;
}

/** Negative when `a` should serve before `b`, positive when after, 0 when the rule does not separate them. */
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
