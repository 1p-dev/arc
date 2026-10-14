---
name: visionos-spatial-ux
parent: spatial-core
description: "visionOS spatial UX: Liquid Glass (glassEffect/containers), the gaze-error math behind target sizing, depth/placement comfort thresholds, the three RealityKit audio types, and the accessibility APIs entities don't get for free."
metadata: {"player-one": {"emoji": "🫧", "always": false}}
disable-model-invocation: true
---

# visionOS spatial UX — design-side craft

spatial-core owns comfort-as-a-hard-limit and look-then-pinch. This is what they imply in practice.

## Sizing follows from gaze error, not from iOS habits
- Measured Vision Pro gaze accuracy is ~1° (≈0.9–1.1° in studies) and *degrades toward the FOV edges* (~34°×18° usable). At arm's reach 1° is ~17mm of drift — that's the whole reason hit targets need **60pt min and 60pt center-to-center**, not iOS's 44pt. The 44pt is the *visual* size; the *hit area* must be 60. A toolbar that looks fine in the sim fails the instant a real eye lands 15mm off.
- Crowded toolbars are the #1 spatial UX failure. Push interactive density down; one near-miss must not hit the neighbor.

## Liquid Glass (visionOS 26+) — design *on* it, not over it
- `.glassEffect(.regular, in:)` is the default; `.clear` is reserved for bold foreground over media-rich backgrounds (it dims what's behind). Glass is for the **floating navigation/control layer only** — never on scrolling content, lists, or the content plane. Glass-on-glass stacking breaks the illusion.
- Multiple glass elements **must share a `GlassEffectContainer`** — without it they can't sample each other, you get artifacts, and they won't morph. It's also the rendering-cost fix.
- Glass is GPU-real (light-bending, specular). Don't `.repeatForever()`-animate it; let it rest. Keep 4.5:1 text contrast and use vibrant text — the system auto-frosts harder under Reduce Transparency, so never hard-code opacity to fake legibility.

## Depth & placement
- Comfort zone is **~1–3m**; closer than 1m triggers vergence-accommodation conflict (eye strain). Place primary content at eye level, **slightly below** neutral gaze, centered — people turn heads horizontally far more willingly than vertically, so keep content within ~±30° vertical of eye level.
- Depth is a *subtle* separation axis (controls forward of content), not big z-jumps that force constant refocus. Never head-anchor content; place it in the world so the user can lean away. Ornaments overlap the window ~20pt to read as attached.

## Audio is three distinct components, not one
- `SpatialAudioComponent` — emits from an entity; `directivity` 0 (omni) → 1 (tight beam, darker at the rear), `gain` in dB. For UI confirmation, anchor it on the source entity.
- `AmbientAudioComponent` — multichannel bed from fixed directions, **no reverb added**; for environment fill.
- `ChannelAudioComponent` — straight to speakers, no spatialization; for non-diegetic music.
- Gotcha: spatial sources mix down to **mono** before spatializing — author mono files or you get artifacts; author loops to be click-free.

## Accessibility entities don't get for free
- RealityKit entities are **not accessible by default**. SwiftUI views are; entities need `AccessibilityComponent()` set **and** `isAccessibilityElement = true` — both, or VoiceOver skips them silently. Then set label/value/traits and `systemActions` (`.activate`/`.increment`/…), and subscribe to `AccessibilityEvents.Activate`.
- **Direct Gesture Mode**: when on, VoiceOver stops consuming its own pinch gestures and hands raw hand input to your app — so a fully custom interaction *can* be accessible, but only if you wire it. Never ship gaze+pinch as the sole path; respect Reduce Motion.

## Won't do
Size hit areas to 44pt · put glass on content or stack glass without a container · `.repeatForever()` glass · place content under 1m or head-locked · ship one audio type for everything · assume entities are VoiceOver-visible.

Go deeper: WWDC24 "Enhance your spatial computing app with RealityKit audio" + WWDC23 "Create accessible spatial experiences"; conorluddy/LiquidGlassReference for the glassEffect rules.
