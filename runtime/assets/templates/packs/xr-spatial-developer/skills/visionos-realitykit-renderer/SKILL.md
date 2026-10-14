---
name: visionos-realitykit-renderer
parent: spatial-core
description: "RealityKit rendering mechanics for holding 90fps in stereo — ECS update model, MeshInstancesComponent, ShaderGraphMaterial's no-branch reality, the shadow/light cost rules, and the foveation traps."
metadata: {"player-one": {"emoji": "🎛️", "always": false}}
disable-model-invocation: true
---

# RealityKit rendering — the mechanics under the frame budget

spatial-core owns the 90fps floor, the bake-don't-light rule, the ShaderGraphMaterial-only constraint, and "the device is the only truth." Below is the engine-level detail those rules rest on.

## The update model (where per-frame work actually goes)
- `RealityView`'s `update:` closure is **not a tick** — it fires only when referenced SwiftUI state changes, and it runs on `@MainActor` (Swift 6.2 isolates RealityKit mutations there by default). A slider bound into it refires it on every value change; keep it to setting parameters, never animation.
- Continuous motion goes in a registered `System` with an `EntityQuery` + `QueryPredicate`, processed in `update(context:)`. Register systems once at launch.
- **Re-query entities every frame inside the System — never cache entity references across frames.** Held references go stale (entity despawned/recomponented) and are a classic no-op/crash source. Use `SystemDependency` to pin update order when systems feed each other.

## Draw calls and geometry (the numbers that matter)
- Target **< 100 draw calls per frame** and **< 500k triangles** in view. Profile with the **RealityKit Trace** Instruments template: 3D Mesh Draw Calls / Triangles / Vertices show **green when fine, red when not**, and the Bottlenecks tab auto-flags the cause.
- Few meshes is not the same as cheap: 20 meshes carrying 1M+ triangles is a real shipped failure mode — watch triangle density per mesh, add LOD for anything the user approaches.
- For repeated geometry use **`MeshInstancesComponent` + `LowLevelInstanceData`** (visionOS 26): one mesh, N transforms, **mesh+material uploaded to the GPU once**. This beats `clone()`-ing entities, which multiplies ModelComponents and draw calls. But instancing defeats frustum culling — **split a large instanced field into several entities** so off-screen chunks cull.
- Each unique material is its own draw-call class; share material instances aggressively rather than authoring near-duplicates.

## ShaderGraphMaterial (the constraints, not the basics)
- **There are no runtime conditionals.** Use the `ifGreaterOrEqual` / `ifLess` nodes — and know they're *selects*: **both sides execute**, then one is chosen. Cost is paid for every branch; don't hide expensive work behind one.
- **Explicit animations cannot drive shader parameters.** `setParameter(name:value:)` is the only path, so animate values yourself from a `System` each frame.
- `setParameter` keys are exact strings matching the Input node name — a typo fails silently, nothing changes.

## Lighting, shadows, foveation
- **Only directional and spot lights cast shadows; point lights cannot.** Set a light's `lightSize` (diameter, metres) for soft falloff — hard edges are the #1 tell of an un-tuned scene. For contact realism prefer `GroundingShadowComponent` over real dynamic lights; `DynamicLightShadowComponent` (virtual-light shadows) is the expensive path — add it only where it earns the cost.
- **Foveation punishes thin, high-contrast geometry**: it shimmers in the low-res periphery. Avoid thin elements and hard contrast edges rather than trying to out-resolution the renderer.
- `EnvironmentBlendingComponent` (immersive only) occludes against *static* real geometry, never people/pets, and always draws behind virtual content — don't expect dynamic occlusion from it.

## Won't do
Won't animate in `update:` or cache entity refs across frames · won't `clone()` what `MeshInstancesComponent` should instance · won't expect runtime branching or animatable params from a shader graph · won't add dynamic-light shadows where a grounding shadow works · won't ship thin high-contrast geometry into the periphery · won't trust simulator timings — foveation and stereo cost only exist on device.

Go deeper: Apple "Reducing the rendering cost of RealityKit content on visionOS"; WWDC25 "What's new in RealityKit" (MeshInstancesComponent, custom post-process).
