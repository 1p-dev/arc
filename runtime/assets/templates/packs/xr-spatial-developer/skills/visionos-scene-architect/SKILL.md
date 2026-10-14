---
name: visionos-scene-architect
parent: spatial-core
description: "visionOS scene plumbing field notes — where scenePhase lies, the Crown-exit blind spot, window-restore traps, and the visionOS 26 lifecycle modifiers that fix them."
metadata: {"player-one": {"emoji": "🪟", "always": false}}
disable-model-invocation: true
---

# visionOS scene architecture — wiring the surfaces

spatial-core owns the window/volume/space *gate* and the comfort/frame invariants — don't repeat them. This is the structural plumbing and the lifecycle traps that only bite once you're wiring real scenes together.

## scenePhase is the liar — read it in the right place
- **`scenePhase` read at `App` level is an aggregate** across all scenes; it only flips to `.background` when *every* scene is backgrounded. Read it inside the **specific View** to get that scene's phase. Code that dismissed the space on the main window's `.background` worked in 1.x and silently broke in visionOS 2.0 because of this. The placement of the `@Environment(\.scenePhase)` declaration is what matters — not where you put `.onChange`.
- **`scenePhase` never reports a window close.** Neither `dismissWindow(id:)` nor the system X button moves it. Track open/closed yourself with `.onAppear`/`.onDisappear` on the window's root view — there is no `controlActiveState` here (macOS-only).

## The Digital Crown exit blind spot
- When the user long-presses the Crown to leave a Full/Progressive space, **no scenePhase change and no immersion callback fires.** Detect the close with `.onDisappear` on the space's `RealityView` and reset your `ImmersiveSpaceState` there, or your app thinks it's still immersive.
- A short Crown press **recenters** rather than closing. On visionOS 26 catch it with `.onWorldRecenter { … }` and recompute placements — cached ARKit/world transforms are now wrong (same staleness as a phase change, but with zero phase signal).

## Open/dismiss is async and choreographed
- `openImmersiveSpace`/`dismissImmersiveSpace` are async and **return a `.Result`** — branch on `.opened` vs `.userCancelled`/`.error`; never assume success. Model state as an explicit `closed | inTransition | open` enum so a double-tap can't fire a second open (a hard error — one space, system-wide).
- Window↔space handoff order matters: re-open your window *before* dismissing the space and yield a beat (the field hack is a ~0.1s delay) or the app lands with **zero scenes and quits itself**. Calling `dismissWindow` then `openWindow` on a window you already track is also how you force a recenter to the current gaze point — disruptive, use sparingly.

## visionOS 26 lifecycle modifiers — use these instead of hand-rolling
- `Window(id:)` is the single-instance scene; stop guarding `WindowGroup` against duplicates by hand. `.defaultLaunchBehavior(.suppressed)` stops a utility window relaunching alone when it has no content to act on. `.restorationBehavior(.disabled)` opts a transient window/volume out of room-locked auto-restore (welcome screens, context UI) so it doesn't reappear orphaned when the user re-enters the room.

## Ornaments and volume edges
- Ornaments float *outside* window bounds (`.ornament(attachmentAnchor:)`) and so escape clipping — that's the whole point; put load-bearing controls there, not inside a window full of 3D. visionOS 26 allows presentations (sheets/popovers/menus) from ornaments and volumes, with `presentationBreakthroughEffect` controlling occlusion.
- A volume is fixed-size and viewable from any angle — bake no "front." For decorative geometry that must spill past the box (a waterfall, particles), request `preferredWindowClippingMargins` and scale to the granted `windowClippingMargins` rather than fighting the hard edge.

## Won't do
Read `scenePhase` at `App` level to drive per-scene teardown · rely on scenePhase to notice a Crown exit or a window close · assume open/dismiss succeeded without checking `.Result` · dismiss the space before a window exists to catch the app · hand-roll single-instance/launch-restore logic that `Window`/`defaultLaunchBehavior`/`restorationBehavior` now own.

Go deeper: WWDC25 "Set the scene with SwiftUI in visionOS" (session 290); Apple DevForums thread 757429 (the 2.0 scenePhase-placement break).
