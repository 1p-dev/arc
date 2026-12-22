---
date: 2026-11-13
kind: decision
tags: [routing, accounts, api-key, subscription, failover, routable, not-routable, notice, providers-tool, limit-card]
topic: Routable model lists, phase 1: chat picks and fails over only to routable accounts, and an API key beside a subscription is not routable by default
---

# Routable accounts, phase 1 (2026-11-13)

Plan: an internal plan, phase 1. Frank was away; the build follows the plan's three recommendations, each in one place.

## What it does

- **The rule is `canon/account-routability.ts`; the place is decided ONCE** (Frank, 2026-11-14: "if there's no other kind then it goes in as routable, ONCE - it doesnt automatically do that.. just when they add it"). When an API key is added (`placeNewApiKey` in `auth-profiles/profiles.ts`), `placementForNewAccount` answers: routable when no other account serves chat on a plan, not routable when one does. The answer is stored as the account's `accountPlace` and never re-evaluated: removing the subscription later does not flip the key, adding one later does not demote it. Only the operator moves it. An account with no stored place (a subscription, an included account, a keyless endpoint) is routable. An instance with only API keys is unchanged (`agents/api-keys-only-chains.test.ts`, green before the change).
- **The upgrade** (`gateway/routable-keys-notice.ts`): at boot each API key with no place is placed once by the same rule (`placementAtUpgrade`), a provider an operator-written chain already names staying routable. One bell notice names the keys placed out, with a "Make them routable" button.
- **Chat only.** `resolveAuthProfileOrder`, `selectAuthProfile` and `getApiKeyForModel` take `routableFor: "chat"`; the callers that are chat pass it. Every other kind reads every account as before.
- **A pin serves.** A user's pin (`authProfileOverrideSource: "user"`) is `named`; the account in use by a rotation is treated the same. When a provider has no routable account the order is returned whole, so a pin on one of its models runs; routing itself never picks such a provider.
- **Nothing routable: no fallback.** The implicit default, a written chain's rows (the first included), a role's chain and Auto drop a provider whose every account is not routable (drop reason `account_not_routable`). With none left the route has no model: `noModelToRunOnFailure` (`agents/no-model-failure.ts`) gives a job, a teammate or a channel turn the card "No model is selected" naming the fix, and the chat's model control reads "Select a model", the composer refuses a send, and the picker opens straight to the choice (`ChatModelContext.needsModelSelection`, `useModelEffortState().needsSelection`, `lib/selectModelEvent.ts`). A pick pins the model for the chat through the picker's existing path.
- **The walk** drops later candidates the same way and names them in the trace; a limit that ends the turn names the key that could have answered.
- **Reporting.** `routing.test` and the simulate tool return `passedOver`; `models.list` carries `notRoutable`; onboard.status rows carry `place`, `routable`, `notRoutableReason`; the `providers` tool reports them and sets a place.

## Where to flip the three answers

All in `canon/account-routability.ts`: `placementForNewAccount` (when a key is placed routable), `EXISTING_KEYS_TAKE_NEW_DEFAULT` (false: every existing key is placed routable, no notice), `CHAIN_KEYS_STAY_ROUTABLE_AT_UPGRADE`.

## Learned

- An agent must not be able to make a key routable: the independent review found the first cut let any main-agent turn do it. The notice now mints a one-time grant for exactly the accounts it names; only the chat its button opens holds it; `providers` `set_place` redeems it through `providers.redeemPlaceGrant`. Moving an account down needs no grant.
- A lapsed subscription (an expired setup token) still counts as a plan account for the add-time rule.
- `@profile` in a chain entry is stripped by the router, so "an account named in a chain" is carried only by the session's user pin, not by the chain.
- The kept-out answer reads the credential store, so it is cached for two seconds; `flushRouterCaches` and the place writers reset it.
- `model-fallback.test.ts` fails 44 tests on plain origin/main at 8db260ffcd (not this lane's).
- Left for later phases: the Providers page's two lists (phase 2), a not-routable model list (phase 3), every other kind on the rule (phases 4 to 7), the sign-in's own "naming the keys" message (the boot notice catches it at the next boot).
