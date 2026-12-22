---
created: 2026-08-21
updated: 2026-08-21
---
# The availability family: three operator levels and one precedence ladder

Shipped across v0.3.165. The behavioural contract lives in [runtime/src/canon/RULES.md](../../../runtime/src/canon/RULES.md); the code owning it is the canon module set listed in [runtime/src/canon/README.md](../../../runtime/src/canon/README.md). This file is the durable summary and the decisions behind it.

## The one sentence

**Provider, then account, then model.** The catalogue owns visibility; admission owns usability. A model stays visible everywhere it was visible before and becomes unusable, with the true reason at each level.

## The three operator levels

"Do not use this" is an explicit operator act at three levels, each stored where its domain lives, none confusable with the others.

| Level | Control | Meaning |
|---|---|---|
| Account | Turn off on the account row, for a duration or permanently | Permanent means until re-enabled, never a sentinel date. Durable across restarts. |
| Model | The ignore control on a model | Stays visible everywhere, never auto-selected, never served. |
| Provider | The provider's enabled switch | Provider-wide effect across every way the provider is connected. |

Automatic states (failure cooldowns, billing and auth lockouts, refresh backoffs, usage-meter windows) are a different kind of fact and are never presented as, stored with, or cleared like operator intent. Fault-injection drills are a third kind: ephemeral by design, never durable, never able to masquerade as either.

## The precedence ladder

When several states hold at once, the reported verdict is the highest of:

1. Operator disable (durable intent outranks everything, including drills).
2. Agent disable (a distinct arm, its own store key, a required record of which agent set it). An agent can never re-enable what the operator turned off, and that is structural, not policy: separate keys.
3. An injected fault. Outranks derived state only. A drill fired at an account something durable already disables reports MASKED, naming the masking level, so no test passes vacuously.
4. Deliberate usage cooldown (meter at 100%, genuine burst), applying even to providers that bypass transient cooldowns.
5. Automatic failure disable (billing and permanent-auth ladder).
6. Transient failure cooldown.
7. OAuth refresh backoff, transient only; a terminal refresh failure projects sign-in-required through its own path.

**Every verdict is recomputed from durable state at read time.** Nothing caches a verdict to restore later, and expiry of a timed state is derivation rather than a sweep, so a drill ending, a window lapsing or a snapshot refreshing can never fake a re-enable or resurrect a cleared state.

## Disabled is still maintained

An operator disable stops serving, never maintenance. Background token refresh and the ordinary health mechanics continue for a disabled account so it stays healthy and is not stale when wanted back. Maintenance never lifts the disable. The disable governs selection surfaces only: routing, rotation, and automatic cooldown probes, because a disabled account is never an automatic probe target and probing cannot heal intent.

## What lifts a disable

- The operator's explicit re-enable. One click, and it clears the agent arm too: the operator's intent to use the account beats a standing agent hold.
- A deliberate reconnect of that account. Signing in again is intent to use it. Automatic paths (CLI credential sync, refresh bootstraps, background refresh) never lift a disable, structurally, because they do not pass through the deliberate-upsert seam.
- Removal of the account row.
- For timed disables, their own expiry, by derivation at read time.
- A terminal OAuth refresh failure is a standing failure disable with no window and no background re-request; only a reconnect lifts it (ruling 27).

## The surface doctrine

Every choosing surface (account rows, chat model picker, routes view, health) shows the true reason at its level: "disabled by you", "turned off by agent <name>", "ignored model", "provider off", "cooling until <time>", "signed in required". Disabled and ignored entries stay visible and unusable, never hidden. **Operator intent reads calm; broken reads broken; the two are never the same colour of message.** Each state's copy has one owner: surfaces render the verdict, they do not re-derive it.

## Where the gates are

One derivation and one admission helper, consumed by three gates plus a write-time refusal: route compile, run-primary admission, the annotation on `models.list`, and refusal at write time on `sessions.patch` and `/model`. The plugin SDK carries a `provider-availability` entry with four registrations and a check script.

## What was deliberately not done

- The chat-input picker still shows ignored models, greyed with an "Ignored" chip. Whether it should hide them is open with the operator and was not decided in code.
- Agent write access to this state stays dormant. Agents get read access, so an agent asked "is the Pro account on?" answers truthfully; changing state stays with the operator in the UI. The governing sentence: seeing the state and changing it are separate capabilities, and a tool that reports state must say plainly that it cannot change it.

## Related

- [Displacement cards](routing-displacement-cards.md) -- what the user is told when routing goes around their choice.
- [Follow unless picked](model-selection-follow-unless-picked.md) -- pins, defaults and promotion.
- [Every usable account before the next model](every-usable-account-before-next-model.md) -- ruling 27.
- [Routing store facts](../problems/routing-store-facts.md)
