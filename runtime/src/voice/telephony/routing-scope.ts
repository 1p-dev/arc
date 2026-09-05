/**
 * The routing scope a telephone turn declares, and nothing else: which model
 * and how much thinking a call runs with are routing's and the chat's
 * business, as for any other turn.
 *
 * A phone turn reaches the runner as an ordinary turn whose routing declares
 * the voice surface and the "telephony" scope (TELEPHONY_TURN_ROUTING). The
 * scope is what the abandoned-turn discard, the caller's authority and any
 * routing rule an operator writes for calls key on. Nothing here picks a
 * model or a thinking level: a phone turn takes whatever the instance's
 * routing and the chat's settings resolve, like every other turn (operator
 * ruling, 2026-09-05; the forced-off thinking and the cheapest-model pick of
 * 2026-09-03 are gone). An operator who wants a faster or cheaper model, or
 * thinking off, on calls adds an Advanced Routing rule on this scope, or on
 * the voice surface, with `[off]` on its entries.
 */

/** The run scope a telephone turn declares; routing rules, the discard and the authority key on it. */
export const TELEPHONY_ROUTING_SCOPE = "telephony";

/** The routing a telephone caller's turn carries. */
export const TELEPHONY_TURN_ROUTING = { surface: "voice", voiceMode: true, scope: TELEPHONY_ROUTING_SCOPE } as const;

export function isTelephonyRoutingScope(scope: string | undefined): boolean {
  return scope?.trim() === TELEPHONY_ROUTING_SCOPE;
}
