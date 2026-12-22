---
created: 2026-08-21
updated: 2026-09-20
---
# The provider and account surfaces

What the operator sees on the providers page and the account rows after v0.3.165. The rules these surfaces render come from [the availability precedence ladder](../decisions/availability-precedence-ladder.md); this file is what is on screen and why.

## Connection data terms

Connecting a provider requires confirmation of its own data-use terms.
`ui/src/lib/provider-data-terms.ts` keys consent by provider plus
API-key/subscription kind (custom endpoints include host). The shared setup
screen gates every connect action, unticking forgets consent, and failed local
storage simply asks again. Agent connection skills require a clear yes once
per provider/kind per conversation. CLI-only connections show a note.

## The provider switch

- The **enabled switch sits in the provider header**, with an **Off** chip on the left when it is off.
- When a provider is off, its **group greys**: a second named weight for the text, and the logo goes greyscale. It stays visible and unusable, never hidden.
- **Test stays enabled on switched-off accounts.** Turning a provider off is intent about serving, not a statement that the credential is broken, and the operator must still be able to check it before turning it back on. The same reasoning as background refresh continuing for a disabled account.

## Colour doctrine, and its one exception

The house rule is that operator intent reads calm and broken reads broken, and the two are never the same colour. Amber carries intent.

**The exception, deliberate:** red is used both for **your own choice** and for **live account faults** in the busy and cooldown labels. Amber is used everywhere else. This is the one place the two families share a colour, and it is a decision rather than an oversight, because a busy or cooling account is something the operator wants to see at a glance regardless of what caused it.

Countdown labels round with `ceil`, not floor: a nine-minute cooldown must not read "Cooling 8m".

## One state reaches a page by more than one route

The trap on this surface, and the reason a fix can look like it worked and not have.

An **overloaded account arrives at the providers page twice**: as a cooldown row, and as a `providers.health` issue, rendered by different elements. Restyling the first leaves the second, which may well be the one the operator is looking at.

The same shape appears in the fallback card's raw reason, which arrives either read from structured `data.reason` or parsed out of gateway prose. Fixing one path looks like it worked until a legacy row arrives.

**Grep for the symbol, not the copy.** Gateway-authored strings do not appear in UI source, so searching the UI for what you can see on screen finds nothing and reads as proof of absence. Follow the data path backwards from the render site: there is one screen, and there may be many writers.

## Collapsing per-credential rows

Both model pickers collapse `onboard.status`'s per-credential rows to one per provider. The collapse is now one shared helper with a **most-informative row wins** rule (oauth > api_key > typed > typeless, with environment and config rows ranking lowest and filling only when no profile row exists). It used to be last-wins, which produced a real customer misclassification. See [subscription-served](../problems/subscription-served-derivation.md).

## Migrating an environment key

The provider card's **Migrate** button moves a key from an environment variable into the vault and connects it by reference, so afterwards the account no longer falls back to the environment. A refused or failed migration leaves the variable working and says so. The rules and failure handling are in an internal note.

## Open with the operator

Whether the chat-input picker should **hide** ignored models. Today they are greyed with an "Ignored" chip. Not decided, and not to be decided in code.

## Related

- [The availability precedence ladder](../decisions/availability-precedence-ladder.md)
- [Displacement cards](../decisions/routing-displacement-cards.md)
- [Follow unless picked](../decisions/model-selection-follow-unless-picked.md)

September reconciliation: an internal note.
