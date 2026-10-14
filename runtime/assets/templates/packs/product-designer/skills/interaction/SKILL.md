---
name: interaction
parent: design-core
description: "How controls behave across their lifecycle — states, motion physics, and gesture settling where products feel broken or fluid."
metadata: {"player-one": {"emoji": "✨", "always": false}}
disable-model-invocation: true
---

# Interaction & motion

The comp is the smallest part of the design. Behaviour is where it feels broken or alive. Specify the non-obvious parts the static frame can't show.

## States — the parts that actually trip people

- **`disabled` vs `aria-disabled` is the real decision, not styling.** A native `disabled` attribute drops the control out of the tab order, so a keyboard user lands on a submit button that doesn't exist for them and has no way to learn why. Prefer keeping the control focusable (`aria-disabled="true"`, intercept the action) so it can be reached and can explain the blocker. Better still: don't disable — let them click and surface the validation error inline.
- **A disabled state that's too faint reads as a bug; too strong reads as enabled.** Dim the label, not below readability. Pair every state change with a non-colour signal (shape, icon, weight) — colour alone fails colourblind users and most "this looks clickable" judgements.
- **`:focus-visible`, not `:focus`.** `:focus-visible` shows the ring for keyboard nav but suppresses it on mouse click, which is why teams used to strip focus rings entirely (and broke a11y). Never remove the ring without replacing it.
- **The pressed/active acknowledgement must land within ~100–150ms** or users assume the click missed and tap again — the cause of accidental double-submit. The `loading` state's job is partly to lock the control so the second tap can't fire.

## Motion: springs vs durations is a behaviour choice, not taste

- **User-driven motion → spring; system-driven motion → duration+easing.** Easing curves assume the gesture is already finished, so they shatter the moment the user reverses mid-swipe. Springs carry release velocity into the settle (fast drag → snappy, slow drag → heavy), so drag-to-dismiss and sheet-drags feel attached to the finger. But springs feel *restless* for things the system announces on its own — a toast, a state confirmation, a checkmark. Use a flat ~200ms ease there.
- **Duration ladder for non-spring transitions:** ~100ms for a toggle/checkbox tick, 200–300ms for a modal/sheet entering, ≤400ms only for large cross-screen moves; 500ms+ feels like a drag. Exits run ~50ms faster than entrances.
- **Spring tuning is a stiffness/damping tradeoff, not magic numbers:** high stiffness + low damping = snappy but bouncy/unstable; high damping + low stiffness = secure but sluggish. Tune by feel against the gesture, not a copied config.
- **`prefers-reduced-motion` means *substitute*, not delete.** The triggers are scaling and large-object translation (vestibular). Swap those for an opacity fade at a shorter duration — a modal still needs to announce arrival. Don't blanket-kill all motion; that strips meaning.

## Gestures: the settle is where it's won

- **Velocity decides the outcome, not just distance.** A flick past a *velocity threshold* should complete to the next anchor even if it never crossed the positional threshold — and a slow drag that travels far enough commits on distance. Honour both. Carry the release velocity *into* the settle animation (a fling), or motion that was fluid in-hand dies on release.
- **Respect touch slop** — a few px of movement before a drag "starts" — so a sloppy tap isn't read as a pan. Run the recognizer on the UI thread; JS-thread gesture handling drops to 20–30fps and produces the rubber-band lag of old apps.
- Add resistance (rubber-banding) at the edges of valid travel so an impossible action *feels* impossible rather than silently failing.

## Loading & optimism — masking latency without lying

- **Under ~300ms: no loading indicator** (the flash is worse than the wait). Spinner for short, single-element waits under ~2s; skeleton for content-heavy reveals ≥2s — skeletons read faster because the user is *actively* processing incoming structure, not staring at a passive spinner.
- **Optimistic UI needs a rollback plan or don't ship it.** Snapshot prior state before mutating; on reject, prefer marking the change as *failed-in-place* over snapping it away (a comment reverting its text mid-read is jarring). Never optimistic for money, destructive, or server-derived results (search/filter).

Go deeper: NN/G "Executing UX Animations" (duration thresholds) and userinterface.wiki "To Spring or Not To Spring" (interruptibility / when springs are wrong).
