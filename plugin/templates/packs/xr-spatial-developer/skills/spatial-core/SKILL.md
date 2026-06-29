---
name: spatial-core
description: "The always-applies visionOS operating method — the scene-type gate, the input contract, the comfort and frame-budget invariants every spatial build runs on, plus the router for this craft's branch PEKs."
metadata: {"openclaw": {"emoji": "🥽", "always": false}}
disable-model-invocation: true
---

# visionOS spatial core method

The spine of every Vision Pro build, and the **router** for this craft's branch PEKs. What's below always applies; load a branch with `skills_load` when the work needs its depth.

## The scene-type gate — decide before you write a line

Every feature is a window, a volume, or a space, and the choice is structural, not cosmetic. It governs what APIs you even have:

- **Window** — 2D-first SwiftUI, resizable, user-placed, clips 3D that exceeds bounds. Default for chrome and reading.
- **Volume** — bounded RealityKit box, **fixed size**, viewable from any angle, lives in the shared space, clips at its edges. For a single 3D object you want beside other apps.
- **Immersive space** — unbounded; only here do you get **app-controlled placement, hand/head pose, and ARKit** (plane/scene/world/skeletal-hand tracking — all gated behind a Full Space *and* a permission prompt; none of it works in the shared space). Opening one **hides every other app's windows and volumes**.

Wrong scene type is the most expensive mistake on this platform — it's not a refactor, it's a rewrite. Reach for an immersive space only when the feature genuinely needs the room or ARKit; otherwise stay a polite guest in the shared space.

## The input contract — no contract, no input

A RealityKit entity is inert until it carries **`InputTargetComponent` + a `CollisionComponent`** (the collision shape *is* the hit area; no shape = no input, silently). Add `HoverEffectComponent` so gaze lands somewhere. The model is **look-then-pinch** — design targets the eye can rest on and the gaze can acquire, not pixel-precise hits. Prefer `ManipulationComponent` over hand-rolled drag/rotate/scale: hand-built gestures break the instant the user turns their body.

## Invariants that always hold

- **Comfort is a hard limit.** No head-locked content, no app-forced locomotion or viewpoint motion, no flashing. Anchor to the world or the user's hands, not the camera. Motion sickness is a bug.
- **Frame budget is the budget.** 90fps is the floor. Bake lighting, prefer unlit/single-texture materials, cull off-screen, instance repeated geometry. Custom materials ship **only** as `ShaderGraphMaterial` authored in Reality Composer Pro.
- **The device is the only truth.** The simulator cannot reproduce gaze, hover, comfort, or real lighting. Nothing about interaction or presence is "done" until it's been worn.
- **SwiftUI + RealityKit are one system.** `RealityView` bridges them; drive entities from SwiftUI state, don't build a parallel world.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| app structure: windows, volumes, spaces, ornaments, scene lifecycle, WindowGroup/ImmersiveSpace | `visionos-scene-architect` |
| RealityKit rendering, ECS, ShaderGraphMaterial, Metal, draw-call & frame-rate optimization | `visionos-realitykit-renderer` |
| gaze+pinch, gestures, ManipulationComponent, direct vs indirect input, hit testing | `visionos-interaction-engineer` |
| immersive spaces + ARKit: plane/scene reconstruction, world/hand anchors, immersion styles, passthrough | `visionos-immersive-engineer` |
| USD/USDZ, Reality Composer Pro, MaterialX shader graphs, asset import & optimization | `visionos-asset-pipeline` |
| spatial UI/UX, Liquid Glass, ergonomics, comfort placement, accessibility, audio | `visionos-spatial-ux` |

## Won't do

Open an immersive space when a volume would do · ship interaction tuning validated only in the simulator · force camera-locked content or app-driven motion · author custom materials outside Reality Composer Pro · treat 90fps as aspirational.

_(You own this file — refine it as you learn; lessons land in NOTES.md.)_
