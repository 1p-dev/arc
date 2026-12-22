---
created: 2026-08-21
updated: 2026-08-21
---
# "Subscription-served" is derived per provider from one representative credential

Issue #524, from a customer report: an active Claude Max 20x account, connected by Claude Code OAuth, was classified non-subscription for automatic routing while its own account row correctly showed the Max plan.

## The shape of the trap

**The flag is never stored.** It is derived at read time, twice, and both derivations answer for the **provider** from a single representative credential.

- `plugin/src/tools/model-billing.ts` `isSubscriptionServed(provider)` read only the profile keyed `<provider>:default`. Consumers: per-token billing warnings in `tools/routing.ts` and the `sub` flag, `subscription` field and subscription-only filter in `tools/models.ts`.
- `ui/src/components/modelProviders.ts` `isSubscriptionServed(provider, type)` takes a type its callers supply, and both pickers collapsed the per-credential rows from `onboard.status` into one per provider with `map.set(provider, ...)`, so **the last row won**.

The status projection (`runtime/src/agents/auth-profiles/onboard-status.ts`) is not at fault: it emits one row per profile, each with its own type and parsed account identity. That is why the account row and the provider metadata can disagree.

Two ways an active Max account read false:

1. An `ANTHROPIC_API_KEY` in the instance environment always emits a provider row, environment rows are appended **after** profile rows, and they carry no `type`, so last-wins makes the provider type `undefined` even with a lone OAuth account.
2. The Max account is not `anthropic:default`, because it was added as a second or named account, or an API key holds that id. The OAuth connect claims `anthropic:default` only when no specific profile is being reconnected.

## What shipped

Two halves, with the seam agreed in writing before either landed.

- **Billing half** (`3e63676dc`): `isSubscriptionServed` scans every credential and the first OAuth of the provider wins. Provider is decided by the row's own provider field, with the id prefix as a legacy fallback. **Availability is deliberately not consulted**: a cooled or disabled account still counts as subscription-served, because availability is a different axis.
- **UI half** (`0f78705e3`): one shared `collapseProviderRows` helper for both pickers, most-informative row wins (oauth > api_key > typed > typeless, with environment and config ranking lowest and filling only when no profile row exists), ids compared trimmed and lowercased.

## What was confirmed, and what was not

The two halves fixed different things, and the close says so rather than blurring them.

- **The billing half is the reported cause.** On the affected tenant there was no `ANTHROPIC_API_KEY` or sibling, and config rows are suppressed when a profile row exists, so mechanism A never happened there. The `:default` lookup against identity-slug profile ids is the only path that can produce the reported classification on that box.
- **The UI half is latent hardening**, pinned by unit rows. Its shape is reachable: the projection's source-2 pass pushes an environment row with no dedupe against a profile row, unlike source 3 (`runtime/src/agents/auth-profiles/onboard-status.ts`).
- **The deployed bundle was never verified visually.** No session in the round had a browser. That gap is named on the issue rather than papered over, and it is narrower than it first sounds: the missing visual would only have shown that three surfaces still render the **single-row** case, which is a no-regression check. The two-row case does not exist on dev-host, so a look there could never have been evidence for the fix.
- The close does not say the cause was "confirmed" on the tenant, because nobody ever saw the Anthropic profile id: the RPC that enumerates accounts writes.

Reopen bar: still misclassified after upgrading, or a **per-agent** auth store rather than the canonical one, which is the one shape neither half covers.

## Rules of thumb

- **A per-provider answer derived from one account is wrong the moment a provider has more than one account.** Ask "does any usable credential of this provider satisfy it", or derive it once server-side and ship the answer.
- Two files that say "keep these two tables in step" in a comment are a standing invitation to exactly this bug. **The durable fix is one server-derived `subscriptionServed` per provider on `onboard.status`**, and it is on the post-release list, not built.
- **A contradiction of the form "the account says X but the provider says not-X" is nearly always a per-account read beside a per-provider derivation, not a stale cache.** Look for the collapse before looking for the refresh.

## Related

- [The availability precedence ladder](../decisions/availability-precedence-ladder.md)
- an internal note
