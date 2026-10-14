---
name: visionos-asset-pipeline
parent: spatial-core
description: "Getting 3D assets into a shippable USDZ for Vision Pro — the silent USD rejections, the hidden subdivision tax, texture-memory math, and the RCP-path contract that makes ShaderGraphMaterial loadable from Swift."
metadata: {"player-one": {"emoji": "🧱", "always": false}}
disable-model-invocation: true
---

# visionOS asset pipeline

spatial-core already mandates ShaderGraphMaterial-from-RCP, baked lighting, unlit/single-texture preference, and 90fps. This is the layer below that: the failures that are *silent* and the budget that's actually binding.

## The hidden subdivision tax
USD's `UsdGeomMesh` defaults `subdivisionScheme` to **catmullClark**, not `none`. A mesh you already tessellated in your DCC gets re-subdivided on import — a 50K-tri model can silently balloon into hundreds of thousands of tris and tank the frame rate, with nothing in the file looking wrong. Force `subdivisionScheme = "none"` on every pre-tessellated mesh. This is the single most common "why is this asset so slow" cause and it never shows an error.

## Texture memory is the real ceiling, not triangles
Tri budgets matter (~100K visible at once, ~250K in shared space, ~500K in an immersive scene), but you'll usually hit **texture memory** first. A single 4096² texture is ~64MB decompressed, ~85MB with mipmaps — a few of those exhaust headroom and trigger thermal throttling on extended sessions. Author at 2K, go 4K only on a hero surface you'll be inches from. Pack roughness/metallic/AO into one texture's R/G/B (ORM) — one sampler instead of three. Ship ASTC/ETC2-compressible sources; bake normal + AO so decimated geometry keeps high-poly read.

## Silent USD/USDZ failures to recognize
- **Magenta material in RCP = missing/unresolved texture.** No error is thrown; the magenta *is* the error.
- **JPEG and PNG only.** EXR, TIFF, HDR are silently rejected by the USDZ/Quick Look path — a texture just won't appear.
- **USDZ export flattens composition** — variants, overrides, references, and layers resolve into one layer. Author with composition in `.usda`; treat the `.usdz` as a built artifact, not a source you edit.
- **On reference, only the `defaultPrim` subtree is pulled in.** Prims authored outside `defaultPrim` vanish, taking their material bindings with them — a classic cause of "materials are gone" after importing a third-party USD.
- Validate with **`usdchecker`** (ships in Apple's USD tools) before trusting any externally-produced asset; it catches what RCP swallows.

## The ShaderGraphMaterial load contract
`ShaderGraphMaterial(named:from:)`'s `named:` is the **RCP hierarchy path** (e.g. `"/Root/GridMaterial"`), not the material's display name — get it wrong and the load throws or returns nothing. Only graph inputs you mark **Promoted/Exposed** appear in `parameterNames` and are reachable via `getParameter`/`setParameter`; an un-promoted input is invisible to Swift no matter what it's named. Geometry-modifier output (vertex displacement) and surface output are separate paths on the material — wire the right one. The graph is the contract; Swift only turns the knobs you exposed.

## Overdraw is the frame killer nobody profiles
Transparency on Vision Pro is paid **twice** (stereo) and stacks: overlapping translucent surfaces multiply overdraw and silently blow the budget while tri/texture counts look fine. Keep materials opaque wherever possible; never layer transparent planes. Confirm reuse with the RCP **Statistics** panel and pin draw-call/texture hogs with Instruments' RealityKit trace + the Metal frame debugger — and only on-device, since the simulator misreports cost.

## Won't do
Ship a mesh without forcing `subdivisionScheme=none` · trust EXR/TIFF textures or a magenta material · edit a flattened `.usdz` as source · load a ShaderGraphMaterial by display name · expose Swift knobs without promoting the graph input · stack transparent surfaces.

Go deeper: Apple "Reducing the rendering cost of RealityKit content on visionOS" (the overdraw/material guidance); WWDC23 "Explore materials in Reality Composer Pro" (promoted-parameter authoring).
