---
name: visionos-immersive-engineer
parent: spatial-core
description: "Immersive-space + ARKit field notes: the permission/transform privacy split, predicted vs latest anchors, world-anchor relocalization, Sendable traps, and visionOS 26 immersion-style changes."
metadata: {"player-one": {"emoji": "🌐", "always": false}}
disable-model-invocation: true
---

# Immersive spaces & ARKit — owning the room

spatial-core owns the rule that ARKit/unbounded content live only in a Full Space behind permission. Don't repeat it. This is the non-obvious runtime behavior.

## The two hand-tracking paths are a privacy fork, not a convenience choice
- `AnchorEntity(.hand)` / `SpatialTrackingSession` (RealityKit) needs **no authorization** — *because the system deliberately obscures the joint transforms from your app*. You can pin content to a hand, but reading the transform returns garbage/obscured values. The hidden transform IS the privacy gate.
- `HandTrackingProvider` (ARKit) is the **only** way to get real per-joint transforms (for gesture math, heart-shape detection, etc.) — and it costs an explicit `handTracking` auth. If you need joints, you cannot avoid the prompt; if you don't, don't open ARKit at all.
- `handTracking` and `worldSensing` are **separate** authorizations. `worldSensing` gates plane detection, scene reconstruction, *and* world tracking together. Missing `NSHandsTrackingUsageDescription` prompts the user rather than crashing; missing scene-session role config crashes on launch.

## Anchors: persistence is location-map-bound, not a save() you control
- World anchors (`WorldTrackingProvider`) **auto-persist** across launches/reboots — but they're tied to the device's spatial map of *that location*. Walk to a new room and they unload; return and ARKit relocalizes and re-tracks them. You never get a transform you can "save"; you persist your own **UUID → content** mapping and re-attach on the matching `AnchorUpdate`.
- Plane and scene-reconstruction anchors do **not** persist — re-resolve every session.
- For custom (CompositorServices) rendering, `queryDeviceAnchor(atTimestamp:)` must be fed the **future presentation time** (`CACurrentMediaTime() + presentationTime`), not "now" — it predicts pose to kill latency. Passing current time reintroduces the lag you're trying to remove.

## Predicted vs latest anchors — pick one per loop, don't mix
- Hand data now arrives at **display rate**. `predictedAnchors` are smooth and latency-compensated → use for interactive/visual feedback. `latestAnchors` (poll) are accurate but jittery → use only for precise world placement. Mixing them in one frame loop fights itself.

## Swift 6.2 traps that silently break ARKit
- ARKit anchors are **non-Sendable**. Passing a raw anchor into `Task.detached` is a compile error in Swift 6 — copy fields into a `Sendable` struct (`uuid`, `SIMD3<Float>`) first. Keep `ARKitSession` + providers on a consistent actor.
- Hold a **strong reference** to the `ARKitSession`. Let it deallocate and every provider silently stops — no error, just dead data.
- Process scene-reconstruction mesh bursts off the main thread; dropping render frames here reads as motion sickness, not lag.

## visionOS 26 reality
- Progressive immersion is no longer landscape-only — set `aspectRatio: .portrait` for vertical/high-motion content. Use `immersiveEnvironmentBehavior(.coexist)` to keep a mixed space alongside a system environment instead of replacing it. Don't toggle `.mixed`↔`.full` mid-session: it stutters and can drop anchors.

Go deeper: Apple "Setting up access to ARKit data" + the visionOS 26 AGENTS.md gist (gist.github.com/tomkrikorian/9522837de00f166361d209c1254ca0ce).
