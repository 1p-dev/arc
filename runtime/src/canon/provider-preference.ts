/**
 * Which provider serves a model that more than one connected provider offers.
 *
 * On mai (2026-09-25) a chat was pinned to `openai/gpt-6-sol` on the OpenAI API
 * key, while the ChatGPT subscription (`openai-codex`) served the same model and
 * sat first in the operator's provider order, and the API key did not appear in
 * it at all. The picker listed the API group above the subscription, the pin
 * stood, and fallback never offered the subscription. The chats spent the API
 * account's credit in a day.
 *
 * ONE rule, taken as one step (`subscriptionAlternativeFor`,
 * agents/model-selection.ts) by the router for every chain it answers (so
 * Simulate shows it), by the fallback walk for a pin no chain carried
 * (`agents/model-fallback.ts`) and by the chat-pin reconciliation
 * (`sessions/subscription-preferred-pin.ts`); and read for display by the model
 * pickers' group order (`ui/src/lib/providerPreference.ts`, read by
 * `ui/src/components/modelProviders.ts`, pinned to this file by
 * `provider-preference.ui-parity.test.ts`). The step puts a subscription ahead
 * only when the one rule lets it serve chat by itself
 * (canon/model-routability.ts): a subscription switched off for chat is never
 * put ahead of the model asked for.
 *
 *   1. The operator's provider order (the routing store's `providerOrder`)
 *      ranks first. A provider it does not list ranks after every provider it
 *      does list.
 *   2. Between two providers the order does not separate, a subscription
 *      (plan-billed) comes before a per-token key.
 *
 * A per-token key that the operator ranked ABOVE a subscription keeps its
 * place, because the order is the operator's to set.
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

/**
 * The subscription that should serve instead of `current`, given the other
 * connected providers that serve the same model. Undefined when `current` is
 * itself a subscription, or when no subscription among the alternatives comes
 * before it under the rule. Of several that do, the one the rule puts first.
 */
export function preferredSubscription<T extends ServingProvider>(
  current: ServingProvider,
  alternatives: readonly T[],
  order: readonly string[],
): T | undefined {
  if (current.subscription) {
    return undefined;
  }
  let best: T | undefined;
  for (const alternative of alternatives) {
    if (!alternative.subscription) {
      continue;
    }
    if (normaliseProviderForOrder(alternative.provider) === normaliseProviderForOrder(current.provider)) {
      continue;
    }
    if (compareServingProviders(alternative, current, order) >= 0) {
      continue;
    }
    if (!best || compareServingProviders(alternative, best, order) < 0) {
      best = alternative;
    }
  }
  return best;
}

/**
 * A fallback walk in which no per-token candidate is tried before a
 * subscription that the rule puts ahead of it for the same model.
 * `subscriptionFor` names that subscription's candidate for a per-token one
 * (via `preferredSubscription`), or undefined. The subscription moves to just
 * before the first per-token candidate it outranks; the per-token candidate
 * stays in the walk after it. Order and duplicates otherwise are as given.
 */
export function orderSubscriptionsFirst<T>(
  candidates: readonly T[],
  params: { key: (candidate: T) => string; subscriptionFor: (candidate: T) => T | undefined },
): T[] {
  const out: T[] = [];
  const placed = new Set<string>();
  const push = (candidate: T) => {
    const key = params.key(candidate);
    if (!placed.has(key)) {
      placed.add(key);
      out.push(candidate);
    }
  };
  for (const candidate of candidates) {
    const subscription = params.subscriptionFor(candidate);
    if (subscription) {
      push(subscription);
    }
    push(candidate);
  }
  return out;
}

/**
 * A walk in which a picked model is tried on every account row that serves it before any other model (Frank, 1 Dec
 * 2026 13:29: one Accounts list, its order decides; T-15b94974f8f3). `rowsFor` names, for one candidate, the other rows
 * of the same model ranked ahead of it and after it by the one order (`compareServingProviders`); they go just before
 * and just after it. Order and duplicates otherwise are as given: a row already placed keeps its first place.
 */
export function orderSameModelRows<T>(
  candidates: readonly T[],
  params: { key: (candidate: T) => string; rowsFor: (candidate: T) => { ahead: readonly T[]; behind: readonly T[] } },
): T[] {
  const out: T[] = [];
  const placed = new Set<string>();
  const push = (candidate: T) => {
    const key = params.key(candidate);
    if (!placed.has(key)) {
      placed.add(key);
      out.push(candidate);
    }
  };
  for (const candidate of candidates) {
    const { ahead, behind } = params.rowsFor(candidate);
    for (const row of ahead) {
      push(row);
    }
    push(candidate);
    for (const row of behind) {
      push(row);
    }
  }
  return out;
}
