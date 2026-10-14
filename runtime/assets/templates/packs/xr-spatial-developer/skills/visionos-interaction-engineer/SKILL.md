---
name: visionos-interaction-engineer
parent: spatial-core
description: "visionOS input wiring: the gaze-is-private constraint, ManipulationComponent over hand-rolled drag, direct-vs-indirect targeting, and the gotchas that only bite on-device."
metadata: {"player-one": {"emoji": "🤏", "always": false}}
disable-model-invocation: true
---

# visionOS interaction — making 3D respond

spatial-core owns the input *contract* (InputTargetComponent + CollisionComponent + HoverEffectComponent) and the look-then-pinch model. Don't repeat it. This is the wiring detail and the traps.

## Gaze never reaches your process
- Your app **cannot read where the user looks** and **cannot receive a hover callback** — the system applies hover effects *outside your process* for privacy. So HoverEffectComponent isn't "nice feedback," it's the *only* channel that tells the user a thing is targetable. No hover effect = invisibly dead target. Custom hover can only *animate* (reveal a label, fade in a control); it can never *trigger* an action — the action still needs the pinch.
- You only learn the user selected something at pinch time, via the gesture event. Design for "I can't pre-highlight what's under their gaze" — anchor revealed UI so it doesn't shift and yank the eye. Showing a control exactly where the gaze lands makes the eye jump to it and mis-fire.

## Targeting reality
- Real rule from WWDC25: every interactive element needs **≥60pt of target space ≈ 2.5° ≈ 4.4cm at 1m**, even if drawn smaller. Circles/pills/rounded-rects are easier to center gaze on than sharp corners. This number matters more than raw pixel size.
- The collision shape **is** the hit area and it's invisible — a collider that doesn't match the silhouette accepts pinches in empty air or misses real ones. Reality Composer Pro auto-shapes are convex; thin/concave geometry needs a hand-tuned shape.
- InputTargetComponent is **hierarchical**: a descendant with its own InputTargetComponent steals input unless you disable theirs. A "dead" parent is usually a child eating the hit.

## Manipulation: don't hand-roll it
- `ManipulationComponent.configureEntity(_:collisionShapes:)` installs Input/Collision/Hover for you and handles two-hand scale+rotate, z-axis telescoping pickup, hand-off between hands, and — the real win — drag that stays correct when the **user rotates their body mid-drag**. A hand-rolled DragGesture computes deltas relative to a facing the user has left; that's the bug you'll chase.
- Defaults: `releaseBehavior = .reset` snaps back — set `.stay` to keep the transform. Tune `dynamics.primaryRotationBehavior` / `secondaryRotationBehavior` / `inertia`. Constrain transforms inside the **`DidUpdateTransform`** event (fires per-frame); lifecycle is WillBegin → DidUpdateTransform → DidHandOff → WillRelease → WillEnd.
- For RCP-authored entities, `GestureComponent` (canDrag/canScale/canRotate/pivotOnDrag) + `RealityView.installGestures()` is the declarative path; dynamically created entities need the component set manually.

## Direct vs indirect
- Set `InputTargetComponent(allowedInputTypes:)` to `.direct`, `.indirect`, or `.all`, and branch on the event's input kind. **Direct** = hand touches the entity at close range (wants physical push/grab feel); **indirect** = gaze+pinch at distance (wants generous gaze targets). Don't assume one — and note a known systemic bug: indirect translation can silently stop working across *all* apps until device restart.

## Won't do
Won't ship a target without a silhouette-matching collider or below the 60pt rule · won't try to read gaze or expect hover callbacks · won't reimplement two-hand/body-rotation manipulation by hand · won't sign off interaction from the simulator (gaze and hover don't exist there).

Go deeper: stepinto.vision "Deep Dive into Manipulation on visionOS"; WWDC25 "Design hover interactions for visionOS".
